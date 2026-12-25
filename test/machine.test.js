'use strict';

// The laptop strip: lib/machine.js (Hibearnate's status file), its route, and
// the two pure functions of the page that put it into words. Nothing here
// reads the user's own %LOCALAPPDATA%: every Machine gets a file in a temp
// folder, and a clock.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');

const { Machine, statusFile, clean, STALE_MS, SILENT_TICKS } = require('../lib/machine');

let dir = '';
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asd-machine-')); });
test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const T0 = Date.parse('2026-03-02T12:00:00Z');
// What Hibearnate writes, with its names.
function status(over) {
  return Object.assign({
    Version: 1, Running: true, Pid: 1234, StartedAt: '2026-03-02T08:00:00Z', Mode: 'Auto', Effective: 'KeepWorking', KeepUntil: null,
    Busy: 'the agent dashboard', Capped: false, CapAt: '2026-03-02T14:10:00Z', HibernatePending: false, ScreenOn: false, LidOpen: true, OnAC: false,
    LastWakeAt: '2026-03-02T11:02:10Z',
    LastSleep: { At: '2026-03-02T09:30:00Z', Kind: 'hibernate', Cause: 'lid', Text: 'the lid or the power button (Kernel-Power 42, reason 0)', AwakeSeconds: 5400 },
    ThermalCount: 4, ThermalDays: 90, Alerts: [{ Id: 'battery', Level: 'warning', Text: 'Battery at 24%.', Since: '2026-03-02T11:40:00Z' }],
    BatteryPercent: 24, Memory: { UsedPercent: 61, CommitPercent: 55, TotalMb: 32300, FreeMb: 12600 },
    Disk: { Drive: 'C:', FreeGb: 120.4, TotalGb: 475 }, WrittenAt: new Date(T0).toISOString(),
  }, over);
}
let files = 0;
function fixture(over) {
  const file = path.join(dir, 'status-' + (++files) + '.json');
  const f = {
    file, now: T0,
    write(o) { fs.writeFileSync(file, typeof o === 'string' ? o : JSON.stringify(status(o))); },
  };
  if (over !== null) f.write(over);
  f.machine = new Machine({ file, now: () => f.now });
  return f;
}

test('the path is beside the leases, on Windows only, and the opt-out turns it off', () => {
  const env = { LOCALAPPDATA: path.join('X', 'Local') };
  assert.strictEqual(statusFile(env, 'win32'), path.join('X', 'Local', 'Hibearnate', 'status.json'));
  assert.strictEqual(statusFile(env, 'linux'), null);
  assert.strictEqual(statusFile(Object.assign({ AGENT_STATUS_HIBEARNATE: '0' }, env), 'win32'), null);
  assert.deepStrictEqual(new Machine({}).read(), { state: 'off', alerts: [] });
  assert.strictEqual(new Machine({}).tick(), false);
});

test('a fresh file is read into the shape the page uses', () => {
  const m = fixture({}).machine.read();
  assert.strictEqual(m.state, 'running');
  assert.strictEqual(m.mode, 'Auto');
  assert.strictEqual(m.busy, 'the agent dashboard');
  assert.strictEqual(m.memory.usedPercent, 61);
  assert.strictEqual(m.lastSleep.cause, 'lid');
  assert.deepStrictEqual(m.alerts, [{ id: 'battery', level: 'warning', text: 'Battery at 24%.', since: '2026-03-02T11:40:00.000Z' }]);
});

test('no file, a file that is not a status file, and a huge one are "absent"', () => {
  assert.strictEqual(fixture(null).machine.read().state, 'absent');
  const f = fixture('[1,2,3]');
  assert.strictEqual(f.machine.read().state, 'absent');
  f.write('{"Running":true}');
  assert.strictEqual(f.machine.read().state, 'absent');
  f.write(JSON.stringify(status({ Busy: 'x'.repeat(70 * 1024) })));
  assert.strictEqual(f.machine.read().state, 'absent');
});

test('a half-written file keeps the last good answer', () => {
  const f = fixture({});
  assert.strictEqual(f.machine.read().state, 'running');
  f.write('{ "Version": 1, "Runn');
  assert.strictEqual(f.machine.read().busy, 'the agent dashboard');
  fs.unlinkSync(f.file);
  assert.strictEqual(f.machine.read().state, 'absent');
});

