'use strict';

// A save that fails is tried again until it succeeds (issue #97). It was logged
// once and forgotten: the change was in memory only until something else
// changed, and hasPendingSave() said that nothing was waiting, so the handlers
// for uncaught errors did not write the board before the process ended.
//
// The two stores have the same rules and each its own code, so every test runs
// on both. The write is a stand-in that refuses when the test says so. The
// waits are recorded, and cut to some milliseconds.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { Store } = require('../lib/store');
const { IssueStore } = require('../lib/issues');
const { retryDelay } = require('../lib/save-retry');

let dir = null;
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asd-retry-')); });
test.after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check) {
  for (const end = Date.now() + 5000; Date.now() < end; await wait(5)) if (check()) return true;
  return false;
}

// A store with a write that can refuse. `disk` is what the last good write had.
let files = 0;
function setup(kind) {
  const s = kind === 'board' ? new Store({ files: false }) : new IssueStore(path.join(dir, 'items-' + (++files) + '.json'));
  const t = { s: s, refuse: false, tries: 0, disk: null, waits: [], changes: 0, n: 0 };
  const now = () => JSON.stringify(kind === 'board' ? s.board.cards : s.items);
  s[kind === 'board' ? '_writeFiles' : '_write'] = () => {
    t.tries++;
    if (t.refuse) throw new Error('ENOSPC: no space left on device');
    t.disk = now();
  };
  const timer = s._setSaveTimer;
  s._setSaveTimer = function (ms, retry) {
    t.waits.push(ms);
    timer.call(s, retry ? Math.min(ms, 10) : ms, retry);
  };
  s.on('change', () => { t.changes++; });
  t.change = () => {
    t.n++;
    if (kind === 'board') s.upsertSession('card-' + t.n, 'C:\\work\\alpha');
    else assert.ifError(s.create({ kind: 'bug', title: 'Item ' + t.n, repo: 'a/b' }).error);
  };
  t.onDisk = () => t.disk === now();
  return t;
}

// The lines the stores write to the log while fn runs.
async function logOf(fn) {
  const real = console.error;
  const lines = [];
  console.error = (text) => { lines.push(String(text)); };
  try { await fn(); } finally { console.error = real; }
  return lines;
}

