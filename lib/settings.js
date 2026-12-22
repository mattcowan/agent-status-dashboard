'use strict';

// Server-side settings, persisted to their own data/settings.json (kept out of
// board.json on purpose: board saves are debounced and reset-on-corrupt, and a
// settings blob shouldn't ride along with card churn).

const path = require('path');

const { DATA_DIR, atomicWrite, readJsonSafe } = require('./store');
const { cleanNames: cleanExtensionNames } = require('./extensions');

const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

const DEFAULTS = {
  usagePoll: {
    enabled: false,       // background polling of the usage endpoint is opt-in
    intervalMs: 600000,   // 10 min
  },
  // Whether a session may mark its own card ended (`status.js end`, issue
  // #33). Off by default: ending is otherwise a fact reported by the
  // SessionEnd hook, and letting Claude assert it is a change in what the
  // "ended" badge means, which is the user's call to make, not an install's.
  selfEnd: {
    enabled: false,
  },
  // The column keys whose fresh cards keep the Hibearnate busy lease (issue
  // #42, lib/hibearnate.js). Working only by default, which is the rule the
  // lease had before the setting existed. An empty list is a real choice: the
  // server then never takes the lease. Edited from ⚙ Settings and from
  // Hibearnate's tray menu (mattcowan/hibearnate#12), which POSTs the whole
  // list rather than a toggle.
  //
  // freshMinutes: how recent a card's last activity must be for it to count,
  // per column key. A column with no entry uses the default, 6 hours
  // (hibearnate.FRESH_MS). The user's answer to #42's open question: a
  // forgotten card in a watched custom column held the lease for six hours,
  // since no hook moves a card out of a custom column, and the right window
  // for a "Merging" column is not the right one for Working. Edited from
  // ⚙ Settings only; Hibearnate's tray POSTs `columns` alone, and the
  // one-level merge in flatten() keeps this map when it does.
  //
  // Only the SHAPE is checked here (CLEANERS). Whether each key is a
  // current, non-Done column depends on the board, which this module does not
  // own: server.js filters on write and prunes on column delete, and
  // hibearnate.busyRules() filters again at every use.
  hibearnate: {
    columns: ['working'],
    freshMinutes: {},
  },
  // The frame rule every response carries (securityHeaders() in server.js).
  // Off by default: frame-ancestors 'none' plus X-Frame-Options: DENY, so no
  // other page can show the dashboard in a frame. On, the policy becomes
  // frame-ancestors 'self' plus `sources`, and X-Frame-Options is left out: it has no
  // allowlist form, and DENY would override the policy in a browser that
  // still reads it. The default list is what the embedders in real use need:
  // VS Code's Simple Browser shows its page inside a vscode-webview: document,
  // and the loopback entries cover a local tool page on another port.
  //
  // Every entry is written into a response header, so the shape check is
  // strict (frameSourceError) and runs on save AND on load (CLEANERS).
  framing: {
    allow: false,
    sources: ['vscode-webview:', 'http://127.0.0.1:*', 'http://localhost:*'],
  },
  // Extensions (issue #68, lib/extensions.js). Three lists of extension
  // names, which are folder names under extensions/:
  //
  //   enabled       the extensions that run. Empty by default, and that is
  //                 the point: a folder that appears under extensions/ is
  //                 listed in ⚙ Settings and nothing more, until the user
  //                 turns it on. An extension's server.js runs with the
  //                 server's rights, so "it is in the folder" must never be
  //                 enough to run it.
  //   readSecurity  the extensions whose reads include security items. Off
  //                 for every extension by default: those items hold details
  //                 of vulnerabilities that are not reported yet, and an
  //                 extension that sends what it reads to another service
  //                 (the assistant, issue #76) must not get them without the
  //                 user saying so.
  //   write         the extensions that may change cards and items through
  //                 the api. Off by default. No grant lets an extension move
  //                 a card to Done; see the write part of buildApi().
  //
  // Only the shape is checked here (CLEANERS). Whether each name is a folder
  // that exists depends on the disk: server.js filters a save against the
  // folders found, and the host ignores a name with no folder at every use.
  extensions: {
    enabled: [],
    readSecurity: [],
    write: [],
  },
};

// The windows the dialog offers, in minutes. A stored value outside this set
// (hand-edited file) is dropped and the column falls back to the default,
// rather than kept: the dialog's <select> could not show it, and Save would
// silently replace it with whatever option the browser picked. MIRRORED in
// public/app.js (FRESH_CHOICES there); change both together.
const FRESH_CHOICES = [30, 60, 120, 180, 360, 720, 1440];

