'use strict';

// How the server reads the address of a request (issue #88). url.parse() did
// this until Node deprecated it (DEP0169). The expected values below are what
// url.parse(target, true) gave, written out, so that this file does not call
// the deprecated function either.
//
// The cases that matter are the ones where `new URL()` alone gives another
// answer: it resolves ".." in a path, and it takes "//name/x" for a host.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { readTarget } = require('../server');

const ROOT = path.join(__dirname, '..');
const q = (values) => Object.assign(Object.create(null), values);

const CASES = [
  // The ordinary ones.
  ['/', '/', {}],
  ['/api/board?light=1', '/api/board', { light: '1' }],
  ['/api/board?project=C%3A%5Cdemo%5Cone&light=1', '/api/board', { project: 'C:\\demo\\one', light: '1' }],
  ['/api/search?q=upload+limit', '/api/search', { q: 'upload limit' }],
  // An encoded path stays encoded: the routes decode it, and answer 400 to a
  // part that cannot be decoded.
  ['/api/cards/a%2Fb', '/api/cards/a%2Fb', {}],
  ['/api/cards/%E0%A4%A', '/api/cards/%E0%A4%A', {}],
  // A key two times is an array, a key with no value is ''.
  ['/api/board?project=a&project=b', '/api/board', { project: ['a', 'b'] }],
  ['/api/search?q', '/api/search', { q: '' }],
  ['/api/search?q=%zz', '/api/search', { q: '%zz' }],
  ['/?', '/', {}],
  // What comes after a # is not for the server.
  ['/api/board#x?light=1', '/api/board', {}],
  ['/api/board?light=1#x', '/api/board', { light: '1' }],
  // ".." is left in the path, in each spelling, for serveStatic() to refuse.
  ['/../server.js', '/../server.js', {}],
  ['/..\\server.js', '/../server.js', {}],
  ['/%2e%2e/server.js', '/%2e%2e/server.js', {}],
  ['/x/../api/board', '/x/../api/board', {}],
  // Two slashes do not start a host name.
  ['//api/board', '//api/board', {}],
  ['//evil.example/api/board', '//evil.example/api/board', {}],
  // A whole address, as a client sends it to a proxy.
  ['http://127.0.0.1:4787/api/board?light=1', '/api/board', { light: '1' }],
  ['http://127.0.0.1:4787/../server.js', '/../server.js', {}],
  ['HTTP://x/api/board', '/api/board', {}],
  // No path at all: url.parse() gave null, and the route read that as "/".
  ['http://127.0.0.1:4787', '/', {}],
  ['http://127.0.0.1:4787?light=1', '/', { light: '1' }],
  // OPTIONS *
  ['*', '*', {}],
];

test('a request address is read as url.parse() read it', () => {
  for (const [target, pathname, query] of CASES) {
    const r = readTarget(target);
    assert.strictEqual(r.pathname, pathname, target);
    assert.deepStrictEqual(r.query, q(query), target);
  }
});

test('an address that cannot be read throws, which the listener answers with a 400', () => {
  for (const target of ['http://[bad/x', 'http://[::1/api/board']) {
    assert.throws(() => readTarget(target), TypeError, target);
  }
});

// In a child process, because Node prints a deprecation once per process and
// the runner's own process may have printed it, or run with other flags.
// --pending-deprecation makes Node 18 to 22 warn too: only Node 24 does so
// without a flag.
test('a request gives no deprecation warning', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asd-target-'));
  const file = path.join(dir, 'child.js');
  fs.writeFileSync(file, `
'use strict';
const http = require('http');
const path = require('path');
const { EventEmitter } = require('events');
const root = process.argv[2];
if (process.argv[3] === 'control') require('url').parse('/x', true);
const { Store } = require(path.join(root, 'lib/store'));
const settingsLib = require(path.join(root, 'lib/settings'));
const { createServer } = require(path.join(root, 'server'));
const app = createServer({
  store: new Store({ files: false }),
  issueStore: Object.assign(new EventEmitter(), { list: () => [], openCount: () => 0, flushSync() {} }),
  settings: settingsLib.createSettingsStore(null),
  usage: { maybeRefresh() {}, getSnapshot() { return {}; }, async fetchUsage() { return {}; }, MIN_INTERVAL_MS: 300000 },
  repo: { webUrl: () => null, webUrlAsync: async () => null },
  skipPrompts: { hasPendingSkip: () => false }, background: false, extensions: false,
});
app.listen(0, '127.0.0.1', () => {
  const port = app.server.address().port;
  http.get({ host: '127.0.0.1', port, path: '/api/health?x=1', agent: false }, (res) => {
    res.resume();
    res.on('end', () => { console.log('answered ' + res.statusCode); app.close(() => process.exit(0)); });
  });
});
`);
  try {
    const run = (arg) => spawnSync(process.execPath, ['--pending-deprecation', file, ROOT, arg], { encoding: 'utf8', timeout: 30000 });
    // The control proves that this Node, run this way, prints the warning.
    const control = run('control');
    assert.match(control.stderr, /DEP0169/, 'the control warns: ' + control.stderr);
    const r = run('');
    assert.strictEqual(r.stdout.trim(), 'answered 200', r.stderr);
    assert.strictEqual(r.stderr, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