test('the wait doubles from one second and stops at one minute', () => {
  assert.deepStrictEqual([1, 2, 3, 4, 5, 6, 7, 8].map(retryDelay), [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
  assert.strictEqual(retryDelay(5000), 60000, 'after a night with a full disk as well');
});

for (const kind of ['board', 'issues']) {
  test(kind + ': a write that failed is tried again with no other change', async () => {
    const t = setup(kind);
    const lines = await logOf(async () => {
      t.refuse = true;
      t.change();
      assert.ok(await until(() => t.tries === 1));
      assert.strictEqual(t.s.hasPendingSave(), true, 'memory is ahead of the disk, and the store says so');
      assert.strictEqual(t.disk, null);
      t.refuse = false;
      assert.ok(await until(() => t.disk !== null), 'written by a later try');
    });
    assert.ok(t.onDisk());
    assert.strictEqual(t.s.hasPendingSave(), false);
    assert.deepStrictEqual(t.waits, [120, 1000]);
    assert.strictEqual(lines.length, 2, lines.join('\n'));
    assert.match(lines[0], /save failed, and is tried again.*ENOSPC/);
    assert.match(lines[1], /saved again, after 1 failed/);
    const tries = t.tries;
    await wait(60);
    assert.strictEqual(t.tries, tries, 'and then no more');
  });

  test(kind + ': a disk that keeps refusing costs one log line, one event and longer waits', async () => {
    const t = setup(kind);
    const lines = await logOf(async () => {
      t.refuse = true;
      t.change();
      assert.ok(await until(() => t.tries >= 9));
    });
    assert.deepStrictEqual(t.waits.slice(0, 9), [120, 1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    assert.strictEqual(lines.length, 1, lines.join('\n'));
    assert.strictEqual(t.changes, 1, 'the open pages hear of the change once');
    assert.strictEqual(t.s.hasPendingSave(), true);
    clearTimeout(t.s._saveTimer);
  });

  test(kind + ': a change during the wait is saved after the usual delay, and is one event', async () => {
    const t = setup(kind);
    await logOf(async () => {
      t.refuse = true;
      t.change();
      assert.ok(await until(() => t.waits.length === 2));
      // Leave the store in a wait that this test cannot outlast.
      clearTimeout(t.s._saveTimer);
      t.s._saveTimer = setTimeout(() => {}, 60000);
      t.refuse = false;
      t.change();
      t.change();
      assert.ok(await until(() => t.disk !== null));
    });
    assert.ok(t.onDisk(), 'with both changes');
    assert.deepStrictEqual(t.waits, [120, 1000, 120]);
    assert.strictEqual(t.changes, 2);
    // The count starts again after a good save.
    await logOf(async () => {
      t.refuse = true;
      t.change();
      assert.ok(await until(() => t.waits.length >= 5));
      clearTimeout(t.s._saveTimer);
    });
    assert.deepStrictEqual(t.waits.slice(3, 5), [120, 1000]);
  });

  test(kind + ': flushSync() during the wait writes, and ends the tries', async () => {
    const t = setup(kind);
    const lines = await logOf(async () => {
      t.refuse = true;
      t.change();
      assert.ok(await until(() => t.tries === 1));
      t.refuse = false;
      t.s.flushSync();
    });
    assert.ok(t.onDisk());
    assert.strictEqual(t.s.hasPendingSave(), false);
    assert.strictEqual(lines.length, 2);
    const tries = t.tries;
    await wait(60);
    assert.strictEqual(t.tries, tries);
  });
}

for (const kind of ['board', 'issues']) {
  test(kind + ': a change that flushSync() saves is one event for the open pages', async () => {
    // The timer that flushSync() clears was the one that would have told them.
    // The fault handlers flush both stores and the server goes on.
    const t = setup(kind);
    t.change();
    t.s.flushSync();
    assert.strictEqual(t.changes, 1);
    await wait(200); // longer than the store's own delay
    assert.strictEqual(t.changes, 1);
    assert.ok(t.onDisk());
  });
}

test('an error that ends the server after a failed save still writes the board', () => {
  // The real handlers of server.js, in a process of their own.
  const out = path.join(dir, 'written.txt');
  const child = `
    const fs = require('fs');
    const [root, out, items] = process.argv.slice(1);
    const { Store } = require(root + '/lib/store');
    const { IssueStore } = require(root + '/lib/issues');
    const { createServer, installFaultHandlers } = require(root + '/server');
    const store = new Store({ files: false });
    let refuse = true;
    store._writeFiles = () => {
      if (refuse) { refuse = false; setTimeout(() => { throw new Error('the server fails'); }, 20); throw new Error('ENOSPC'); }
      fs.writeFileSync(out, Object.keys(store.board.cards).join());
    };
    createServer({
      store: store, issueStore: new IssueStore(items), settings: require(root + '/lib/settings').createSettingsStore(null),
      usage: { maybeRefresh() {}, getSnapshot() { return {}; }, async fetchUsage() { return {}; }, MIN_INTERVAL_MS: 300000 },
      repo: { webUrl: () => null, webUrlAsync: async () => null }, skipPrompts: { hasPendingSkip: () => false },
      background: false, extensions: false,
    });
    installFaultHandlers();
    store.upsertSession('card-1', 'C:/work/alpha');
    setTimeout(() => { console.log('still here'); process.exit(0); }, 5000);`;
  const r = spawnSync(process.execPath, ['-e', child, path.join(__dirname, '..').replace(/\\/g, '/'), out, path.join(dir, 'child-items.json')],
    { encoding: 'utf8', timeout: 20000 });
  assert.strictEqual(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /save failed[^]*uncaught: Error: the server fails/);
  assert.strictEqual(fs.readFileSync(out, 'utf8'), 'card-1');
});
