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
// again. The same holds for work the extension left running: a promise it did
// not wait for (claimRejection()), and an error that its timer or its event
// handler throws (claimException(), issue #81), when it can be traced to the
// extension.

const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');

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

// The text of whatever a promise was rejected with or a callback threw, which
// can be any value at all: nothing, a plain string, an object whose message
// getter throws. This runs inside the process's two fault handlers, where a
// throw would end the server, so it never throws.
function reasonText(reason) {
  try {
    if (reason && typeof reason === 'object' && typeof reason.message === 'string' && reason.message) return reason.message;
    return String(reason);
  } catch (_) {
    return 'a value that cannot be shown';
  }
}

// The lines of an error's stack that name a source file outside Node itself,
// innermost first, or none: a thrown value need not be an Error, and an Error
// need not have a stack (or a readable one). Never throws, like reasonText().
function stackLines(err) {
  try {
    return String(err.stack).split('\n').filter((l) => /^\s+at .*:\d+:\d+\)?$/.test(l) && !/[ (]node:/.test(l));
  } catch (_) {
    return [];
  }
}

// True when the stack shows the dashboard's own files and nothing else. A
// callback that an extension wrote has a file of the extension at the bottom of
// its stack, so such an error did not come out of one. (Or the stack was longer
// than the ten lines Node keeps, and the bottom is gone: that is a doubt, and
// claimException() wants the same answer for one.) An error with no usable
// stack says nothing, and is false.
//
// A function of the api can be the callback itself, as in
// setTimeout(ctx.json, 50, 200, body). Its stack is the dashboard's alone and
// the call is the extension's, so claimException() looks in badCalls first.
const OWN_CODE = [__dirname + path.sep, path.join(__dirname, '..', 'server.js')];
function onlyOwnCode(err) {
  const lines = stackLines(err);
  return lines.length > 0 && lines.every((l) => OWN_CODE.some((file) => l.includes(file)));
}

