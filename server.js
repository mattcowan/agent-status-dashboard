'use strict';

// Claude Session Status Dashboard — local server.
// Zero external dependencies: only modules that come with Node.
// Serves the Kanban UI (public/) and a small JSON REST API. A single instance
// owns data/board.json, so concurrent writes from many sessions are serialized.

const crypto = require('crypto');
const http = require('http');
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const querystring = require('querystring');

const config = require('./lib/config');
const { Store, isReservedId } = require('./lib/store');
const settingsLib = require('./lib/settings');
const origin = require('./lib/origin');
const pendingEnds = require('./lib/pending-ends');
const hibearnate = require('./lib/hibearnate');
const machineLib = require('./lib/machine');
const issues = require('./lib/issues');
const extensionsLib = require('./lib/extensions');
const searchLib = require('./lib/search');

const VERSION = require('./package.json').version;

// The collaborators every route below reads. createServer() binds them, once
// per process; `node server.js` binds the real ones (main(), at the bottom).
// They are module bindings, not arguments passed down through every function,
// so the route code reads as it did when they were constants built at require
// time. That is what kept this file out of the test suites: requiring it
// built the store, bound the port and started the timers. A route test now
// passes its own stand-ins for whatever touches the disk or the network (a
// Store holding a fixture board, an in-memory settings store, a usage module
// that never fetches) and listens on port 0.
let store = null;        // the board (lib/store.js)
// The Issues tab's own store (issue #48), in data/issues.json. Separate from
// the board on purpose; see the header of lib/issues.js.
let issueStore = null;
let settings = null;     // { getSettings, updateSettings, saveError } (lib/settings.js)
let usage = null;        // lib/usage.js
let machine = null;      // a Machine (lib/machine.js): what Hibearnate reports
let repo = null;         // lib/repo.js
let skipPrompts = null;  // lib/skip-prompts.js
// The extension host (issue #68, lib/extensions.js): which extensions run,
// their routes under /api/ext/<name>/ and their page files under /ext/<name>/.
// Never null once createServer() has run; with `extensions: false` it is a
// host over no folder, which finds nothing.
let extensions = null;
// The port the listening socket bound, for the write gate (lib/origin.js).
// Taken from server.address() on 'listening', never re-read from PORT or
// data/server.port, so an edit to that file while the server runs cannot
// turn every browser write into a 403. null until then, and the gate refuses
// a request with an Origin while it is.
let boundPort = null;
// Whether this server runs the background work (the busy lease, the pending
// end drain, the repo-link backfill, the usage poll). True for `node
// server.js`; a route test turns it off.
let runBackground = false;

// Who a write came from, for an item's history. The CLI sends the session id
// (and an optional --by label); the tab sends by: 'dashboard'. A session id is
// turned into its card's project label here, so the history reads
// "gutenberg" rather than a uuid, and the id is kept to find the card.
function issueWho(raw) {
  // readBody() only ever hands over a plain object, but this is also the one
  // caller that reads the body before the store has looked at it, so it checks
  // for itself rather than lean on that.
  const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const who = { by: typeof body.by === 'string' ? body.by : '', session: typeof body.session === 'string' ? body.session : '' };
  if (!who.by && who.session) {
    const card = store.getCardAnywhere(who.session);
    who.by = card ? (card.projectLabel || 'session') + ' · ' + who.session.slice(0, 6) : 'session ' + who.session.slice(0, 6);
  }
  return who;
}

// ---------- session links (issue #54) ----------
//
// lib/issues.js knows which sessions touched an item (sessionLinks); only the
// board knows what those sessions were. The join happens here, at read time,
// so lib/issues.js never imports the board store and a stored item never
// carries a copy of card text that would go stale.

// The card fields an item's Sessions section shows, and nothing else: the
// list route sends every item, and card bodies would make it heavy (and put
// more session text than the tab needs on every refresh). The full text is in
// the notes route below.
function linkedSessions(issue) {
  return issues.sessionLinks(issue).map((row) => {
    const raw = store.getCardAnywhere(row.session);
    if (!raw) return Object.assign(row, { card: null });
    const card = store.withProjectMeta([raw])[0];
    return Object.assign(row, {
      card: {
        headline: card.headline || card.autoTitle || '',
        projectLabel: card.projectLabel || '',
        project: card.project || '',
        column: card.column || '',
        archived: !store.getCard(row.session),
        ended: !!card.sessionEndedAt,
        lastActiveAt: card.lastActiveAt || null,
        gitBranch: card.gitBranch || null,
      },
    });
  });
}

// The text `status.js issue notes` prints and the tab's "Copy notes" copies:
// one block per session. Built here, once, so the CLI and the page cannot
// drift apart. Plain text: it is pasted into a new session's prompt.
function sessionNotesText(row) {
  const c = row.card;
  const lines = [];
  const roles = row.roles.join(', ');
  if (!c) {
    lines.push('Session ' + row.session + ' (' + roles + ') has no card on the board or in the archive.');
    // The link's own notes are all there is for such a session, so they must
    // not be dropped with the card fields (PR #73 review).
    if (row.notes.length) lines.push('Link notes: ' + row.notes.join('; '));
    return lines.join('\n');
  }
  lines.push((c.headline || 'Session ' + row.session) + ' (' + roles + ')');
  lines.push('Session: ' + row.session + (c.archived ? ', archived' : '') + (c.ended ? ', ended' : ''));
  if (c.project) lines.push('Folder: ' + c.project + (c.gitBranch ? ' (branch ' + c.gitBranch + ')' : ''));
  if (row.notes.length) lines.push('Link notes: ' + row.notes.join('; '));
  if (c.leftOffText) lines.push('', 'Where it left off:', c.leftOffText);
  if (c.body) lines.push('', 'Card text:', c.body);
  if (c.userNote) lines.push('', 'Your note:', c.userNote);
  return lines.join('\n');
}

// The full notes for one item: the linked rows plus the card text the list
// route leaves out.
function sessionNotes(issue) {
  return linkedSessions(issue).map((row) => {
    if (row.card) {
      const raw = store.getCardAnywhere(row.session);
      row.card.leftOffText = raw.leftOff && typeof raw.leftOff.text === 'string' ? raw.leftOff.text : '';
      row.card.body = typeof raw.body === 'string' ? raw.body : '';
      row.card.userNote = typeof raw.userNote === 'string' ? raw.userNote : '';
    }
    row.text = sessionNotesText(row);
    return row;
  });
}

// session id -> [{ id, title, kind, status }] for the board's "Issues: N"
// button. Built once per /api/board request from the items, newest change
// first (issueStore.list() order).
// An archived item is left out, because the button opens the tab's list and the
// archive is not in it.
function issueLinksBySession() {
  const map = new Map();
  for (const i of issueStore.list({ archived: false })) {
    for (const row of issues.sessionLinks(i)) {
      if (!map.has(row.session)) map.set(row.session, []);
      map.get(row.session).push({ id: i.id, title: i.title, kind: i.kind, status: i.status });
    }
  }
  return map;
}

// A card without the two lists that only an OPEN card shows: its history and
// the files edited outside its project. The page asks for these (`light=1`),
// because it reads the whole board again on every change of any session, and on
// a real board the two lists were three quarters of each answer, for cards
// that are nearly all closed. It gets them from /api/card-details when a card
// is opened.
//
// What stays says how long the lists are, and which version of them the card
// has now (`listsKey`). /api/card-details sends the same key with the lists, so
// the page knows which version it holds and loads it again when the two differ.
//
// Always a new object: the card that comes in may be the stored one.
function lightCard(card) {
  const { history, externalEdits, ...rest } = card;
  const lists = listsOf(card);
  rest.historyCount = lists.history.length;
  rest.externalEditCount = lists.externalEdits.length;
  rest.listsKey = lists.listsKey;
  return rest;
}

// The two lists of a card and the key that names this version of them.
//
// The key is made of the lengths and the newest entry of each list. Both lists
// only ever grow at the end, so a change moves one of those, also when a list
// is at its limit and its length stands still. The time of the last history
// line alone was not enough: two hooks can add a line in the same millisecond,
// and the page then kept the first version. The text of the line and the path
// of the file tell those two apart. It does not read the whole lists, because
// every card is keyed on every refresh and that is the cost `light=1` removes.
function listsOf(card) {
  const history = Array.isArray(card.history) ? card.history : [];
  const externalEdits = Array.isArray(card.externalEdits) ? card.externalEdits : [];
  const parts = [history.length, history[history.length - 1], externalEdits.length, externalEdits[externalEdits.length - 1]];
  const listsKey = crypto.createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 12);
  return { listsKey, history, externalEdits };
}

// An item as the tab and an extension get it, with what is worked out and never
// stored: the level the tab sorts on and the estimated CVSS score (one place
// for the rules that read them out of the item), and the sessions that touched
// it, joined with their cards (issue #54).
function issueView(i) {
  return Object.assign({}, i, {
    severityKey: issues.effectiveSeverity(i), cvssEstimate: issues.cvssEstimate(i), linkedSessions: linkedSessions(i),
  });
}

