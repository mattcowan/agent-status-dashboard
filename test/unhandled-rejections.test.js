'use strict';

// A rejected promise that nobody handles (issue #77). Node raises it as an
// uncaught exception, and the handler for those saves the board and ends the
// process: one background request of one extension, failing after its route had
// answered, took the dashboard down for every session. Now the server logs it
// and goes on, and turns the extension off when it can tell which one it was.
//
// The server under test runs in a CHILD process. The subject is what the
// process does, and a rejection with no handler in this one would fail the
// test runner, whatever server.js does about it. The child is built like the
// server of test/extensions.test.js: a Store with { files: false }, in-memory
// settings, extensions written to a temp folder, no background work.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { fork } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SECRET = 'sk-test-floating-0123456789';

let tmpDir = null;
let childFile = null;
let extDir = null;

// What the child runs. It takes orders over the IPC channel for the faults
// that have to come from the server's own code.
const CHILD = `
'use strict';
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const [root, dir] = process.argv.slice(2);
const { Store } = require(path.join(root, 'lib/store'));
const settingsLib = require(path.join(root, 'lib/settings'));
const { createServer, installFaultHandlers } = require(path.join(root, 'server'));
const store = new Store({ files: false });
let pending = false;
store._scheduleSave = () => { pending = true; };
store.hasPendingSave = () => pending;
store.flushSync = () => { pending = false; fs.appendFileSync(path.join(dir, 'saved.txt'), 'board\\n'); };
const issueStore = Object.assign(new EventEmitter(), { list: () => [], openCount: () => 0, flushSync() { fs.appendFileSync(path.join(dir, 'saved.txt'), 'issues\\n'); } });
const app = createServer({
  store: store, issueStore: issueStore, settings: settingsLib.createSettingsStore(null),
  usage: { maybeRefresh() {}, getSnapshot() { return {}; }, async fetchUsage() { return {}; }, MIN_INTERVAL_MS: 300000 },
  repo: { webUrl: () => null, webUrlAsync: async () => null },
  skipPrompts: { hasPendingSkip: () => false }, background: false,
  extensions: { dir: path.join(dir, 'extensions'), dataDir: path.join(dir, 'data'), env: { FLOAT_KEY: '${SECRET}' } },
});
installFaultHandlers();
const orders = {
  dirty() { pending = true; },
  reject() { Promise.reject(new Error('core background work failed')); },
  odd() {
    Promise.reject();
    Promise.reject(Object.create(null));
    Promise.reject({ get message() { throw new Error('a getter that throws'); } });
    Promise.reject('line one\\nline two');
  },
  // Reject, from the server's own code, a promise that an extension made.
  outside() { global.heldRejects.forEach((reject) => reject(new Error('rejected from outside with ${SECRET}'))); },
  throw() { setTimeout(() => { throw new Error('a real exception'); }, 0); },
  // The store's own save code, with a disk that refuses the first write.
  busy() {
    delete store._scheduleSave; delete store.hasPendingSave; delete store.flushSync;
    let refused = false;
    store._writeFiles = () => {
      if (!refused) { refused = true; throw new Error('EBUSY'); }
      fs.appendFileSync(path.join(dir, 'saved.txt'), 'second try\\n');
    };
    store._scheduleSave();
    Promise.reject(new Error('failed while the disk was busy'));
  },
};
process.on('message', (m) => { orders[m](); process.send('did ' + m); });
app.listen(0, '127.0.0.1', () => process.send({ port: app.server.address().port }));
`;

// One extension with every way to leave a promise behind.
const FLOATER = `
'use strict';
module.exports.activate = function (api) {
  const key = api.secret('FLOAT_KEY');
  api.route('GET', '/ping', (ctx) => ctx.json(200, { ok: true }));
  // Starts work, answers at once, and the work fails later: the issue's case.
  api.route('GET', '/start', (ctx) => {
    setTimeout(() => { Promise.reject(new Error('the background request\\nfailed with ' + key)); }, 20);
    ctx.json(200, { started: true });
  });
  api.route('GET', '/start-slow', (ctx) => {
    setInterval(() => { Promise.reject(new Error('old work failed with ' + key)); }, 60).unref();
    ctx.json(200, { started: true });
  });
  api.route('GET', '/throw', (ctx) => {
    setTimeout(() => { throw new Error('the timer failed with ' + key); }, 20);
    ctx.json(200, { started: true });
  });
  api.route('GET', '/hold', (ctx) => {
    global.heldRejects = global.heldRejects || [];
    new Promise((resolve, reject) => { global.heldRejects.push(reject); });
    ctx.json(200, { held: true });
  });
};
`;
const AT_LOAD = "'use strict';\nmodule.exports.activate = function () { Promise.reject(new Error('failed while it started')); };\n";
const AT_CLOSE = "'use strict';\nmodule.exports.activate = function () { return { dispose() { Promise.reject(new Error('failed while it closed')); } }; };\n";

