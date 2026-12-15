'use strict';

// Bounds that keep a long session as cheap as a short one: the per-card
// limits in lib/store.js (history, externalEdits, headline, body, leftOff,
// the external-edit path, column labels), the repo-link cache's eviction in
// lib/repo.js, and the server.log rotation in lib/log-rotate.js.
//
// Store tests use a real Store with its debounced save stubbed and its board
// replaced by a fixture (the constructor only READS data/board.json). Log
// tests write to the OS temp dir. Nothing here touches any data/ folder.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Store, LIMITS } = require('../lib/store');
const repo = require('../lib/repo');
const logRotate = require('../lib/log-rotate');

function fixture(cards) {
  const s = new Store({ files: false });
  s._scheduleSave = () => {};
  s.board = { version: 1, columns: s.board.columns.map((c) => Object.assign({}, c)), cards: {} };
  s.archive = { version: 1, cards: {} };
  s.projectMeta = { version: 1, projects: {} };
  cards.forEach((c) => { s.board.cards[c.id] = c; });
  return s;
}

function card(over) {
  return Object.assign({
    id: 'a',
    project: 'C:\\Sites\\alpha',
    projectLabel: 'alpha',
    column: 'working',
    headline: '',
    body: '',
    externalEdits: [],
    createdAt: '2026-08-01T00:00:00.000Z',
    lastActiveAt: '2026-08-01T00:00:00.000Z',
    history: [],
  }, over);
}

function entries(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push({ at: '2026-08-01T00:00:00.000Z', kind: 'update', text: 'e' + i, auto: false });
  return out;
}

// ---------- the limits are the decided values ----------

test('the per-card limits are the documented values', () => {
  assert.deepStrictEqual(Object.assign({}, LIMITS), {
    history: 200, externalEdits: 100, headline: 300, body: 20000,
    leftOff: 2000, editPath: 1024, columnLabel: 60,
    autoTitle: 300, slug: 200, gitBranch: 255, transcriptPath: 1024, model: 100,
  });
});

// ---------- history ----------

test('history keeps the newest 200 entries, dropping the oldest', () => {
  const s = fixture([card()]);
  for (let i = 0; i < 250; i++) s.updateCard('a', { appendBullet: 'n' + i });
  const h = s.board.cards.a.history;
  assert.strictEqual(h.length, LIMITS.history);
  assert.strictEqual(h[h.length - 1].text, 'Added a note', 'the newest entry is last');
});

test('a card from an older, longer board file keeps every field and is trimmed on its next write', () => {
  const old = card({
    history: entries(500),
    externalEdits: Array.from({ length: 150 }, (_, i) => 'D:\\other\\f' + i + '.txt'),
    userNote: 'mine',
    customField: { kept: true },
  });
  const s = fixture([old]);
  // Loading does not touch it.
  assert.strictEqual(s.board.cards.a.history.length, 500);
  s.updateCard('a', { headline: 'next write' });
  const c = s.board.cards.a;
  assert.strictEqual(c.history.length, LIMITS.history);
  assert.strictEqual(c.history[0].text, 'e301', 'the oldest entries went, in order');
  assert.strictEqual(c.history[c.history.length - 1].text, 'Updated the headline/description');
  assert.strictEqual(c.userNote, 'mine');
  assert.deepStrictEqual(c.customField, { kept: true });
  assert.strictEqual(c.externalEdits.length, 150, 'untouched until an external edit is recorded');
});

test('a late session end still stamps its own history line after a trim', () => {
  const s = fixture([card({ history: entries(LIMITS.history) })]);
  const at = '2026-08-01T00:00:05.000Z';
  assert.ok(s.markSessionEnded('a', { at: at }));
  const h = s.board.cards.a.history;
  assert.strictEqual(h.length, LIMITS.history);
  assert.strictEqual(h[h.length - 1].text, 'Session ended');
  assert.strictEqual(h[h.length - 1].at, at);
});

// ---------- externalEdits and the edit path ----------

test('externalEdits keeps the newest 100 distinct files', () => {
  const s = fixture([card()]);
  for (let i = 0; i < 130; i++) s.addExternalEdit('a', 'D:\\other\\f' + i + '.txt');
  s.addExternalEdit('a', 'D:\\other\\f129.txt'); // a repeat adds nothing
  const list = s.board.cards.a.externalEdits;
  assert.strictEqual(list.length, LIMITS.externalEdits);
  assert.strictEqual(list[0], 'D:\\other\\f30.txt');
  assert.strictEqual(list[list.length - 1], 'D:\\other\\f129.txt');
});

test('an external-edit path that is not a usable string is not stored', () => {
  const s = fixture([card()]);
  for (const bad of [{ path: 'x' }, ['a'], 42, true, '', 'C:\\' + 'x'.repeat(LIMITS.editPath)]) {
    assert.strictEqual(s.addExternalEdit('a', bad), null, JSON.stringify(bad).slice(0, 40));
  }
  assert.deepStrictEqual(s.board.cards.a.externalEdits, []);
  assert.strictEqual(s.board.cards.a.history.length, 0);
  const ok = 'C:\\' + 'x'.repeat(LIMITS.editPath - 3);
  assert.ok(s.addExternalEdit('a', ok), 'a path exactly at the limit is kept');
  assert.deepStrictEqual(s.board.cards.a.externalEdits, [ok]);
});