// ---------- extensions (issue #68) ----------
//
// What an extension can reach, as plain functions. lib/extensions.js wraps
// each one (it copies what a read returns, leaves out security items the user
// has not allowed, checks the write grant, and refuses Done), so this list is
// the whole surface: an extension never gets `store` or `issueStore`
// themselves, or a path into data/. Every function reads the module bindings
// when it is called, not when this object is built, like the routes do.
//
// The writes are the same store methods the routes call, so an extension's
// change is validated and logged in the card's or the item's history like any
// other. There is deliberately no archive, no end, no delete and no "done"
// here: see the write part of buildApi() in lib/extensions.js.
function extensionCore() {
  return {
    version: VERSION,
    cards: () => store.withProjectMeta(store.listCards(null)),
    archive: () => store.withProjectMeta(store.listArchive()),
    card: (id) => {
      const raw = store.getCardAnywhere(id);
      if (!raw) return null;
      return Object.assign({}, store.withProjectMeta([raw])[0], { archived: !store.getCard(id) });
    },
    columns: () => store.listColumns(),
    projects: () => store.projectSummary(),
    issues: () => issueStore.list({ archived: false }).map(issueView),
    issue: (id) => { const i = issueStore.get(id); return i ? issueView(i) : null; },
    issueNotes: (id) => { const i = issueStore.get(id); return i ? sessionNotes(i) : null; },
    // The ids of every session linked to a security item (the session that
    // added it, each one that changed it, each stored link). The host hides
    // the cards of these sessions from an extension that may not read
    // security items; see hiddenSessions() in lib/extensions.js. The archived
    // items count too: their sessions' cards hold the same details.
    securitySessions: () => {
      const ids = [];
      for (const i of issueStore.list()) {
        if (i.kind !== 'security') continue;
        for (const row of issues.sessionLinks(i)) ids.push(row.session);
      }
      return ids;
    },
    issueMeta: () => ({
      kinds: issues.KINDS,
      roles: issues.LINK_ROLES,
      statuses: issues.STATUSES,
      done: Array.from(issues.DONE_STATUSES),
      severities: issues.SEVERITY_LEVELS,
      bounty: issues.BOUNTY_LEVELS,
    }),
    // The whole settings object, on purpose (PR #78 review asked): every
    // group, and the three extension lists with every extension's grants. It
    // holds no secret (lib/settings.js stores none; an extension's key is an
    // environment value), and an allowlist here would bound nothing, because
    // an extension's server code is local Node code that can read
    // data/settings.json itself. What it does do is let an extension see a
    // setting it has to follow (the watched columns, say) without a new call
    // for each. The README's table says "all the server settings".
    settings: () => settings.getSettings(),
    // What the two strips under the header show. Both answers come from
    // memory or one small file: an extension cannot start a usage fetch here.
    machine: () => machine.read(),
    usage: () => usage.getSnapshot(),
    moveCard: (id, column) => store.moveCard(id, column, false),
    setCardNote: (id, text) => store.updateCard(id, { userNote: text }),
    updateIssue: (id, patch, who) => issueStore.update(id, patch, who),
    linkIssue: (id, link, who) => issueStore.link(id, link, who),
  };
}

// One page file of a running extension: /ext/<name>/client.js or
// /ext/<name>/client.css, and nothing else. The host decides (clientFile() in
// lib/extensions.js): an extension that is off, failed or unknown serves no
// file, and no URL can name its server.js. The file is same-origin, which is
// what lets the page load it under script-src 'self' with no change to the
// policy. Called from route(), so inside the listener's try/catch.
function serveExtensionFile(req, res, pathname) {
  const m = pathname.match(/^\/ext\/([^/]+)\/([^/]+)$/);
  const found = m && (req.method === 'GET' || req.method === 'HEAD') ? extensions.clientFile(m[1], m[2]) : null;
  if (!found) { res.writeHead(404); res.end('Not found'); return; }
  fs.readFile(found.path, (err, buf) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': found.type, 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
}

const PUBLIC_DIR = path.resolve(config.ROOT, 'public');

// decodeURIComponent throws on malformed %-encoding; return null so callers can
// answer 400 instead of crashing the request (or the process).
function safeDecode(s) {
  try { return decodeURIComponent(s); } catch (_) { return null; }
}
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

// Every route reads the body as an object and takes fields off it, so that is
// what this always resolves to. JSON that parses to something else (null, a
// string, a number, an array) used to come back as itself: `null` threw at the
// first `body.session` and "str" at the first `'auto' in fields`, both answered
// with a 500 carrying the TypeError text. Now they read as "no fields sent" and
// each route answers with its own 400.
//
// setEncoding, not `data += chunk` on raw Buffers: a chunk boundary can fall in
// the middle of a multi-byte character, and converting each chunk on its own
// turned both halves into U+FFFD. A headline or a "where it left off" line with
// an accent or an emoji at the wrong offset was stored damaged. The stream's
// own decoder holds the partial character until the rest arrives.
//
// The cap counts bytes, not string length. With setEncoding the chunks are
// strings, and data.length counts UTF-16 code units, so a body of three-byte
// characters could reach about 3 MB under a "1e6" length test.
const MAX_BODY_BYTES = 1024 * 1024;

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    let bytes = 0;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      bytes += Buffer.byteLength(chunk, 'utf8');
      if (bytes > MAX_BODY_BYTES) { req.destroy(); resolve({}); return; }
      data += chunk;
    });
    req.on('end', () => {
      if (!data.trim()) return resolve({});
      let parsed = null;
      try { parsed = JSON.parse(data); } catch (_) { /* answered as empty */ }
      resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
    });
    req.on('error', () => resolve({}));
  });
}

// A session id from a request body, or '' when it is not usable. Ids key the
// card maps and are echoed into card.id, so only a non-empty string is one: an
// object or an array used to be accepted, stored as the card's id, and keyed
// under its String() form ("[object Object]"), which no later request for that
// card could ever name.
function sessionOf(body) {
  return typeof body.session === 'string' ? body.session : '';
}

// Reveal a directory in the OS file manager. The path always comes from a card
// record — never from the request body — so there is nothing to sanitize beyond
// confirming the directory still exists. execFile with an argv array means no
// shell, so spaces and metacharacters in the path are inert.
function openFolder(res, dir) {
  if (!dir) return sendJson(res, 400, { error: 'no working directory recorded for this session' });
  const target = path.resolve(dir);
  fs.stat(target, (err, stats) => {
    if (err) return sendJson(res, 404, { error: 'folder no longer exists', path: target });
    if (!stats.isDirectory()) return sendJson(res, 400, { error: 'not a folder', path: target });

    // macOS gets `open -R` (reveal in Finder: a Finder window with the folder
    // selected), never a bare `open`. On macOS an app bundle (Foo.app) IS a
    // directory, so isDirectory() above lets it through, and `open` on a
    // bundle launches the app rather than showing it. A card's folder is a
    // place to look at; this route must never start a program. explorer.exe
    // and xdg-open open a directory as a directory, so they keep the plain
    // form.
    const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [target]]
      : process.platform === 'darwin' ? ['open', ['-R', target]] : ['xdg-open', [target]];
    execFile(cmd, args, (spawnErr) => {
      if (spawnErr) {
        // explorer.exe exits 1 even when it opened the window, so on Windows a
        // non-zero exit says nothing and only a spawn failure counts. open and
        // xdg-open do report failure in their exit code, so there any error is
        // one — reporting success while nothing opened is worse than a message.
        if (process.platform !== 'win32' || spawnErr.code === 'ENOENT') {
          return sendJson(res, 500, { error: 'could not open the folder: ' + spawnErr.message });
        }
      }
      sendJson(res, 200, { ok: true, path: target });
    });
  });
}

function serveStatic(req, res, pathname) {
  const decoded = safeDecode(pathname === '/' ? '/index.html' : pathname);
  // A path no file can have is answered here. fs.readFile() reports some bad
  // paths by throwing synchronously rather than through its callback; the
  // listener's try/catch would turn that into a 400 too, but this check
  // comes first so the answer says what was wrong.
  if (decoded === null || decoded.indexOf('\0') !== -1) { res.writeHead(400); res.end('Bad request'); return; }
  const rel = decoded.replace(/\\/g, '/');
  // Prevent path traversal: resolve, then require the result to be PUBLIC_DIR
  // itself or a path beneath it (a path.sep boundary, so "public2" can't match
  // a "public" prefix).
  const target = path.resolve(path.join(PUBLIC_DIR, rel));
  if (target !== PUBLIC_DIR && !target.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(target, (err, buf) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(buf);
  });
}

