'use strict';

// A rejected promise that nobody handles (issue #77). Node raises it as an
// uncaught exception, and the handler for those saves the board and ends the
// process: one background request of one extension, failing after its route had
// answered, took the dashboard down for every session. Now the server logs it
// and goes on, and turns the extension off when it can tell which one it was.
//
// The second half is the same for an error that a timer or an event handler
// throws (issue #81), with one difference: the server goes on only for an
// error that came out of an extension's callback. So those tests come in two
// kinds, and both matter: the error is the extension's, and the server stays;
// the error is the dashboard's while an extension's work is running, and the
// process ends.
//
// What Node tells the two handlers has differed between its versions, so run
// this file on the new one when the version in package.json changes.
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
const issueStore = Object.assign(new EventEmitter(), {
  list: () => [], openCount: () => 0, get: (id) => ({ id: id, kind: 'bug', history: [], sessions: [] }),
  flushSync() { fs.appendFileSync(path.join(dir, 'saved.txt'), 'issues\\n'); },
});
const settings = settingsLib.createSettingsStore(null);
// What a real start finds in data/settings.json.
if (process.env.ASD_TEST_ENABLED) settings.updateSettings({ extensions: { enabled: [process.env.ASD_TEST_ENABLED] } });
store.upsertSession('card-1', 'C:/work/one');
pending = false;
// The store's own save code over a stand-in for the disk.
function realSaves(writeFiles) {
  delete store._scheduleSave; delete store.hasPendingSave; delete store.flushSync;
  store._writeFiles = writeFiles;
}
const app = createServer({
  store: store, issueStore: issueStore, settings: settings,
  usage: { maybeRefresh() {}, getSnapshot() { return {}; }, async fetchUsage() { return {}; }, MIN_INTERVAL_MS: 300000 },
  repo: { webUrl: () => null, webUrlAsync: async () => null },
  skipPrompts: { hasPendingSkip: () => false }, background: false,
  extensions: { dir: path.join(dir, 'extensions'), dataDir: path.join(dir, 'data'), env: { FLOAT_KEY: '${SECRET}' } },
});
installFaultHandlers();
const orders = {
  dirty() { pending = true; },
  failNow() { global.failNow = true; },
  reject() { Promise.reject(new Error('core background work failed')); },
  odd() {
    Promise.reject();
    Promise.reject(Object.create(null));
    Promise.reject({ get message() { throw new Error('a getter that throws'); } });
    Promise.reject('line one\\nline two');
  },
  // Reject, from the server's own code, a promise that an extension made.
  outside() { global.heldRejects.forEach((reject) => reject(new Error('rejected from outside with ${SECRET}'))); },
  // One that nothing ties to an extension: the server made it and rejected it.
  leak() { Promise.reject(new Error('core work failed with ${SECRET}')); },
  throw() { setTimeout(() => { throw new Error('a real exception with ${SECRET}'); }, 0); },
  // A disk that refuses the first write.
  busy() {
    let refused = false;
    realSaves(() => {
      if (!refused) { refused = true; throw new Error('EBUSY'); }
      fs.appendFileSync(path.join(dir, 'saved.txt'), 'second try\\n');
    });
    store._scheduleSave();
    Promise.reject(new Error('failed while the disk was busy'));
  },
  // Faults of the dashboard's own code that an extension's work sets off.
  // After each save, in the store's own timer.
  saveFault() {
    realSaves(() => {});
    store.on('change', () => { throw new Error('the dashboard failed after a save'); });
  },
  // The same, for the save that is tried again after a fault handler's failed.
  retryFault() {
    let refused = false;
    realSaves(() => { if (!refused) { refused = true; throw new Error('EBUSY'); } });
    store.hasPendingSave = () => true; // and no timer, so the handler's flush is the first try
    store.on('change', () => { throw new Error('the dashboard failed after a second save'); });
  },
  // Inside a call that an extension made.
  writeFault() { store.updateCard = () => { throw new Error('the dashboard failed in a write'); }; },
  readFault() { store.getCardAnywhere = () => { throw new Error('the dashboard failed in a read'); }; },
  // When an answer that an extension sent is complete.
  answerFault() {
    app.server.on('request', (req, res) => {
      if (/after-answer/.test(req.url)) res.on('close', () => { throw new Error('the dashboard failed after an answer'); });
    });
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
  // An interval that fails at each tick, but not before the test says so. It
  // fails six times and says that it is over, so a test can count the lines.
  api.route('GET', '/start-slow', (ctx) => {
    let ticks = 0;
    const timer = setInterval(() => {
      if (!global.failNow) return;
      if (++ticks > 6) { clearInterval(timer); api.log('the old work is over'); return; }
      Promise.reject(new Error('old work failed with ' + key));
    }, 20);
    ctx.json(200, { started: true });
  });
  api.route('GET', '/hold', (ctx) => {
    global.heldRejects = global.heldRejects || [];
    new Promise((resolve, reject) => { global.heldRejects.push(reject); });
    ctx.json(200, { held: true });
  });
};
`;
// One extension with every way to throw where nothing catches it (issue #81).
// Each way has a text of its own, so a line in the log belongs to one of them.
const THROWER = `
'use strict';
const { EventEmitter } = require('events');
const fs = require('fs');
const http = require('http');
const net = require('net');
const { Readable } = require('stream');
const { spawn } = require('child_process');
module.exports.activate = function (api) {
  const key = api.secret('FLOAT_KEY');
  const fail = (way) => () => { throw new Error(way + ' failed\\nwith ' + key); };
  const later = (fn) => setTimeout(fn, 10);
  const loop = {}; loop.loop = loop;
  const ways = {
    timeout() { setTimeout(fail('timeout'), 10); },
    // Goes on failing. From the test's word on, six times more.
    interval() {
      let ticks = 0;
      const timer = setInterval(() => {
        if (global.failNow && ++ticks > 6) { clearInterval(timer); api.log('the interval is over'); return; }
        fail('interval')();
      }, 20);
    },
    immediate() { setImmediate(fail('immediate')); },
    tick() { process.nextTick(fail('tick')); },
    microtask() { later(() => queueMicrotask(fail('microtask'))); },
    stream() { Readable.from(['a', 'b']).on('data', fail('stream')); },
    emitter() { const e = new EventEmitter(); e.on('x', fail('emitter')); later(() => e.emit('x')); },
    file() { fs.readFile(__filename, fail('file')); },
    socket() {
      const s = net.createServer((c) => { s.close(); c.end('hello'); }).listen(0, '127.0.0.1', () => {
        net.connect(s.address().port, '127.0.0.1').on('data', fail('socket'));
      });
    },
    child() { spawn(process.execPath, ['-e', '0']).on('exit', fail('child')); },
    // No handler of the extension runs at all, and the stack is Node's only.
    refused() { http.get({ host: '127.0.0.1', port: 1 }); },
    subfolder() { require('./deep/inner/fail').start('subfolder', key); },
    dependency() { require('failing-dep').start('dependency', key); },
    text() { later(() => { throw 'text failed with ' + key; }); },
    nothing() { later(() => { throw undefined; }); },
    nostack() { later(() => { const e = new Error('nostack failed with ' + key); delete e.stack; e.stack = undefined; throw e; }); },
    restacked() { later(() => { const e = new Error('restacked failed with ' + key); e.stack = 'Error\\n    at ' + key + ' (/elsewhere/x.js:1:2)'; throw e; }); },
    hostile() { later(() => { throw { get message() { throw new Error('a'); }, get stack() { throw new Error('b'); } }; }); },
    // Bad input to the api: the throw is in a file of the dashboard, and the
    // fault is still the extension's.
    badroute() { later(() => api.route('badroute', '/x', () => {})); },
    badpatch() { later(() => api.write.updateIssue('item-1', { get title() { throw new Error('badpatch failed'); } })); },
    // A function of the api is the callback itself, so no file of the
    // extension is in the stack.
    directsecret() { setTimeout(api.secret, 10, 'NOPE'); },
    directfile() { setTimeout(api.data.file('k').write, 10, loop); },
    directread() { setTimeout(api.read.card, 10, 'card-1'); },
  };
  api.route('GET', '/ping', (ctx) => ctx.json(200, { ok: true }));
  api.route('GET', '/go/:way', (ctx) => { ways[ctx.params.way](); ctx.json(200, { started: true }); });
  // An answer that cannot be sent, from a callback.
  api.route('GET', '/badanswer', (ctx) => new Promise(() => { later(() => ctx.json(200, loop)); }));
  api.route('GET', '/directanswer', (ctx) => new Promise(() => { setTimeout(ctx.json, 10, 200, loop); }));
  api.route('GET', '/directsend', (ctx) => { const s = ctx.stream(); setTimeout(s.send, 10, 'x', loop); return new Promise(() => {}); });
  api.route('GET', '/signal', (ctx) => new Promise(() => { ctx.signal.addEventListener('abort', fail('signal')); api.log('waiting'); }));
  // What sets off a fault of the dashboard's own.
  api.route('GET', '/note', (ctx) => { later(() => api.write.setCardNote('card-1', 'a note')); ctx.json(200, {}); });
  api.route('GET', '/after-answer', (ctx) => new Promise((resolve) => { later(() => { ctx.json(200, {}); resolve(); }); }));
  api.route('GET', '/borrow', (ctx) => { setTimeout(require(${JSON.stringify(path.join(ROOT, 'lib', 'search.js'))}).search, 10); ctx.json(200, {}); });
};
`;
const FAIL_MODULE = "'use strict';\nexports.start = (way, key) => { setTimeout(() => { throw new Error(way + ' failed with ' + key); }, 10); };\n";
const AT_START = "'use strict';\nmodule.exports.activate = function () { setTimeout(() => { throw new Error('failed at each start'); }, 10); };\n";
const AT_LOAD = "'use strict';\nmodule.exports.activate = function () { Promise.reject(new Error('failed while it started')); };\n";
const AT_CLOSE = "'use strict';\nmodule.exports.activate = function () { return { dispose() { Promise.reject(new Error('failed while it closed')); } }; };\n";

test.before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asd-reject-'));
  childFile = path.join(tmpDir, 'child.js');
  extDir = path.join(tmpDir, 'extensions');
  fs.writeFileSync(childFile, CHILD);
  const write = (name, files) => {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(extDir, name, file)), { recursive: true });
      fs.writeFileSync(path.join(extDir, name, file), text);
    }
  };
  write('floater', { 'extension.json': JSON.stringify({ secrets: ['FLOAT_KEY'] }), 'server.js': FLOATER });
  write('thrower', {
    'extension.json': JSON.stringify({ secrets: ['FLOAT_KEY'] }), 'server.js': THROWER,
    'deep/inner/fail.js': FAIL_MODULE, 'node_modules/failing-dep/index.js': FAIL_MODULE,
  });
  write('atstart', { 'server.js': AT_START });
  write('atload', { 'server.js': AT_LOAD });
  write('atclose', { 'server.js': AT_CLOSE });
});

test.after(() => { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); });

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Wait for something the child does in its own time, without a fixed wait that
// a busy machine outlasts. False when it never came.
async function until(check) {
  const end = Date.now() + 10000;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > end) return false;
    await wait(20);
  }
}

// A running child server: { get, enable, state, order, log(), saved(), exit,
// ended(), stop }. `enabled` names an extension that is on when it starts.
async function start(enabled) {
  try { fs.unlinkSync(path.join(tmpDir, 'saved.txt')); } catch (_) { /* first run */ }
  const child = fork(childFile, [ROOT, tmpDir], { silent: true, env: Object.assign({}, process.env, { ASD_TEST_ENABLED: enabled || '' }) });
  let out = '';
  child.stderr.on('data', (d) => { out += d; });
  const exit = new Promise((resolve) => child.on('close', (code) => resolve(code)));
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
    // A request with no answer yet. Returns what the browser does to leave.
    open(p) {
      const req = http.get({ host: '127.0.0.1', port: port, path: p, agent: false });
      req.on('error', () => { /* left */ });
      return () => req.destroy();
    },
    enable: (names) => send('POST', '/api/settings', { extensions: { enabled: names, write: names } }),
    async state(name) { return (await send('GET', '/api/extensions')).json.extensions.find((x) => x.name === name); },
    order: (what) => new Promise((resolve) => { child.once('message', resolve); child.send(what); }),
    lines: (re) => out.split('\n').filter((l) => re.test(l)),
    log: () => out,
    saved: () => { try { return fs.readFileSync(path.join(tmpDir, 'saved.txt'), 'utf8'); } catch (_) { return ''; } },
    exit: exit,
    // The exit code, or a word when the process is still there.
    ended: () => Promise.race([exit, wait(10000).then(() => 'still running')]),
    async stop() { child.kill(); await exit; },
  };
}

test('a promise a route left behind turns its extension off, and the server goes on', { timeout: 20000 }, async () => {
  const s = await start();
  try {
    await s.enable(['floater']);
    assert.strictEqual((await s.get('/api/ext/floater/start')).status, 200, 'the route had answered');
    assert.ok(await until(() => s.lines(/the background request/).length), s.log());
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
    assert.ok(await until(async () => (await s.state('atload')).state === 'error'), s.log());
    assert.strictEqual((await s.state('atclose')).state, 'on', 'the other extension is not touched');
    await s.enable([]);
    assert.ok(await until(() => s.lines(/failed while it closed/).length), s.log());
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
    // instance off, so it is turned off by hand before that. It fails only
    // from failNow on. It once started at once, and on a busy machine its
    // first failure came before the user's "off": two lines, both right.
    await s.get('/api/ext/floater/start-slow');
    await s.enable([]);
    await s.enable(['floater']);
    await s.order('failNow');
    assert.ok(await until(() => s.lines(/the old work is over/).length), s.log());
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
    assert.ok(await until(() => s.lines(/core background work failed/).length), s.log());
    assert.strictEqual((await s.get('/api/board')).status, 200);
    assert.match(s.saved(), /board/);
    const lines = s.lines(/core background work failed/);
    assert.strictEqual(lines.length, 1, s.log());
    assert.match(lines[0], /^\[server\] unhandled rejection: core background work failed \(at .*child\.js/, 'the line says where');
    await s.order('reject');
    await s.order('leak'); // a different line, written after the repeated one would be
    assert.ok(await until(() => s.lines(/core work failed/).length), s.log());
    assert.strictEqual(s.lines(/core background work failed/).length, 1, 'the same line is not repeated within a minute');
  } finally { await s.stop(); }
});

test('a save that fails during a rejection is tried again', { timeout: 20000 }, async () => {
  // The process used to end next, so a dropped save did not matter. Now it
  // goes on, with nothing pending and the change in memory only.
  const s = await start();
  try {
    await s.order('busy');
    assert.ok(await until(() => /second try/.test(s.saved())), s.log());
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
    assert.ok(await until(() => tries >= 2), name + ': tried again');
    await wait(200); // longer than the store's own delay
    assert.strictEqual(tries, 2, name + ': tried again once, by itself');
    assert.strictEqual(changes, 1, name + ': the open pages hear of the change');
    assert.strictEqual(s.hasPendingSave(), false, name);
  }
});

test('a reason that is not an Error does not break the handler', { timeout: 20000 }, async () => {
  const s = await start();
  try {
    await s.order('odd');
    assert.ok(await until(() => s.lines(/line one line two/).length), s.log());
    assert.strictEqual((await s.get('/api/board')).status, 200);
    assert.strictEqual(s.lines(/unhandled rejection: undefined/).length, 1, s.log());
    assert.strictEqual(s.lines(/unhandled rejection: line one line two/).length, 1, 'one line, whatever the text');
  } finally { await s.stop(); }
});

test('one that cannot be traced to an extension still keeps the server up, with no secret in the log', { timeout: 20000 }, async () => {
  const s = await start();
  try {
    await s.enable(['floater']);
    await s.order('leak');
    assert.ok(await until(() => s.lines(/core work failed/).length), s.log());
    assert.strictEqual((await s.get('/api/ext/floater/ping')).status, 200);
    assert.strictEqual(s.lines(/^\[server\] unhandled rejection: core work failed with \[secret\]/).length, 1, s.log());
    assert.ok(!s.log().includes(SECRET));
  } finally { await s.stop(); }
});

test('a promise that an extension made and other code rejects does the same, and the extension stays on', { timeout: 20000 }, async () => {
  // Node gives the handler the context reject() was called in, which is the
  // server's.
  const s = await start();
  try {
    await s.enable(['floater']);
    await s.get('/api/ext/floater/hold');
    await s.order('outside');
    assert.ok(await until(() => s.lines(/rejected from outside/).length), s.log());
    assert.strictEqual((await s.get('/api/board')).status, 200);
    assert.strictEqual((await s.get('/api/ext/floater/ping')).status, 200);
    const lines = s.lines(/rejected from outside with \[secret\]/);
    assert.strictEqual(lines.length, 1, s.log());
    assert.match(lines[0], /^\[server\] unhandled rejection/);
    assert.ok(!s.log().includes(SECRET));
  } finally { await s.stop(); }
});

test('a real uncaught exception still saves the board and ends the process, with no secret in the log', { timeout: 20000 }, async () => {
  const s = await start();
  await s.enable(['floater']);
  await s.order('dirty');
  await s.order('throw');
  assert.strictEqual(await s.ended(), 1);
  assert.match(s.saved(), /board/);
  assert.match(s.saved(), /issues/);
  assert.match(s.log(), /\[server\] uncaught: Error: a real exception with \[secret\]\r?\n\s+at /, 'the stack is there');
  assert.ok(!s.log().includes(SECRET), s.log());
});

// ----- errors out of an extension's callbacks (issue #81) -----

test('an error in an extension\'s timer turns it off, and the server goes on', { timeout: 20000 }, async () => {
  // This used to end the process, and the test said so.
  const s = await start();
  try {
    await s.enable(['thrower', 'floater']);
    await s.order('dirty');
    assert.strictEqual((await s.get('/api/ext/thrower/go/timeout')).status, 200, 'the route had answered');
    assert.ok(await until(async () => (await s.state('thrower')).state === 'error'), s.log());
    assert.strictEqual((await s.state('thrower')).error, 'an error it did not catch: timeout failed with [secret]');
    assert.strictEqual((await s.state('floater')).state, 'on', 'the other extension is not touched');
    assert.strictEqual((await s.get('/api/board')).status, 200, 'the board still loads');
    assert.strictEqual((await s.get('/api/ext/thrower/ping')).status, 503);
    assert.match(s.saved(), /board/, 'the board was saved');
    assert.ok(await until(() => s.lines(/timeout failed/).length));
    const lines = s.lines(/timeout failed/);
    assert.strictEqual(lines.length, 1, s.log());
    assert.match(lines[0], /^\[ext:thrower\] turned off after an error: .*\(at .*server\.js:\d+:\d+/, 'the line says where');
    assert.ok(!s.log().includes(SECRET), 'no secret in the log');
    await s.enable([]);
    await s.enable(['thrower']);
    assert.strictEqual((await s.get('/api/ext/thrower/ping')).status, 200, 'off and on tries again');
  } finally { await s.stop(); }
});

test('so does one in every other kind of callback, whatever was thrown', { timeout: 60000 }, async () => {
  const s = await start();
  const ways = {
    interval: /interval failed with \[secret\]/, immediate: /immediate failed/, tick: /tick failed/, microtask: /microtask failed/,
    stream: /stream failed/, emitter: /emitter failed/, file: /file failed/, socket: /socket failed/, child: /child failed/,
    refused: /ECONNREFUSED/, subfolder: /subfolder failed/, dependency: /dependency failed/,
    text: /text failed with \[secret\]/, nothing: /did not catch: undefined/, nostack: /nostack failed/, restacked: /restacked failed/,
    hostile: /a value that cannot be shown/, badroute: /route\(\): method must be/, badpatch: /badpatch failed/,
    directsecret: /secret\(\): "NOPE" is not listed/, directfile: /circular/,
  };
  try {
    for (const [way, reason] of Object.entries(ways)) {
      await s.enable(['thrower']);
      await s.get('/api/ext/thrower/go/' + way);
      assert.ok(await until(async () => (await s.state('thrower')).state === 'error'), way + ': ' + s.log());
      assert.match((await s.state('thrower')).error, reason, way);
      await s.enable([]);
    }
    await s.enable(['thrower']);
    assert.strictEqual((await s.get('/api/ext/thrower/badanswer')).status, 503);
    assert.match((await s.state('thrower')).error, /circular/);
    for (const way of ['directanswer', 'directsend']) {
      await s.enable([]);
      await s.enable(['thrower']);
      const leave = s.open('/api/ext/thrower/' + way);
      assert.ok(await until(async () => (await s.state('thrower')).state === 'error'), way + ': ' + s.log());
      assert.match((await s.state('thrower')).error, /circular/, way);
      leave();
    }
    assert.ok(!s.log().includes(SECRET), s.log());
    assert.ok(!/\[server\]/.test(s.log()), 'nothing was put down to the server: ' + s.log());
  } finally { await s.stop(); }
});

test('an interval that goes on failing after its extension stopped is logged once more, and harms nothing', { timeout: 20000 }, async () => {
  const s = await start();
  try {
    await s.enable(['thrower']);
    await s.get('/api/ext/thrower/go/interval');
    assert.ok(await until(async () => (await s.state('thrower')).state === 'error'), s.log());
    // A fresh instance, while the interval of the old one still runs.
    await s.enable([]);
    await s.enable(['thrower']);
    await s.order('failNow');
    assert.ok(await until(() => s.lines(/the interval is over/).length), s.log());
    assert.strictEqual((await s.state('thrower')).state, 'on');
    assert.strictEqual((await s.get('/api/ext/thrower/ping')).status, 200);
    assert.strictEqual(s.lines(/turned off after an error: .*interval failed/).length, 1, s.log());
    assert.strictEqual(s.lines(/after it stopped, .*interval failed/).length, 1, s.log());
    assert.strictEqual(s.lines(/interval failed/).length, 2, 'not at every tick: ' + s.log());
    assert.ok(!s.log().includes(SECRET));
  } finally { await s.stop(); }
});

test('an extension that fails at each start does not stop the server', { timeout: 20000 }, async () => {
  for (let i = 0; i < 2; i++) {
    const s = await start('atstart');
    try {
      assert.ok(await until(async () => (await s.state('atstart')).state === 'error'), s.log());
      assert.match((await s.state('atstart')).error, /failed at each start/);
      assert.strictEqual((await s.get('/api/board')).status, 200);
    } finally { await s.stop(); }
  }
});

test('a throw in a listener on ctx.signal is the extension\'s, whoever aborts', { timeout: 20000 }, async () => {
  // Node raises it as an uncaught exception, and the abort is the host's call.
  const s = await start();
  try {
    await s.enable(['thrower']);
    const leave = s.open('/api/ext/thrower/signal');
    assert.ok(await until(() => s.lines(/waiting/).length === 1), s.log());
    leave();
    assert.ok(await until(async () => (await s.state('thrower')).state === 'error'), 'the browser went away: ' + s.log());
    await s.enable([]);
    await s.enable(['thrower']);
    const held = s.get('/api/ext/thrower/signal');
    assert.ok(await until(() => s.lines(/waiting/).length === 2), s.log());
    await s.enable([]);
    assert.strictEqual((await held).status, 503);
    assert.ok(await until(() => s.lines(/after it stopped, .*signal failed with \[secret\]/).length), 'turned off by the user: ' + s.log());
    assert.strictEqual((await s.state('thrower')).error, null);
    assert.strictEqual((await s.get('/api/board')).status, 200);
  } finally { await s.stop(); }
});

// The other side. The work was started by an extension's callback each time,
// and the code that failed is the dashboard's: the process ends, as before,
// and the extension is not blamed.
for (const [what, order, route, text] of [
  ['the timer of a save that an extension\'s write scheduled', 'saveFault', 'note', /the dashboard failed after a save/],
  ['a function that an extension\'s timer called', 'writeFault', 'note', /the dashboard failed in a write/],
  ['a function that is itself the timer\'s callback', 'readFault', 'go/directread', /the dashboard failed in a read/],
  ['a listener on the answer that an extension sent', 'answerFault', 'after-answer', /the dashboard failed after an answer/],
  ['the second try of a save that failed after an extension\'s error', 'retryFault', 'go/timeout', /the dashboard failed after a second save/],
  ['a file of the dashboard that ran in an extension\'s context', null, 'borrow', /search\.js/],
]) {
  test('an error of the dashboard\'s own still ends the process: ' + what, { timeout: 20000 }, async () => {
    const s = await start();
    try {
      await s.enable(['thrower']);
      if (order) await s.order(order);
      // The process may end before the answer is read. The exit is the subject.
      await s.get('/api/ext/thrower/' + route).catch(() => {});
      assert.strictEqual(await s.ended(), 1, s.log());
      assert.match(s.log(), /\[server\] uncaught: /);
      assert.match(s.log(), text);
      assert.ok(!new RegExp('\\[ext:thrower\\].*' + text.source).test(s.log()), s.log());
    } finally { await s.stop(); }
  });
}
