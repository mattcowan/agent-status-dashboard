'use strict';

// Extensions (issue #68): the host in lib/extensions.js, through real HTTP
// requests against server.js, the way test/server-routes.test.js works.
//
// The extensions here are written into a fresh temp folder by before(), not
// kept as files under test/: `node --test` runs every .js file it finds in a
// folder named test, so a fixture's server.js there would be run as a test.
// The host's data files go to a second temp folder, and the settings store is
// in memory, so nothing in the user's extensions/ or data/ is read or written.
//
// What each acceptance criterion of the issue maps to:
//
//   no extensions/ folder          "with no folder the dashboard works"
//   cross-origin POST gets 403     "an extension route is under the write gate"
//   a throw turns it off           "throws at load, or in a route"
//   reads are copies               "cannot read or write board.json directly"
//   a turned-off one serves none   "a turned-off extension loads no file"
//
// and the six points of the issue's comment (gated writes with no Done,
// secrets, streaming routes, its own data file, read scope for security
// items) each have a test below.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { Store } = require('../lib/store');
const issues = require('../lib/issues');
const settingsLib = require('../lib/settings');
const extensionsLib = require('../lib/extensions');
const { createServer } = require('../server');

const SECRET_VALUE = 'sk-test-0123456789-do-not-leak';
// A secret of two characters, and a longer one that starts with the same two.
const PIN_VALUE = '7x';
const LONG_VALUE = '7x-and-a-longer-tail';
const LATE_VALUE = 'late-secret-value-123';

let app = null;
let port = 0;
let tmpDir = null;
let extDir = null;
let dataDir = null;
let store = null;
let issueStore = null;
const logLines = [];

// The stub extension: one route per part of the api, each answering with what
// the api gave it, so a test can check the api from outside.
const STUB_SERVER = [
  "'use strict';",
  'let calls = 0;',
  'module.exports.activate = function (api) {',
  "  api.route('GET', '/ping', (ctx) => ctx.json(200, { ok: true, name: api.name, version: api.dashboardVersion, v: 1 }));",
  "  api.route('POST', '/count', (ctx) => { calls++; ctx.json(200, { calls: calls }); });",
  "  api.route('GET', '/count', (ctx) => ctx.json(200, { calls: calls }));",
  "  api.route('POST', '/echo', async (ctx) => { const body = await ctx.body(); ctx.json(200, { body: body, query: ctx.query }); });",
  "  api.route('POST', '/twice', async (ctx) => { const a = await ctx.body(); const b = await ctx.body(); ctx.json(200, { first: a.x, second: b.x }); });",
  "  api.route('GET', '/items/:id', (ctx) => ctx.json(200, { id: ctx.params.id }));",
  "  api.route('GET', '/cards', (ctx) => {",
  '    const cards = api.read.cards();',
  "    cards.forEach((c) => { c.headline = 'changed by the extension'; c.column = 'done'; });",
  '    ctx.json(200, { cards: api.read.cards(), columns: api.read.columns(), one: api.read.card(cards[0].id) });',
  '  });',
  "  api.route('GET', '/issues', (ctx) => ctx.json(200, {",
  '    ids: api.read.issues().map((i) => i.id), canReadSecurity: api.read.canReadSecurity(),',
  "    secret: api.read.issue('sec-one'), bug: api.read.issue('bug-one'), notes: api.read.issueNotes('sec-one'),",
  '  }));',
  "  api.route('GET', '/laptop', (ctx) => { const m = api.read.machine(); m.alerts.push(1); ctx.json(200, { machine: api.read.machine(), usage: api.read.usage() }); });",
  "  api.route('POST', '/move', async (ctx) => { const b = await ctx.body(); ctx.json(200, api.write.moveCard(b.id, b.column)); });",
  "  api.route('POST', '/note', async (ctx) => { const b = await ctx.body(); ctx.json(200, api.write.setCardNote(b.id, b.text)); });",
  "  api.route('POST', '/issue', async (ctx) => { const b = await ctx.body(); ctx.json(200, api.write.updateIssue(b.id, b.patch)); });",
  "  api.route('POST', '/link', async (ctx) => { const b = await ctx.body(); ctx.json(200, api.write.linkIssue(b.id, b.link)); });",
  "  api.route('GET', '/secret', (ctx) => {",
  "    const value = api.secret('STUB_KEY');",
  "    api.log('the key is ' + value + ' and that is all');",
  "    ctx.json(200, { length: value.length, unset: api.secret('STUB_UNSET') });",
  '  });',
  "  api.route('GET', '/bad-secret', (ctx) => { try { api.secret('PATH'); ctx.json(200, { threw: false }); } catch (e) { ctx.json(200, { threw: true, message: e.message }); } });",
  "  api.route('POST', '/data', async (ctx) => {",
  '    const b = await ctx.body();',
  '    let error = null;',
  '    try { api.data.file(b.key).write(b.value); } catch (e) { error = e.message; }',
  '    ctx.json(200, { error: error, keys: api.data.keys(), read: error ? null : api.data.file(b.key).read() });',
  '  });',
  "  api.route('GET', '/stream', (ctx) => {",
  '    const s = ctx.stream();',
  "    s.send('first', { n: 1, text: 'line one\\nline two' });",
  "    s.send('bad name\\n!', { n: 2 });",
  '    s.end();',
  '  });',
  "  api.route('GET', '/card/:id', (ctx) => ctx.json(200, { card: api.read.card(ctx.params.id), ids: api.read.cards().map((c) => c.id).sort(),",
  "    lastCards: api.read.projects().map((p) => (p.lastCard ? p.lastCard.id : null)).sort(),",
  "    bugLinks: api.read.issue('bug-one').linkedSessions, bugNotes: api.read.issueNotes('bug-one') }));",
  // Two routes that wait until the request is aborted, then log (or throw)
  // with the secret in the text: what a handler still running after its
  // extension was turned off can do.
  "  api.route('GET', '/wait-then-log', (ctx) => new Promise((resolve) => {",
  "    ctx.signal.addEventListener('abort', () => { api.log('late line with ' + api.secret('STUB_KEY')); resolve(); });",
  '  }));',
  "  api.route('GET', '/wait-then-throw', (ctx) => new Promise((resolve, reject) => {",
  "    ctx.signal.addEventListener('abort', () => reject(new Error('late throw with ' + api.secret('STUB_KEY'))));",
  '  }));',
  "  api.route('GET', '/throw', () => { throw new Error('boom with ' + api.secret('STUB_KEY')); });",
  "  api.route('GET', '/reject', async () => { await null; throw new Error('late boom'); });",
  "  api.route('GET', '/silent', () => {});",
  "  return { dispose() { api.log('disposed'); } };",
  '};',
  '',
].join('\n');