async function handleApi(req, res, pathname, query) {
  const method = req.method;

  // A read needs a loopback Host; every write has to come from a trusted origin
  // on a loopback host. The rule and its reasoning live in lib/origin.js, where they can be
  // tested without standing a server up.
  if (!origin.allowsRequest(method, req, boundPort)) {
    return sendJson(res, 403, { error: 'forbidden' });
  }

  // Extension routes (issue #68): /api/ext/<name>/…. Dispatched here and
  // nowhere else, which is the point: the check above has already run, so an
  // extension route is behind the same gate as every core route the day the
  // extension adds it, and an extension has no way to register one outside
  // it. The host answers 404 for a name that is not a running extension.
  //
  // One more check for these routes, and only these: the browser must not
  // mark the request as coming from another site (origin.allowsFetchSite()).
  // The gate above lets a GET through on its Host alone, which is right for
  // the core's GET routes because they only read. What an extension's GET
  // handler does is the extension's business, so a page on another site must
  // not be able to start one. Asked here, once, for every method, for the
  // same reason the gate is asked once: no extension route can be added that
  // it does not cover.
  const em = pathname.match(/^\/api\/ext\/([^/]+)(\/.*)?$/);
  if (em) {
    if (!origin.allowsFetchSite(req)) return sendJson(res, 403, { error: 'forbidden' });
    return extensions.handle(req, res, em[1], em[2] || '/', query, { sendJson: sendJson });
  }
  // What the page and ⚙ Settings need to know: each folder found, whether it
  // is on, and whether it has page files to load. A secret is named and
  // marked set or not set, never sent.
  if (method === 'GET' && pathname === '/api/extensions') {
    return sendJson(res, 200, { extensions: extensions.list(), dir: extensions.dir || '' });
  }

  // GET endpoints
  if (method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, version: VERSION, pid: process.pid });
  }
  if (method === 'GET' && pathname === '/api/board') {
    // issueLinks (issue #54) is added to the response copies only; the stored
    // cards never carry it, so it cannot go stale on disk.
    const links = issueLinksBySession();
    const cards = store.withProjectMeta(store.listCards(query.project || null))
      .map((c) => (links.has(c.id) ? Object.assign({}, c, { issueLinks: links.get(c.id) }) : c));
    return sendJson(res, 200, {
      // Whole cards unless the caller asks for light ones. A page that was
      // open before this existed, an extension and a user's own script all
      // read this route and expect `history` on a card.
      cards: query.light === '1' ? cards.map(lightCard) : cards,
      columns: store.listColumns(),
      // Whole-store totals for the view tabs, so the Archive and Projects tabs
      // can show a count without the board fetching either view. The Issues
      // tab counts open items only (issue #48).
      counts: Object.assign({}, store.counts(), { issues: issueStore.openCount() }),
      // The columns that keep the laptop awake, for the header mark (issue
      // #42). Empty unless the lease can really reach Hibearnate, so the mark
      // never claims an effect that is not there. Filtered against the board,
      // like the lease itself (keepAwakeColumns()).
      keepAwake: keepAwakeColumns(),
      // The extensions whose page files are served now (issue #68). Every
      // open tab polls this route, so every tab learns here that an
      // extension it loaded has been turned off, in another tab or another
      // browser, and reloads to drop that code (public/app.js, refresh()).
      // Read from the host's memory, with no look at the disk: this answer
      // goes out every few seconds to every tab.
      extensions: extensions.clientNames(),
    });
  }
  if (method === 'GET' && pathname === '/api/columns') {
    return sendJson(res, 200, { columns: store.listColumns() });
  }
  if (method === 'GET' && pathname === '/api/projects') {
    return sendJson(res, 200, { projects: store.projects() });
  }
  // Whole-history roll-up (board + archive) behind the Projects view.
  if (method === 'GET' && pathname === '/api/projects/summary') {
    return sendJson(res, 200, { projects: store.projectSummary() });
  }
  // The Projects view's edit dialog: name, repo link, other links, keywords
  // and note for one folder. Patch semantics (only the keys sent change); an
  // empty value clears that field. Gated like every other write, at the top
  // of handleApi.
  if (method === 'PUT' && pathname === '/api/projects/meta') {
    const body = await readBody(req);
    const r = store.setProjectMeta(body.project, body);
    if (r.error) return sendJson(res, r.status || 400, { error: r.error });
    return sendJson(res, 200, { meta: r.meta });
  }
  if (method === 'GET' && pathname === '/api/archive') {
    return sendJson(res, 200, { cards: store.withProjectMeta(store.listArchive()) });
  }

  // Search the cards, the items and the projects (issue #69): what
  // `status.js search` prints. A read, so the gate at the top asks only for a
  // loopback Host. This is where the two stores meet, as in linkedSessions():
  // lib/search.js gets their contents as plain data and never a store.
  if (method === 'GET' && pathname === '/api/search') {
    const q = searchLib.parseQuery(query);
    if (q.error) return sendJson(res, 400, { error: q.error });
    return sendJson(res, 200, searchLib.search({
      cards: store.listCards(null),
      archive: store.listArchive(),
      projects: store.projectSummary(),
      issues: issueStore.list(),
    }, q));
  }

  // The Issues tab (issue #48). Every write here is behind the write gate at
  // the top of handleApi, like everything else. The status table, and the
  // board's column table (issue #75), travel with the list so the tab never
  // carries its own copy.
  if (method === 'GET' && pathname === '/api/issues') {
    return sendJson(res, 200, {
      // The archived items only when they are asked for: the tab reads this
      // again on every change of the board, and the archive only grows.
      issues: issueStore.list({ archived: query.archived === '1' }).map(issueView),
      archivedCount: issueStore.archivedCount(),
      archivable: Array.from(issues.ARCHIVABLE_STATUSES),
      kinds: issues.KINDS,
      roles: issues.LINK_ROLES,
      statuses: issues.STATUSES,
      columns: issues.COLUMNS,
      done: Array.from(issues.DONE_STATUSES),
      severities: issues.SEVERITY_LEVELS,
      bounty: issues.BOUNTY_LEVELS,
    });
  }
  if (method === 'POST' && pathname === '/api/issues') {
    const body = await readBody(req);
    const r = issueStore.create(body, issueWho(body));
    if (r.error) return sendJson(res, r.status || 400, { error: r.error });
    return sendJson(res, 200, { issue: r.issue });
  }
  const im = pathname.match(/^\/api\/issues\/([^/]+)$/);
  if (im) {
    const id = safeDecode(im[1]);
    if (id === null) return sendJson(res, 400, { error: 'bad url encoding' });
    if (method === 'GET') {
      const issue = issueStore.get(id);
      return issue
        ? sendJson(res, 200, { issue: Object.assign({}, issue, { linkedSessions: linkedSessions(issue) }) })
        : sendJson(res, 404, { error: 'No item with id "' + id + '".' });
    }
    if (method === 'POST') {
      const body = await readBody(req);
      const r = issueStore.update(id, body, issueWho(body));
      if (r.error) return sendJson(res, r.status || 400, { error: r.error });
      return sendJson(res, 200, { issue: r.issue, unchanged: !!r.unchanged });
    }
    if (method === 'DELETE') {
      const ok = issueStore.remove(id);
      return sendJson(res, ok ? 200 : 404, { ok });
    }
  }
  // Archive items, or take them back out. A path of its own: under
  // /api/issues/ it would hide an item whose id is that word. One route for
  // one item and for many, so the page can send exactly the items it showed.
  if (method === 'POST' && pathname === '/api/issues-archive') {
    const body = await readBody(req);
    const ids = body.ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > issues.MAX_ITEMS || !ids.every((x) => typeof x === 'string')) {
      return sendJson(res, 400, { error: 'ids must be a list of item ids.' });
    }
    if (typeof body.archived !== 'boolean') return sendJson(res, 400, { error: 'archived must be true or false.' });
    const seen = body.seen;
    if (!seen || typeof seen !== 'object' || !ids.every((x) => typeof seen[x] === 'string')) {
      return sendJson(res, 400, { error: 'seen must hold the updatedAt of each item, as it was when you read the item.' });
    }
    return sendJson(res, 200, issueStore.setArchived(ids, body.archived, issueWho(body), seen));
  }
  // Session links (issue #54). POST links a session; GET .../notes gives
  // each linked session's card text for `status.js issue notes` and the tab's
  // "Copy notes". Both under the gate at the top of handleApi, like the rest.
  const sm = pathname.match(/^\/api\/issues\/([^/]+)\/(sessions|notes)$/);
  if (sm) {
    const id = safeDecode(sm[1]);
    if (id === null) return sendJson(res, 400, { error: 'bad url encoding' });
    if (method === 'POST' && sm[2] === 'sessions') {
      const body = await readBody(req);
      const r = issueStore.link(id, body, issueWho(body));
      if (r.error) return sendJson(res, r.status || 400, { error: r.error });
      return sendJson(res, 200, { issue: r.issue, unchanged: !!r.unchanged });
    }
    if (method === 'GET' && sm[2] === 'notes') {
      const issue = issueStore.get(id);
      if (!issue) return sendJson(res, 404, { error: 'No item with id "' + id + '".' });
      return sendJson(res, 200, { id: issue.id, title: issue.title, sessions: sessionNotes(issue) });
    }
  }

  // Session upsert (first-prompt hook / CLI)
  if (method === 'POST' && pathname === '/api/cards') {
    const body = await readBody(req);
    if (!sessionOf(body)) return sendJson(res, 400, { error: 'session required' });
    // The folder is compared, labeled and handed to git and to the file
    // manager as a path, so anything that is not a string is "no folder".
    if (typeof body.project !== 'string') body.project = '';
    // A prototype member name ("__proto__", "constructor") can never be a
    // card id — see ownCard() in lib/store.js. upsertSession() refuses it too
    // and returns null, which the lines below would then dereference.
    if (isReservedId(body.session)) return sendJson(res, 400, { error: 'invalid session id' });
    // Read before the upsert: skippedBefore only means something on the POST
    // that actually mints the card. On an existing card it would be reporting a
    // mid-session /git-commit-message, which is routine and not worth flagging.
    //
    // "New" means no card anywhere. A card in the archive comes back with this
    // POST (issue #74), and it is not a new one: the note about commands run
    // before the first real prompt is about a card's birth.
    const isNew = !store.getCardAnywhere(body.session);
    const onBoard = !!store.getCard(body.session);
    // A session whose only prompts so far were skip-listed bookkeeping
    // commands (/git-review, /git-commit-message — see lib/skip-prompts.js)
    // must not get a card just because this POST came from bin/status.js's
    // own set/note/needs-input/done-for-review subcommands rather than the
    // UserPromptSubmit hook. The hook's own POST (source: 'prompt') is exempt
    // from this check and always wins: it already self-certifies real work by
    // construction (it's only ever sent after skip.match() returned falsy
    // client-side), and takeRecord()'s marker deletion is best-effort — a
    // transient unlink failure could otherwise leave the marker on disk and
    // cause this check to wrongly suppress a legitimate prompt-driven card.
    // It asks about the board, not `isNew`: a bookkeeping command must not
    // bring a card back from the archive either.
    if (!onBoard && body.source !== 'prompt' && skipPrompts.hasPendingSkip(body.session)) {
      return sendJson(res, 200, { card: null, suppressed: true });
    }
    // Every card's link is filled in the background, a new card's included.
    // A new card used to get its link from a synchronous `git` read here, so
    // it was in this response, but execFileSync holds the whole event loop
    // (up to its 2.5 s timeout on a slow or missing git) and every other
    // request and SSE stream waited behind it. Now the card is created with
    // no link and refreshRepoUrl() fills it a moment later; the save that
    // follows sends the usual 'change' event, so the board shows it. An
    // existing card goes through the same refresh (issue #29): this POST
    // runs on every prompt and every status.js call, and a resumed card must
    // pick up a changed remote rather than keep the link it saw at creation.
    // The refresh reads the card's STORED folder, not body.project — status.js
    // sends its own cwd, which can be a sub-folder or somewhere else entirely,
    // and must not relink the card to that. For a new card the two are the
    // same, because upsertSession() stores body.project.
    const card = store.upsertSession(body.session, body.project, body.source, null, body.model);
    if (card.project) refreshCardRepo(card.id, card.project);
    store.setSessionMeta(body.session, body);
    if (isNew && body.skippedBefore) store.noteSkippedBefore(body.session, body.skippedBefore);
    usage.maybeRefresh();
    return sendJson(res, 200, { card });
  }

  // CLI resolve: find the active card for a project path (no explicit
  // session), or the card of one session, on the board or in the archive.
  // `status.js search` asks the second to learn which folder the session that
  // runs it works in (issue #69), and `status.js card show` prints the card
  // that comes back (issue #86), so the answer must stay the whole card.
  // POST /api/cards would answer both too, but it creates the card and counts
  // as activity.
  if (method === 'GET' && pathname === '/api/resolve') {
    const card = query.session ? store.getCardAnywhere(query.session)
      : query.project ? store.resolveByProject(query.project) : null;
    return sendJson(res, 200, { card });
  }

  // A skip-listed bookkeeping command (/git-review, /git-commit-message — see
  // lib/skip-prompts.js) ran in a session that ALREADY has a card. Those
  // prompts never create a card, and this endpoint keeps that property: it only
  // tags a card that is already on the board, and answers 200 either way so the
  // hook has nothing to handle. The hook posts here without ensureServer(), so
  // a session whose every prompt is skip-listed still never starts the server.
  if (method === 'POST' && pathname === '/api/hook/skipped-command') {
    const body = await readBody(req);
    if (!sessionOf(body)) return sendJson(res, 400, { error: 'session required' });
    const card = store.noteSkipCommand(body.session, body.command);
    // Still 200 either way — the hook must never fail a prompt over a tag — but
    // `reason` separates the two ways nothing happened. "no-card" is the normal
    // case (a session that has not earned a card); "rejected" means the name
    // was not command-shaped, which is a configuration mistake worth being able
    // to see rather than a silent no-op.
    const reason = card ? null
      : (store.getCard(body.session) ? 'rejected' : 'no-card');
    return sendJson(res, 200, { card: card, tagged: !!card, reason: reason });
  }

  // Backstop (Stop hook)
  if (method === 'POST' && pathname === '/api/hook/stop') {
    const body = await readBody(req);
    if (!sessionOf(body)) return sendJson(res, 400, { error: 'session required' });
    // Record the model regardless of column (the backstop only acts on
    // 'working', but a switched model should still be captured everywhere).
    if (body.model) store.setModel(body.session, body.model);
    store.setSessionMeta(body.session, body);
    // A pending skip marker means the turn that just ended was a skip-listed
    // prompt (/git-commit-message): the backstop then treats it as no turn, so
    // a commit message is never recorded as where a Ready for Review or
    // custom-column card left off (issue #52; see applyStopBackstop). The same
    // marker check guards card creation on POST /api/cards above.
    const card = store.applyStopBackstop(body.session, body.leftOff || '',
      { skipped: skipPrompts.hasPendingSkip(body.session) });
    usage.maybeRefresh();
    return sendJson(res, 200, { card });
  }

  // Session end (SessionEnd hook). markSessionEnded() answers null for "no
  // change" (already ended) as well as "no card", so the response reads the
  // card back rather than echoing that. The hook ignores the body either way.
  if (method === 'POST' && pathname === '/api/hook/session-end') {
    const body = await readBody(req);
    if (!sessionOf(body)) return sendJson(res, 400, { error: 'session required' });
    store.markSessionEnded(body.session);
    usage.maybeRefresh();
    return sendJson(res, 200, { card: store.getCard(body.session) });
  }

  // Usage limits (undocumented endpoint — see lib/usage.js caveats)
  if (method === 'GET' && pathname === '/api/usage') {
    usage.maybeRefresh(); // opportunistic, throttled
    return sendJson(res, 200, usage.getSnapshot());
  }
  if (method === 'POST' && pathname === '/api/usage/refresh') {
    return sendJson(res, 200, await usage.fetchUsage({ manual: true }));
  }

  // The laptop, as Hibearnate reports it (lib/machine.js). Read only: the
  // power mode is changed in Hibearnate's own menu and nowhere else.
  if (method === 'GET' && pathname === '/api/machine') {
    return sendJson(res, 200, machine.read());
  }

  // Server-side settings
  if (method === 'GET' && pathname === '/api/settings') {
    return sendJson(res, 200, settings.getSettings());
  }
  if (method === 'POST' && pathname === '/api/settings') {
    const body = await readBody(req);
    // The watched columns (issue #42) are the one setting a non-browser client
    // writes: Hibearnate's tray menu POSTs the whole list. A list that is not
    // an array of strings is refused rather than merged, so that client sees
    // a failed save instead of a silent reset to the default. Keys that are
    // well formed but name no current column, or name Done, are dropped: the
    // likely cause is a column deleted between the menu opening and the
    // click, and the response carries what was actually saved.
    //
    // The per-column windows (freshMinutes) get the same treatment: a value
    // that is not an object is refused, and entries for columns that do not
    // exist, or with a window the dialog does not offer, are dropped.
    const hb = body && body.hibearnate;
    if (hb && typeof hb === 'object') {
      const next = Object.assign({}, hb);
      const columns = store.listColumns();
      if ('columns' in hb) {
        const keys = Array.isArray(hb.columns) && hb.columns.every((k) => typeof k === 'string')
          ? settingsLib.cleanColumnKeys(hb.columns)
          : null;
        if (keys === null) return sendJson(res, 400, { error: 'hibearnate.columns must be an array of column keys' });
        next.columns = hibearnate.watchedColumns(keys, columns);
      }
      if ('freshMinutes' in hb) {
        const fresh = settingsLib.cleanFreshMinutes(hb.freshMinutes);
        if (fresh === null) return sendJson(res, 400, { error: 'hibearnate.freshMinutes must be an object of column key to minutes' });
        next.freshMinutes = onlyColumns(fresh, columns);
      }
      body.hibearnate = next;
    }
    // The frame rule's allowlist goes into a response header word for word, so
    // a POST with one bad entry is refused whole, with the entry named, rather
    // than saved with that entry quietly dropped (which is what a load of a
    // hand-edited file does; see framingPatchError in lib/settings.js). The
    // next response after a save carries the new rule: securityHeaders() reads
    // the setting per response.
    if ('framing' in body) {
      const framingError = settingsLib.framingPatchError(body.framing);
      if (framingError) return sendJson(res, 400, { error: framingError, field: 'framing' });
    }
    // The extension lists (issue #68). A list that is not a list of names is
    // refused, like the two settings above. A well-formed name with no folder
    // under extensions/ is dropped, so the settings never hold a name that
    // would turn an extension on the day a folder with that name appears.
    if ('extensions' in body) {
      const extError = settingsLib.extensionsPatchError(body.extensions);
      if (extError) return sendJson(res, 400, { error: extError, field: 'extensions' });
      const found = new Set(extensions.discover().map((d) => d.name));
      const next = Object.assign({}, body.extensions);
      for (const key of settingsLib.EXTENSION_LISTS) {
        if (key in next) next[key] = next[key].filter((name) => found.has(name));
      }
      body.extensions = next;
    }
    const merged = settings.updateSettings(body);
    // Read now, before anything below can save again. Optional, so that a
    // stand-in store with the two older methods still works.
    const saveError = typeof settings.saveError === 'function' ? settings.saveError() : null;
    // Load what was just turned on and unload what was turned off, now. The
    // page reloads itself after such a save to pick up or drop the page files.
    extensions.sync();
    applyUsagePollTimer();
    // At once, not at the next renewal tick: un-ticking the only busy column
    // should release the lease now, and ticking one should take it now.
    syncBusyLease(false);
    // Open boards redraw their keep-awake marks. The settings are not part
    // of the store, so no store 'change' fires for them on its own.
    sseBroadcast('event: changed\ndata: {}\n\n');
    // The settings are in effect, but they are not in the file and will be gone
    // at the next start (issue #79). Still a 200 with the settings where they
    // always were: the save did happen, and Hibearnate's tray menu, which
    // reads hibearnate.columns from this answer, must not show it as refused.
    // The added field is there only when the write failed. It cannot be saved
    // by a client that posts the answer back: merge() keeps known keys only.
    return sendJson(res, 200, saveError ? Object.assign({}, merged, { saveError: saveError }) : merged);
  }

  // Column management
  if (method === 'POST' && pathname === '/api/columns') {
    const body = await readBody(req);
    const col = store.addColumn(body.label);
    if (!col) return sendJson(res, 400, { error: 'label required' });
    return sendJson(res, 200, { column: col, columns: store.listColumns() });
  }
  const cm = pathname.match(/^\/api\/columns\/([^/]+)(?:\/([^/]+))?$/);
  if (cm) {
    const key = safeDecode(cm[1]);
    if (key === null) return sendJson(res, 400, { error: 'bad url encoding' });
    const action = cm[2] || null;

    if (method === 'POST' && !action) {
      const body = await readBody(req);
      const col = store.renameColumn(key, body.label);
      if (!col) return sendJson(res, 400, { error: 'cannot rename (not a custom column?)' });
      return sendJson(res, 200, { column: col, columns: store.listColumns() });
    }
    if (method === 'POST' && action === 'reorder') {
      const body = await readBody(req);
      const cols = store.moveColumn(key, body.dir === 'left' ? 'left' : 'right');
      if (!cols) return sendJson(res, 400, { error: 'cannot reorder' });
      return sendJson(res, 200, { columns: cols });
    }
    if (method === 'DELETE') {
      const opts = {};
      if (query.archive === '1' || query.archive === 'true') opts.archive = true;
      if (query.reassign) opts.reassignTo = query.reassign;
      const result = store.removeColumn(key, opts);
      if (result.needsChoice) {
        return sendJson(res, 409, { needsChoice: true, count: result.count });
      }
      if (!result.ok) return sendJson(res, 400, { error: result.error || 'delete failed' });
      pruneWatchedColumns();
      return sendJson(res, 200, { ok: true, columns: store.listColumns() });
    }
  }

  // Bulk card actions from the board's selection bar (issue #34): mark ended,
  // archive, or move several cards in one request. Not /api/cards/bulk: the
  // per-card matcher below would read "bulk" as a card id. Gated like every
  // other write, at the top of handleApi.
  if (method === 'POST' && pathname === '/api/bulk') {
    const body = await readBody(req);
    const r = store.bulk(body.ids, body.action, body.column);
    if (r.error) return sendJson(res, r.status || 400, { error: r.error });
    return sendJson(res, 200, r);
  }

  // The two lists lightCard() leaves out, for the cards named in the body. A
  // POST that changes nothing: "Expand all" asks for every card on the board
  // at once, and that many ids do not fit in a URL. An id with no card on the
  // board is left out of the answer, because a card can be archived between
  // the page's two requests. A list and not an object keyed by id, so an id
  // such as "__proto__" is only a value.
  if (method === 'POST' && pathname === '/api/card-details') {
    const body = await readBody(req);
    if (!Array.isArray(body.ids) || !body.ids.every((x) => typeof x === 'string')) {
      return sendJson(res, 400, { error: 'ids must be a list of card ids.' });
    }
    const cards = [];
    for (const id of new Set(body.ids)) {
      const card = store.getCard(id);
      if (card) cards.push(Object.assign({ id: id }, listsOf(card)));
    }
    return sendJson(res, 200, { cards });
  }

  // Per-card routes: /api/cards/:id[/action]
  const m = pathname.match(/^\/api\/cards\/([^/]+)(?:\/([^/]+))?$/);
  if (m) {
    const id = safeDecode(m[1]);
    if (id === null) return sendJson(res, 400, { error: 'bad url encoding' });
    const action = m[2] || null;

    if (method === 'GET' && action === 'plan') {
      return servePlan(res, id, query);
    }
    if (method === 'POST' && !action) {
      const body = await readBody(req);
      const card = store.updateCard(id, body);
      if (!card) return sendJson(res, 404, { error: 'card not found' });
      return sendJson(res, 200, { card });
    }
    if (method === 'POST' && action === 'open-folder') {
      const card = store.getCardAnywhere(id);
      if (!card) return sendJson(res, 404, { error: 'card not found' });
      return openFolder(res, card.project);
    }
    if (method === 'POST' && action === 'move') {
      const body = await readBody(req);
      const card = store.moveCard(id, body.column, body.auto);
      if (!card) return sendJson(res, 404, { error: 'card not found or bad column' });
      return sendJson(res, 200, { card });
    }
    // A session marking its own card ended (`status.js end`, issue #33). The
    // write gate at the top already applies; this adds the user's setting on
    // top, which is off by default. Refused with 409 and `disabled: true`
    // rather than 403 so the CLI can tell "the setting is off" (say so, and
    // stop) from "forbidden" (something is wrong). It never moves the card:
    // ended is not Done.
    if (method === 'POST' && action === 'self-end') {
      if (!settings.getSettings().selfEnd.enabled) {
        return sendJson(res, 409, { error: 'self-end is turned off in the dashboard settings', disabled: true });
      }
      if (!store.getCard(id)) return sendJson(res, 404, { error: 'card not found' });
      store.markSessionEnded(id, { by: 'self' });
      return sendJson(res, 200, { card: store.getCard(id) });
    }
    if (method === 'POST' && action === 'external-edit') {
      const body = await readBody(req);
      const card = store.addExternalEdit(id, body.file);
      if (!card) return sendJson(res, 404, { error: 'card not found' });
      return sendJson(res, 200, { card });
    }
    if (method === 'POST' && action === 'done') {
      const card = store.moveCard(id, 'done', false);
      if (!card) return sendJson(res, 404, { error: 'card not found' });
      return sendJson(res, 200, { card });
    }
    if (method === 'POST' && action === 'restore') {
      const card = store.restoreCard(id);
      if (!card) return sendJson(res, 404, { error: 'card not found' });
      return sendJson(res, 200, { card });
    }
    if (method === 'POST' && action === 'archive') {
      const card = store.archiveCard(id);
      if (!card) return sendJson(res, 404, { error: 'card not found' });
      return sendJson(res, 200, { card });
    }
    if (method === 'DELETE' && !action) {
      const ok = store.deleteCard(id);
      return sendJson(res, ok ? 200 : 404, { ok });
    }
  }

  if (method === 'POST' && pathname === '/api/archive-done') {
    const count = store.archiveAllDone();
    return sendJson(res, 200, { archived: count });
  }

  return sendJson(res, 404, { error: 'no such endpoint' });
}