test('a value of the wrong type or size is dropped, and the others stay', () => {
  const c = clean(status({
    Mode: 'Turbo', Busy: 'a\u0000b\u2028c\u202ed' + 'x'.repeat(500), BatteryPercent: 900, Memory: 'full', LidOpen: 'yes', LastSleep: { At: 'soon' }, CapAt: 5,
    Alerts: [null, 'x', { Id: 'a' }, { Id: 'b', Text: 'ok', Level: 'loud', Since: 'never' }].concat(Array.from({ length: 50 }, (_, i) => ({ Id: 'n' + i, Text: 't' }))),
  }));
  assert.strictEqual(c.mode, '');
  assert.strictEqual(c.busy.length, 80);
  assert.ok(c.busy.startsWith('a b c dx'), JSON.stringify(c.busy.slice(0, 12)));
  assert.strictEqual(c.batteryPercent, null);
  assert.strictEqual(c.memory, null);
  assert.strictEqual(c.lidOpen, null);
  assert.strictEqual(c.lastSleep, null);
  assert.strictEqual(c.capAt, null);
  assert.deepStrictEqual(c.alerts[0], { id: 'b', level: 'warning', text: 'ok', since: null });
  assert.ok(c.alerts.length <= 20);
  assert.strictEqual(c.disk.freeGb, 120.4);
});

test('a clean exit is "stopped", with no old warnings', () => {
  const m = fixture({ Running: false, Effective: 'Away' }).machine.read();
  assert.strictEqual(m.state, 'stopped');
  assert.deepStrictEqual(m.alerts, []);
});

test('an old file right after a wake is not "gone"; one that stays old is', () => {
  const f = fixture({});
  f.machine.tick();
  f.now += 8 * 60 * 60 * 1000; // the laptop slept: no tick ran
  assert.strictEqual(f.machine.read().state, 'running');
  assert.strictEqual(f.machine.read().stale, true);
  f.machine.tick();
  assert.strictEqual(f.machine.read().state, 'running');
  f.write({ WrittenAt: new Date(f.now).toISOString() }); // Hibearnate's next poll
  f.machine.tick();
  assert.strictEqual(f.machine.read().stale, false);

  f.now += STALE_MS + 1000;
  for (let i = 1; i < SILENT_TICKS; i++) assert.strictEqual(f.machine.tick(), false);
  assert.strictEqual(f.machine.read().state, 'running');
  assert.strictEqual(f.machine.tick(), true, 'the open pages hear about it');
  const m = f.machine.read();
  assert.strictEqual(m.state, 'silent');
  assert.strictEqual(m.alerts.length, 1);
  assert.strictEqual(m.alerts[0].level, 'critical');
  assert.match(m.alerts[0].text, /lid does nothing/);

  f.write({ WrittenAt: new Date(f.now).toISOString() });
  assert.strictEqual(f.machine.read().state, 'running', 'it is back at once');
  assert.strictEqual(f.machine.tick(), true);
});

test('gone while Away is a warning, and says nothing about the lid', () => {
  const f = fixture({ Effective: 'Away' });
  f.now += STALE_MS + 1000;
  for (let i = 0; i < SILENT_TICKS; i++) f.machine.tick();
  const a = f.machine.read().alerts[0];
  assert.strictEqual(a.level, 'warning');
  assert.doesNotMatch(a.text, /lid/);
});

test('tick() is true for a new warning or mode, and not for a number', () => {
  const f = fixture({});
  assert.strictEqual(f.machine.tick(), false);
  f.write({ BatteryPercent: 23, Memory: { UsedPercent: 70 } });
  assert.strictEqual(f.machine.tick(), false);
  f.write({ Alerts: [] });
  assert.strictEqual(f.machine.tick(), true);
  f.write({ Alerts: [], Mode: 'Away', Effective: 'Away' });
  assert.strictEqual(f.machine.tick(), true);
  assert.strictEqual(f.machine.tick(), false);
});

test('the answer is a copy', () => {
  const f = fixture({});
  f.machine.read().alerts.push({ id: 'x' });
  assert.strictEqual(f.machine.read().alerts.length, 1);
});