const MOVER_SERVER = "'use strict';\nmodule.exports.activate = function (api) { api.route('GET', '/ping', (ctx) => ctx.json(200, { v: 1 })); };\n";

function writeExtension(name, files) {
  const folder = path.join(extDir, name);
  fs.mkdirSync(folder, { recursive: true });
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(folder, file), text);
}

function fixtureStore() {
  const s = new Store({ files: false });
  s._scheduleSave = () => {};
  s._archiveDirty = false;
  const now = new Date().toISOString();
  const card = (id, column) => ({
    id: id, project: 'C:\\work\\' + id, projectLabel: id, headline: 'Card ' + id, body: '', column: column,
    createdAt: now, updatedAt: now, lastActiveAt: now, history: [],
  });
  s.board = { version: 1, columns: s.board.columns, cards: { 'card-a': card('card-a', 'working'), 'card-b': card('card-b', 'needs_input') } };
  s.archive = { version: 1, cards: {} };
  s.projectMeta = { version: 1, projects: {} };
  return s;
}

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asd-ext-'));
  extDir = path.join(tmpDir, 'extensions');
  dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(extDir);

  writeExtension('stub', {
    'extension.json': JSON.stringify({ title: 'Stub', description: 'A test extension.', version: '0.0.1', secrets: ['STUB_KEY', 'STUB_UNSET'] }),
    'server.js': STUB_SERVER,
    'client.js': "'use strict';\n// stub client\n",
    'client.css': '.stub { color: red; }\n',
    'notes.txt': 'not for the page',
  });
  writeExtension('broken', {
    'server.js': "'use strict';\nthrow new Error('cannot load');\n",
    'client.js': '// never served\n',
  });
  writeExtension('noactivate', { 'server.js': "'use strict';\nmodule.exports = { nothing: true };\n" });
  writeExtension('pageonly', { 'client.js': '// page only\n' });
  writeExtension('badmanifest', { 'extension.json': '{ not json', 'server.js': "'use strict';\nmodule.exports.activate = () => {};\n" });
  writeExtension('empty', { 'readme.txt': 'nothing to run' });
  // The fixtures of the review round on PR #78, one per finding.
  //
  // pins: a secret of two characters, and a longer one that starts with it.
  writeExtension('pins', {
    'extension.json': JSON.stringify({ secrets: ['PIN_KEY', 'LONG_KEY'] }),
    'server.js': [
      "'use strict';",
      'module.exports.activate = function (api) {',
      "  api.route('GET', '/log', (ctx) => { api.log('pin ' + api.secret('PIN_KEY') + ' long ' + api.secret('LONG_KEY') + ' end'); ctx.json(200, { ok: true }); });",
      '};',
      '',
    ].join('\n'),
  });
  // late: a request that logs its secret well after its extension was turned
  // off, when a new instance may already be loaded.
  writeExtension('late', {
    'extension.json': JSON.stringify({ secrets: ['LATE_KEY'] }),
    'server.js': [
      "'use strict';",
      'module.exports.activate = function (api) {',
      "  api.route('GET', '/late', (ctx) => new Promise((resolve) => {",
      "    const value = api.secret('LATE_KEY');",
      "    ctx.signal.addEventListener('abort', () => setTimeout(() => { api.log('very late line with ' + value); resolve(); }, 150));",
      '  }));',
      '};',
      '',
    ].join('\n'),
  });
  // slowstart: activate() answers with its disposer only after a wait.
  writeExtension('slowstart', {
    'server.js': [
      "'use strict';",
      'module.exports.activate = async function (api) {',
      '  await new Promise((resolve) => setTimeout(resolve, 120));',
      "  return { dispose() { api.log('slowstart disposed'); } };",
      '};',
      '',
    ].join('\n'),
  });
  // sourclose and sourlate: a disposer that is async and fails. sourclose
  // has it at once; sourlate hands it over only after a wait, like slowstart.
  writeExtension('sourclose', {
    'server.js': [
      "'use strict';",
      'module.exports.activate = function () {',
      "  return { async dispose() { throw new Error('sourclose could not close'); } };",
      '};',
      '',
    ].join('\n'),
  });
  writeExtension('sourlate', {
    'server.js': [
      "'use strict';",
      'module.exports.activate = async function () {',
      '  await new Promise((resolve) => setTimeout(resolve, 120));',
      "  return { dispose() { return Promise.reject(new Error('sourlate could not close')); } };",
      '};',
      '',
    ].join('\n'),
  });
  // deaf: handlers that never look at ctx.signal and never finish.
  writeExtension('deaf', {
    'server.js': [
      "'use strict';",
      'module.exports.activate = function (api) {',
      "  api.route('GET', '/json', () => new Promise(() => {}));",
      "  api.route('GET', '/stream', (ctx) => { ctx.stream().send('first', { n: 1 }); return new Promise(() => {}); });",
      '};',
      '',
    ].join('\n'),
  });
  // mover: its folder is deleted while it runs, and put back with new code.
  writeExtension('mover', { 'server.js': MOVER_SERVER });
  // Names the host must not accept as an extension.
  fs.mkdirSync(path.join(extDir, 'Bad_Name'));
  fs.mkdirSync(path.join(extDir, '__proto__'));
  fs.writeFileSync(path.join(extDir, 'afile'), 'a file, not a folder');

  store = fixtureStore();
  issueStore = new issues.IssueStore(path.join(tmpDir, 'issues.json'));
  issueStore._scheduleSave = () => {};
  assert.ok(issueStore.create({ id: 'bug-one', kind: 'bug', title: 'A plain bug' }, { by: 'test' }).issue);
  assert.ok(issueStore.create({ id: 'sec-one', kind: 'security', title: 'An unreported hole' }, { by: 'test' }).issue);

  app = createServer({
    store: store,
    issueStore: issueStore,
    settings: settingsLib.createSettingsStore(null),
    usage: { maybeRefresh() {}, getSnapshot() { return {}; }, async fetchUsage() { return {}; }, MIN_INTERVAL_MS: 300000 },
    repo: { webUrl: () => null, webUrlAsync: async () => null },
    skipPrompts: { hasPendingSkip: () => false },
    background: false,
    machine: { read: () => ({ state: 'running', alerts: [] }), tick: () => false },
    extensions: {
      dir: extDir,
      dataDir: dataDir,
      env: { STUB_KEY: SECRET_VALUE, PATH: '/somewhere', PIN_KEY: PIN_VALUE, LONG_KEY: LONG_VALUE, LATE_KEY: LATE_VALUE },
      log: (text) => logLines.push(text),
    },
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  port = app.server.address().port;
});

