'use strict';

// Tests for the settings whitelist-merge (lib/settings.js), pinned for the
// first array-valued setting: the Hibearnate watched columns (issue #42).
//
// merge() used to accept any value whose typeof matched the default, and
// typeof null, typeof [] and typeof {} are all 'object'. A hand-edited
// settings.json could then hand the lease code null or an object where a list
// of keys belongs. These tests call the pure functions, and settings stores
// that live in memory or in a fresh temp folder. Requiring the module no
// longer reads data/settings.json (the default store is built on first use),
// and nothing here calls the default store.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const s = require('../lib/settings');

test('no saved value: only Working is watched', () => {
  assert.deepStrictEqual(s.merge(s.DEFAULTS, {}).hibearnate.columns, ['working']);
  assert.deepStrictEqual(s.merge(s.DEFAULTS, { hibearnate: {} }).hibearnate.columns, ['working']);
});

test('the default list is a copy, so a caller cannot change DEFAULTS', () => {
  const out = s.merge(s.DEFAULTS, {});
  out.hibearnate.columns.push('merging');
  assert.deepStrictEqual(s.DEFAULTS.hibearnate.columns, ['working']);
});

test('a value of the wrong type falls back to the default, not through', () => {
  for (const bad of [null, {}, 'working', 7, true]) {
    assert.deepStrictEqual(s.merge(s.DEFAULTS, { hibearnate: { columns: bad } }).hibearnate.columns, ['working'], JSON.stringify(bad));
  }
});

test('an empty list is kept: it means "watch nothing"', () => {
  assert.deepStrictEqual(s.merge(s.DEFAULTS, { hibearnate: { columns: [] } }).hibearnate.columns, []);
});

test('entries that are not column keys are dropped, and duplicates folded', () => {
  const out = s.merge(s.DEFAULTS, { hibearnate: { columns: ['merging', 'merging', 3, null, '', 'Has Space', '../x', 'working'] } });
  assert.deepStrictEqual(out.hibearnate.columns, ['merging', 'working']);
});

test('cleanColumnKeys tells a wrong type (null) from an empty list', () => {
  assert.strictEqual(s.cleanColumnKeys('working'), null);
  assert.strictEqual(s.cleanColumnKeys(undefined), null);
  assert.deepStrictEqual(s.cleanColumnKeys([]), []);
  assert.deepStrictEqual(s.cleanColumnKeys(['merging_2']), ['merging_2']);
});

test('no saved windows: the map is empty, and the default is a fresh copy', () => {
  const out = s.merge(s.DEFAULTS, {});
  assert.deepStrictEqual(out.hibearnate.freshMinutes, {});
  out.hibearnate.freshMinutes.merging = 60;
  assert.deepStrictEqual(s.DEFAULTS.hibearnate.freshMinutes, {});
});

test('windows keep only offered values for well-formed keys', () => {
  const out = s.merge(s.DEFAULTS, { hibearnate: { freshMinutes: {
    merging: 60, working: 1440, odd: 45, neg: -60, str: '60', 'Has Space': 60,
  } } });
  assert.deepStrictEqual(out.hibearnate.freshMinutes, { merging: 60, working: 1440 });
});

test('windows of the wrong type fall back to the empty map', () => {
  for (const bad of [null, [], 'x', 60]) {
    assert.deepStrictEqual(s.merge(s.DEFAULTS, { hibearnate: { freshMinutes: bad } }).hibearnate.freshMinutes, {}, JSON.stringify(bad));
  }
});

test('prototype member names are never keys, in either Hibearnate value', () => {
  // JSON.parse makes __proto__ an own key, as a hand-edited file would.
  const raw = JSON.parse('{"hibearnate":{"columns":["__proto__","constructor","working"],"freshMinutes":{"__proto__":60,"constructor":60,"merging":60}}}');
  const out = s.merge(s.DEFAULTS, raw);
  assert.deepStrictEqual(out.hibearnate.columns, ['working']);
  assert.deepStrictEqual(Object.keys(out.hibearnate.freshMinutes), ['merging']);
  assert.strictEqual(Object.getPrototypeOf(out.hibearnate.freshMinutes), Object.prototype);
});

test('the dialog choices are the ones the server keeps', () => {
  assert.deepStrictEqual(s.FRESH_CHOICES, [30, 60, 120, 180, 360, 720, 1440]);
  // public/app.js mirrors the list; a drift there is caught by reading it.
  const app = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(app, /const FRESH_CHOICES = \[30, 60, 120, 180, 360, 720, 1440\];/);
  // The dialog's default must be the server's: watchedWindows() leaves a
  // column at FRESH_DEFAULT out of the saved map, so a drift here would turn
  // a picked window into the server's other default without a word.
  const fresh = require('../lib/hibearnate').FRESH_MS / 60000;
  assert.ok(s.FRESH_CHOICES.includes(fresh), 'the default must be one of the choices');
  assert.ok(app.includes('const FRESH_DEFAULT = ' + fresh + ';'), 'public/app.js FRESH_DEFAULT must equal FRESH_MS in minutes (' + fresh + ')');
});

