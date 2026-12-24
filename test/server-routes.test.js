'use strict';

// Route-level tests: real HTTP requests against server.js.
//
// server.js used to build its stores, bind the port and start its timers as
// it loaded, so no suite could require it, and the request listener, the
// static file path and the response headers had no test at all. It now
// exports createServer(), and `node server.js` runs main() only when it is
// the entry point.
//
// The server here listens on port 0 (an ephemeral port) with stand-ins for
// everything that would touch the user's data or the network:
//
//   store        a real Store built with { files: false } (it reads and writes
//                no file in data/), its debounced save stubbed out and a
//                fixture board: the store-projects.test.js pattern
//   issueStore   a real IssueStore on a file in a fresh temp folder
//   settings     an in-memory settings store (no data/settings.json)
//   usage        a stub that never fetches (lib/usage.js is never loaded)
//   repo         a stub that never runs git
//   skipPrompts  a stub that never reads a marker file
//   background   off: no Hibearnate lease, no pending-end drain, no repo
//                backfill, no usage poll
//
// One server serves the whole file; each test leaves the settings as it found
// them.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const { Store } = require('../lib/store');
const issues = require('../lib/issues');
const settingsLib = require('../lib/settings');
const hibearnate = require('../lib/hibearnate');
const { createServer } = require('../server');

const FRAME_DEFAULTS = settingsLib.DEFAULTS.framing.sources;

let app = null;
let port = 0;
let tmpDir = null;
let settingsStore = null;
const usageCalls = { refresh: 0, fetch: 0 };

// Every interval started while this file runs, until it is cleared. server.js
// calls the global setInterval at run time, so wrapping it here sees the
// server's own timers. (process.getActiveResourcesInfo() does not list a
// timer that has been unref()'d, and the server unrefs all of them.)
const liveIntervals = new Set();
let intervalsSeen = 0;
const realSetInterval = global.setInterval;
const realClearInterval = global.clearInterval;
global.setInterval = function (...args) {
  const t = realSetInterval.apply(this, args);
  liveIntervals.add(t);
  intervalsSeen++;
  return t;
};
global.clearInterval = function (t) {
  liveIntervals.delete(t);
  return realClearInterval.call(this, t);
};

function fixtureStore() {
  const s = new Store({ files: false });
  s._scheduleSave = () => {};
  s._archiveDirty = false;
  s.board = { version: 1, columns: s.board.columns, cards: {} };
  s.archive = { version: 1, cards: {} };
  s.projectMeta = { version: 1, projects: {} };
  return s;
}

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asd-routes-'));
  const issueStore = new issues.IssueStore(path.join(tmpDir, 'issues.json'));
  issueStore._scheduleSave = () => {};
  settingsStore = settingsLib.createSettingsStore(null);
  app = createServer({
    store: fixtureStore(),
    issueStore: issueStore,
    settings: settingsStore,
    usage: {
      maybeRefresh() { usageCalls.refresh++; },
      getSnapshot() { return {}; },
      async fetchUsage() { usageCalls.fetch++; return {}; },
      MIN_INTERVAL_MS: 5 * 60 * 1000,
    },
    repo: { webUrl: () => null, webUrlAsync: async () => null },
    skipPrompts: { hasPendingSkip: () => false },
    background: false,
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  port = app.server.address().port;
});

test.after(async () => {
  if (app) await new Promise((resolve) => app.close(resolve));
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  global.setInterval = realSetInterval;
  global.clearInterval = realClearInterval;
});

// One request through node:http. `body` is sent as given when it is a string,
// else JSON-encoded. Resolves { status, headers, text, json }.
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

// Raw bytes over one TCP connection, each part its own write with a pause
// between, so the server sees them as separate chunks. Resolves the whole
// raw response text.
function rawRequest(parts) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let out = '';
    sock.setEncoding('utf8');
    sock.on('data', (d) => { out += d; });
    sock.on('end', () => resolve(out));
    sock.on('error', reject);
    sock.on('connect', async () => {
      for (let i = 0; i < parts.length; i++) {
        sock.write(parts[i]);
        if (i < parts.length - 1) await new Promise((r) => setTimeout(r, 60));
      }
    });
  });
}