// Serve the markdown of the plan file(s) Claude Code wrote for a session
// (~/.claude/plans/<slug>*.md), so the UI can show a card's plan in a modal.
const PLANS_DIR = path.join(os.homedir(), '.claude', 'plans');
const MAX_PLAN_BYTES = 5 * 1024 * 1024; // plans are markdown; 5MB is far above real ones

function servePlan(res, id, query) {
  const card = store.getCardAnywhere(id);
  if (!card) return sendJson(res, 404, { error: 'card not found' });
  if (!card.slug) return sendJson(res, 404, { error: 'no plan recorded for this session' });
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(card.slug)) {
    return sendJson(res, 400, { error: 'invalid slug' });
  }
  fs.readdir(PLANS_DIR, (err, entries) => {
    if (err) return sendJson(res, 404, { error: 'no plan file found', slug: card.slug });
    const files = entries
      .filter((f) => f.startsWith(card.slug) && f.endsWith('.md'))
      .sort();
    if (!files.length) return sendJson(res, 404, { error: 'no plan file found', slug: card.slug });

    let name = null;
    if (query.file) {
      // Must be one of the directory entries we just matched — entries contain
      // no path separators, so this alone rules out traversal.
      if (!files.includes(query.file)) return sendJson(res, 400, { error: 'bad file' });
      name = query.file;
    } else {
      name = files.includes(card.slug + '.md') ? card.slug + '.md' : files[0];
    }
    const target = path.resolve(PLANS_DIR, name);
    if (!target.startsWith(PLANS_DIR + path.sep)) {
      return sendJson(res, 400, { error: 'bad file' }); // belt and braces
    }
    // lstat (not stat) so a symlink is seen as itself: isFile() is false for a
    // symlink, directory, device or pipe, so this one check rejects a symlink
    // escaping the plans dir as well as any non-regular file. Then bound the
    // size — the markdown is read whole and JSON-stringified into one response
    // on the single-threaded server, so a huge file would spike memory.
    fs.lstat(target, (statErr, stats) => {
      if (statErr) return sendJson(res, 404, { error: 'plan file unreadable' });
      if (!stats.isFile()) return sendJson(res, 400, { error: 'not a plan file' });
      if (stats.size > MAX_PLAN_BYTES) {
        return sendJson(res, 413, { error: 'plan file too large', bytes: stats.size });
      }
      fs.readFile(target, 'utf8', (readErr, markdown) => {
        if (readErr) return sendJson(res, 404, { error: 'plan file unreadable' });
        sendJson(res, 200, { ok: true, file: name, files: files, markdown: markdown });
      });
    });
  });
}