test.before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asd-reject-'));
  childFile = path.join(tmpDir, 'child.js');
  extDir = path.join(tmpDir, 'extensions');
  fs.writeFileSync(childFile, CHILD);
  const write = (name, files) => {
    fs.mkdirSync(path.join(extDir, name), { recursive: true });
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(extDir, name, file), text);
  };
  write('floater', { 'extension.json': JSON.stringify({ secrets: ['FLOAT_KEY'] }), 'server.js': FLOATER });
  write('atload', { 'server.js': AT_LOAD });
  write('atclose', { 'server.js': AT_CLOSE });
});

test.after(() => { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); });

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A running child server: { get, enable, state, order, log(), saved(), exit, stop }.
async function start() {
  try { fs.unlinkSync(path.join(tmpDir, 'saved.txt')); } catch (_) { /* first run */ }
  const child = fork(childFile, [ROOT, tmpDir], { silent: true });
  let out = '';
  child.stderr.on('data', (d) => { out += d; });
  const exit = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  const port = await new Promise((resolve, reject) => {
    child.once('message', (m) => resolve(m.port));
    child.once('exit', () => reject(new Error('the child did not start: ' + out)));
  });
  const send = (method, urlPath, body) => new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : '';
    const req = http.request({
      host: '127.0.0.1', port: port, method: method, path: urlPath, agent: false,
      headers: { host: '127.0.0.1:' + port, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(payload);
  });
  return {
    get: (p) => send('GET', p),
    enable: (names) => send('POST', '/api/settings', { extensions: { enabled: names } }),
    async state(name) { return (await send('GET', '/api/extensions')).json.extensions.find((x) => x.name === name); },
    order: (what) => new Promise((resolve) => { child.once('message', resolve); child.send(what); }),
    lines: (re) => out.split('\n').filter((l) => re.test(l)),
    log: () => out,
    saved: () => { try { return fs.readFileSync(path.join(tmpDir, 'saved.txt'), 'utf8'); } catch (_) { return ''; } },
    exit: exit,
    async stop() { child.kill(); await exit; },
  };
}

test('a promise a route left behind turns its extension off, and the server goes on', { timeout: 20000 }, async () => {
  const s = await start();
  try {
    await s.enable(['floater']);
    assert.strictEqual((await s.get('/api/ext/floater/start')).status, 200, 'the route had answered');
    await wait(200);
    assert.strictEqual((await s.get('/api/board')).status, 200, 'the board still loads');
    const x = await s.state('floater');
    assert.strictEqual(x.state, 'error');
    assert.match(x.error, /did not wait for.*the background request failed with \[secret\]/);
    assert.strictEqual((await s.get('/api/ext/floater/ping')).status, 503);
    assert.strictEqual(s.lines(/the background request/).length, 1, 'one line in the log: ' + s.log());
    assert.ok(!s.log().includes(SECRET), 'no secret in the log');
    // Off and on again tries again, as after any other error.
    await s.enable([]);
    await s.enable(['floater']);
    assert.strictEqual((await s.get('/api/ext/floater/ping')).status, 200);
  } finally { await s.stop(); }
});

test('so does one that activate() left behind; one from dispose() is only logged', { timeout: 20000 }, async () => {
  const s = await start();
  try {
    await s.enable(['atload', 'atclose']);
    await wait(100);
    assert.strictEqual((await s.state('atload')).state, 'error');
    assert.strictEqual((await s.state('atclose')).state, 'on', 'the other extension is not touched');
    await s.enable([]);
    await wait(100);
    const x = await s.state('atclose');
    assert.strictEqual(x.state, 'off');
    assert.strictEqual(x.error, null);
    assert.strictEqual(s.lines(/\[ext:atclose\].*failed while it closed/).length, 1);
  } finally { await s.stop(); }
});

test('work of an instance that is gone does not turn off the one that replaced it, or fill the log', { timeout: 20000 }, async () => {
  const s = await start();
  try {
    await s.enable(['floater']);
    // An interval that keeps failing: the first failure would turn this
    // instance off, so it is turned off by hand before that.
    await s.get('/api/ext/floater/start-slow');
    await s.enable([]);
    await s.enable(['floater']);
    await wait(400);
    assert.strictEqual((await s.state('floater')).state, 'on');
    assert.strictEqual((await s.get('/api/ext/floater/ping')).status, 200);
    assert.strictEqual(s.lines(/old work failed/).length, 1, 'said once, not at every tick: ' + s.log());
    assert.ok(!s.log().includes(SECRET));
  } finally { await s.stop(); }
});

test('a rejection in the server\'s own code is logged, the board is saved, and the server goes on', { timeout: 20000 }, async () => {
  const s = await start();
  try {
    await s.order('dirty');
    await s.order('reject');
    await wait(100);
    assert.strictEqual((await s.get('/api/board')).status, 200);
    assert.match(s.saved(), /board/);
    const lines = s.lines(/core background work failed/);
    assert.strictEqual(lines.length, 1, s.log());
    assert.match(lines[0], /^\[server\] unhandled rejection: core background work failed \(at .*child\.js/, 'the line says where');
    await s.order('reject');
    await wait(50);
    assert.strictEqual(s.lines(/core background work failed/).length, 1, 'the same line is not repeated within a minute');
  } finally { await s.stop(); }
});

test('a save that fails during a rejection is tried again', { timeout: 20000 }, async () => {
  // The process used to end next, so a dropped save did not matter. Now it
  // goes on, with nothing pending and the change in memory only.
  const s = await start();
  try {
    await s.order('busy');
    await wait(400);
    assert.match(s.saved(), /second try/);
    assert.strictEqual((await s.get('/api/board')).status, 200);
  } finally { await s.stop(); }
});

test('a flush that fails leaves its save pending, in both stores', async () => {
  const { Store } = require('../lib/store');
  const { IssueStore } = require('../lib/issues');
  const board = new Store({ files: false });
  const items = new IssueStore(path.join(tmpDir, 'pending-issues.json'));
  for (const [name, s, write] of [['board', board, '_writeFiles'], ['issues', items, '_write']]) {
    let tries = 0;
    let changes = 0;
    s.on('change', () => { changes++; });
    s[write] = () => { if (++tries === 1) throw new Error('EBUSY'); };
    s._scheduleSave();
    assert.throws(() => s.flushSync(), /EBUSY/, name + ': the caller still hears of it');
    assert.strictEqual(s.hasPendingSave(), true, name);
    await wait(300);
    assert.strictEqual(tries, 2, name + ': tried again once, by itself');
    assert.strictEqual(changes, 1, name + ': the open pages hear of the change');
    assert.strictEqual(s.hasPendingSave(), false, name);
  }
});

test('a reason that is not an Error does not break the handler', { timeout: 20000 }, async () => {
  const s = await start();
  try {
    await s.order('odd');
    await wait(100);
    assert.strictEqual((await s.get('/api/board')).status, 200);
    assert.strictEqual(s.lines(/unhandled rejection: undefined/).length, 1, s.log());
    assert.strictEqual(s.lines(/unhandled rejection: line one line two/).length, 1, 'one line, whatever the text');
  } finally { await s.stop(); }
});

test('one that cannot be traced to an extension still keeps the server up, with no secret in the log', { timeout: 20000 }, async () => {
  const s = await start();
  try {
    await s.enable(['floater']);
    await s.get('/api/ext/floater/hold');
    await s.order('outside');
    await wait(100);
    assert.strictEqual((await s.get('/api/ext/floater/ping')).status, 200);
    assert.strictEqual(s.lines(/rejected from outside with \[secret\]/).length, 1, s.log());
    assert.ok(!s.log().includes(SECRET));
  } finally { await s.stop(); }
});

test('a real uncaught exception still saves the board and ends the process', { timeout: 20000 }, async () => {
  const s = await start();
  await s.order('dirty');
  await s.order('throw');
  assert.strictEqual(await s.exit, 1);
  assert.match(s.saved(), /board/);
  assert.match(s.saved(), /issues/);
  assert.match(s.log(), /\[server\] uncaught: Error: a real exception/);
});

test('a throw from an extension\'s timer ends the process with no secret in the log', { timeout: 20000 }, async () => {
  const s = await start();
  await s.enable(['floater']);
  await s.get('/api/ext/floater/throw');
  assert.strictEqual(await s.exit, 1);
  assert.match(s.log(), /\[server\] uncaught: Error: the timer failed with \[secret\]\r?\n\s+at /, 'the stack is still there');
  assert.ok(!s.log().includes(SECRET), s.log());
  assert.match(s.saved(), /issues/);
});