test('the other settings still merge as before', () => {
  const out = s.merge(s.DEFAULTS, { selfEnd: { enabled: true }, usagePoll: { enabled: 'yes' }, extra: 1 });
  assert.strictEqual(out.selfEnd.enabled, true);
  assert.strictEqual(out.usagePoll.enabled, false);
  assert.strictEqual(out.usagePoll.intervalMs, 600000);
  assert.strictEqual('extra' in out, false);
});

// setInterval() turns a delay past 2^31-1 ms into 1 ms, so an unbounded
// intervalMs made the usage poll spin. clampPollMs is the bound.
test('the usage poll interval is held between the floor and a day', () => {
  assert.equal(s.clampPollMs(1e15), s.MAX_POLL_MS, 'far past the timer limit');
  assert.equal(s.clampPollMs(2147483648), s.MAX_POLL_MS, 'one past the timer limit');
  assert.equal(s.clampPollMs(0), s.MIN_POLL_MS);
  assert.equal(s.clampPollMs(-5), s.MIN_POLL_MS);
  assert.equal(s.clampPollMs(600000), 600000, 'a dialog choice is kept');
  assert.ok(s.MAX_POLL_MS < 2147483647, 'the ceiling itself fits in a timer');
});

test('a poll interval that is not a number falls back to the default', () => {
  for (const bad of [NaN, Infinity, '600000', null, undefined]) {
    assert.equal(s.clampPollMs(bad), s.DEFAULTS.usagePoll.intervalMs, String(bad));
  }
});

// A settings file in a fresh temp folder, never data/settings.json.
function tempSettingsFile(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asd-settings-'));
  const file = path.join(dir, 'settings.json');
  if (content !== undefined) fs.writeFileSync(file, JSON.stringify(content));
  return { dir, file };
}