// ---------- SSE (live board updates) ----------

const sseClients = new Set();

function handleEvents(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
  });
  res.write('retry: 3000\n\n');
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
}

function sseBroadcast(payload) {
  for (const res of sseClients) {
    try { res.write(payload); } catch (_) { sseClients.delete(res); }
  }
}

// ---------- security headers ----------

// Sent on every response, static and API alike, and built per response from
// the current settings, so a change to the frame setting applies to the next
// request without a restart.
//
// The write gate (lib/origin.js) decides which requests may change the board;
// frame-ancestors decides which pages may show the dashboard in a frame. The
// two are separate questions, and the gate cannot answer the second. By
// default no page may ('none', plus X-Frame-Options:
// DENY for a browser that predates frame-ancestors). With the frame setting on
// (settings.framing), the dashboard itself and the allowlist may, and
// X-Frame-Options is left out: it has no allowlist form, and a DENY there
// would override the policy in a browser that reads both. Each allowlist entry
// is checked again here (frameSourceError) even though the settings store
// already cleaned it on load and refused it on save: the value goes into a
// header, and a CR or LF in one makes setHeader() throw on every request.
//
// The rest of the policy is a second layer behind how app.js already builds
// the page (el() and textContent, no markup from data): script-src 'self'
// means that even markup that did get in could not run script, load one from
// elsewhere, or send data out (connect-src). 'unsafe-inline' in style-src is
// for style ATTRIBUTES only, which el() uses for column colors and meter
// widths, and data: in img-src is the favicon. So: no inline <script>, no
// onclick="…" attribute, and no resource from another origin, unless the
// policy is widened on purpose.
//
// nosniff keeps a JSON answer from being read as any other type, and
// Cross-Origin-Resource-Policy: same-origin tells the browser not to hand any
// of these responses to a document on another origin as a subresource.
const BASE_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