// Column keys are slugify() output: [a-z0-9_], at most 40 characters, plus a
// "_<n>" suffix that addColumn() adds on a clash. 64 leaves room for that
// suffix. The count cap only bounds what a hand-edited file can make us
// carry; a board with more columns than this is not a real board.
const COLUMN_KEY_RE = /^[a-z0-9_]{1,64}$/;
const MAX_WATCHED = 50;

// An array of distinct column-key strings, or null when the value is not an
// array at all (so a caller can tell "wrong type" from "empty list").
function cleanColumnKeys(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const key of value) {
    if (typeof key === 'string' && COLUMN_KEY_RE.test(key) && !(key in Object.prototype) && !out.includes(key)) out.push(key);
    if (out.length >= MAX_WATCHED) break;
  }
  return out;
}

// A { columnKey: minutes } map holding only well-formed keys and minutes from
// FRESH_CHOICES, or null when the value is not a plain object. "__proto__"
// and "constructor" pass COLUMN_KEY_RE (underscores are legal), and JSON.parse
// makes "__proto__" an own key, so prototype member names are refused the
// same way isReservedId() refuses them as card ids in lib/store.js: assigning
// out.__proto__ would be a prototype write, not a map entry.
function cleanFreshMinutes(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  let n = 0;
  for (const key of Object.keys(value)) {
    const min = value[key];
    if (!COLUMN_KEY_RE.test(key) || key in Object.prototype || !FRESH_CHOICES.includes(min)) continue;
    out[key] = min;
    if (++n >= MAX_WATCHED) break;
  }
  return out;
}

// One frame source, as Content-Security-Policy's frame-ancestors spells it: a
// scheme-source ("vscode-webview:") or a host-source ("http://127.0.0.1:*",
// "https://*.example.com", "example.com:8080"). The grammar reads a path so
// the error can name it; frameSourceError() then refuses any path but "/".
// Keyword sources are left
// out on purpose: 'self' is always added by securityHeaders(), and a quote is
// refused below anyway.
//
// The value goes into a response header verbatim, which is why this is a
// whitelist grammar and not a blacklist. A space would split one entry into
// two sources the user never typed; ";" would end frame-ancestors and start a
// directive of the entry's choosing; "," would start a second policy; and a CR
// or LF makes res.setHeader() throw, which would turn every response into a
// 400 until the setting was fixed by hand. The explicit character test runs
// first so the error can say which rule an entry broke.
const FRAME_SOURCE_MAX = 200;
const MAX_FRAME_SOURCES = 20;
const SCHEME_SOURCE_RE = /^[A-Za-z][A-Za-z0-9+.-]*:$/;
const HOST_SOURCE_RE = new RegExp(
  '^(?:[A-Za-z][A-Za-z0-9+.-]*://)?' +                     // optional scheme://
  '(?:\\*|(?:\\*\\.)?[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*)' + // *, host, or *.host
  '(?::(?:[0-9]{1,5}|\\*))?' +                             // optional :port or :*
  '(?:/[A-Za-z0-9._~%/-]*)?$');                            // optional /path
const FRAME_SOURCE_BAD_CHARS = /[\s;,'"`\\\x00-\x1f\x7f]/;

// Sources that are valid CSP but name every site, so an allowlist holding one
// is no allowlist: "*", a bare web scheme ("https:" matches every https page),
// and a host-source whose host is only "*" ("https://*", "*:8080"). The
// setting exists to let named embedders in (VS Code, a loopback page), not to
// turn the frame rule off, so these are refused on save and dropped on load
// like any other bad entry. "*.example.com" names one domain and stays valid.
// "*.com" counts as every site too: a wildcard needs at least two labels
// after "*." ("*.example.com"). A public suffix with two labels ("*.co.uk")
// still passes; telling those apart needs the public-suffix list, and the
// entry is the user's own choice in the first place.
const WIDE_SCHEMES = ['http:', 'https:', 'ws:', 'wss:'];
const WILDCARD_HOST_RE = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/)?\*(?:\.[A-Za-z0-9-]+)?(?::(?:[0-9]{1,5}|\*))?(?:\/.*)?$/;
// Schemes whose documents have no origin of their own to name (data:, blob:,
// filesystem:) or that are not a page at all (javascript:). As a frame
// ancestor each is either meaningless or a door to content nobody chose, so
// none belongs in an allowlist.
const NON_PAGE_SCHEMES = ['data:', 'blob:', 'filesystem:', 'javascript:'];