function statusOf(raw) {
  const m = /^HTTP\/1\.1 (\d{3})/.exec(raw);
  return m ? Number(m[1]) : null;
}

async function setFraming(framing) {
  const r = await request('POST', '/api/settings', { body: { framing: framing } });
  assert.strictEqual(r.status, 200, r.text);
  return r;
}

const COMMON_HEADERS = {
  'x-content-type-options': 'nosniff',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
};

function assertBlockingHeaders(r, what) {
  const csp = r.headers['content-security-policy'] || '';
  assert.match(csp, /frame-ancestors 'none'/, what + ': frame-ancestors');
  assert.match(csp, /script-src 'self'(;|$)/, what + ': script-src');
  assert.match(csp, /default-src 'none'/, what + ': default-src');
  assert.strictEqual(r.headers['x-frame-options'], 'DENY', what + ': X-Frame-Options');
  for (const [name, value] of Object.entries(COMMON_HEADERS)) {
    assert.strictEqual(r.headers[name], value, what + ': ' + name);
  }
}

// ---------- the listener keeps answering ----------

test('the server is listening on an ephemeral port and wrote no Hibearnate lease', () => {
  assert.ok(port > 0);
  const dir = hibearnate.leaseDir(process.env, process.platform);
  const name = hibearnate.leaseName(port);
  if (dir && name) assert.strictEqual(fs.existsSync(path.join(dir, name + '.json')), false);
});

const UNUSABLE_PATH = '/a' + encodeURIComponent('\u0000') + 'b';
const UNREADABLE_TARGET = 'http://[bad/x';

test('a path the file system refuses gets a 400 and the server keeps answering', async () => {
  const bad = await request('GET', UNUSABLE_PATH);
  assert.strictEqual(bad.status, 400);
  assertBlockingHeaders(bad, 'the 400');
  const next = await request('GET', '/');
  assert.strictEqual(next.status, 200);
  assert.match(next.text, /<script src="\/app\.js"><\/script>/);
});

test('a request target the URL parser cannot read gets a 400 and the server keeps answering', async () => {
  // The listener's 400 also covers a real bug in a route, so the error is
  // logged: a server fault must not pass for a client mistake with no trace.
  // console.error is swapped by hand, not with t.mock.method(), which needs
  // Node 18.13; package.json allows every Node 18.
  const logged = [];
  const realError = console.error;
  console.error = (...args) => { logged.push(String(args[0])); };
  let raw;
  try {
    raw = await rawRequest(['GET ' + UNREADABLE_TARGET + ' HTTP/1.1\r\nHost:127.0.0.1:' + port + '\r\nConnection: close\r\n\r\n']);
  } finally {
    console.error = realError;
  }
  assert.strictEqual(statusOf(raw), 400, raw.slice(0, 200));
  assert.match(raw, /x-frame-options: DENY/i, 'the 400 carries the headers too');
  assert.ok(logged.some((line) => /^\[server\] request failed: /.test(line)),
    'the error is written to the log');
  const next = await request('GET', '/api/health');
  assert.strictEqual(next.status, 200);
  assert.strictEqual(next.json.ok, true);
});

// Raw requests, because node:http and every browser resolve ".." before they
// send a path. `new URL(...).pathname` resolves it too, so a server that read
// the path from there would answer 404 to the first two, and would take the
// third for an API request (issue #88; readTarget() in server.js).
test('a path with ".." in it is refused, and does not reach an API route', async () => {
  const ask = (target) => rawRequest(['GET ' + target + ' HTTP/1.1\r\nHost:127.0.0.1:' + port + '\r\nConnection: close\r\n\r\n']);
  assert.strictEqual(statusOf(await ask('/../server.js')), 403);
  assert.strictEqual(statusOf(await ask('/%2e%2e/server.js')), 403);
  const api = await ask('/x/../api/health');
  assert.strictEqual(statusOf(api), 404);
  assert.match(api, /\r\nNot found\r\n/, 'the answer of the static files, not of the API');
  assert.strictEqual(statusOf(await ask('//api/health')), 404, 'two slashes do not start a host name');
  assert.strictEqual(statusOf(await ask('http://127.0.0.1:' + port + '/api/health')), 200, 'a whole address still works');
});

