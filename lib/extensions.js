'use strict';

// Extensions (issue #68): optional features that live in their own folder,
// extensions/<name>/, and that the core loads only when the user turns them
// on. A feature that some users want and others do not (GitHub state reads,
// the dashboard assistant) stays out of server.js, lib/ and public/app.js,
// and a user who has not turned it on loads none of its code, on the server
// or in the page.
//
// One folder per extension:
//
//   extensions/<name>/extension.json   optional: title, description, version,
//                                      and the environment values it reads
//   extensions/<name>/server.js        optional: module.exports = { activate }
//   extensions/<name>/client.js        optional: served to the page
//   extensions/<name>/client.css       optional: served to the page
//
// What this file is, and what it is not:
//
//   * It is the ONE door between an extension and the dashboard. An extension
//     never gets the Store, the IssueStore, a path into data/, or the request
//     and response objects. It gets the `api` built in buildApi() below, and
//     every read and write that api offers goes through `core`, a plain
//     object of functions that server.js builds. So the rules that matter are
//     enforced here, in one place: security items are left out unless the
//     user allowed them for that extension, writes need the user's grant, and
//     no write can put a card in Done.
//   * It is NOT a sandbox. An extension's server.js is local Node code and
//     runs with the server's rights, as the issue says. The api narrows what
//     a well-behaved extension reaches for; it does not stop one that sets
//     out to read a file. That is why nothing here ever loads an extension
//     the user has not turned on in Settings: a folder that merely exists is
//     listed, never run.
//
// Lifecycle. sync() compares the folder and the settings with what is loaded:
// a newly enabled extension is required and activated, a disabled one is
// disposed and dropped from require.cache (so turning it on again runs the
// file as it is now, not the copy Node remembered). An extension that throws
// while it loads, or whose route throws or rejects, is turned off for the
// life of the process and the reason is kept for the Settings dialog; the
// board never goes down with it. Turning it off and on in Settings tries
// again.

const fs = require('fs');
const path = require('path');

const { readJsonSafe } = require('./store');

// A folder name is the extension's id. It is used as a URL segment
// (/api/ext/<name>/, /ext/<name>/client.js), as part of a file name in data/
// and as a key in the settings, so the shape is narrow: lower-case letters,
// digits and hyphens, starting with a letter. No dot (the data file names use
// one as the separator), no slash, nothing a path could be built from.
const NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;
const MAX_EXTENSIONS = 50;

// The name of an environment value an extension may read. Upper-case only, so
// a manifest cannot name `path` or `npm_config_...` by accident, and long
// enough for real names.
const SECRET_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const MAX_SECRETS = 10;

// The key of one of an extension's data files: data/ext-<name>.<key>.json.
const DATA_KEY_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

// The only two files of an extension the page can ask for. Everything else in
// the folder (server.js, the manifest, anything the extension keeps there) is
// never served, whatever the URL says.
const CLIENT_FILES = { 'client.js': 'text/javascript; charset=utf-8', 'client.css': 'text/css; charset=utf-8' };

const METHODS = ['GET', 'POST', 'PUT', 'DELETE'];

function isName(value) {
  return typeof value === 'string' && NAME_RE.test(value) && !(value in Object.prototype);
}

// A list of distinct extension names, or null when the value is not an array.
// The settings store uses it on load and server.js on save (lib/settings.js
// CLEANERS), the same split cleanColumnKeys() has.
function cleanNames(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const name of value) {
    if (isName(name) && !out.includes(name)) out.push(name);
    if (out.length >= MAX_EXTENSIONS) break;
  }
  return out;
}

function oneLine(value, max) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