test.after(async () => {
  if (app) await new Promise((resolve) => app.close(resolve));
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

function request(method, urlPath, opts) {
  const o = opts || {};
  return new Promise((resolve, reject) => {
    const headers = Object.assign({ host: '127.0.0.1:' + port }, o.headers || {});
    let payload = null;
    if (o.body !== undefined) {
      payload = typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port: port, method: method, path: urlPath, headers: headers, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text: text, json: json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function setExtensions(patch) {
  const r = await request('POST', '/api/settings', { body: { extensions: patch } });
  assert.strictEqual(r.status, 200, r.text);
  return r.json.extensions;
}

async function listed() {
  const r = await request('GET', '/api/extensions');
  assert.strictEqual(r.status, 200, r.text);
  const map = {};
  for (const e of r.json.extensions) map[e.name] = e;
  return { map: map, text: r.text, json: r.json };
}

// ---------- the folder ----------

test('a host over no folder finds nothing, and a missing folder is not an error', () => {
  const none = extensionsLib.createHost({ dir: null, dataDir: dataDir, settings: { getSettings: () => ({}) }, core: {} });
  assert.deepStrictEqual(none.discover(), []);
  assert.deepStrictEqual(none.list(), []);
  none.sync();
  const missing = extensionsLib.createHost({ dir: path.join(tmpDir, 'no-such-folder'), dataDir: dataDir, settings: { getSettings: () => ({}) }, core: {} });
  assert.deepStrictEqual(missing.list(), []);
  missing.sync();
});

test('only folders with a usable name are listed, and nothing runs until it is turned on', async () => {
  const { map } = await listed();
  assert.deepStrictEqual(Object.keys(map).sort(), ['badmanifest', 'broken', 'deaf', 'empty', 'late', 'mover', 'noactivate', 'pageonly', 'pins', 'slowstart', 'sourclose', 'sourlate', 'stub']);
  for (const e of Object.values(map)) {
    assert.strictEqual(e.enabled, false, e.name);
    assert.strictEqual(e.client, false, e.name + ' offers no page file while it is off');
    assert.strictEqual(e.readSecurity, false);
    assert.strictEqual(e.write, false);
  }
  assert.strictEqual(map.stub.title, 'Stub');
  assert.strictEqual(map.stub.state, 'off');
  assert.match(map.badmanifest.error, /extension\.json/);
  assert.match(map.empty.error, /no server\.js and no client\.js/);

  assert.strictEqual((await request('GET', '/api/ext/stub/ping')).status, 404);
  assert.strictEqual((await request('GET', '/ext/stub/client.js')).status, 404);
  assert.deepStrictEqual(logLines, [], 'no extension code ran');
});

test('the board loads with the folder present', async () => {
  const r = await request('GET', '/api/board');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.cards.length, 2);
});

// ---------- settings ----------

test('a settings POST refuses lists that are not lists of names, and drops names with no folder', async () => {
  for (const bad of [{ enabled: 'stub' }, { enabled: ['Stub'] }, { enabled: ['stub', 'stub'] }, { write: [1] }, { readSecurity: ['../x'] }, 'stub', ['stub']]) {
    const r = await request('POST', '/api/settings', { body: { extensions: bad } });
    assert.strictEqual(r.status, 400, JSON.stringify(bad));
    assert.strictEqual(r.json.field, 'extensions');
  }
  const saved = await setExtensions({ enabled: ['ghost'], write: ['ghost'] });
  assert.deepStrictEqual(saved.enabled, []);
  assert.deepStrictEqual(saved.write, []);
});

test('a hand-edited settings file with bad lists reads as nothing turned on', () => {
  const merged = settingsLib.merge(settingsLib.DEFAULTS, { extensions: { enabled: 'all', readSecurity: ['ok', '__proto__', 7], write: null } });
  assert.deepStrictEqual(merged.extensions, { enabled: [], readSecurity: ['ok'], write: [] });
});

// ---------- routes, the gate, page files ----------

test('a turned-on extension answers on its routes and serves only its two page files', async () => {
  await setExtensions({ enabled: ['stub'] });
  const ping = await request('GET', '/api/ext/stub/ping');
  assert.strictEqual(ping.status, 200, ping.text);
  assert.deepStrictEqual(ping.json, { ok: true, name: 'stub', version: require('../package.json').version, v: 1 });
  assert.match(ping.headers['content-security-policy'], /script-src 'self'/);

  const echo = await request('POST', '/api/ext/stub/echo?x=1', { body: { hello: 'world' } });
  assert.deepStrictEqual(echo.json, { body: { hello: 'world' }, query: { x: '1' } });
  assert.deepStrictEqual((await request('POST', '/api/ext/stub/echo', { body: '[1,2]' })).json.body, {}, 'a body that is not an object reads as {}');
  assert.deepStrictEqual((await request('GET', '/api/ext/stub/items/a%2Fb')).json, { id: 'a/b' });
  assert.strictEqual((await request('GET', '/api/ext/stub/items/%E0%A4%A')).status, 404, 'bad encoding matches no route');
  assert.strictEqual((await request('GET', '/api/ext/stub/nope')).status, 404);
  assert.strictEqual((await request('DELETE', '/api/ext/stub/ping')).status, 404, 'the method is part of the route');
  assert.strictEqual((await request('GET', '/api/ext/__proto__/ping')).status, 404);
  assert.strictEqual((await request('GET', '/api/ext/stub/silent')).status, 500, 'a handler that never answers is a 500, not a hung request');
  assert.strictEqual((await listed()).map.stub.state, 'on', 'and that does not turn the extension off');

  const js = await request('GET', '/ext/stub/client.js');
  assert.strictEqual(js.status, 200);
  assert.match(js.headers['content-type'], /^text\/javascript/);
  assert.strictEqual(js.headers['x-content-type-options'], 'nosniff');
  assert.match(js.text, /stub client/);
  const css = await request('GET', '/ext/stub/client.css');
  assert.strictEqual(css.status, 200);
  assert.match(css.headers['content-type'], /^text\/css/);
  for (const file of ['server.js', 'extension.json', 'notes.txt', '..%2Fstub%2Fserver.js', 'client.js/x', '']) {
    assert.strictEqual((await request('GET', '/ext/stub/' + file)).status, 404, file);
  }
  assert.strictEqual((await request('POST', '/ext/stub/client.js')).status, 404);

  const { map } = await listed();
  assert.strictEqual(map.stub.state, 'on');
  assert.strictEqual(map.stub.client, true);
  assert.strictEqual(map.stub.styles, true);
});

test('an extension route is behind the write gate: a cross-origin POST gets 403 and never reaches the handler', async () => {
  const before = (await request('GET', '/api/ext/stub/count')).json.calls;
  const cross = await request('POST', '/api/ext/stub/count', { body: {}, headers: { origin: 'https://evil.example' } });
  assert.strictEqual(cross.status, 403);
  const form = await request('POST', '/api/ext/stub/count', { body: '{}', headers: { origin: 'null', 'content-type': 'text/plain' } });
  assert.strictEqual(form.status, 403);
  // A DNS-rebinding page: a trusted-looking origin is not enough without a loopback Host.
  const rebound = await request('POST', '/api/ext/stub/count', { body: {}, headers: { host: 'evil.example:' + port } });
  assert.strictEqual(rebound.status, 403);
  const read = await request('GET', '/api/ext/stub/count', { headers: { host: 'evil.example:' + port } });
  assert.strictEqual(read.status, 403, 'a read needs a loopback Host too');
  assert.strictEqual((await request('GET', '/api/extensions', { headers: { host: 'evil.example:' + port } })).status, 403);
  assert.strictEqual((await request('GET', '/api/ext/stub/count')).json.calls, before, 'the handler did not run');

  const own = await request('POST', '/api/ext/stub/count', { body: {}, headers: { origin: 'http://127.0.0.1:' + port } });
  assert.strictEqual(own.status, 200);
  assert.strictEqual(own.json.calls, before + 1);
});

test('a route can stream server-sent events, and the framing cannot be broken', async () => {
  const r = await request('GET', '/api/ext/stub/stream');
  assert.strictEqual(r.status, 200);
  assert.match(r.headers['content-type'], /^text\/event-stream/);
  assert.match(r.headers['content-security-policy'], /default-src 'none'/, 'a stream carries the security headers');
  assert.strictEqual(r.text,
    'event: first\ndata: {"n":1,"text":"line one\\nline two"}\n\n' +
    'event: badname\ndata: {"n":2}\n\n');
});

// ---------- reads ----------

test('what an extension reads is a copy: changing it changes nothing on the board', async () => {
  const r = await request('GET', '/api/ext/stub/cards');
  assert.strictEqual(r.status, 200, r.text);
  assert.deepStrictEqual(r.json.cards.map((c) => c.headline).sort(), ['Card card-a', 'Card card-b']);
  assert.strictEqual(store.getCard('card-a').headline, 'Card card-a');
  assert.strictEqual(store.getCard('card-a').column, 'working');
  assert.ok(r.json.columns.some((c) => c.key === 'done'));
  assert.strictEqual(r.json.one.archived, false);
});

test('an extension reads the laptop and the usage as copies', async () => {
  const r = await request('GET', '/api/ext/stub/laptop');
  assert.strictEqual(r.status, 200, r.text);
  assert.deepStrictEqual(r.json, { machine: { state: 'running', alerts: [] }, usage: {} });
});

test('security items are left out of every read until the user allows them for that extension', async () => {
  let r = (await request('GET', '/api/ext/stub/issues')).json;
  assert.deepStrictEqual(r.ids, ['bug-one']);
  assert.strictEqual(r.canReadSecurity, false);
  assert.strictEqual(r.secret, null, 'not by id');
  assert.strictEqual(r.notes, null, 'not through its notes');
  assert.strictEqual(r.bug.id, 'bug-one');

  await setExtensions({ readSecurity: ['stub'] });
  r = (await request('GET', '/api/ext/stub/issues')).json;
  assert.deepStrictEqual(r.ids.sort(), ['bug-one', 'sec-one']);
  assert.strictEqual(r.secret.id, 'sec-one');
  assert.ok(Array.isArray(r.notes));

  await setExtensions({ readSecurity: [] });
  assert.deepStrictEqual((await request('GET', '/api/ext/stub/issues')).json.ids, ['bug-one']);
});

// ---------- writes ----------

test('writes are refused until the user allows them, and no grant reaches Done', async () => {
  let r = (await request('POST', '/api/ext/stub/move', { body: { id: 'card-a', column: 'needs_input' } })).json;
  assert.strictEqual(r.status, 403);
  assert.strictEqual((await request('POST', '/api/ext/stub/note', { body: { id: 'card-a', text: 'x' } })).json.status, 403);
  assert.strictEqual((await request('POST', '/api/ext/stub/issue', { body: { id: 'bug-one', patch: { note: 'x' } } })).json.status, 403);
  assert.strictEqual((await request('POST', '/api/ext/stub/link', { body: { id: 'bug-one', link: { session: 'card-a', role: 'verified' } } })).json.status, 403);
  assert.strictEqual(store.getCard('card-a').column, 'working');

  await setExtensions({ write: ['stub'] });
  r = (await request('POST', '/api/ext/stub/move', { body: { id: 'card-a', column: 'needs_input' } })).json;
  assert.strictEqual(r.card.column, 'needs_input');
  assert.strictEqual(store.getCard('card-a').column, 'needs_input');

  r = (await request('POST', '/api/ext/stub/move', { body: { id: 'card-a', column: 'done' } })).json;
  assert.strictEqual(r.status, 403);
  assert.match(r.error, /Only the user/);
  assert.strictEqual(store.getCard('card-a').column, 'needs_input', 'the card is not in Done');
  assert.strictEqual((await request('POST', '/api/ext/stub/move', { body: { id: 'card-a', column: 'nowhere' } })).json.status, 400);
  assert.strictEqual((await request('POST', '/api/ext/stub/move', { body: { id: 'no-card', column: 'working' } })).json.status, 404);
  assert.strictEqual((await request('POST', '/api/ext/stub/move', { body: { id: '__proto__', column: 'working' } })).json.status, 404);

  // Nor out of Done (PR #78 review). Done is the user's column in both
  // directions: a card the user marked Done does not come back to Working
  // because a program said so.
  store.getCard('card-a').column = 'done';
  r = (await request('POST', '/api/ext/stub/move', { body: { id: 'card-a', column: 'working' } })).json;
  assert.strictEqual(r.status, 403);
  assert.match(r.error, /out of Done/);
  assert.strictEqual(store.getCard('card-a').column, 'done', 'the card stays in Done');
  store.getCard('card-a').column = 'needs_input';

  r = (await request('POST', '/api/ext/stub/note', { body: { id: 'card-b', text: 'look at this' } })).json;
  assert.strictEqual(r.card.userNote, 'look at this');
  assert.strictEqual((await request('POST', '/api/ext/stub/note', { body: { id: 'card-b', text: 5 } })).json.status, 400);

  r = (await request('POST', '/api/ext/stub/issue', { body: { id: 'bug-one', patch: { note: 'seen by the stub' } } })).json;
  assert.strictEqual(r.issue.id, 'bug-one');
  assert.strictEqual(r.issue.history[r.issue.history.length - 1].by, 'ext:stub', 'the history names the extension');
  r = (await request('POST', '/api/ext/stub/link', { body: { id: 'bug-one', link: { session: 'card-a', role: 'verified' } } })).json;
  assert.ok(r.issue.sessions.some((l) => l.session === 'card-a' && l.role === 'verified'));

  // A security item it may not read is not there to write to either.
  r = (await request('POST', '/api/ext/stub/issue', { body: { id: 'sec-one', patch: { note: 'x' } } })).json;
  assert.strictEqual(r.status, 404);
  assert.strictEqual(issueStore.get('sec-one').history.length, 1);

  await setExtensions({ write: [] });
  assert.strictEqual((await request('POST', '/api/ext/stub/move', { body: { id: 'card-a', column: 'working' } })).json.status, 403);
});

test('without the security grant, the card of a session linked to a security item is hidden too', async () => {
  // card-b found the security item, and also touched the plain bug.
  assert.ok(issueStore.link('sec-one', { session: 'card-b', role: 'discovered' }, { by: 'test' }).issue);
  assert.ok(issueStore.link('bug-one', { session: 'card-b', role: 'fixing' }, { by: 'test' }).issue);
  store.getCard('card-b').body = 'the unreported details';

  let r = (await request('GET', '/api/ext/stub/card/card-b')).json;
  assert.strictEqual(r.card, null, 'not by id');
  assert.deepStrictEqual(r.ids, ['card-a'], 'not in the list');
  assert.ok(!r.lastCards.includes('card-b'), 'not as a project\'s latest card');
  const link = r.bugLinks.find((row) => row.session === 'card-b');
  assert.ok(link, 'the plain bug still says a session touched it');
  assert.strictEqual(link.card, null, 'but shows no card for it');
  const note = r.bugNotes.find((row) => row.session === 'card-b');
  assert.strictEqual(note.card, null);
  assert.strictEqual(note.text, undefined);
  assert.ok(!JSON.stringify(r).includes('unreported details'));
  assert.strictEqual(r.bugLinks.find((row) => row.session === 'card-a').card.headline, 'Card card-a', 'other sessions are untouched');

  // Nor is it there to write to, with the write grant alone.
  await setExtensions({ write: ['stub'] });
  assert.strictEqual((await request('POST', '/api/ext/stub/move', { body: { id: 'card-b', column: 'working' } })).json.status, 404);
  assert.strictEqual((await request('POST', '/api/ext/stub/note', { body: { id: 'card-b', text: 'x' } })).json.status, 404);
  assert.strictEqual(store.getCard('card-b').column, 'needs_input');

  await setExtensions({ write: [], readSecurity: ['stub'] });
  r = (await request('GET', '/api/ext/stub/card/card-b')).json;
  assert.strictEqual(r.card.body, 'the unreported details');
  assert.deepStrictEqual(r.ids, ['card-a', 'card-b']);
  assert.strictEqual(r.bugLinks.find((row) => row.session === 'card-b').card.headline, 'Card card-b');
  await setExtensions({ readSecurity: [] });
});

test('an archived item is not in the list an extension reads, and a security one still hides its session', async () => {
  const all = async () => (await request('GET', '/api/ext/stub/issues')).json;
  issueStore.create({ id: 'bug-old', kind: 'bug', title: 'Old bug', status: 'closed' }, { by: 'test' });
  assert.ok((await all()).ids.includes('bug-old'));
  const before = issueStore.get('sec-one').status;
  issueStore.update('sec-one', { status: 'closed' }, { by: 'test' });
  assert.deepStrictEqual(issueStore.setArchived(['bug-old', 'sec-one'], true, { by: 'test' }).skipped, []);
  assert.ok(!(await all()).ids.includes('bug-old'));
  assert.strictEqual((await request('GET', '/api/ext/stub/card/card-b')).json.card, null, 'the details in its card are as unreported as before');
  issueStore.setArchived(['sec-one'], false, { by: 'test' });
  issueStore.update('sec-one', { status: before }, { by: 'test' });
  issueStore.remove('bug-old');
});

test('a read of the items looks up the hidden sessions once, however many items there are', async () => {
  // It was once for each item, and each look-up reads the history of every
  // security item, so the time grew with the square of the number of items.
  const real = issueStore.list;
  let calls = 0;
  issueStore.list = function (...args) { calls++; return real.apply(this, args); };
  try {
    const count = async () => { calls = 0; await request('GET', '/api/ext/stub/issues'); return calls; };
    const few = await count();
    for (let n = 0; n < 20; n++) issueStore.create({ id: 'many-' + n, kind: 'bug', title: 'Bug ' + n }, { by: 'test' });
    assert.strictEqual(await count(), few);
  } finally {
    issueStore.list = real;
    for (let n = 0; n < 20; n++) issueStore.remove('many-' + n);
  }
});

// ---------- secrets and data ----------

test('a secret reaches the extension and nothing else: not the list, not the log, not an error', async () => {
  const r = (await request('GET', '/api/ext/stub/secret')).json;
  assert.strictEqual(r.length, SECRET_VALUE.length);
  assert.strictEqual(r.unset, '');
  const line = logLines.find((l) => l.includes('the key is'));
  assert.ok(line, 'the extension logged a line');
  assert.ok(!line.includes(SECRET_VALUE), 'the value is taken out of the log line');
  assert.match(line, /\[secret\]/);

  const bad = (await request('GET', '/api/ext/stub/bad-secret')).json;
  assert.strictEqual(bad.threw, true, 'a name the manifest does not list cannot be read');

  const { map, text } = await listed();
  assert.deepStrictEqual(map.stub.secrets, [{ name: 'STUB_KEY', set: true }, { name: 'STUB_UNSET', set: false }]);
  assert.ok(!text.includes(SECRET_VALUE));
  assert.ok(!JSON.stringify(settingsLib.DEFAULTS).includes(SECRET_VALUE));
});

test('an extension has its own data files, named after it, and no key can leave data/', async () => {
  let r = (await request('POST', '/api/ext/stub/data', { body: { value: { a: 1 } } })).json;
  assert.strictEqual(r.error, null);
  assert.deepStrictEqual(r.read, { a: 1 });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'ext-stub.json'), 'utf8')), { a: 1 });

  r = (await request('POST', '/api/ext/stub/data', { body: { key: 'notes-1', value: [1, 2] } })).json;
  assert.deepStrictEqual(r.keys, ['notes-1']);
  assert.ok(fs.existsSync(path.join(dataDir, 'ext-stub.notes-1.json')));

  for (const key of ['../x', 'a/b', 'a.b', 'UPPER', 'x'.repeat(65), '..', 5]) {
    r = (await request('POST', '/api/ext/stub/data', { body: { key: key, value: 1 } })).json;
    assert.match(r.error, /data key/, String(key));
  }
  assert.deepStrictEqual(fs.readdirSync(dataDir).sort(), ['ext-stub.json', 'ext-stub.notes-1.json']);
  assert.deepStrictEqual(fs.readdirSync(tmpDir).sort(), ['data', 'extensions', 'issues.json'].filter((f) => fs.existsSync(path.join(tmpDir, f))).sort());
});

// ---------- failures ----------

test('an extension that throws as it loads is turned off, and the rest still works', async () => {
  await setExtensions({ enabled: ['stub', 'broken', 'noactivate', 'pageonly', 'badmanifest', 'empty'] });
  const { map } = await listed();
  assert.strictEqual(map.broken.state, 'error');
  assert.match(map.broken.error, /cannot load/);
  assert.strictEqual(map.broken.client, false, 'a failed extension serves no page file');
  assert.strictEqual((await request('GET', '/ext/broken/client.js')).status, 404);
  assert.match(map.noactivate.error, /activate/);
  assert.strictEqual(map.badmanifest.state, 'error');
  assert.strictEqual(map.empty.state, 'error');
  assert.strictEqual(map.pageonly.state, 'on', 'an extension with only a client.js runs');
  assert.strictEqual((await request('GET', '/ext/pageonly/client.js')).status, 200);
  assert.strictEqual((await request('GET', '/api/ext/pageonly/anything')).status, 404);
  assert.strictEqual((await request('GET', '/api/ext/broken/anything')).status, 503);

  assert.strictEqual(map.stub.state, 'on');
  assert.strictEqual((await request('GET', '/api/ext/stub/ping')).status, 200);
  assert.strictEqual((await request('GET', '/api/board')).status, 200, 'the board still loads');
  assert.ok(logLines.some((l) => l.includes('[ext:broken] turned off after an error')));
  await setExtensions({ enabled: ['stub'] });
});

test('a route that throws turns the extension off; off and on again reloads it from disk', async () => {
  const boom = await request('GET', '/api/ext/stub/throw');
  assert.strictEqual(boom.status, 500);
  assert.ok(!boom.text.includes(SECRET_VALUE));
  let { map, text } = await listed();
  assert.strictEqual(map.stub.state, 'error');
  assert.match(map.stub.error, /boom with \[secret\]/, 'the reason is kept, with the secret taken out');
  assert.ok(!text.includes(SECRET_VALUE));
  assert.ok(!logLines.some((l) => l.includes(SECRET_VALUE)), 'nor is it in the log');
  assert.ok(logLines.some((l) => l.includes('disposed')), 'dispose() ran');
  assert.strictEqual((await request('GET', '/api/ext/stub/ping')).status, 503);
  assert.strictEqual((await request('GET', '/ext/stub/client.js')).status, 404);
  assert.strictEqual((await request('GET', '/api/board')).status, 200);

  // A save that leaves it on does not retry by itself.
  await setExtensions({ enabled: ['stub'] });
  assert.strictEqual((await request('GET', '/api/ext/stub/ping')).status, 503);

  // Off, change the file, on: the new code runs (require.cache was cleared).
  await setExtensions({ enabled: [] });
  fs.writeFileSync(path.join(extDir, 'stub', 'server.js'), STUB_SERVER.replace('v: 1 }', 'v: 2 }'));
  await setExtensions({ enabled: ['stub'] });
  const ping = await request('GET', '/api/ext/stub/ping');
  assert.strictEqual(ping.status, 200);
  assert.strictEqual(ping.json.v, 2);

  // A rejected promise counts the same as a throw.
  assert.strictEqual((await request('GET', '/api/ext/stub/reject')).status, 500);
  ({ map } = await listed());
  assert.match(map.stub.error, /late boom/);
  await setExtensions({ enabled: [] });
  ({ map } = await listed());
  assert.strictEqual(map.stub.state, 'off');
  assert.strictEqual(map.stub.error, null, 'turning it off forgets the failure');
});

// With a time limit: the two requests below end only when the host aborts
// them, so a host that stopped doing that would leave this test waiting for
// ever instead of failing.
test('turning an extension off stops its running requests, and what they log afterwards is still redacted', { timeout: 15000 }, async () => {
  await setExtensions({ enabled: ['stub'] });
  logLines.length = 0;
  const logging = request('GET', '/api/ext/stub/wait-then-log');
  const throwing = request('GET', '/api/ext/stub/wait-then-throw');
  await new Promise((resolve) => setTimeout(resolve, 80));
  // Off and on again while both requests run: they belong to the old
  // instance, and a new one takes its place.
  await setExtensions({ enabled: [] });
  await setExtensions({ enabled: ['stub'] });
  const [a, b] = await Promise.all([logging, throwing]);
  // The host answers for a request it stops (PR #78 review). These were 500
  // before, from "the handler sent no answer": the intent is the same, the
  // request ends, and the answer now says why.
  assert.strictEqual(a.status, 503);
  assert.match(a.json.error, /turned off/);
  assert.strictEqual(b.status, 503);
  const late = logLines.find((l) => l.includes('late line'));
  assert.ok(late, 'the handler saw the abort and logged');
  assert.ok(logLines.some((l) => l.includes('outlived the extension')));
  for (const line of logLines) assert.ok(!line.includes(SECRET_VALUE), 'a line written after the unload held the secret: ' + line.replace(SECRET_VALUE, '<the secret>'));
  assert.match(late, /\[secret\]/);
  // The throw from the old instance did not turn the new one off.
  const { map, text } = await listed();
  assert.strictEqual(map.stub.state, 'on');
  assert.ok(!text.includes(SECRET_VALUE));
  assert.strictEqual((await request('GET', '/api/ext/stub/ping')).status, 200);
});

// ---------- the review round on PR #78 ----------

test('ctx.body() can be called twice: the second call gets the same body, and does not wait for ever', { timeout: 10000 }, async () => {
  await setExtensions({ enabled: ['stub'] });
  const r = await request('POST', '/api/ext/stub/twice', { body: { x: 'once' } });
  assert.strictEqual(r.status, 200, r.text);
  assert.deepStrictEqual(r.json, { first: 'once', second: 'once' });
});

test('a short secret is taken out of a log line too, and a longer one that starts with it leaves no tail', async () => {
  await setExtensions({ enabled: ['stub', 'pins'] });
  logLines.length = 0;
  assert.strictEqual((await request('GET', '/api/ext/pins/log')).status, 200);
  const line = logLines.find((l) => l.includes('[ext:pins]'));
  assert.ok(line, 'the extension logged a line');
  assert.strictEqual(line, '[ext:pins] pin [secret] long [secret] end');
  await setExtensions({ enabled: ['stub'] });
});

test('a new instance whose manifest names fewer secrets does not uncover what the old instance logs', { timeout: 10000 }, async () => {
  await setExtensions({ enabled: ['stub', 'late'] });
  logLines.length = 0;
  const pending = request('GET', '/api/ext/late/late');
  await new Promise((resolve) => setTimeout(resolve, 60));
  await setExtensions({ enabled: ['stub'] });
  // The new version of the extension no longer declares the secret.
  fs.writeFileSync(path.join(extDir, 'late', 'extension.json'), JSON.stringify({ secrets: [] }));
  await setExtensions({ enabled: ['stub', 'late'] });
  await pending;
  await new Promise((resolve) => setTimeout(resolve, 400));
  const line = logLines.find((l) => l.includes('very late line'));
  assert.ok(line, 'the old instance logged after the new one loaded');
  assert.ok(!line.includes(LATE_VALUE), 'the line held the secret');
  assert.match(line, /\[secret\]/);
  await setExtensions({ enabled: ['stub'] });
});

test('a disposer that activate() returns after the extension was turned off is still run', { timeout: 10000 }, async () => {
  logLines.length = 0;
  await setExtensions({ enabled: ['stub', 'slowstart'] });
  await setExtensions({ enabled: ['stub'] });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(logLines.some((l) => l.includes('slowstart disposed')), 'the late disposer ran');
  // And one that arrives in time is kept for the unload, and run once.
  logLines.length = 0;
  await setExtensions({ enabled: ['stub', 'slowstart'] });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(!logLines.some((l) => l.includes('slowstart disposed')), 'not disposed while it runs');
  await setExtensions({ enabled: ['stub'] });
  assert.strictEqual(logLines.filter((l) => l.includes('slowstart disposed')).length, 1);
});

// PR #78 review, round 2. The host calls dispose() itself, so the promise an
// async disposer returns is the host's to look after. It was dropped, and a
// rejection then had no handler: Node raises that as an uncaught exception,
// and the server's handler for those exits the process.
test('a disposer that fails asynchronously is logged and does not reach the process', { timeout: 10000 }, async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    logLines.length = 0;
    // The disposer the host holds at unload.
    await setExtensions({ enabled: ['stub', 'sourclose'] });
    await setExtensions({ enabled: ['stub'] });
    // The disposer that arrives after the unload.
    await setExtensions({ enabled: ['stub', 'sourlate'] });
    await setExtensions({ enabled: ['stub'] });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepStrictEqual(unhandled.map((e) => (e && e.message) || String(e)), [], 'no rejection was left without a handler');
    assert.ok(logLines.some((l) => /\[ext:sourclose\].*sourclose could not close/.test(l)), 'the failure is in the log');
    assert.ok(logLines.some((l) => /\[ext:sourlate\].*sourlate could not close/.test(l)), 'and so is the late one');
    // A failed clean-up does not bring the extension back, and does not mark
    // it as failed: it was turned off, and it can be turned on again.
    const { map } = await listed();
    assert.strictEqual(map.sourclose.state, 'off');
    assert.strictEqual(map.sourlate.state, 'off');
    assert.ok(!map.sourclose.error);
    assert.ok(!map.sourlate.error);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

test('turning an extension off ends the answer of a handler that ignores ctx.signal', { timeout: 10000 }, async () => {
  await setExtensions({ enabled: ['stub', 'deaf'] });
  const json = request('GET', '/api/ext/deaf/json');
  const stream = request('GET', '/api/ext/deaf/stream');
  await new Promise((resolve) => setTimeout(resolve, 80));
  await setExtensions({ enabled: ['stub'] });
  const [a, b] = await Promise.all([json, stream]);
  assert.strictEqual(a.status, 503, 'no header was sent yet: the host answers');
  assert.match(a.json.error, /turned off/);
  assert.strictEqual(b.status, 200, 'the stream had started: the host ends it');
  assert.match(b.text, /^event: first\n/);
});

test('an extension whose folder went away while it ran is loaded fresh when the folder comes back', async () => {
  await setExtensions({ enabled: ['stub', 'mover'] });
  assert.strictEqual((await request('GET', '/api/ext/mover/ping')).json.v, 1);
  fs.rmSync(path.join(extDir, 'mover'), { recursive: true, force: true });
  // The save finds no folder, drops the name, and unloads it.
  assert.deepStrictEqual((await setExtensions({ enabled: ['stub', 'mover'] })).enabled, ['stub']);
  assert.strictEqual((await request('GET', '/api/ext/mover/ping')).status, 404);
  writeExtension('mover', { 'server.js': MOVER_SERVER.replace('v: 1', 'v: 2') });
  await setExtensions({ enabled: ['stub', 'mover'] });
  assert.strictEqual((await request('GET', '/api/ext/mover/ping')).json.v, 2, 'the new file ran, not the cached module');
  await setExtensions({ enabled: ['stub'] });
});

// PR #78 review, round 2. A GET passes the write gate on its Host alone, so a
// page on another site could start an extension's GET handler (it could not
// read the answer). The browser says where a request comes from in
// Sec-Fetch-Site, and every extension route now asks.
test('an extension route answers 403 to a request the browser marks as from another site', async () => {
  await setExtensions({ enabled: ['stub'] });
  const ping = (site) => request('GET', '/api/ext/stub/ping', site === undefined ? {} : { headers: { 'sec-fetch-site': site } });
  assert.strictEqual((await ping('cross-site')).status, 403);
  assert.strictEqual((await ping('same-site')).status, 403);
  assert.strictEqual((await ping('same-origin')).status, 200, 'the dashboard page');
  assert.strictEqual((await ping('none')).status, 200, 'the address bar');
  assert.strictEqual((await ping(undefined)).status, 200, 'a caller that is not a browser');
  // The core routes are as they were: a read from another site is answered
  // (and the browser keeps the answer from that site).
  assert.strictEqual((await request('GET', '/api/board', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 200);
});

// PR #78 review, round 2. Turning an extension off reloads the tab that
// saved. Every other open tab kept the extension's page script, with the
// user's rights, until someone reloaded it. The board answer now names the
// extensions whose page files are served, so each tab can see at its next
// poll that one it runs is gone (public/app.js reloads then).
test('the board answer names the extensions whose page files are served now', async () => {
  await setExtensions({ enabled: ['stub', 'pageonly', 'broken', 'deaf'] });
  const on = (await request('GET', '/api/board')).json.extensions;
  assert.deepStrictEqual(on.slice().sort(), ['pageonly', 'stub'], 'deaf has no page file, and broken did not start');
  await setExtensions({ enabled: ['pageonly'] });
  assert.deepStrictEqual((await request('GET', '/api/board')).json.extensions, ['pageonly']);
  await setExtensions({ enabled: [] });
  assert.deepStrictEqual((await request('GET', '/api/board')).json.extensions, []);
});

test('with every extension off, no route and no page file answers', async () => {
  await setExtensions({ enabled: [] });
  for (const name of ['stub', 'pageonly', 'broken']) {
    assert.strictEqual((await request('GET', '/ext/' + name + '/client.js')).status, 404, name);
  }
  assert.strictEqual((await request('GET', '/api/ext/stub/ping')).status, 404);
});