// ---------- security headers ----------

test('every security header is on a static and an API response', async () => {
  for (const [what, p] of [['static page', '/'], ['static script', '/app.js'], ['static 404', '/no-such-file.txt'],
    ['API read', '/api/health'], ['API 404', '/api/no-such-endpoint']]) {
    assertBlockingHeaders(await request('GET', p), what);
  }
  assertBlockingHeaders(await request('POST', '/api/cards', { body: {} }), 'API 400');
});

test('with the frame setting off, every frame is refused', async () => {
  const r = await request('GET', '/');
  assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'(;|$)/);
  assert.strictEqual(r.headers['x-frame-options'], 'DENY');
});

test('with the frame setting on, the allowlist is the frame rule and X-Frame-Options is not sent', async () => {
  try {
    await setFraming({ allow: true });
    let r = await request('GET', '/');
    assert.match(r.headers['content-security-policy'],
      new RegExp("frame-ancestors 'self' " + FRAME_DEFAULTS.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(' ') + '(;|$)'));
    assert.strictEqual(r.headers['x-frame-options'], undefined);
    for (const [name, value] of Object.entries(COMMON_HEADERS)) assert.strictEqual(r.headers[name], value, name);

    // An edited list applies to the next response, with no restart.
    await setFraming({ allow: true, sources: ['https://tools.example.com', 'vscode-webview:'] });
    r = await request('GET', '/api/health');
    assert.match(r.headers['content-security-policy'], /frame-ancestors 'self' https:\/\/tools\.example\.com vscode-webview:(;|$)/);

    // An empty list still lets the dashboard frame itself.
    await setFraming({ allow: true, sources: [] });
    r = await request('GET', '/');
    assert.match(r.headers['content-security-policy'], /frame-ancestors 'self'(;|$)/);
  } finally {
    await setFraming({ allow: false, sources: FRAME_DEFAULTS });
  }
  const r = await request('GET', '/');
  assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.strictEqual(r.headers['x-frame-options'], 'DENY');
});

test('a frame source that is not a CSP source is refused on save, and the rule is unchanged', async () => {
  for (const bad of ['a b', 'x;y', 'a,b', "'self'", 'http://x\r\nX-Other: 1', 'x\u0007']) {
    const r = await request('POST', '/api/settings', { body: { framing: { allow: true, sources: ['vscode-webview:', bad] } } });
    assert.strictEqual(r.status, 400, JSON.stringify(bad));
    assert.strictEqual(r.json.field, 'framing');
  }
  for (const bad of ['true', 1, null]) {
    const r = await request('POST', '/api/settings', { body: { framing: { allow: bad } } });
    assert.strictEqual(r.status, 400, JSON.stringify(bad));
  }
  assert.strictEqual(settingsStore.getSettings().framing.allow, false);
  assert.deepStrictEqual(settingsStore.getSettings().framing.sources, FRAME_DEFAULTS);
  assertBlockingHeaders(await request('GET', '/'), 'after the refused saves');
});

// ---------- the read check on the event stream ----------

test('/api/events with a non-loopback Host gets a 403', async () => {
  const r = await request('GET', '/api/events', { headers: { host: 'example.test:' + port } });
  assert.strictEqual(r.status, 403);
  assertBlockingHeaders(r, 'the 403');
});

test('/api/events with a loopback Host opens the stream', async () => {
  const first = await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: port, path: '/api/events', headers: { host: '127.0.0.1:' + port }, agent: false }, (res) => {
      res.setEncoding('utf8');
      res.once('data', (chunk) => {
        resolve({ status: res.statusCode, type: res.headers['content-type'], chunk: chunk });
        req.destroy();
      });
    });
    req.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
  });
  assert.strictEqual(first.status, 200);
  assert.strictEqual(first.type, 'text/event-stream');
  assert.match(first.chunk, /^retry: 3000/);
});

// ---------- the write gate uses the bound port ----------

