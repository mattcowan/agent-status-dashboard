'use strict';

// A settings file that cannot be written (issue #79). The save changed the
// running server, the write failed, the error was dropped and the answer was
// an ordinary 200. At the next start the old settings came back in silence,
// and three of them are security decisions: which extensions run, what each
// may do, and which pages may frame the dashboard.
//
//   createSettingsStore()  saveError() says whether the last write failed
//   POST /api/settings     the answer carries `saveError`, and only then
//
// "Cannot be written" is a path below a FILE: no permission trick is needed,
// it fails on every platform, and for an administrator too.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { Store } = require('../lib/store');
const settingsLib = require('../lib/settings');
const { createServer } = require('../server');

let tmpDir = null;
let badFile = null;

test.before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asd-setwrite-'));
  fs.writeFileSync(path.join(tmpDir, 'a-file'), 'not a folder');
  badFile = path.join(tmpDir, 'a-file', 'settings.json');
  fs.mkdirSync(path.join(tmpDir, 'extensions', 'stub'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'extensions', 'stub', 'server.js'),
    "'use strict';\nmodule.exports.activate = (api) => { api.route('GET', '/ping', (ctx) => ctx.json(200, { ok: true })); };\n");
});
test.after(() => { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); });

// The lines console.error() got while fn ran.
async function logged(fn) {
  const lines = [];
  const real = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  try { await fn(); } finally { console.error = real; }
  return lines;
}

test('the store keeps the change, says that the write failed, and logs one line', async () => {
  const s = settingsLib.createSettingsStore(badFile);
  assert.strictEqual(s.saveError(), null, 'nothing was written yet');
  const lines = await logged(() => {
    const out = s.updateSettings({ framing: { allow: true, sources: ['http://secret-host.example:81'] } });
    assert.strictEqual(out.framing.allow, true);
  });
  assert.strictEqual(s.getSettings().framing.allow, true, 'in effect in the running server');
  assert.match(s.saveError(), /^E[A-Z]+$/);
  assert.strictEqual(lines.length, 1);
  assert.ok(lines[0].includes(s.saveError()), lines[0]);
  assert.ok(!/secret-host/.test(lines[0]), 'no setting value in the log');
  assert.ok(!lines[0].includes(tmpDir), 'and no path');
  // One line for each failed write.
  assert.strictEqual((await logged(() => { s.updateSettings({}); s.updateSettings({}); })).length, 2);
});

test('a write that works reports nothing, also after one that did not', async () => {
  const dir = path.join(tmpDir, 'later');
  fs.writeFileSync(dir, 'a file where the folder should be');
  const file = path.join(dir, 'settings.json');
  const s = settingsLib.createSettingsStore(file);
  await logged(() => s.updateSettings({ selfEnd: { enabled: true } }));
  assert.ok(s.saveError());
  fs.unlinkSync(dir);
  fs.mkdirSync(dir);
  const lines = await logged(() => s.updateSettings({}));
  assert.strictEqual(s.saveError(), null);
  assert.deepStrictEqual(lines, []);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).selfEnd.enabled, true, 'the earlier change is in the file now');
});

test('a store in memory never reports a failed write', () => {
  const s = settingsLib.createSettingsStore(null);
  s.updateSettings({ selfEnd: { enabled: true } });
  assert.strictEqual(s.saveError(), null);
});

test('an error with no code still counts as a failure', async () => {
  // A disk filter or a test double can throw a plain Error.
  const s = settingsLib.createSettingsStore(path.join(tmpDir, 'x.json'), () => { throw new Error('private text C:\\somewhere'); });
  const lines = await logged(() => s.updateSettings({}));
  assert.strictEqual(s.saveError(), 'UNKNOWN');
  assert.ok(!/private text/.test(lines[0]));
});

test('each dialog shows its message in the bar that stays in view, beside Save', () => {
  // It was above the bar, at the end of a form taller than the window: Save
  // was always on screen, and the reason it did not close the dialog was not.
  // The Settings dialog was first (issue #79), then the two edit dialogs
  // (issue #82).
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const bars = html.match(/<div class="pe-actions[^"]*">[\s\S]*?<\/div>/g) || [];
  assert.strictEqual(bars.length, 3, 'a new dialog with a Save bar belongs in this list');
  for (const name of ['settings', 'projectEdit', 'issueEdit']) {
    const bar = bars.find((b) => b.includes('id="' + name + 'Save"'));
    assert.ok(bar, name + ': the bar is there');
    assert.match(bar, /^<div class="pe-actions with-error">/, name);
    assert.ok(bar.includes('id="' + name + 'Error" role="alert"'), name + ': the message is in it');
  }
});

// ---------- the route ----------

async function withServer(settings, fn) {
  const store = new Store({ files: false });
  store._scheduleSave = () => {};
  const { EventEmitter } = require('events');
  const app = createServer({
    store: store, settings: settings,
    issueStore: Object.assign(new EventEmitter(), { list: () => [], openCount: () => 0 }),
    usage: { maybeRefresh() {}, getSnapshot() { return {}; }, async fetchUsage() { return {}; }, MIN_INTERVAL_MS: 300000 },
    repo: { webUrl: () => null, webUrlAsync: async () => null },
    skipPrompts: { hasPendingSkip: () => false }, background: false,
    extensions: { dir: path.join(tmpDir, 'extensions'), dataDir: path.join(tmpDir, 'data'), env: {}, log: () => {} },
  });
  const port = await new Promise((resolve) => app.listen(0, '127.0.0.1', () => resolve(app.server.address().port)));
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
  try { await fn(send); } finally { await new Promise((resolve) => app.close(resolve)); }
}

test('a failed write: status 200, the settings as before, and saveError beside them', async () => {
  const settings = settingsLib.createSettingsStore(badFile);
  await logged(() => withServer(settings, async (send) => {
    const on = await send('POST', '/api/settings', { extensions: { enabled: ['stub'] } });
    assert.strictEqual(on.status, 200, 'a client that is not the page must not see a failed save');
    assert.match(on.json.saveError, /^E[A-Z]+$/);
    // What a client such as Hibearnate reads is where it was.
    assert.deepStrictEqual(on.json.hibearnate.columns, ['working']);
    assert.strictEqual((await send('GET', '/api/ext/stub/ping')).status, 200, 'turned on, now');

    const off = await send('POST', '/api/settings', { extensions: { enabled: [] } });
    assert.ok(off.json.saveError);
    assert.strictEqual((await send('GET', '/api/ext/stub/ping')).status, 404, 'turned off, now');

    // It is about one save, not a setting: a read does not carry it.
    const read = await send('GET', '/api/settings');
    assert.ok(!('saveError' in read.json));
    // And a client that sends back what it got cannot store it.
    await send('POST', '/api/settings', off.json);
    assert.ok(!('saveError' in settings.getSettings()));
  }));
});

test('a write that works: the answer is exactly the settings', async () => {
  await withServer(settingsLib.createSettingsStore(path.join(tmpDir, 'good.json')), async (send) => {
    const r = await send('POST', '/api/settings', { selfEnd: { enabled: true } });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.json, (await send('GET', '/api/settings')).json);
  });
});

test('a settings store that cannot report (a stand-in with two methods) still works', async () => {
  const s = settingsLib.createSettingsStore(null);
  await withServer({ getSettings: s.getSettings, updateSettings: s.updateSettings }, async (send) => {
    const r = await send('POST', '/api/settings', { selfEnd: { enabled: true } });
    assert.strictEqual(r.status, 200);
    assert.ok(!('saveError' in r.json));
  });
});