// The headers for one response. `framing` is settings.framing; anything
// other than { allow: true, ... } blocks every frame.
function securityHeaders(framing) {
  const allow = !!framing && framing.allow === true;
  const sources = allow && Array.isArray(framing.sources)
    ? framing.sources.filter((s) => settingsLib.frameSourceError(s) === null)
    : [];
  const headers = {
    'Content-Security-Policy': BASE_POLICY + '; frame-ancestors ' +
      (allow ? ["'self'"].concat(sources).join(' ') : "'none'"),
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer',
  };
  if (!allow) headers['X-Frame-Options'] = 'DENY';
  return headers;
}

// The path and the query of a request target, for example
// "/api/board?light=1". A client may also send a whole address there
// ("http://127.0.0.1:4787/api/board"), as it does to a proxy.
//
// This replaced url.parse(), which Node deprecated (DEP0169, issue #88), and
// it reads a target the way that did. URL reads the query, and it throws for
// an address it cannot read, which listener() answers with a 400. But its
// `pathname` is NOT used, for a reason that is easy to undo by accident: URL
// resolves "." and ".." in a path, and "%2e%2e" too. "/../server.js" would
// arrive here as "/server.js", so serveStatic() could no longer tell a path
// that leaves public/ (403) from a file that is not there (404), and
// "/x/../api/board" would be an API request. So the path is cut from the
// target as it was sent. A backslash counts as a slash, as it did before.
//
// The base goes in front of a path as text. As the second argument of URL it
// would let "//name/x" name a host, and the path would be "/x".
//
// querystring.parse() and not `searchParams`: it gives an array for a key that
// is there two times and '' for a key with no value, which is what the routes,
// and the `query` an extension's handler gets, have always been given.
const TARGET_BASE = 'http://localhost';
function readTarget(target) {
  const address = new URL(target.startsWith('/') ? TARGET_BASE + target : target, TARGET_BASE);
  const pathname = target
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/\\?#]*/i, '')
    .split(/[?#]/, 1)[0]
    .replace(/\\/g, '/');
  // Empty for an address with no path at all ("http://127.0.0.1:4787").
  return { pathname: pathname || '/', query: querystring.parse(address.search.slice(1)) };
}

function route(req, res) {
  const headers = securityHeaders(settings.getSettings().framing);
  for (const name of Object.keys(headers)) res.setHeader(name, headers[name]);
  const { pathname, query } = readTarget(req.url);
  if (req.method === 'GET' && pathname === '/api/events') {
    // The stream is a read like any other, so it gets the read's check (a
    // loopback Host). It used to return before handleApi(), where that check
    // lives, so it was the one API read without it. It only ever says
    // "changed", but that is still a live record of when sessions are active.
    if (!origin.allowsRequest('GET', req, boundPort)) return sendJson(res, 403, { error: 'forbidden' });
    return handleEvents(req, res); // long-lived stream; never goes via sendJson
  }
  if (pathname.startsWith('/api/')) {
    handleApi(req, res, pathname, query).catch((err) => {
      if (!res.headersSent) sendJson(res, 500, { error: err.message });
      else { try { res.end(); } catch (_) { /* ignore */ } }
    });
    return;
  }
  if (pathname.startsWith('/ext/')) return serveExtensionFile(req, res, pathname);
  serveStatic(req, res, pathname);
}

// The try/catch is the point. handleApi() is async, so a throw inside it is a
// rejected promise and a 500. Everything else in route() runs synchronously
// inside the listener, and some calls there report bad input by throwing
// rather than by returning an error. The catch turns any such throw into a
// 400 for that one request. Keep any new synchronous work in route(), inside
// this.
//
// The 400 carries the strict headers (securityHeaders(null)), since the throw
// may have come before route() set any.
function listener(req, res) {
  try {
    route(req, res);
  } catch (err) {
    // The same 400 answers a bug in a route, so log it: otherwise a server
    // fault reads as a client mistake and leaves nothing in server.log.
    console.error('[server] request failed: ' + ((err && err.message) || err));
    try {
      if (!res.headersSent) {
        res.writeHead(400, Object.assign(securityHeaders(null), {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        }));
        res.end('Bad request');
      } else {
        // Headers already went out (an event stream, say): a text body would
        // land inside that response, so close it as it is.
        res.end();
      }
    } catch (__) { /* the socket is gone; nothing left to answer */ }
  }
}

// ---------- the server ----------

let server = null;
// Intervals createServer() and the background work started, so close() can
// clear them and a test process is left with none running.
let timers = [];
// Bumped by close(). Work that outlives a request (a repo lookup, the startup
// backfill and drain) records the value when it starts and writes nothing if
// it has changed: otherwise a lookup that resolved after close() would read
// the module's `store`, which a later createServer() has rebound, and write
// one instance's link into another instance's board.
let generation = 0;

// Build the server and bind the collaborators the routes read. Options, each
// defaulting to the real module or a new instance of it:
//
//   store        a Store (lib/store.js)
//   issueStore   an IssueStore (lib/issues.js)
//   settings     { getSettings, updateSettings, saveError } (lib/settings.js;
//                saveError may be left out; a test passes settingsLib.createSettingsStore(null), which never
//                touches the disk)
//   usage        { maybeRefresh, getSnapshot, fetchUsage, MIN_INTERVAL_MS }
//   machine      a Machine (lib/machine.js); the real one reads Hibearnate's
//                status file, so a test on Windows passes new Machine({})
//   repo         { webUrl, webUrlAsync }
//   skipPrompts  { hasPendingSkip }
//   background   false turns off the busy lease, the pending-end drain, the
//                repo-link backfill, the watched-column prune and the usage
//                poll. Default true.
//   extensions   false: no extension folder at all. An object sets the host's
//                { dir, dataDir, env, log } (lib/extensions.js); a route test
//                points dir at a fixture folder and dataDir at a temp folder.
//                Default: the real extensions/ folder and data/. Whatever the
//                folder holds, only the extensions the settings store turns
//                on are ever loaded, so a test with an in-memory settings
//                store runs none unless it turns one on.
//
// Returns { server, store, issueStore, listen(port, host, cb), close(cb) }.
// One server per process: the routes read module bindings, so a second call
// before close() throws rather than rebind them under the first.
function createServer(opts) {
  const o = opts || {};
  if (server) throw new Error('createServer(): this process already has a server; close() it first');
  store = o.store || new Store();
  issueStore = o.issueStore || new issues.IssueStore();
  settings = o.settings || settingsLib;
  // Required here, not at the top of the file: lib/usage.js reads
  // data/usage.json as it loads, and a test that passes a stand-in must not.
  usage = o.usage || require('./lib/usage');
  machine = o.machine || new machineLib.Machine({ file: machineLib.statusFile(process.env, process.platform) });
  repo = o.repo || require('./lib/repo');
  skipPrompts = o.skipPrompts || require('./lib/skip-prompts');
  runBackground = o.background !== false;
  // The extension host. Built here, but it loads nothing yet: sync() runs on
  // 'listening' (below), so an instance that loses the port race and exits on
  // EADDRINUSE never runs an extension's code against its stale snapshot.
  const ext = o.extensions && typeof o.extensions === 'object' ? o.extensions : {};
  extensions = extensionsLib.createHost({
    dir: o.extensions === false ? null : (ext.dir || config.extensionsDir()),
    dataDir: ext.dataDir || config.DATA_DIR,
    // Through the binding, not a copy of it, so the host reads whichever
    // settings store this server was built with.
    settings: { getSettings: () => settings.getSettings() },
    core: extensionCore(),
    env: ext.env || process.env,
    // eslint-disable-next-line no-console
    log: ext.log || ((text) => console.error(text)),
    readBody: readBody,
  });

  const changed = () => sseBroadcast('event: changed\ndata: {}\n\n');
  store.on('change', changed);
  // The same event for the Issues tab: refresh() refetches the board (for the
  // tab count) and, on that tab, the list. One event type keeps the leader
  // election in public/app.js untouched.
  issueStore.on('change', changed);
  timers.push(setInterval(() => sseBroadcast(':hb\n\n'), 25000).unref());

  const srv = http.createServer(listener);
  server = srv;
  srv.on('listening', () => {
    const addr = srv.address();
    boundPort = addr && typeof addr === 'object' ? addr.port : null;
    // Load the extensions the settings turn on. A failure in one is caught
    // inside the host (it is turned off and logged); the try is for a fault
    // in the host itself, which must not keep the board from starting.
    try { extensions.sync(); } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[server] extensions did not load: ' + ((err && err.message) || err));
    }
  });

  // `cb` runs before the background work starts, which is the order the
  // listen callback has always had: the pid file and the log line first.
  function listen(port, host, cb) {
    srv.listen(port, host, () => {
      if (cb) cb();
      if (runBackground) startBackground();
    });
    return srv;
  }

  function close(cb) {
    for (const t of timers) clearInterval(t);
    timers = [];
    if (usagePollTimer) { clearInterval(usagePollTimer); usagePollTimer = null; }
    try { if (busyLease && busyLease.held) busyLease.release(); } catch (_) { /* ignore */ }
    busyLease = null;
    for (const res of sseClients) { try { res.end(); } catch (_) { /* ignore */ } }
    sseClients.clear();
    store.removeListener('change', changed);
    issueStore.removeListener('change', changed);
    try { extensions.close(); } catch (_) { /* ignore */ }
    srv.close(cb);
    // An idle keep-alive socket would otherwise hold close() open until it
    // times out.
    srv.closeAllConnections();
    server = null;
    boundPort = null;
    runBackground = false;
    generation++;
  }

  return { server: srv, store: store, issueStore: issueStore, listen: listen, close: close };
}

// The work a real server starts once it is listening. Backfill GitHub/remote
// links for cards created before that feature existed: async and sequential,
// AFTER listen, because the sync version could stall startup ~2.5s per
// project.
function startBackground() {
  const gen = generation;
  // First, and before any request is read: one card for each session id (issue
  // #74). Here and not in the Store's constructor, because an instance that
  // loses the port race builds a Store too and must not touch the files.
  try { store.mergeDoubledCards(); } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[server] doubled cards were not merged: ' + ((err && err.message) || err));
  }
  setImmediate(() => { if (gen === generation) backfillRepoUrls(); });
  setImmediate(() => { if (gen === generation) drainPendingEnds(); });
  applyUsagePollTimer();
  pruneWatchedColumns();
  startBusyLease();
  timers.push(setInterval(drainPendingEnds, 60 * 1000).unref());
  timers.push(setInterval(watchMachine, machineLib.TICK_MS).unref());
}