// Read one extension folder into a descriptor. Never throws: a manifest that
// does not parse makes the extension unusable (`error` says why) but must not
// cost the list, and so not the Settings dialog, its other rows.
//
// The manifest is read with JSON.parse directly, not readJsonSafe(): that
// helper renames a corrupt file aside, which is right for the dashboard's own
// data and wrong for a file in somebody else's source folder.
function readDescriptor(dir, name) {
  const folder = path.join(dir, name);
  const d = {
    name: name, title: name, description: '', version: '', secrets: [],
    hasServer: false, hasClient: false, hasStyles: false, error: null,
  };
  const isFile = (f) => { try { return fs.statSync(path.join(folder, f)).isFile(); } catch (_) { return false; } };
  d.hasServer = isFile('server.js');
  d.hasClient = isFile('client.js');
  d.hasStyles = isFile('client.css');
  if (isFile('extension.json')) {
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(path.join(folder, 'extension.json'), 'utf8')); } catch (_) { raw = undefined; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      d.error = 'extension.json is not a JSON object.';
      return d;
    }
    d.title = oneLine(raw.title, 60) || name;
    d.description = oneLine(raw.description, 300);
    d.version = oneLine(raw.version, 30);
    if (raw.secrets !== undefined) {
      if (!Array.isArray(raw.secrets) || raw.secrets.length > MAX_SECRETS ||
          !raw.secrets.every((s) => typeof s === 'string' && SECRET_RE.test(s))) {
        d.error = 'extension.json: "secrets" must be a list of at most ' + MAX_SECRETS + ' environment names in upper case.';
        return d;
      }
      d.secrets = Array.from(new Set(raw.secrets));
    }
  }
  if (!d.hasServer && !d.hasClient) d.error = 'The folder has no server.js and no client.js.';
  return d;
}