// null when `value` is a usable frame source, else a sentence saying why not.
function frameSourceError(value) {
  if (typeof value !== 'string') return 'Each frame source must be text.';
  if (!value) return 'A frame source cannot be empty.';
  if (value.length > FRAME_SOURCE_MAX) return 'A frame source can have at most ' + FRAME_SOURCE_MAX + ' characters.';
  const shown = JSON.stringify(value.length > 60 ? value.slice(0, 60) + '…' : value);
  if (FRAME_SOURCE_BAD_CHARS.test(value)) {
    return shown + ' contains a space, a ";", a ",", a quote, a backslash or a control character.';
  }
  if (!SCHEME_SOURCE_RE.test(value) && !HOST_SOURCE_RE.test(value)) {
    return shown + ' is not a frame source. Use a scheme such as "vscode-webview:" or an origin such as "http://127.0.0.1:*".';
  }
  if (WIDE_SCHEMES.includes(value.toLowerCase()) || WILDCARD_HOST_RE.test(value)) {
    return shown + ' would let every site show the dashboard. Name a host, such as "http://localhost:*".';
  }
  if (NON_PAGE_SCHEMES.includes(value.toLowerCase())) {
    return shown + ' cannot name a page that shows the dashboard. Use a scheme such as "vscode-webview:" or an origin.';
  }
  // frame-ancestors compares the source with the framing page's origin, so a
  // path ("http://localhost:3000/tools/") can match no page at all. Refused,
  // not stripped: stripping would allow the whole origin, which is more than
  // the user wrote. A bare "/" after the host is the origin itself.
  const afterScheme = value.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '');
  const slash = afterScheme.indexOf('/');
  if (slash !== -1 && slash < afterScheme.length - 1) {
    const origin = value.slice(0, value.length - (afterScheme.length - slash));
    return shown + ' has a path. A frame rule matches the page\'s origin only, so use "' + origin + '".';
  }
  return null;
}

// The usable entries of a stored list, distinct and at most MAX_FRAME_SOURCES,
// or null when the value is not an array (merge() then uses the default
// list). An entry that fails frameSourceError() is dropped, not the whole
// list: a hand-edited file with one bad line keeps the rest.
function cleanFrameSources(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const entry of value) {
    if (frameSourceError(entry) === null && !out.includes(entry)) out.push(entry);
    if (out.length >= MAX_FRAME_SOURCES) break;
  }
  return out;
}

// The save-side check for a POSTed `framing` value: null when it may be
// merged, else the error to send back. Stricter than the load side on
// purpose. A hand-edited file is cleaned, because the server must start; a
// POST is refused, so the person who typed the bad entry sees which one it
// was rather than finding it silently gone.
function framingPatchError(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'framing must be an object.';
  if ('allow' in value && typeof value.allow !== 'boolean') return 'framing.allow must be true or false.';
  if ('sources' in value) {
    if (!Array.isArray(value.sources)) return 'framing.sources must be a list.';
    if (value.sources.length > MAX_FRAME_SOURCES) return 'framing.sources can have at most ' + MAX_FRAME_SOURCES + ' entries.';
    for (const entry of value.sources) {
      const err = frameSourceError(entry);
      if (err) return err;
    }
  }
  return null;
}

// Values whose default is not a plain scalar or a nested group of scalars get
// their own cleaner, keyed by path. Each returns null for a value of the
// wrong type, and merge() then uses the default. framing.allow needs none: its
// default is a boolean, so merge()'s typeof test already reads a stored
// "true", 1 or null as false.
const CLEANERS = {
  'hibearnate.columns': cleanColumnKeys,
  'hibearnate.freshMinutes': cleanFreshMinutes,
  'framing.sources': cleanFrameSources,
  'extensions.enabled': cleanExtensionNames,
  'extensions.readSecurity': cleanExtensionNames,
  'extensions.write': cleanExtensionNames,
};

// The save-side check for a POSTed `extensions` value: null when it may be
// merged, else the error to send back. Like framingPatchError(), stricter than
// the load side: a hand-edited file is cleaned so the server can start, but a
// POST with a list that is not a list of names is refused, so the caller sees
// a failed save rather than an extension that was silently not turned on.
const EXTENSION_LISTS = ['enabled', 'readSecurity', 'write'];
function extensionsPatchError(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'extensions must be an object.';
  for (const key of EXTENSION_LISTS) {
    if (!(key in value)) continue;
    const list = value[key];
    const clean = cleanExtensionNames(list);
    if (clean === null || clean.length !== list.length) {
      return 'extensions.' + key + ' must be a list of extension names (lower-case letters, digits and hyphens), each one once.';
    }
  }
  return null;
}

// Background poll can't go below the usage module's own fetch throttle.
const MIN_POLL_MS = 5 * 60 * 1000;
// Nor above a day. The ceiling is not about usefulness: setInterval() cannot
// hold a delay past 2^31-1 ms (about 24.8 days) and does not refuse one, it
// warns (TimeoutOverflowWarning) and runs the timer every 1 ms instead. A value
// past that limit used to be saved as sent, and the server then called
// usage.maybeRefresh() about a thousand times a second until the setting
// changed. The dialog's longest choice is far below this.
const MAX_POLL_MS = 24 * 60 * 60 * 1000;