// ---------- headline and body ----------

test('headline is cut to 300 characters and body to 20,000', () => {
  const s = fixture([card()]);
  s.updateCard('a', { headline: 'h'.repeat(1000), body: 'b'.repeat(50000) });
  const c = s.board.cards.a;
  assert.strictEqual(c.headline.length, LIMITS.headline);
  assert.ok(c.headline.endsWith('…'));
  assert.strictEqual(c.body.length, LIMITS.body);
  assert.ok(c.body.endsWith('…'));
  // Sending the same oversized text again is not a second change.
  const n = c.history.length;
  s.updateCard('a', { headline: 'h'.repeat(1000), body: 'b'.repeat(50000) });
  assert.strictEqual(c.history.length, n);
});

test('text within the limits is stored as given', () => {
  const s = fixture([card()]);
  const h = 'h'.repeat(LIMITS.headline);
  const b = 'line\n'.repeat(LIMITS.body / 5);
  s.updateCard('a', { headline: h, body: b });
  assert.strictEqual(s.board.cards.a.headline, h);
  assert.strictEqual(s.board.cards.a.body, b, 'an authored body is not line-trimmed');
});

test('a cut never splits a surrogate pair', () => {
  const s = fixture([card()]);
  s.updateCard('a', { headline: 'x'.repeat(LIMITS.headline - 2) + '😀😀😀' });
  const hl = s.board.cards.a.headline;
  assert.ok(hl.length <= LIMITS.headline);
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(hl), 'no lone high surrogate: ' + JSON.stringify(hl.slice(-4)));
});

test('note appends keep their 4,000-character trim, and one huge bullet hits the 20,000 ceiling', () => {
  const s = fixture([card()]);
  for (let i = 0; i < 100; i++) s.updateCard('a', { appendBullet: 'note ' + i + ' ' + 'z'.repeat(80) });
  const trimmed = s.board.cards.a.body;
  assert.ok(trimmed.length <= 4000, 'the note trim still applies: ' + trimmed.length);
  assert.ok(trimmed.startsWith('- … (older notes trimmed)'));
  s.updateCard('a', { appendBullet: 'q'.repeat(30000) });
  assert.strictEqual(s.board.cards.a.body.length, LIMITS.body);
});

// ---------- leftOff ----------

test('a posted leftOff must be a string; it is stored in the shape the card renders', () => {
  const s = fixture([card({ leftOff: null })]);
  for (const bad of [{ text: 'obj' }, ['x'], 42, true, '   ']) {
    s.updateCard('a', { leftOff: bad });
    assert.strictEqual(s.board.cards.a.leftOff, null, JSON.stringify(bad));
  }
  s.updateCard('a', { leftOff: '  Stopped at step 3.  ' });
  const lo = s.board.cards.a.leftOff;
  assert.strictEqual(lo.text, 'Stopped at step 3.');
  assert.strictEqual(lo.auto, false);
  assert.ok(typeof lo.at === 'string');
  s.updateCard('a', { leftOff: 'w'.repeat(10000) });
  assert.strictEqual(s.board.cards.a.leftOff.text.length, LIMITS.leftOff);
});

test('the Stop backstop captures only string text, cut to the leftOff limit', () => {
  const s = fixture([card({ leftOff: null }), card({ id: 'b', leftOff: null })]);
  s.applyStopBackstop('a', { text: 'not a string' });
  assert.strictEqual(s.board.cards.a.leftOff, null);
  assert.strictEqual(s.board.cards.a.column, 'needs_input', 'the move itself still happens');
  s.applyStopBackstop('b', 'y'.repeat(5000));
  assert.strictEqual(s.board.cards.b.leftOff.text.length, LIMITS.leftOff);
  assert.strictEqual(s.board.cards.b.leftOff.auto, true);
});

// ---------- column labels ----------

test('a column label must be a string, and is cut to 60 characters', () => {
  const s = fixture([]);
  for (const bad of [{ a: 1 }, ['x'], 42, null, '   ']) {
    assert.strictEqual(s.addColumn(bad), null, JSON.stringify(bad));
  }
  const col = s.addColumn('L'.repeat(200));
  assert.strictEqual(col.label.length, LIMITS.columnLabel);
  s.renameColumn(col.key, { label: 'obj' });
  assert.strictEqual(col.label.length, LIMITS.columnLabel, 'a non-string rename keeps the old label');
  s.renameColumn(col.key, '  Merging  ');
  assert.strictEqual(col.label, 'Merging');
});