test('the write gate compares the Origin against the port the server bound', async () => {
  const saved = process.env.PORT;
  // A PORT that names another port must not change the answer: the gate no
  // longer reads it.
  process.env.PORT = String(port + 1);
  try {
    const ok = await request('POST', '/api/cards', { headers: { origin: 'http://127.0.0.1:' + port }, body: { session: 'gate-ok', project: '' } });
    assert.strictEqual(ok.status, 200, ok.text);
    const local = await request('POST', '/api/cards', { headers: { origin: 'http://localhost:' + port }, body: { session: 'gate-ok', project: '' } });
    assert.strictEqual(local.status, 200, local.text);
    const other = await request('POST', '/api/cards', { headers: { origin: 'http://127.0.0.1:' + (port + 1) }, body: { session: 'gate-no', project: '' } });
    assert.strictEqual(other.status, 403);
  } finally {
    if (saved === undefined) delete process.env.PORT; else process.env.PORT = saved;
  }
});

// ---------- request bodies ----------

test('a JSON body that is not an object gets a 400 on POST /api/cards', async () => {
  for (const body of ['null', '[]', '["s1"]', '"s1"', '42', 'true', '{not json']) {
    const r = await request('POST', '/api/cards', { body: body });
    assert.strictEqual(r.status, 400, body);
    assert.strictEqual(r.json.error, 'session required', body);
  }
  // And on a per-card update, which reads fields straight off the body.
  await request('POST', '/api/cards', { body: { session: 'body-shape', project: '' } });
  for (const body of ['null', '"str"', '[1]']) {
    const r = await request('POST', '/api/cards/body-shape', { body: body });
    assert.strictEqual(r.status, 200, body + ': read as no fields sent');
  }
});

test('a session that is not a non-empty string gets a 400 and makes no card', async () => {
  const before = Object.keys(app.store.board.cards).length;
  for (const session of [{ a: 1 }, ['s'], 7, true, '']) {
    for (const route of ['/api/cards', '/api/hook/stop', '/api/hook/session-end', '/api/hook/skipped-command']) {
      const r = await request('POST', route, { body: { session: session, project: '' } });
      assert.strictEqual(r.status, 400, route + ' ' + JSON.stringify(session));
    }
  }
  assert.strictEqual(Object.keys(app.store.board.cards).length, before);
  assert.strictEqual(app.store.board.cards['[object Object]'], undefined);
});

test('a project that is not a string is stored as no folder', async () => {
  for (const [i, project] of [{ x: 1 }, ['C:\\a'], 5, null].entries()) {
    const id = 'proj-type-' + i;
    const r = await request('POST', '/api/cards', { body: { session: id, project: project } });
    assert.strictEqual(r.status, 200, JSON.stringify(project));
    assert.strictEqual(r.json.card.project, '', JSON.stringify(project));
    assert.strictEqual(app.store.getCard(id).project, '');
  }
});

test('a multi-byte character split across two TCP writes is stored intact', async () => {
  const created = await request('POST', '/api/cards', { body: { session: 'split-utf8', project: '' } });
  assert.strictEqual(created.status, 200);
  for (const headline of ['café ok', 'ship it 🚀 now']) {
    const body = Buffer.from(JSON.stringify({ headline: headline }), 'utf8');
    // Cut one byte into the first multi-byte character, so neither write
    // holds the whole of it.
    const lead = body.findIndex((b) => b >= 0xc0);
    assert.ok(lead > 0, 'the body holds a multi-byte character');
    const cut = lead + 1;
    const head = 'POST /api/cards/split-utf8 HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\n' +
      'Content-Type: application/json\r\nContent-Length: ' + body.length + '\r\nConnection: close\r\n\r\n';
    const raw = await rawRequest([Buffer.concat([Buffer.from(head), body.subarray(0, cut)]), body.subarray(cut)]);
    assert.strictEqual(statusOf(raw), 200, raw.slice(0, 200));
    assert.strictEqual(app.store.getCard('split-utf8').headline, headline);
  }
});