// Look at Hibearnate's status file (lib/machine.js), and tell the open pages
// when the mode or a warning changed. The same event as a board change: the
// page asks for the machine on every refresh, and this is rare.
function watchMachine() {
  try {
    if (machine && machine.tick()) sseBroadcast('event: changed\ndata: {}\n\n');
  } catch (_) { /* best effort: a status file must never take the server down */ }
}

// Tell Hibearnate whether any session is busy (issue #36 — see
// lib/hibearnate.js). Built only once listen() succeeds, and named after the
// port this instance actually bound. An instance that loses the port race
// exits on EADDRINUSE with a stale snapshot of the board and never has a lease
// at all; one on another port (a scratch copy under PORT=4799) has a lease of
// its own and cannot touch this one. The first sync is a renewal so that a
// lease a crashed run on this port left behind is corrected at once.
//
// The watched columns are filtered against the board on every sync (see
// hibearnate.watchedColumns), so the stored setting alone can never make the
// lease hold for a column that no longer exists or for Done.
let busyLease = null;
function syncBusyLease(renew) {
  if (!busyLease) return; // off (not Windows, opted out) or not listening yet
  try {
    const rules = hibearnate.busyRules(settings.getSettings().hibearnate, store.listColumns());
    busyLease.sync(hibearnate.anyBusy(store.listCards(null), Date.now(), rules), renew);
  } catch (_) { /* best effort: a lease must never take the server down */ }
}

// [{ key, freshMinutes }] for each column whose cards keep the laptop awake,
// in board order, or [] when no lease can reach Hibearnate (see
// Lease.available()). The board's header mark reads this.
function keepAwakeColumns() {
  try {
    if (!busyLease || !busyLease.available()) return [];
    const rules = hibearnate.busyRules(settings.getSettings().hibearnate, store.listColumns());
    return Array.from(rules, ([key, ms]) => ({ key: key, freshMinutes: Math.round(ms / 60000) }));
  } catch (_) {
    return [];
  }
}

// The entries of a { columnKey: value } map whose key is a current column
// other than Done.
function onlyColumns(map, columns) {
  const out = {};
  for (const key of hibearnate.watchedColumns(Object.keys(map), columns)) out[key] = map[key];
  return out;
}

// Drop watched-column keys and windows that name no current column (issue
// #42). The use-time filter above already ignores them; this removes them
// from data/settings.json too, so a column deleted today does not come back
// as watched, or with its old window, when a column with the same label (and
// so the same slugified key) is added next week. Run after a column delete
// and once at boot, which catches a board that changed while this server was
// down.
function pruneWatchedColumns() {
  try {
    const hb = settings.getSettings().hibearnate;
    const columns = store.listColumns();
    const kept = hibearnate.watchedColumns(hb.columns, columns);
    const fresh = onlyColumns(hb.freshMinutes, columns);
    if (kept.length !== hb.columns.length || Object.keys(fresh).length !== Object.keys(hb.freshMinutes).length) {
      settings.updateSettings({ hibearnate: { columns: kept, freshMinutes: fresh } });
    }
  } catch (_) { /* best effort: the use-time filter still holds */ }
}
function startBusyLease() {
  const dir = hibearnate.leaseDir(process.env, process.platform);
  const addr = server.address();
  const name = hibearnate.leaseName(addr && addr.port);
  if (!dir || !name) return;
  busyLease = new hibearnate.Lease({ dir: dir, name: name });
  syncBusyLease(true);
  // syncBusyLease() no-ops once close() has cleared busyLease, so this
  // listener needs no removal of its own.
  store.on('change', () => syncBusyLease(false));
  // The timer is also what notices a card going stale (FRESH_MS) with no
  // board write to announce it.
  timers.push(setInterval(() => syncBusyLease(true), hibearnate.RENEW_MS).unref());
}