// ---------- the page ----------

const APP = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
// As in test/issue-board.test.js: one top-level function, lifted by name.
function pageFunction(name) {
  const at = APP.search(new RegExp('^function ' + name + '\\(', 'm'));
  assert.notStrictEqual(at, -1, 'public/app.js has a top-level function ' + name + '()');
  return APP.slice(at, APP.indexOf('\n}\n', at) + 2);
}
const ctx = vm.createContext({});
vm.runInContext(['machineHeadline', 'machineFacts'].map(pageFunction).join('\n'), ctx);
const clock = (iso) => iso.slice(11, 16);
const view = (over) => Object.assign({ state: 'running' }, clean(status(over)));

test('one line says whether the laptop stays awake, and why', () => {
  const line = (over, state) => ctx.machineHeadline(Object.assign(view(over), state ? { state } : {}), clock);
  assert.strictEqual(line({}), 'Auto: awake for the agent dashboard, until 14:10 at the latest');
  assert.strictEqual(line({ Busy: '' }), 'Auto: awake a little longer, nothing is busy now, until 14:10 at the latest');
  assert.strictEqual(line({ Effective: 'Away', CapAt: null }), 'Auto: nothing is busy, so the laptop can sleep');
  assert.strictEqual(line({ Effective: 'Away', Capped: true }), 'Auto: the time limit is reached, so the laptop can sleep');
  assert.strictEqual(line({ Mode: 'KeepWorking', KeepUntil: '2026-03-02T13:00:00Z' }), 'Keep Working: the laptop stays awake until 13:00');
  assert.strictEqual(line({ Mode: 'KeepWorking' }), 'Keep Working: the laptop stays awake until you switch it back');
  assert.strictEqual(line({ Mode: 'Away', Effective: 'Away' }), 'Away: closing the lid hibernates the laptop');
  assert.strictEqual(line({}, 'stopped'), 'Hibearnate is not running');
  assert.strictEqual(line({}, 'silent'), 'Hibearnate has not answered since 12:00');
});

test('the details leave out what is not known', () => {
  const rows = JSON.parse(JSON.stringify(ctx.machineFacts(view({}), clock)));
  assert.deepStrictEqual(rows[0], ['Memory', '61% in use of 32 GB, 55% committed']);
  assert.deepStrictEqual(rows.find((r) => r[0] === 'Last sleep')[1], 'hibernate at 09:30, asked for by the lid or the power button (Kernel-Power 42, reason 0)');
  assert.deepStrictEqual(rows.find((r) => r[0] === 'Battery')[1], '24%, not plugged in');
  const few = ctx.machineFacts(view({ Memory: null, Disk: null, BatteryPercent: null, LastSleep: null, LastWakeAt: null, ThermalCount: null }), clock);
  assert.deepStrictEqual(Array.from(few, (r) => r[0]), ['Reported']);
});

// ---------- the route ----------

test('GET /api/machine sends the state, and nothing else takes the path', async () => {
  const { createServer } = require('../server');
  const { Store } = require('../lib/store');
  const issues = require('../lib/issues');
  const settingsLib = require('../lib/settings');
  const issueStore = new issues.IssueStore(path.join(dir, 'issues.json'));
  issueStore._scheduleSave = () => {};
  const f = fixture({});
  const app = createServer({
    store: new Store({ files: false }), issueStore, settings: settingsLib.createSettingsStore(null),
    usage: { maybeRefresh() {}, getSnapshot() { return {}; }, async fetchUsage() { return {}; }, MIN_INTERVAL_MS: 300000 },
    repo: { webUrl: () => null, webUrlAsync: async () => null }, skipPrompts: { hasPendingSkip: () => false },
    machine: f.machine, extensions: false, background: false,
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const ask = (method, host) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: '/api/machine', headers: { host: host || '127.0.0.1:' + port }, agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end();
  });
  try {
    const got = await ask('GET');
    assert.strictEqual(got.status, 200);
    assert.strictEqual(JSON.parse(got.text).busy, 'the agent dashboard');
    assert.strictEqual((await ask('POST')).status, 404);
    assert.strictEqual((await ask('GET', 'evil.example')).status, 403);
  } finally {
    await new Promise((resolve) => app.close(resolve));
  }
});