test('stored column labels are checked on load', () => {
  const s = fixture([]);
  s.board.columns.splice(3, 0,
    { key: 'obj_label', label: { evil: true }, kind: 'custom', color: '#a06bff' },
    { key: 'long_label', label: 'M'.repeat(500), kind: 'custom', color: '#24b8c4' },
    { key: 'fine', label: 'Merging', kind: 'custom', color: '#e0609a' });
  s._cleanColumnLabels();
  assert.strictEqual(s.getColumn('obj_label').label, 'obj_label', 'falls back to the key');
  assert.strictEqual(s.getColumn('long_label').label.length, LIMITS.columnLabel);
  assert.strictEqual(s.getColumn('fine').label, 'Merging');
  assert.strictEqual(s.getColumn('working').label, 'Working');
});

// ---------- session metadata ----------

test('session metadata has limits: titles are cut, a branch or path past its limit is ignored', () => {
  const s = fixture([card({ gitBranch: 'main', transcriptPath: 'C:\\t\\a.jsonl', model: 'claude-x' })]);
  s.setSessionMeta('a', {
    aiTitle: 'T'.repeat(400),
    slug: 'S'.repeat(400),
    gitBranch: 'b'.repeat(LIMITS.gitBranch + 1),
    transcriptPath: 'p'.repeat(LIMITS.transcriptPath + 1),
  });
  const c = s.getCard('a');
  assert.strictEqual(c.autoTitle.length, LIMITS.autoTitle);
  assert.strictEqual(c.slug.length, LIMITS.slug);
  assert.strictEqual(c.gitBranch, 'main', 'an overlong branch leaves the stored one');
  assert.strictEqual(c.transcriptPath, 'C:\\t\\a.jsonl', 'an overlong path leaves the stored one');

  s.setSessionMeta('a', { gitBranch: 'feature/x', transcriptPath: { p: 1 }, aiTitle: 7 });
  assert.strictEqual(s.getCard('a').gitBranch, 'feature/x', 'a branch within the limit is stored');
  assert.strictEqual(s.getCard('a').transcriptPath, 'C:\\t\\a.jsonl');

  assert.strictEqual(s.setModel('a', 'm'.repeat(LIMITS.model + 1)), null);
  assert.strictEqual(s.getCard('a').model, 'claude-x', 'an overlong model id is ignored');
});

// ---------- repo-link cache ----------

test('the repo-link cache drops entries older than its 30-second window', () => {
  const t0 = 1e12;
  repo._remember('C:\\evict\\old', 'https://github.com/o/old', t0);
  assert.ok(repo._cacheHas('C:\\evict\\old'));
  repo._remember('C:\\evict\\new', 'https://github.com/o/new', t0 + repo.MAX_AGE_MS + 1);
  assert.ok(!repo._cacheHas('C:\\evict\\old'), 'expired entry evicted on the next write');
  assert.ok(repo._cacheHas('C:\\evict\\new'));
});

test('the repo-link cache never holds more than MAX_ENTRIES folders', () => {
  const t0 = 2e12;
  for (let i = 0; i < repo.MAX_ENTRIES * 3; i++) repo._remember('C:\\cap\\p' + i, null, t0);
  assert.strictEqual(repo._cacheSize(), repo.MAX_ENTRIES);
  assert.ok(repo._cacheHas('C:\\cap\\p' + (repo.MAX_ENTRIES * 3 - 1)), 'the newest stays');
  assert.ok(!repo._cacheHas('C:\\cap\\p0'), 'the oldest went');
});

// ---------- server.log rotation ----------

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csd-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('server.log rotates at 1 MB into one .1 copy, replacing an older .1', (t) => {
  assert.strictEqual(logRotate.MAX_LOG_BYTES, 1024 * 1024);
  const dir = tempDir(t);
  const log = path.join(dir, 'server.log');
  fs.writeFileSync(log, 'x'.repeat(logRotate.MAX_LOG_BYTES - 1));
  assert.strictEqual(logRotate.rotate(log), false, 'under the limit: left alone');
  assert.ok(fs.existsSync(log));
  fs.appendFileSync(log, 'y');
  fs.writeFileSync(log + '.1', 'older copy');
  assert.strictEqual(logRotate.rotate(log), true);
  assert.ok(!fs.existsSync(log), 'the next server starts a fresh file');
  assert.strictEqual(fs.statSync(log + '.1').size, logRotate.MAX_LOG_BYTES);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['server.log.1'], 'only one copy is kept');
});

test('log rotation never throws', (t) => {
  const dir = tempDir(t);
  assert.strictEqual(logRotate.rotate(path.join(dir, 'missing.log')), false);
  assert.strictEqual(logRotate.rotate(''), false);
  assert.strictEqual(logRotate.rotate(null), false);
  assert.strictEqual(logRotate.rotate({}), false);
  // A folder where the log should be: stat works, the rename has nothing
  // sensible to do. It must come back false or true, never throw.
  const log = path.join(dir, 'server.log');
  fs.writeFileSync(log, 'z'.repeat(10));
  fs.mkdirSync(log + '.1');
  fs.writeFileSync(path.join(log + '.1', 'keep'), 'x');
  assert.doesNotThrow(() => logRotate.rotate(log, 5));
});