// Deep copy through JSON: what an extension gets is never the live object the
// stores hold, so an extension that changes a card it read changes nothing.
// The stores hold only JSON values, so nothing is lost.
function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// One host per server. Options:
//
//   dir       the extensions folder (it need not exist)
//   dataDir   where an extension's data files go (data/)
//   settings  { getSettings } - the server's settings store
//   core      the functions an extension's reads and writes go through; see
//             extensionCore() in server.js for the list
//   env       the environment `secret()` reads (process.env)
//   log       (text) => void, for one line in the server log
//   readBody  (req) => Promise<object>, the server's own body reader, so an
//             extension route gets the same 1 MB cap and "always an object"
//             rule as every other route
function createHost(opts) {
  const dir = opts.dir;
  const dataDir = opts.dataDir;
  const settings = opts.settings;
  const core = opts.core;
  const env = opts.env || {};
  const log = opts.log || (() => {});
  const readBody = opts.readBody;

  // name -> { descriptor, routes, dispose, files }. Present only while the
  // extension is running (or, for a client-only one, turned on).
  const loaded = new Map();
  // name -> reason. An extension that failed stays here until the user turns
  // it off (sync() then forgets it), so one bad route cannot be retried into
  // a loop by the next request.
  const failed = new Map();
  // name -> the secret names of every extension this host has loaded. Kept
  // after the extension is unloaded, and never cleared while the host lives:
  // unloading drops an extension's routes, but its code still holds its api
  // and a request already in flight can still log or throw, and that text
  // must have the secret taken out exactly as before. Reading the names from
  // `loaded` (as this once did) left such a late line unredacted.
  const secretNames = new Map();

  function config() {
    const ext = (settings.getSettings() || {}).extensions || {};
    return {
      enabled: Array.isArray(ext.enabled) ? ext.enabled : [],
      readSecurity: Array.isArray(ext.readSecurity) ? ext.readSecurity : [],
      write: Array.isArray(ext.write) ? ext.write : [],
    };
  }

  // Every folder under `dir` whose name is a usable extension name. A missing
  // folder is the normal case (acceptance: with no extensions/ folder the
  // dashboard works as it does now) and reads as an empty list.
  function discover() {
    if (!dir) return [];
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return []; }
    const out = [];
    for (const e of entries) {
      if (!isName(e.name)) continue;
      // statSync, not the dirent: a junction or a symlink to a folder is a
      // normal way to keep an extension's repository somewhere else.
      let isDir = false;
      try { isDir = fs.statSync(path.join(dir, e.name)).isDirectory(); } catch (_) { isDir = false; }
      if (!isDir) continue;
      out.push(readDescriptor(dir, e.name));
      if (out.length >= MAX_EXTENSIONS) break;
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  // The text of a log line or an error with every declared secret's value
  // taken out. An extension should never put its key in an error, but the
  // reason an extension failed is shown in Settings and written to
  // server.log, and "should never" is not a guarantee.
  function redact(name, text) {
    let out = String(text == null ? '' : text);
    for (const key of secretNames.get(name) || []) {
      const value = env[key];
      if (typeof value === 'string' && value.length >= 6) out = out.split(value).join('[secret]');
    }
    return out;
  }

  function fail(name, err) {
    const reason = redact(name, (err && err.message) || err || 'unknown error').slice(0, 500);
    log('[ext:' + name + '] turned off after an error: ' + reason);
    unload(name);
    failed.set(name, reason);
  }

  // ----- the api one extension gets -----

  function dataFile(name, key) {
    if (key !== undefined && key !== '' && !(typeof key === 'string' && DATA_KEY_RE.test(key))) {
      throw new Error('data key must be 1 to 64 lower-case letters, digits and hyphens');
    }
    const file = path.join(dataDir, 'ext-' + name + (key ? '.' + key : '') + '.json');
    return {
      // A corrupt file is backed up, not lost, like every other data file
      // (readJsonSafe renames it to a .corrupt-<time> sibling).
      read(fallback) { return readJsonSafe(file, fallback === undefined ? null : fallback); },
      write(value) { writeJson(file, value); },
      remove() { try { fs.unlinkSync(file); return true; } catch (_) { return false; } },
      exists() { try { return fs.statSync(file).isFile(); } catch (_) { return false; } },
    };
  }

  // The keys of this extension's data files that exist now, so an extension
  // that keeps one file per thing (a conversation, say) can list them.
  function dataKeys(name) {
    const prefix = 'ext-' + name + '.';
    let entries = [];
    try { entries = fs.readdirSync(dataDir); } catch (_) { return []; }
    return entries
      .filter((f) => f.startsWith(prefix) && f.endsWith('.json'))
      .map((f) => f.slice(prefix.length, -'.json'.length))
      .filter((k) => DATA_KEY_RE.test(k))
      .sort();
  }

  function buildApi(descriptor, routes) {
    const name = descriptor.name;
    const mayReadSecurity = () => config().readSecurity.includes(name);
    const mayWrite = () => config().write.includes(name);
    // A security item is invisible to an extension without the grant: not in
    // a list, not by id, not through its notes, and not as the target of a
    // write. "No such item" is the answer in every case, so the extension
    // cannot even tell that one exists.
    const visible = (issue) => !!issue && (issue.kind !== 'security' || mayReadSecurity());
    // The same grant covers the CARDS of the sessions linked to a security
    // item. The item is a summary; the details of an unreported vulnerability
    // are usually in the text of the session that found it (its card body,
    // "where it left off", its history). Hiding the item and handing over
    // that card would keep the letter of "security items are left out" and
    // lose the point of it. So without the grant such a card is not there
    // either: not in a list, not by id, not as a project's latest card, not
    // as a write target, and a non-security item that the same session
    // touched shows the session with no card. This fails closed on purpose:
    // a session that found one vulnerability and did ten other things is
    // hidden whole, because nothing here can tell which of its text is which.
    const hiddenSessions = () => (mayReadSecurity() ? null : new Set(core.securitySessions()));
    const withoutHidden = (cards) => {
      const hidden = hiddenSessions();
      return hidden && hidden.size ? cards.filter((c) => !hidden.has(c.id)) : cards;
    };
    const cardHidden = (id) => { const hidden = hiddenSessions(); return !!hidden && hidden.has(id); };
    // Linked-session rows of an item, with the card of a hidden session
    // taken off (the row and its roles stay: that a session touched the item
    // is part of the item).
    const scrubLinks = (rows, hidden) => (Array.isArray(rows) ? rows.map((row) => (
      row && hidden.has(row.session) ? Object.assign({}, row, { card: null, text: undefined }) : row)) : rows);
    const scrubIssue = (issue) => {
      const hidden = hiddenSessions();
      if (!hidden || !hidden.size || !issue) return issue;
      return Object.assign({}, issue, { linkedSessions: scrubLinks(issue.linkedSessions, hidden) });
    };
    const refused = { error: 'This extension is not allowed to change cards or items. Allow it in Settings, under Extensions.', status: 403 };
    const who = { by: 'ext:' + name };

    return {
      name: name,
      dashboardVersion: core.version,

      // Add a route under /api/ext/<name>/. `pattern` is a path such as
      // "/status" or "/items/:id"; a ":word" segment matches one path segment
      // and arrives in ctx.params. The write gate has already run when the
      // handler is called (handleApi() in server.js checks it once, before it
      // dispatches here), so a route cannot be registered outside it.
      route(method, pattern, handler) {
        const m = String(method || '').toUpperCase();
        if (!METHODS.includes(m)) throw new Error('route(): method must be one of ' + METHODS.join(', '));
        if (typeof pattern !== 'string' || !/^\/[A-Za-z0-9._:/-]*$/.test(pattern)) throw new Error('route(): bad path ' + JSON.stringify(pattern));
        if (typeof handler !== 'function') throw new Error('route(): handler must be a function');
        routes.push({ method: m, segments: pattern.split('/').filter(Boolean), handler: handler });
      },

      read: {
        // Cards on the board, newest activity first, with the project's
        // edited name and links applied (what /api/board sends).
        cards() { return clone(withoutHidden(core.cards())); },
        archive() { return clone(withoutHidden(core.archive())); },
        card(id) { return typeof id === 'string' && !cardHidden(id) ? clone(core.card(id)) : null; },
        columns() { return clone(core.columns()); },
        // A project row names its newest card (id and headline). When that
        // card is hidden, the row keeps its counts and loses the name.
        projects() {
          const hidden = hiddenSessions();
          const rows = clone(core.projects());
          if (hidden && hidden.size) rows.forEach((row) => { if (row && row.lastCard && hidden.has(row.lastCard.id)) row.lastCard = null; });
          return rows;
        },
        issues() { return clone(core.issues().filter(visible).map(scrubIssue)); },
        issue(id) {
          const issue = typeof id === 'string' ? core.issue(id) : null;
          return visible(issue) ? clone(scrubIssue(issue)) : null;
        },
        // The linked sessions of one item with their card text (what
        // `status.js issue notes` prints).
        issueNotes(id) {
          const issue = typeof id === 'string' ? core.issue(id) : null;
          if (!visible(issue)) return null;
          const hidden = hiddenSessions();
          const rows = core.issueNotes(id);
          return clone(hidden && hidden.size ? scrubLinks(rows, hidden) : rows);
        },
        // The status, severity and bounty tables the Issues tab uses.
        issueMeta() { return clone(core.issueMeta()); },
        settings() { return clone(core.settings()); },
        canReadSecurity: mayReadSecurity,
      },

      // Writes. Each one runs the same store method the matching core route
      // runs, so it gets the same validation and the same history line, and
      // each needs the user's grant (Settings, Extensions, "may change cards
      // and items"). They return { error, status } rather than throw, like
      // the stores do.
      //
      // There is no way here to put a card in Done, to archive one (an
      // archived card is recorded as Done), to end a session or to delete
      // anything. Done is the user's column (CLAUDE.md, hard constraint 5),
      // and that holds for an extension as it does for the CLI: moveCard()
      // refuses a column of kind 'done', and the other three are simply not
      // offered.
      write: {
        allowed: mayWrite,
        moveCard(id, column) {
          if (!mayWrite()) return refused;
          const col = core.columns().find((c) => c.key === column);
          if (!col) return { error: 'No such column.', status: 400 };
          if (col.kind === 'done' || col.key === 'done') return { error: 'Only the user can move a card to Done.', status: 403 };
          // A card the extension may not read is not there to write to, and
          // the answer is the one a missing card gets.
          const card = typeof id === 'string' && !cardHidden(id) ? core.moveCard(id, column) : null;
          return card ? { card: clone(card) } : { error: 'No such card on the board.', status: 404 };
        },
        // The card's personal note (at most 500 characters; '' clears it).
        setCardNote(id, text) {
          if (!mayWrite()) return refused;
          if (typeof text !== 'string') return { error: 'The note must be text.', status: 400 };
          const card = typeof id === 'string' && !cardHidden(id) ? core.setCardNote(id, text) : null;
          return card ? { card: clone(card) } : { error: 'No such card on the board.', status: 404 };
        },
        updateIssue(id, patch) {
          if (!mayWrite()) return refused;
          if (!visible(typeof id === 'string' ? core.issue(id) : null)) return { error: 'No item with id "' + id + '".', status: 404 };
          return clone(core.updateIssue(id, patch, who));
        },
        linkIssue(id, link) {
          if (!mayWrite()) return refused;
          if (!visible(typeof id === 'string' ? core.issue(id) : null)) return { error: 'No item with id "' + id + '".', status: 404 };
          return clone(core.linkIssue(id, link, who));
        },
      },

      // A value from the server's environment, by a name the manifest lists
      // under "secrets". '' when it is not set. The value goes to the
      // extension's server code only: nothing here sends it to the page,
      // writes it to a file or logs it, and log() below removes it from any
      // line it is asked to write.
      secret(key) {
        if (!descriptor.secrets.includes(key)) {
          throw new Error('secret(): ' + JSON.stringify(key) + ' is not listed under "secrets" in extension.json');
        }
        const value = env[key];
        return typeof value === 'string' ? value : '';
      },

      // The extension's own files in data/: data/ext-<name>.json, and
      // data/ext-<name>.<key>.json for a key. JSON only, written whole.
      data: {
        file(key) { return dataFile(name, key); },
        keys() { return dataKeys(name); },
      },

      log(text) { log('[ext:' + name + '] ' + redact(name, text)); },
    };
  }

  // ----- loading and unloading -----

  function load(descriptor) {
    const name = descriptor.name;
    const routes = [];
    // inflight: the AbortControllers of the requests its routes are handling
    // now, so unload() can stop them.
    const entry = { descriptor: descriptor, routes: routes, dispose: null, inflight: new Set() };
    // Both set before activate() runs, so redact() knows the secrets of an
    // extension that fails halfway through loading.
    secretNames.set(name, descriptor.secrets.slice());
    loaded.set(name, entry);
    if (!descriptor.hasServer) return;
    try {
      const mod = require(path.join(dir, name, 'server.js'));
      const activate = typeof mod === 'function' ? mod : mod && mod.activate;
      if (typeof activate !== 'function') throw new Error('server.js must export activate(api)');
      const result = activate(buildApi(descriptor, routes));
      if (result && typeof result.then === 'function') {
        // An async activate(): its routes are usable as they are added, and a
        // rejection turns the extension off like a throw would.
        result.then((r) => { if (r && typeof r.dispose === 'function' && loaded.get(name) === entry) entry.dispose = r.dispose; },
          (err) => { if (loaded.get(name) === entry) fail(name, err); });
      } else if (result && typeof result.dispose === 'function') {
        entry.dispose = result.dispose;
      }
    } catch (err) {
      fail(name, err);
    }
  }

  function unload(name) {
    const entry = loaded.get(name);
    if (!entry) return;
    loaded.delete(name);
    // Stop the requests it is still handling: each handler's ctx.signal
    // aborts, as it does when the browser goes away. Turning an extension off
    // must end its work, not only stop new work from starting; a long request
    // to another service (the assistant's, to the API) would otherwise run
    // on, and keep spending, after the user said stop.
    for (const controller of entry.inflight) {
      try { controller.abort(); } catch (_) { /* already finished */ }
    }
    entry.inflight.clear();
    try { if (entry.dispose) entry.dispose(); } catch (_) { /* it is going away either way */ }
    // Forget the extension's modules, so turning it on again runs its files
    // as they are on disk now. require.cache is keyed by real path, and the
    // folder may be a junction, so compare against the resolved folder.
    let real = null;
    try { real = fs.realpathSync(path.join(dir, name)); } catch (_) { real = null; }
    if (real) {
      for (const key of Object.keys(require.cache)) {
        if (key === real || key.startsWith(real + path.sep)) delete require.cache[key];
      }
    }
  }

  // Bring what is loaded in line with the folder and the settings. Called at
  // start and after every settings save.
  function sync() {
    const enabled = new Set(config().enabled);
    const found = new Map(discover().map((d) => [d.name, d]));
    for (const name of Array.from(loaded.keys())) {
      if (!enabled.has(name) || !found.has(name)) unload(name);
    }
    for (const name of Array.from(failed.keys())) {
      if (!enabled.has(name)) failed.delete(name);
    }
    for (const name of enabled) {
      const d = found.get(name);
      if (!d || d.error || loaded.has(name) || failed.has(name)) continue;
      load(d);
    }
  }

  // What GET /api/extensions sends: every folder found, whether it is on,
  // whether it is running, and what the user allowed it. A secret is named
  // and marked set or not set; its value is never part of this.
  function list() {
    const c = config();
    return discover().map((d) => {
      const enabled = c.enabled.includes(d.name);
      const error = d.error || failed.get(d.name) || null;
      const running = enabled && !error && loaded.has(d.name);
      return {
        name: d.name,
        title: d.title,
        description: d.description,
        version: d.version,
        enabled: enabled,
        state: error ? 'error' : running ? 'on' : 'off',
        error: error,
        hasServer: d.hasServer,
        client: running && d.hasClient,
        styles: running && d.hasStyles,
        secrets: d.secrets.map((key) => ({ name: key, set: typeof env[key] === 'string' && env[key] !== '' })),
        readSecurity: c.readSecurity.includes(d.name),
        write: c.write.includes(d.name),
      };
    });
  }

  // The absolute path of a page file of a running extension, with its
  // content type, or null. Only the two names in CLIENT_FILES exist as far as
  // the page is concerned, so no URL can reach server.js or the manifest, and
  // an extension that is off or failed serves nothing (acceptance: a
  // turned-off extension loads no file in the page).
  function clientFile(name, file) {
    if (!isName(name) || !Object.prototype.hasOwnProperty.call(CLIENT_FILES, file)) return null;
    if (!loaded.has(name) || failed.has(name)) return null;
    return { path: path.join(dir, name, file), type: CLIENT_FILES[file] };
  }

  function matchRoute(entry, method, sub) {
    const parts = sub.split('/').filter(Boolean);
    for (const r of entry.routes) {
      if (r.method !== method || r.segments.length !== parts.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < parts.length; i++) {
        const seg = r.segments[i];
        if (seg.charAt(0) === ':') {
          let value = null;
          try { value = decodeURIComponent(parts[i]); } catch (_) { ok = false; break; }
          params[seg.slice(1)] = value;
        } else if (seg !== parts[i]) { ok = false; break; }
      }
      if (ok) return { handler: r.handler, params: params };
    }
    return null;
  }

  // Run the route of one extension for one request. server.js calls this from
  // inside handleApi(), after the write gate, with a small `io` object:
  // { sendJson(res, status, obj) }. Resolves when the response is finished or
  // handed to a stream; never rejects.
  async function handle(req, res, name, sub, query, io) {
    if (failed.has(name)) return io.sendJson(res, 503, { error: 'This extension stopped after an error. Turn it off and on in Settings to try again.' });
    const entry = loaded.get(name);
    if (!entry) return io.sendJson(res, 404, { error: 'no such extension' });
    const match = matchRoute(entry, req.method, sub || '/');
    if (!match) return io.sendJson(res, 404, { error: 'no such endpoint' });

    // The handler never sees req or res. It gets ctx: the parsed pieces of
    // the request, and two ways to answer (one JSON body, or a stream of
    // server-sent events).
    let streaming = false;
    const abort = new AbortController();
    entry.inflight.add(abort);
    res.on('close', () => { if (!res.writableFinished) abort.abort(); });
    const ctx = {
      method: req.method,
      path: sub || '/',
      params: match.params,
      query: query || {},
      // Aborted when the browser goes away before the answer is complete, so
      // a long request to another service can be stopped with it.
      signal: abort.signal,
      body() { return readBody(req); },
      json(status, obj) {
        if (res.headersSent) return;
        io.sendJson(res, status, obj);
      },
      // Answer with server-sent events: stream.send(event, data) any number of
      // times, then stream.end(). The page reads it with fetch(), not an
      // EventSource (the page keeps one EventSource for the whole origin; see
      // the leader election in public/app.js).
      stream() {
        if (res.headersSent) throw new Error('stream(): the response has already started');
        streaming = true;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Accel-Buffering': 'no',
        });
        return {
          send(event, data) {
            if (res.writableEnded || res.destroyed) return false;
            // The event name goes on a line of its own, so it is held to a
            // word; the data is JSON on one line, which cannot hold a raw
            // newline, so neither can break the framing.
            const safe = String(event || 'message').replace(/[^A-Za-z0-9_-]/g, '');
            res.write('event: ' + (safe || 'message') + '\ndata: ' + JSON.stringify(data === undefined ? null : data) + '\n\n');
            return true;
          },
          end() { if (!res.writableEnded) res.end(); },
          get closed() { return res.writableEnded || res.destroyed; },
        };
      },
    };

    try {
      await match.handler(ctx);
      if (!res.headersSent) io.sendJson(res, 500, { error: 'the extension sent no answer' });
      else if (streaming && !res.writableEnded) res.end();
    } catch (err) {
      // Acceptance: an extension that throws in a route is turned off and
      // logged, and the board still loads. Only the instance that threw: a
      // request that outlived its extension (the user turned it off, or off
      // and on again, while the request ran) must not turn off the fresh
      // instance that replaced it. Its error is logged, with the secrets
      // taken out, and that is all.
      if (loaded.get(name) === entry) fail(name, err);
      else log('[ext:' + name + '] a request that outlived the extension failed: ' + redact(name, (err && err.message) || err).slice(0, 500));
      if (!res.headersSent) io.sendJson(res, 500, { error: 'The extension failed and was turned off.' });
      else { try { res.end(); } catch (_) { /* the socket is gone */ } }
    } finally {
      entry.inflight.delete(abort);
    }
  }

  function close() {
    for (const name of Array.from(loaded.keys())) unload(name);
    failed.clear();
  }

  return { discover, sync, list, clientFile, handle, close, dir: dir };
}

// The same write the stores use (lib/store.js atomicWrite): a temp file, then
// a rename, with an in-place write when Windows refuses the rename. A copy
// rather than a call, because atomicWrite() creates the real data/ folder
// first, and a host built over a temp folder (a test) must not touch it.
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const json = JSON.stringify(value, null, 2);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, json, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
    fs.writeFileSync(file, json, 'utf8');
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
  }
}

module.exports = { createHost, cleanNames, isName, NAME_RE, CLIENT_FILES, MAX_EXTENSIONS };