// Deep copy through JSON: what an extension gets is never the live object the
// stores hold, so an extension that changes a card it read changes nothing.
// The stores hold only JSON values, so nothing is lost. A value JSON has no
// text for (undefined, a function) is undefined.
function clone(value) {
  const json = JSON.stringify(value);
  return json === undefined ? undefined : JSON.parse(json);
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
  const env = opts.env || {};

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
  //
  // The list for a name only grows (load() adds to it, PR #78 review). It
  // used to be replaced on each load, and that brought the same leak back by
  // another road: turn an extension off, install a version whose manifest no
  // longer names a secret, turn it on, and a request of the OLD instance that
  // was still running logged that secret's value in the clear. The bound is
  // small: at most MAX_EXTENSIONS names, each with the manifest's few keys.
  const secretNames = new Map();

  // Which instance of which extension the running code belongs to (issue #77).
  // Every call the host makes into an extension goes through running.run(),
  // and Node carries the value along the timers, callbacks and promises that
  // call starts. So a promise the extension did not wait for can still name
  // its extension when it is rejected, long after the route has answered. The
  // value is the entry, not the name: work of an instance the user has turned
  // off must not be held against the one that replaced it.
  //
  // It is a best effort, and no entry always means "not known": a rejection is
  // then only logged, and an error ends the process (issue #81). What the
  // process's handlers see on Node 24, the version the dashboard requires:
  //
  //   * An error in a timer, a tick, a microtask, a stream, a socket, a child
  //     process or a file callback has the entry. One in a listener has the
  //     context of the code that emits the event, so it has none when that
  //     code is outside the extension (a 'warning' of process, say).
  //   * A rejected promise has the context reject() was called in, so one that
  //     the extension made and code outside it rejects has none.
  //
  // Nothing enforces that version, because nothing is installed. On 18, 20 and
  // 22 an error in a microtask has no entry, and so ends the process: the safe
  // one of the two answers.
  const running = new AsyncLocalStorage();

  // The way back out: run the dashboard's own code with no entry (issue #81).
  //
  // The entry follows everything that is started under it, and an extension's
  // call into the dashboard can start work of the dashboard. api.write saves
  // on a timer that the store sets inside that call; ctx.body() and ctx.json()
  // leave listeners and socket work behind. Without this, an error thrown much
  // later, in that timer, named the extension: an extension with no fault was
  // turned off, and the server went on with its own code in an unknown state.
  // So everything the host was given by server.js is called through here. A
  // new function that an extension can reach must be as well.
  function outside(fn) { return running.run(null, fn); }

  // An error that the dashboard's own functions threw while an extension's
  // callback was calling them. outside() alone does not tell the two apart:
  // the throw passes back through the callback, where the entry is set again.
  const ownFaults = new WeakSet();

  // An error that left a function the extension holds, whoever called it. The
  // extension need not be in the stack: it can give the function itself to a
  // timer or an event (see onlyOwnCode()).
  const badCalls = new WeakSet();

  // Everything with functions in it that an extension gets goes through here:
  // the api and its parts, ctx, a stream, a data file. The properties are
  // copied as they are, so a getter stays a getter.
  function handOut(obj) {
    const props = Object.getOwnPropertyDescriptors(obj);
    for (const prop of Object.values(props)) {
      const fn = prop.value;
      if (typeof fn !== 'function') continue;
      prop.value = (...args) => {
        try {
          return fn(...args);
        } catch (err) {
          if (err && typeof err === 'object') badCalls.add(err);
          throw err;
        }
      };
    }
    return Object.defineProperties({}, props);
  }

  // The functions of server.js, each one called through outside().
  const core = {};
  for (const [key, value] of Object.entries(opts.core || {})) {
    core[key] = typeof value !== 'function' ? value : (...args) => outside(() => {
      try {
        return value(...args);
      } catch (err) {
        if (err && typeof err === 'object') ownFaults.add(err);
        throw err;
      }
    });
  }
  const log = (text) => { if (opts.log) outside(() => opts.log(text)); };
  const readBody = (req) => outside(() => opts.readBody(req));

  function config() {
    const ext = (outside(() => settings.getSettings()) || {}).extensions || {};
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
  //
  // Every value that is set is taken out, whatever its length. This once
  // skipped values under six characters, so that a secret of "1" would not
  // turn every 1 in a log line into [secret]; but a short value is still a
  // secret the manifest declared (a PIN, a short token), and a mangled log
  // line is the cheaper of the two mistakes (PR #78 review). The longest
  // value goes first: with "abc" and "abcdef" both declared, taking "abc" out
  // first would leave "[secret]def" and so the tail of the longer one.
  function redact(name, text) {
    return withoutValues(secretNames.get(name) || [], text);
  }

  // The same for text that no extension can be named for: every secret of
  // every extension this host has loaded.
  function redactAll(text) {
    return withoutValues(Array.from(secretNames.values()).flat(), text);
  }

  function withoutValues(keys, text) {
    let out = String(text == null ? '' : text);
    const values = Array.from(new Set(keys))
      .map((key) => env[key])
      .filter((value) => typeof value === 'string' && value !== '')
      .sort((a, b) => b.length - a.length);
    for (const value of values) out = out.split(value).join('[secret]');
    return out;
  }

  // `where` is a stack line for the log only: Settings shows a sentence.
  function fail(name, err, where) {
    // On one line: the log has one line for each failure, and Settings shows
    // the reason in a sentence. Redacted first, because joining the lines
    // could change a secret's value so that it no longer matches.
    const reason = oneLine(redact(name, (err && err.message) || err || 'unknown error'), 500);
    log('[ext:' + name + '] turned off after an error: ' + reason + inBrackets(name, where));
    unload(name);
    failed.set(name, reason);
  }

  function inBrackets(name, where) {
    return where ? ' (' + oneLine(redact(name, where), 500) + ')' : '';
  }

  // Called by the process's handler for unhandled rejections (server.js), in
  // the async context of the rejected promise. True when the promise belongs
  // to an extension: that extension is then turned off, as after a throw in a
  // route, and the line is in the log. False: the server says what it knows.
  function claimRejection(reason) {
    const entry = running.getStore();
    if (!entry) return false;
    failLater(entry, 'a promise it did not wait for was rejected: ' + reasonText(reason));
    return true;
  }

  // The same for an error that nothing caught (issue #81), called by the
  // handler for uncaught exceptions. The answer decides more here: true keeps
  // the server on, false ends the process. So it is true only when the error
  // came out of a callback of an extension, and every doubt is false:
  //
  //   * No entry: nothing names an extension.
  //   * The dashboard's own function threw (ownFaults), and the extension's
  //     callback only called it. The extension is what set it off, but the
  //     code that stopped halfway is the dashboard's. In a route the same
  //     throw is caught by handle() and turns the extension off, as before.
  //     Bad input from an extension is not such a throw: the stores answer it
  //     with { error }, and what this file and sendJson() throw for it is not
  //     in ownFaults.
  //   * The stack holds the dashboard's files alone (onlyOwnCode), and the
  //     error did not leave a function that the extension holds (badCalls).
  //     The entry says who started the work, and the stack says who did it.
  //     outside() should leave nothing for this to find; it is here for a call
  //     that somebody adds without it, because the entry would then turn off
  //     the wrong thing and keep the server on in silence.
  //
  // A value with no stack (a thrown string, a changed Error) is judged by the
  // entry alone. Nothing here asks for the extension's folder in the stack:
  // a socket that fails with no 'error' handler has only Node's own lines, and
  // an extension may load a module from anywhere.
  function claimException(err) {
    const entry = running.getStore();
    if (!entry) return false;
    // A WeakSet answers false for a value it cannot hold (a thrown string).
    if (ownFaults.has(err)) return false;
    if (!badCalls.has(err) && onlyOwnCode(err)) return false;
    failLater(entry, 'an error it did not catch: ' + reasonText(err), (stackLines(err)[0] || '').trim());
    return true;
  }

  // Turn off the instance whose work failed after the call into it had
  // returned. One that is already gone has nothing left to turn off, and must
  // not turn off the instance that replaced it. It is logged once and then
  // not again: with no dispose(), a timer it left running can fail at every
  // tick for the life of the server, and the log is only rotated when the
  // server starts.
  function failLater(entry, text, where) {
    const name = entry.descriptor.name;
    if (loaded.get(name) === entry) {
      fail(name, text, where);
    } else if (!entry.lateFault) {
      entry.lateFault = true;
      log('[ext:' + name + '] after it stopped, ' + oneLine(redact(name, text), 500) + inBrackets(name, where));
    }
  }

  // ----- the api one extension gets -----

  function dataFile(name, key) {
    if (key !== undefined && key !== '' && !(typeof key === 'string' && DATA_KEY_RE.test(key))) {
      throw new Error('data key must be 1 to 64 lower-case letters, digits and hyphens');
    }
    const file = path.join(dataDir, 'ext-' + name + (key ? '.' + key : '') + '.json');
    return handOut({
      // A corrupt file is backed up, not lost, like every other data file
      // (readJsonSafe renames it to a .corrupt-<time> sibling).
      read(fallback) { return readJsonSafe(file, fallback === undefined ? null : fallback); },
      write(value) { writeJson(file, value); },
      remove() { try { fs.unlinkSync(file); return true; } catch (_) { return false; } },
      exists() { try { return fs.statSync(file).isFile(); } catch (_) { return false; } },
    });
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
    // `hidden` comes from the caller. For a list it is asked for once: it reads
    // the history of every security item, and asking for it for each item made
    // the time grow with the square of the number of items (0.35 s for each
    // poll of an extension at 200 items, with the whole server waiting).
    const scrubIssue = (issue, hidden) => {
      if (!hidden || !hidden.size || !issue) return issue;
      return Object.assign({}, issue, { linkedSessions: scrubLinks(issue.linkedSessions, hidden) });
    };
    const refused = { error: 'This extension is not allowed to change cards or items. Allow it in Settings, under Extensions.', status: 403 };
    const who = { by: 'ext:' + name };

    return handOut({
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

      read: handOut({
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
        // The items on the Issues tab. One that the user archived is left out;
        // issue(id) still finds it.
        issues() {
          const hidden = hiddenSessions();
          return clone(core.issues().filter(visible).map((i) => scrubIssue(i, hidden)));
        },
        issue(id) {
          const issue = typeof id === 'string' ? core.issue(id) : null;
          return visible(issue) ? clone(scrubIssue(issue, hiddenSessions())) : null;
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
        // The laptop and the plan usage, as the page shows them. No card and
        // no item is in either, so no grant changes them.
        machine() { return clone(core.machine()); },
        usage() { return clone(core.usage()); },
        canReadSecurity: mayReadSecurity,
      }),

      // Writes. Each one runs the same store method the matching core route
      // runs, so it gets the same validation and the same history line, and
      // each needs the user's grant (Settings, Extensions, "may change cards
      // and items"). They return { error, status } rather than throw, like
      // the stores do.
      //
      // A patch and a link are copied before the store gets them, so that a
      // getter or a toJSON() of the extension runs, and throws, here and not
      // inside the store: a throw in there is the dashboard's fault to
      // claimException(), and ends the process.
      //
      // There is no way here to put a card in Done, to archive one (an
      // archived card is recorded as Done), to end a session or to delete
      // anything. Done is the user's column (CLAUDE.md, hard constraint 5),
      // and that holds for an extension as it does for the CLI: moveCard()
      // refuses a column of kind 'done' as the target, and a card that is in
      // one as the source, and the other three are simply not offered.
      write: handOut({
        allowed: mayWrite,
        moveCard(id, column) {
          if (!mayWrite()) return refused;
          const columns = core.columns();
          const isDone = (c) => !!c && (c.kind === 'done' || c.key === 'done');
          const col = columns.find((c) => c.key === column);
          if (!col) return { error: 'No such column.', status: 400 };
          if (isDone(col)) return { error: 'Only the user can move a card to Done.', status: 403 };
          // A card the extension may not read is not there to write to, and
          // the answer is the one a missing card gets.
          if (typeof id !== 'string' || cardHidden(id)) return { error: 'No such card on the board.', status: 404 };
          // Done is the user's column in both directions (PR #78 review): the
          // check above kept a program from putting a card there, and nothing
          // kept it from taking one out again. A card the user marked Done
          // must not come back to Working because an extension said so.
          const now = core.card(id);
          if (now && !now.archived && isDone(columns.find((c) => c.key === now.column))) {
            return { error: 'Only the user can move a card out of Done.', status: 403 };
          }
          const card = core.moveCard(id, column);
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
          return clone(core.updateIssue(id, clone(patch), who));
        },
        linkIssue(id, link) {
          if (!mayWrite()) return refused;
          if (!visible(typeof id === 'string' ? core.issue(id) : null)) return { error: 'No item with id "' + id + '".', status: 404 };
          return clone(core.linkIssue(id, clone(link), who));
        },
      }),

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
      data: handOut({
        file(key) { return dataFile(name, key); },
        keys() { return dataKeys(name); },
      }),

      log(text) { log('[ext:' + name + '] ' + redact(name, text)); },
    });
  }

  // ----- loading and unloading -----

  // Call an extension's disposer, and own whatever it does. The extension is
  // going away (or is gone) either way, so a clean-up that fails changes
  // nothing about its state: it is logged, and that is all.
  //
  // Two ways to fail, and the second is the one that bit (PR #78 review,
  // round 2). A throw is caught here. A disposer that is async, or returns a
  // promise, fails by REJECTING, and nothing was holding that promise. The
  // host is the caller, so the promise is the host's to handle, here, where
  // it can say that a clean-up failed. A promise the disposer started and did
  // NOT return is one the host never sees; that one reaches claimRejection(),
  // which is why the call runs under the entry like every other.
  function runDisposer(entry, dispose) {
    const name = entry.descriptor.name;
    const failedToClose = (err) => {
      log('[ext:' + name + '] its clean-up failed: ' + redact(name, (err && err.message) || err || 'unknown error').slice(0, 500));
    };
    try {
      const result = running.run(entry, () => dispose());
      if (result && typeof result.then === 'function') result.then(null, failedToClose);
    } catch (err) {
      failedToClose(err);
    }
  }

  function load(descriptor) {
    const name = descriptor.name;
    const routes = [];
    // inflight: for each request its routes are handling now, the request's
    // AbortController and a function that ends its response, so unload() can
    // stop the work and answer the caller.
    // real: the folder's real path, for unload()'s require.cache clean-up.
    // Taken now, while the folder is known to be there: unload() once asked
    // for it itself, and a folder that had been deleted while the extension
    // ran then had no real path, the clean-up was skipped, and the same
    // folder put back later ran the OLD module from the cache (PR #78
    // review).
    const entry = { descriptor: descriptor, routes: routes, dispose: null, inflight: new Map(), real: null };
    try { entry.real = fs.realpathSync(path.join(dir, name)); } catch (_) { entry.real = null; }
    // Both set before activate() runs, so redact() knows the secrets of an
    // extension that fails halfway through loading. Added to what is already
    // recorded for the name, never in place of it (see secretNames).
    secretNames.set(name, Array.from(new Set((secretNames.get(name) || []).concat(descriptor.secrets))));
    loaded.set(name, entry);
    if (!descriptor.hasServer) return;
    try {
      // The require() too: the top level of server.js can start work.
      const result = running.run(entry, () => {
        const mod = require(path.join(dir, name, 'server.js'));
        const activate = typeof mod === 'function' ? mod : mod && mod.activate;
        if (typeof activate !== 'function') throw new Error('server.js must export activate(api)');
        return activate(buildApi(descriptor, routes));
      });
      if (result && typeof result.then === 'function') {
        // An async activate(): its routes are usable as they are added, and a
        // rejection turns the extension off like a throw would.
        //
        // The disposer arrives when the promise settles, and the extension
        // may be off by then (or off and on again: this entry is then not the
        // loaded one). It is kept only for the instance it belongs to. For
        // one that is already gone it is run at once: unload() found no
        // disposer to call, and dropping this one would leave whatever it
        // closes (a timer, a watcher, a connection) running for the life of
        // the server (PR #78 review).
        result.then((r) => {
          if (!r || typeof r.dispose !== 'function') return;
          if (loaded.get(name) === entry) { entry.dispose = r.dispose; return; }
          runDisposer(entry, r.dispose);
        }, (err) => { if (loaded.get(name) === entry) fail(name, err); });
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
    //
    // Then the host ends the response itself. The abort is a request, and a
    // handler that never looks at ctx.signal goes on as before: its caller
    // then waited on an open connection until the handler returned, which
    // can be never (PR #78 review). The abort comes first, so a handler that
    // answers in its abort listener still gets its own answer out; finish()
    // does nothing to a response that is already complete.
    //
    // abort() is a call into the extension like any other: it runs the
    // listeners the handler put on ctx.signal, and Node raises a throw from
    // one as an uncaught exception. With no entry that ended the process.
    for (const [controller, finish] of entry.inflight) {
      try { running.run(entry, () => controller.abort()); } catch (_) { /* already finished */ }
      try { finish(); } catch (_) { /* the socket is gone */ }
    }
    entry.inflight.clear();
    if (entry.dispose) runDisposer(entry, entry.dispose);
    // Forget the extension's modules, so turning it on again runs its files
    // as they are on disk now. require.cache is keyed by real path, and the
    // folder may be a junction, so compare against the resolved folder: the
    // one load() recorded, or the one there now when load() could not.
    // Modules the extension required from outside its folder are not its
    // own, and stay cached.
    let real = entry.real;
    if (!real) { try { real = fs.realpathSync(path.join(dir, name)); } catch (_) { real = null; } }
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

  // The names of the extensions whose client.js is served now: the same test
  // as clientFile() below, and as `client` in list(). From memory alone, no
  // discover(): GET /api/board carries this on every poll of every tab, and
  // list() reads each folder from the disk.
  function clientNames() {
    const out = [];
    for (const [name, entry] of loaded) {
      if (!failed.has(name) && entry.descriptor.hasClient) out.push(name);
    }
    return out;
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
    //
    // Every use of res on behalf of the extension goes through outside():
    // Node runs what a response leaves behind (its 'close' event, and that of
    // the next response on the same connection) in the context that ended it.
    let streaming = false;
    const abort = new AbortController();
    // What unload() calls after the abort, to end this response whatever the
    // handler does next: a 503 when nothing was sent yet, the end of the
    // stream when one had started.
    entry.inflight.set(abort, () => outside(() => {
      if (!res.headersSent) io.sendJson(res, 503, { error: 'This extension was turned off.' });
      else if (!res.writableEnded) res.end();
    }));
    res.on('close', () => { if (!res.writableFinished) running.run(entry, () => abort.abort()); });
    // One read of the body for the whole request. readBody() listens for the
    // request's 'data' and 'end' events, and a request has them once: a
    // second read would wait for an 'end' that has already been, and the
    // handler, and the response, would wait with it for ever (PR #78
    // review). Every call gets the same promise, and so the same object.
    let bodyPromise = null;
    const ctx = handOut({
      method: req.method,
      path: sub || '/',
      params: match.params,
      query: query || {},
      // Aborted when the browser goes away before the answer is complete, so
      // a long request to another service can be stopped with it.
      signal: abort.signal,
      body() {
        if (!bodyPromise) bodyPromise = readBody(req);
        return bodyPromise;
      },
      json(status, obj) {
        if (res.headersSent) return;
        // A status or a value that cannot be sent throws from sendJson(). That
        // is the extension's error, so it is not one of ownFaults.
        outside(() => io.sendJson(res, status, obj));
      },
      // Answer with server-sent events: stream.send(event, data) any number of
      // times, then stream.end(). The page reads it with fetch(), not an
      // EventSource (the page keeps one EventSource for the whole origin; see
      // the leader election in public/app.js).
      stream() {
        if (res.headersSent) throw new Error('stream(): the response has already started');
        streaming = true;
        outside(() => res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Accel-Buffering': 'no',
        }));
        return handOut({
          // true when the event was written, false when the connection is
          // closed or ended and the extension should stop. That is the one
          // meaning of false, on purpose: res.write()'s own result (false
          // when Node has queued the data) is not passed on, because a
          // caller that stops on false would then stop a healthy stream the
          // first time the browser was slow to read. The reader is one page
          // on this machine, and nothing here sends without a model or a
          // request behind it setting the pace.
          send(event, data) {
            if (res.writableEnded || res.destroyed) return false;
            // The event name goes on a line of its own, so it is held to a
            // word; the data is JSON on one line, which cannot hold a raw
            // newline, so neither can break the framing.
            const safe = String(event || 'message').replace(/[^A-Za-z0-9_-]/g, '');
            const text = 'event: ' + (safe || 'message') + '\ndata: ' + JSON.stringify(data === undefined ? null : data) + '\n\n';
            outside(() => res.write(text));
            return true;
          },
          end() { if (!res.writableEnded) outside(() => res.end()); },
          get closed() { return res.writableEnded || res.destroyed; },
        });
      },
    });

    try {
      await running.run(entry, () => match.handler(ctx));
      if (!res.headersSent) io.sendJson(res, 500, { error: 'the extension sent no answer' });
      else if (streaming && !res.writableEnded) res.end();
    } catch (err) {
      // Acceptance: an extension that throws in a route is turned off and
      // logged, and the board still loads. Only the instance that threw: a
      // request that outlived its extension (the user turned it off, or off
      // and on again, while the request ran) must not turn off the fresh
      // instance that replaced it. Its error is logged, with the secrets
      // taken out, and that is all.
      //
      // This request leaves the in-flight list first: fail() unloads the
      // extension, unload() ends every response on that list with "turned
      // off", and this one has a truer answer coming two lines down.
      entry.inflight.delete(abort);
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

  return { discover, sync, list, clientNames, clientFile, handle, claimRejection, claimException, outside, redactAll, close, dir: dir };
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

module.exports = { createHost, cleanNames, isName, reasonText, NAME_RE, CLIENT_FILES, MAX_EXTENSIONS };