// The cap is in bytes. 400,000 three-byte characters are under 1e6 as a
// string length but about 1.2 MB on the wire, so the body is dropped and no
// card is made. The server stops reading, so the client may see the
// connection close instead of a status: either way nothing is stored.
test('the body cap counts bytes, not characters', async () => {
  const before = Object.keys(app.store.board.cards).length;
  const body = JSON.stringify({ session: 'too-big', project: '', headline: '€'.repeat(400000) });
  assert.ok(body.length < 1e6 && Buffer.byteLength(body) > 1024 * 1024, 'the fixture straddles the two measures');
  let status = null;
  try { status = (await request('POST', '/api/cards', { body: body })).status; } catch (_) { /* closed */ }
  assert.notStrictEqual(status, 200);
  assert.ok(!app.store.getCard('too-big'), 'no card');
  assert.strictEqual(Object.keys(app.store.board.cards).length, before);
});

// ---------- session links on issue items (issue #54) ----------

test('session links: link, join with the card, board issueLinks, notes, and the gate', async () => {
  // A card for the session that adds the item, with text the notes route
  // must return and the list route must not.
  await request('POST', '/api/cards', { body: { session: 'link-sess-1', project: 'C:\\work\\proj' } });
  await request('POST', '/api/cards/link-sess-1', { body: { headline: 'Fix the combobox', body: 'Card body text' } });
  const add = await request('POST', '/api/issues', { body: {
    id: 'linked-item', kind: 'upstream', title: 'Linked item', repo: 'WordPress/gutenberg', session: 'link-sess-1',
  } });
  assert.strictEqual(add.status, 200, add.text);

  // Link a second session, which has no card.
  const link = await request('POST', '/api/issues/linked-item/sessions', { body: { session: 'link-sess-2', role: 'fixing', note: 'branch fix/x' } });
  assert.strictEqual(link.status, 200, link.text);
  assert.strictEqual(link.json.unchanged, false);
  const again = await request('POST', '/api/issues/linked-item/sessions', { body: { session: 'link-sess-2', role: 'fixing', note: 'branch fix/x' } });
  assert.strictEqual(again.json.unchanged, true, 'the same link twice writes nothing');

  // Bad input and the gate.
  assert.strictEqual((await request('POST', '/api/issues/linked-item/sessions', { body: { session: 'link-sess-2', role: 'owner' } })).status, 400);
  assert.strictEqual((await request('POST', '/api/issues/linked-item/sessions', { body: { role: 'fixing' } })).status, 400);
  assert.strictEqual((await request('POST', '/api/issues/no-such-item/sessions', { body: { session: 'link-sess-2' } })).status, 404);
  const cross = await request('POST', '/api/issues/linked-item/sessions', {
    headers: { origin: 'http://evil.example' }, body: { session: 'link-sess-3', role: 'fixing' },
  });
  assert.strictEqual(cross.status, 403);

  // The list joins each session with its card, and only the listed fields.
  const list = await request('GET', '/api/issues');
  assert.deepStrictEqual(list.json.roles, issues.LINK_ROLES);
  const item = list.json.issues.find((i) => i.id === 'linked-item');
  const rows = Object.fromEntries(item.linkedSessions.map((r) => [r.session, r]));
  assert.deepStrictEqual(rows['link-sess-2'].roles, ['fixing']);
  assert.strictEqual(rows['link-sess-2'].card, null);
  assert.deepStrictEqual(rows['link-sess-1'].roles, ['discovered']);
  assert.strictEqual(rows['link-sess-1'].card.headline, 'Fix the combobox');
  assert.strictEqual(rows['link-sess-1'].card.project, 'C:\\work\\proj');
  assert.strictEqual(rows['link-sess-1'].card.body, undefined, 'the list leaves the card text out');
  assert.ok(!('cross' in rows) && !rows['link-sess-3'], 'the refused link is not stored');

  // The board marks the card with its item.
  const board = await request('GET', '/api/board');
  const card = board.json.cards.find((c) => c.id === 'link-sess-1');
  assert.deepStrictEqual(card.issueLinks.map((x) => x.id), ['linked-item']);

  // The notes carry the card text, as one text block per session.
  const notes = await request('GET', '/api/issues/linked-item/notes');
  assert.strictEqual(notes.status, 200, notes.text);
  const one = notes.json.sessions.find((s) => s.session === 'link-sess-1');
  assert.match(one.text, /Fix the combobox \(discovered\)/);
  assert.match(one.text, /Folder: C:\\work\\proj/);
  assert.match(one.text, /Card text:\nCard body text/);
  const two = notes.json.sessions.find((s) => s.session === 'link-sess-2');
  assert.match(two.text, /has no card/);
  // A session with no card still shows its link note (PR #73 review).
  assert.match(two.text, /Link notes: branch fix\/x/);
});