// The poll interval held to [MIN_POLL_MS, MAX_POLL_MS]. Applied on load as well
// as on save, so a hand-edited file cannot start the same 1 ms timer at boot.
function clampPollMs(ms) {
  if (typeof ms !== 'number' || !isFinite(ms)) return DEFAULTS.usagePoll.intervalMs;
  return Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, Math.round(ms)));
}

// A stored or posted settings object, merged over DEFAULTS and with the poll
// interval clamped. The one normalizer both the load and the save path use.
function normalize(raw) {
  const out = merge(DEFAULTS, raw);
  out.usagePoll.intervalMs = clampPollMs(out.usagePoll.intervalMs);
  return out;
}

// Whitelist-merge: only keys present in DEFAULTS are honored, so a hand-edited
// or stale file can't inject arbitrary state. The Hibearnate values need the
// CLEANERS branch: typeof [] and typeof null are both 'object', so the typeof
// test below would let null or a plain object through where a list belongs,
// and recursing into the freshMinutes default ({}) would whitelist every
// column key away.
function merge(defaults, incoming, prefix) {
  const out = {};
  for (const key of Object.keys(defaults)) {
    const def = defaults[key];
    const val = incoming ? incoming[key] : undefined;
    const cleaner = CLEANERS[(prefix ? prefix + '.' : '') + key];
    if (cleaner) {
      const clean = cleaner(val);
      out[key] = clean === null ? JSON.parse(JSON.stringify(def)) : clean;
    } else if (def && typeof def === 'object' && !Array.isArray(def)) {
      out[key] = merge(def, val, key);
    } else if (typeof val === typeof def && val !== undefined) {
      out[key] = val;
    } else {
      out[key] = def;
    }
  }
  return out;
}

// One settings store: { getSettings, updateSettings, saveError } over `file`,
// or over memory alone when `file` is null. The server uses the default store below,
// on data/settings.json. A test of the HTTP routes passes its own in-memory
// store to server.js's createServer(), so a POST /api/settings there can never
// write the real file. `write` is atomicWrite() unless a test passes its own.
//
// A write that fails does not undo the change (issue #79): for a setting the
// user turned off, the change in the running server is the safe direction. But
// it is not silent either. It used to be, and an extension, a permission or a
// frame rule the user had turned off came back at the next start with nothing
// ever having said so. saveError() is the error code of the last
// updateSettings(), or null when its write worked (or there is no file). The
// caller has to ask, because the return value is the settings alone, and some
// callers have nobody to tell. The log line is written here for them all. It
// has the code only: an error's message can hold the path, and a setting's
// value has no place in a log.
function createSettingsStore(file, write) {
  const save = write || atomicWrite;
  let current = normalize(file ? readJsonSafe(file, {}) : {});
  let lastError = null;
  return {
    getSettings() {
      return current;
    },
    updateSettings(patch) {
      current = normalize(Object.assign({}, flatten(current, patch)));
      lastError = null;
      if (file) {
        try {
          save(file, current);
        } catch (err) {
          lastError = err && typeof err.code === 'string' && err.code ? err.code : 'UNKNOWN';
          // eslint-disable-next-line no-console
          console.error('[settings] ' + path.basename(file) + ' could not be written (' + lastError + '). The settings are in effect until the server stops.');
        }
      }
      return current;
    },
    saveError() {
      return lastError;
    },
  };
}

// The default store is built on first use, not at require time. Requiring this
// module used to read data/settings.json at once, so anything that required
// server.js (a route test included) read the real file whether it used the
// settings or not.
let defaultStore = null;
function store() {
  if (!defaultStore) defaultStore = createSettingsStore(SETTINGS_FILE);
  return defaultStore;
}

function getSettings() {
  return store().getSettings();
}

function updateSettings(patch) {
  return store().updateSettings(patch);
}

function saveError() {
  return store().saveError();
}

// Shallow-merge a patch over current settings one level deep, so a POST like
// {usagePoll: {enabled: true}} doesn't wipe intervalMs.
function flatten(current, patch) {
  const out = {};
  for (const key of Object.keys(DEFAULTS)) {
    const def = DEFAULTS[key];
    if (def && typeof def === 'object' && !Array.isArray(def)) {
      out[key] = Object.assign({}, current[key], patch && patch[key]);
    } else {
      out[key] = patch && key in patch ? patch[key] : current[key];
    }
  }
  return out;
}

module.exports = {
  getSettings, updateSettings, saveError, createSettingsStore, cleanColumnKeys, cleanFreshMinutes, merge, clampPollMs,
  frameSourceError, cleanFrameSources, framingPatchError, extensionsPatchError, EXTENSION_LISTS,
  DEFAULTS, FRESH_CHOICES, MIN_POLL_MS, MAX_POLL_MS, MAX_FRAME_SOURCES,
};