// Apply the SessionEnd markers hooks left while this server was down (issue
// #32 — see lib/pending-ends.js). At boot, because a down server is exactly
// when they are written; and on an interval as well, because a hook can find
// the port closed in the second before a starting server binds it, and that
// marker would otherwise wait for the next restart. A readdir of a directory
// that is almost always empty is cheap enough to run every minute. Both are
// started by startBackground(), so only after listen() succeeds: an instance
// that loses the port race never drains (its board is a stale snapshot, and
// flushSync() would write it).
//
// flushSync() is the persist step: markSessionEnded() only schedules the
// debounced save, and drain() deletes a marker only once the board holding
// its end is on disk. flushSync() throws when a write fails, which keeps the
// markers for the next drain. It runs only when a drain found a marker, so an
// empty directory never costs a board write.
function drainPendingEnds() {
  try {
    pendingEnds.drain(
      (session, at) => !!store.markSessionEnded(session, { at: at }),
      undefined,
      () => store.flushSync());
  } catch (_) { /* best effort */ }
}

async function backfillRepoUrls() {
  const gen = generation;
  const s = store;
  for (const card of s.listCards(null)) {
    if (gen !== generation) return; // closed while the backfill ran
    if (!card.project || card.repoUrl) continue;
    try {
      const link = await repo.webUrlAsync(card.project);
      if (link && gen === generation) s.setRepoUrl(card.id, link);
    } catch (_) { /* best effort */ }
  }
}

// Fire-and-forget: read a card's git remote and fill its link, or update it if
// the remote changed. Runs for a new card (its first link) and a resumed one
// alike. Never awaited by the request, so a slow or missing git
// costs the hook nothing; repo.webUrlAsync's short-lived cache and shared
// in-flight read keep a burst of prompts to one spawn.
function refreshCardRepo(id, project) {
  const gen = generation;
  const s = store;
  repo.webUrlAsync(project)
    .then((link) => { if (link && gen === generation) s.refreshRepoUrl(id, link); })
    .catch(() => { /* best effort */ });
}

// Optional background polling of the usage endpoint — an opt-in setting,
// off by default (the hook-triggered refresh covers active use). A server
// built with background: false never starts the timer, even when a settings
// POST turns the poll on.
let usagePollTimer = null;
function applyUsagePollTimer() {
  if (usagePollTimer) { clearInterval(usagePollTimer); usagePollTimer = null; }
  if (!runBackground) return;
  const poll = settings.getSettings().usagePoll;
  if (!poll.enabled) return;
  const interval = Math.max(poll.intervalMs, usage.MIN_INTERVAL_MS);
  usagePollTimer = setInterval(usage.maybeRefresh, interval);
  usagePollTimer.unref();
}

function shutdown() {
  try { store.flushSync(); } catch (_) { /* ignore */ }
  try { issueStore.flushSync(); } catch (_) { /* ignore */ }
  for (const res of sseClients) { try { res.end(); } catch (_) { /* ignore */ } }
  try { server.close(); } catch (_) { /* ignore */ }
  process.exit(0);
}

// Write what is not on disk yet, for a process that is in trouble. The board
// only when a save is pending; issueStore.flushSync() makes that check itself.
// A write that fails is dropped here and not lost: flushSync() has scheduled
// an ordinary save, which tries again and logs its own failure.
//
// Through outside(), because a fault handler runs in the async context of the
// fault. The ordinary save would be set on a timer in the context of the
// extension that failed, and an error of the dashboard in that timer would
// then name the extension and keep the server on (issue #81).
function savePending() {
  const save = () => {
    try { if (store.hasPendingSave()) store.flushSync(); } catch (_) { /* ignore */ }
    try { issueStore.flushSync(); } catch (_) { /* ignore */ }
  };
  if (extensions) extensions.outside(save); else save();
}

// A promise was rejected and nothing handles it (issue #77). Node's default is
// to raise it as an uncaught exception, and the handler below ends the process
// for those: one background request of one extension, failing after its route
// had answered, took the board down for every session.
//
// The server goes on, for its own promises as much as an extension's (the
// user's decision on the issue). Unlike a throw out of a timer or an event
// handler, a rejection leaves no half-run synchronous code behind, and the
// extension host cannot trace every rejection to the extension that caused it,
// so "exit unless it was an extension" would still let one stop the server.
// A throw is held to that rule all the same: see onUncaughtException().
// The board is written out all the same, in case this is the first sign of
// something worse.
//
// One line in the log, with the first stack frame for a fault of our own. The
// same line is not written twice within a minute: something that fails on a
// timer would fill the log, which is only rotated when the server starts.
const REJECTION_REPEAT_MS = 60 * 1000;
let lastRejection = { text: '', at: 0 };
function onUnhandledRejection(reason) {
  // Nothing in here may throw: a throw from this handler is an uncaught
  // exception, which is the exit it is here to prevent.
  try {
    if (!extensions || !extensions.claimRejection(reason)) {
      let frame = '';
      try { frame = (String(reason.stack).match(/^\s*(at .+)$/m) || [])[1] || ''; } catch (_) { /* no stack */ }
      let text = extensionsLib.reasonText(reason) + (frame ? ' (' + frame + ')' : '');
      if (extensions) text = extensions.redactAll(text);
      text = text.replace(/\s+/g, ' ').trim().slice(0, 1000);
      const now = Date.now();
      if (text !== lastRejection.text || now - lastRejection.at >= REJECTION_REPEAT_MS) {
        lastRejection = { text: text, at: now };
        // eslint-disable-next-line no-console
        console.error('[server] unhandled rejection: ' + text);
      }
    }
  } catch (_) { /* go on: the board matters more than the line */ }
  savePending();
}

// A throw that nothing caught. The listener's try/catch keeps a request from
// getting here; this is for a throw from a timer or an event handler.
//
// One that came out of an extension's callback turns that extension off, and
// the server goes on (issue #81). It used to end the process like any other,
// so an extension that failed in a timer at each start stopped the server
// again and again. What such a throw leaves half done is the extension's own
// state, and the extension is unloaded.
//
// Every other one still ends the process, with the board saved: a throw in the
// dashboard's own code, because nothing can say what state it left, and one
// that cannot be traced to an extension, because it can be either (the user's
// decision on the issue). claimException() makes that choice, and answers no
// in every case of doubt. A failure inside it is a case of doubt too.
//
// The stack goes through the same redaction as a rejection's reason: it can
// hold an extension's key. If that itself fails, the text is left out rather
// than written as it is.
function onUncaughtException(err) {
  let claimed = false;
  try { claimed = !!extensions && extensions.claimException(err); } catch (_) { claimed = false; }
  if (claimed) { savePending(); return; }
  let text = '(the error could not be read)';
  try {
    const stack = String((err && err.stack) || err);
    text = extensions ? extensions.redactAll(stack) : stack;
  } catch (_) { /* the board matters more than the line */ }
  // eslint-disable-next-line no-console
  console.error('[server] uncaught: ' + text);
  savePending();
  process.exit(1);
}

// The two handlers for faults nothing else caught. Apart from main() so that a
// test can install them in a child process with stand-in stores
// (test/unhandled-rejections.test.js); createServer() never does.
function installFaultHandlers() {
  process.on('unhandledRejection', onUnhandledRejection);
  process.on('uncaughtException', onUncaughtException);
}

// `node server.js`: the real stores, the configured port, and the process
// handlers. Everything a test must not get lives here and not in
// createServer(): the pid file, the exit on EADDRINUSE, and the signal, exit
// and fault handlers, which would otherwise end or flush a test runner's
// process.
function main() {
  const app = createServer();
  const PORT = config.resolvePort();

  app.server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      // Another instance already owns the port — that's fine, exit quietly.
      // eslint-disable-next-line no-console
      console.error('[server] port ' + PORT + ' in use; assuming another instance is running.');
      process.exit(0);
    }
    // eslint-disable-next-line no-console
    console.error('[server] error: ' + err.message);
    process.exit(1);
  });

  app.listen(PORT, config.HOST, () => {
    try { fs.writeFileSync(config.pidFile, String(process.pid)); } catch (_) { /* ignore */ }
    // eslint-disable-next-line no-console
    console.log('[server] Claude status dashboard on ' + config.baseUrl() + ' (pid ' + process.pid + ')');
  });

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // Last-resort flushes: 'exit' (must stay synchronous) covers plain
  // process.exit paths, and an uncaught throw shouldn't lose the debounce
  // window. Only flush when a save is actually pending — an instance exiting on
  // EADDRINUSE loaded a snapshot another process has since moved past, and an
  // unconditional flush would clobber the owner's newer file.
  process.on('exit', () => {
    try { if (store.hasPendingSave()) store.flushSync(); } catch (_) { /* ignore */ }
    // flushSync() writes only when a save is pending, so an EADDRINUSE loser
    // never overwrites the owner's issues file either.
    try { issueStore.flushSync(); } catch (_) { /* ignore */ }
    // shutdown() and the uncaught handler both end in process.exit(), so this
    // one release covers them. An EADDRINUSE instance has no lease to release,
    // and a lease that was never written is left alone. A kill that skips
    // 'exit' needs nothing, because the lease runs out alone.
    try { if (busyLease && busyLease.held) busyLease.release(); } catch (_) { /* ignore */ }
  });
  installFaultHandlers();
}

if (require.main === module) main();

module.exports = { createServer, securityHeaders, readTarget, installFaultHandlers };