test('a role on an update links the calling session; without a session it is refused', async () => {
  await request('POST', '/api/issues', { body: { id: 'role-item', kind: 'bug', title: 'Role item' } });
  const r = await request('POST', '/api/issues/role-item', { body: { role: 'verified', session: 'role-sess', note: 'checked it' } });
  assert.strictEqual(r.status, 200, r.text);
  assert.deepStrictEqual(r.json.issue.sessions.map((l) => [l.session, l.role]), [['role-sess', 'verified']]);
  assert.match(r.json.issue.history[r.json.issue.history.length - 1].text, /Linked a session as verified; checked it/);
  const none = await request('POST', '/api/issues/role-item', { body: { role: 'verified' } });
  assert.strictEqual(none.status, 400);
  assert.match(none.json.error, /role needs a session/);
});

test('the issue list sends the board columns, and a move is a status change like any other', async () => {
  // Issue #75. The page keeps no copy of the column table, so it has to be in
  // the payload; and a move uses the existing route, so it is behind the write
  // gate and in the history with no code of its own.
  await request('POST', '/api/issues', { body: { id: 'board-item', kind: 'bug', title: 'Board item' } });
  const list = await request('GET', '/api/issues');
  assert.ok(Array.isArray(list.json.columns) && list.json.columns.length, 'the table is in the payload');
  assert.deepStrictEqual(list.json.columns, issues.COLUMNS);

  const move = await request('POST', '/api/issues/board-item', { body: { status: 'drafted', by: 'dashboard' } });
  assert.strictEqual(move.status, 200, move.text);
  assert.strictEqual(move.json.unchanged, false);
  assert.strictEqual(move.json.issue.history.length, 2, 'one line for the add, one for the move');
  assert.strictEqual(move.json.issue.history[1].by, 'dashboard');

  const again = await request('POST', '/api/issues/board-item', { body: { status: 'drafted', by: 'dashboard' } });
  assert.strictEqual(again.json.unchanged, true);
  assert.strictEqual(again.json.issue.history.length, 2);

  const refused = await request('POST', '/api/issues/board-item', { body: { status: 'fixed', by: 'dashboard' } });
  assert.strictEqual(refused.status, 400, 'a bug has no Fixed status');
  const cross = await request('POST', '/api/issues/board-item', {
    headers: { origin: 'http://evil.example' }, body: { status: 'filed', by: 'dashboard' },
  });
  assert.strictEqual(cross.status, 403);
  const after = await request('GET', '/api/issues/board-item');
  assert.strictEqual(after.json.issue.status, 'drafted');
});

test('the usage stand-in is what the routes called', () => {
  // Proves the routes above ran against the stub, so no test reached the
  // real usage endpoint.
  assert.ok(usageCalls.refresh > 0);
});

// Last, after the server is closed by an explicit close() here rather than
// test.after(), so the timer count can be checked once nothing is listening.
test('close() leaves no timer running', async () => {
  assert.ok(intervalsSeen > 0 && liveIntervals.size > 0, 'the server started its heartbeat, so the check below means something');
  // A settings save with the poll on must not start the usage poll when
  // background work is off.
  const seen = intervalsSeen;
  await request('POST', '/api/settings', { body: { usagePoll: { enabled: true, intervalMs: 300000 } } });
  assert.strictEqual(intervalsSeen, seen, 'no usage poll timer');
  await new Promise((resolve) => app.close(resolve));
  app = null;
  assert.strictEqual(liveIntervals.size, 0);
});