test('the poll interval is clamped on save and on load', () => {
  const mem = s.createSettingsStore(null);
  assert.equal(mem.updateSettings({ usagePoll: { intervalMs: 1e15 } }).usagePoll.intervalMs, s.MAX_POLL_MS, 'save');
  assert.equal(mem.updateSettings({ usagePoll: { intervalMs: 1 } }).usagePoll.intervalMs, s.MIN_POLL_MS, 'save, floor');
  const t = tempSettingsFile({ usagePoll: { enabled: true, intervalMs: 1e15 } });
  try {
    assert.equal(s.createSettingsStore(t.file).getSettings().usagePoll.intervalMs, s.MAX_POLL_MS, 'load');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('an in-memory settings store never writes a file', () => {
  const t = tempSettingsFile();
  try {
    const mem = s.createSettingsStore(null);
    mem.updateSettings({ selfEnd: { enabled: true } });
    assert.strictEqual(mem.getSettings().selfEnd.enabled, true);
    assert.deepStrictEqual(fs.readdirSync(t.dir), []);
    // And a store on a file does write it, so the check above means something.
    const onFile = s.createSettingsStore(t.file);
    onFile.updateSettings({ selfEnd: { enabled: true } });
    assert.strictEqual(JSON.parse(fs.readFileSync(t.file, 'utf8')).selfEnd.enabled, true);
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

// ---------- the frame rule (settings.framing) ----------

const FRAME_DEFAULTS = ['vscode-webview:', 'http://127.0.0.1:*', 'http://localhost:*'];

test('framing is off by default, with the VS Code and loopback list', () => {
  const out = s.merge(s.DEFAULTS, {});
  assert.strictEqual(out.framing.allow, false);
  assert.deepStrictEqual(out.framing.sources, FRAME_DEFAULTS);
  out.framing.sources.push('x:');
  assert.deepStrictEqual(s.DEFAULTS.framing.sources, FRAME_DEFAULTS, 'the default list is a copy');
});

test('a stored allow that is not a boolean reads as off', () => {
  for (const bad of ['true', 1, null, {}, []]) {
    assert.strictEqual(s.merge(s.DEFAULTS, { framing: { allow: bad } }).framing.allow, false, JSON.stringify(bad));
  }
  assert.strictEqual(s.merge(s.DEFAULTS, { framing: { allow: true } }).framing.allow, true);
});

test('scheme and host sources are accepted', () => {
  for (const good of FRAME_DEFAULTS.concat(['https://*.example.com', 'example.com:8080',
    'http://localhost:3000/', 'https://example.com', 'file:', '*.example.com',
    'https://*.example.co.uk:*'])) {
    assert.strictEqual(s.frameSourceError(good), null, good);
  }
});

// frame-ancestors matches the framing page's origin, never its path, so a
// source with a path can match nothing. Refuse it rather than strip the path,
// which would allow more than the user wrote.
test('a host source with a path is refused, with the origin to use instead', () => {
  for (const v of ['http://localhost:3000/tools/', 'https://example.com/a', '*.example.com/x']) {
    assert.match(String(s.frameSourceError(v)), /origin only/, v);
  }
});

test('a scheme that cannot name a framing page is refused', () => {
  for (const v of ['data:', 'blob:', 'filesystem:', 'javascript:', 'JavaScript:']) {
    assert.match(String(s.frameSourceError(v)), /cannot name a page/, v);
  }
});

// Valid CSP, but each names every site, which would make the allowlist no
// allowlist at all. A source scoped to one domain ("*.example.com") is kept.
test('a source that would let every site frame the dashboard is refused', () => {
  for (const wide of ['*', 'http:', 'https:', 'HTTPS:', 'ws:', 'wss:', 'https://*', 'http://*:*',
    '*:8080', 'https://*/path', '*.com', 'https://*.com', 'http://*.org:*', '*.com/path']) {
    assert.match(String(s.frameSourceError(wide)), /every site/, wide);
  }
  const out = s.merge(s.DEFAULTS, { framing: { allow: true, sources: ['https:', 'vscode-webview:', '*'] } });
  assert.deepStrictEqual(out.framing.sources, ['vscode-webview:'], 'dropped on load as well');
});

test('an entry that is not a valid frame source is refused', () => {
  const bad = ['a b', 'http://x ', 'x;script-src *', 'a,b', "'self'", '"x"', 'x`y', 'a\\b',
    'http://x\r\nSet-Cookie: a=b', 'x\u0000', 'x\u007f', 'http://exa_mple.com', 'http://x:99999999',
    'a'.repeat(201), '', 7, null, {}];
  for (const v of bad) assert.notStrictEqual(s.frameSourceError(v), null, JSON.stringify(v));
});

test('bad entries are dropped on load, and the good ones kept', () => {
  const out = s.merge(s.DEFAULTS, { framing: { allow: true, sources: ['vscode-webview:', 'a b', 'x;y', 3, 'vscode-webview:', 'http://localhost:*'] } });
  assert.deepStrictEqual(out.framing.sources, ['vscode-webview:', 'http://localhost:*']);
  assert.deepStrictEqual(s.merge(s.DEFAULTS, { framing: { sources: 'vscode-webview:' } }).framing.sources, FRAME_DEFAULTS,
    'a list of the wrong type falls back to the default list');
  assert.deepStrictEqual(s.merge(s.DEFAULTS, { framing: { sources: [] } }).framing.sources, [],
    'an empty list is kept: only the dashboard itself');
  const many = Array.from({ length: s.MAX_FRAME_SOURCES + 5 }, (_, i) => 'http://h' + i + ':*');
  assert.strictEqual(s.merge(s.DEFAULTS, { framing: { sources: many } }).framing.sources.length, s.MAX_FRAME_SOURCES);
});

test('a framing patch with a bad entry or a bad allow is refused on save', () => {
  assert.strictEqual(s.framingPatchError({ allow: true, sources: FRAME_DEFAULTS }), null);
  assert.strictEqual(s.framingPatchError({ allow: false }), null);
  assert.match(s.framingPatchError({ allow: true, sources: ['ok:', 'a b'] }), /"a b"/);
  assert.match(s.framingPatchError({ allow: 'yes' }), /true or false/);
  assert.match(s.framingPatchError({ sources: 'vscode-webview:' }), /list/);
  for (const bad of [null, 'x', [], 3]) assert.match(s.framingPatchError(bad), /object/, JSON.stringify(bad));
  const many = Array.from({ length: s.MAX_FRAME_SOURCES + 1 }, (_, i) => 'http://h' + i + ':*');
  assert.match(s.framingPatchError({ sources: many }), /at most/);
});

test('a framing save keeps the list when only allow is sent', () => {
  const mem = s.createSettingsStore(null);
  mem.updateSettings({ framing: { allow: true, sources: ['vscode-webview:'] } });
  const out = mem.updateSettings({ framing: { allow: false } });
  assert.strictEqual(out.framing.allow, false);
  assert.deepStrictEqual(out.framing.sources, ['vscode-webview:']);
});
