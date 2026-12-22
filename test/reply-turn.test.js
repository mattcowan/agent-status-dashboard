'use strict';

// Issue #52: a reply to a card outside Working (Ready for Review, a custom
// column) starts a turn. The card stays in its column, the Stop backstop
// records where it left off, and the Hibearnate lease counts the card as
// Working until Stop. Any column change ends the turn, because a declared
// outcome or a drag says where the card belongs.
//
// Same fixture as prompt-resume.test.js: a real Store, saves stubbed, board
// replaced by a fixture, never data/.

const test = require('node:test');
const assert = require('node:assert');

const { Store } = require('../lib/store');
const hb = require('../lib/hibearnate');

function fixture(cards) {
  const s = new Store({ files: false });
  s._scheduleSave = () => {};
  s.board = { version: 1, columns: s.board.columns, cards: {} };
  s.archive = { version: 1, cards: {} };
  (cards || []).forEach((c) => { s.board.cards[c.id] = c; });
  return s;
}

function card(over) {
  return Object.assign({
    id: 's1',
    project: 'C:\\Sites\\alpha',
    column: 'task_completed',
    headline: 'Title',
    body: 'Finished body',
    leftOff: { text: 'old answer', auto: false, at: '2026-10-01T10:00:00.000Z' },
    userNote: '',
    externalEdits: [],
    autoMoved: false,
    createdAt: '2026-10-01T09:00:00.000Z',
    updatedAt: '2026-10-01T10:00:00.000Z',
    lastActiveAt: '2026-10-01T10:00:00.000Z',
    sessionEndedAt: null,
    endedBy: null,
    turnAt: null,
    history: [],
  }, over);
}

const prompt = (s, id) => s.upsertSession(id || 's1', 'C:\\Sites\\alpha', 'prompt');

// ----- the store -----

test('a reply to Ready for Review starts a turn and keeps the column', () => {
  const s = fixture([card()]);
  const r = prompt(s);
  assert.strictEqual(r.column, 'task_completed');
  assert.strictEqual(r.turnAt, r.lastActiveAt);
  assert.strictEqual(r.history.length, 0, 'no status entry: the card did not move');
});

test('Stop after a reply records where it left off and keeps the column', () => {
  for (const column of ['task_completed', 'my_column']) {
    const s = fixture([card({ column })]);
    prompt(s);
    s.applyStopBackstop('s1', 'new answer');
    const c = s.board.cards.s1;
    assert.strictEqual(c.column, column, column);
    assert.strictEqual(c.leftOff.text, 'new answer', column);
    assert.strictEqual(c.leftOff.auto, true, column);
    assert.strictEqual(c.autoMoved, false, column + ': it was not moved');
    assert.strictEqual(c.turnAt, null, column);
  }
});

test('a declared outcome during the turn wins over the backstop', () => {
  for (const column of ['task_completed', 'needs_input', 'working']) {
    const s = fixture([card()]);
    prompt(s);
    s.updateCard('s1', { column, auto: false });
    assert.strictEqual(s.board.cards.s1.turnAt, null, column);
    if (column === 'working') continue; // the Working path is the old backstop
    s.applyStopBackstop('s1', 'new answer');
    assert.strictEqual(s.board.cards.s1.column, column, column);
    assert.strictEqual(s.board.cards.s1.leftOff.text, 'old answer', column);
  }
});

test('a drag on the board ends the turn too', () => {
  const s = fixture([card()]);
  prompt(s);
  s.moveCard('s1', 'needs_input', false);
  s.applyStopBackstop('s1', 'new answer');
  assert.strictEqual(s.board.cards.s1.leftOff.text, 'old answer');
});

test('a note or a headline does not end the turn', () => {
  const s = fixture([card()]);
  prompt(s);
  s.updateCard('s1', { appendBullet: 'detail' });
  s.updateCard('s1', { headline: 'New title' });
  assert.ok(s.board.cards.s1.turnAt);
});

test('only the reply starts a turn: CLI upserts and skip-listed prompts do not', () => {
  for (const source of [undefined, 'startup', 'resume']) {
    const s = fixture([card()]);
    s.upsertSession('s1', 'C:\\Sites\\alpha', source);
    assert.strictEqual(s.board.cards.s1.turnAt, null, String(source));
    // A skip-listed prompt never POSTs, so its Stop arrives with no turn.
    s.applyStopBackstop('s1', 'commit message text');
    assert.strictEqual(s.board.cards.s1.leftOff.text, 'old answer', String(source));
  }
});

test('a skip-listed prompt after an interrupted turn ends the leftover flag', () => {
  const s = fixture([card()]);
  prompt(s); // this turn is interrupted with Esc: no Stop arrives
  s.noteSkipCommand('s1', 'git-commit-message');
  assert.strictEqual(s.board.cards.s1.turnAt, null);
  s.applyStopBackstop('s1', 'feat: a commit message');
  assert.strictEqual(s.board.cards.s1.leftOff.text, 'old answer');
});

test('a rejected command name still saves the turn it ended', () => {
  const s = fixture([card()]);
  let saves = 0;
  s._scheduleSave = () => { saves++; };
  prompt(s);
  saves = 0;
  assert.strictEqual(s.noteSkipCommand('s1', '../not a command'), null);
  assert.strictEqual(s.board.cards.s1.turnAt, null);
  assert.strictEqual(saves, 1);
  // No turn to end: a rejected name writes nothing, as before.
  assert.strictEqual(s.noteSkipCommand('s1', '../not a command'), null);
  assert.strictEqual(saves, 1);
});

test('a Stop the server marks as skipped records nothing, even with a turn on disk', () => {
  // The skip-listed prompt's report was lost (server down), so the turn of an
  // interrupted reply is still set when this Stop arrives.
  const s = fixture([card({ turnAt: '2026-10-01T10:00:00.000Z' })]);
  s.applyStopBackstop('s1', 'feat: a commit message', { skipped: true });
  const c = s.board.cards.s1;
  assert.strictEqual(c.leftOff.text, 'old answer');
  assert.strictEqual(c.turnAt, null);
  // Working keeps the old backstop: skipped does not change it.
  const w = fixture([card({ column: 'working' })]);
  w.applyStopBackstop('s1', 'text', { skipped: true });
  assert.strictEqual(w.board.cards.s1.column, 'needs_input');
});

// Until issue #74 the archived record stayed in the archive, and this checked
// that a reply did not stamp it there. The intent is the same: no card in the
// archive is ever in a turn. The card now comes back to the board instead.
test('a reply to an archived session leaves no card in a turn in the archive', () => {
  const s = fixture([]);
  s.archive.cards.s1 = card({ column: 'done', archivedAt: '2026-10-02T00:00:00.000Z', archivedFrom: 'task_completed' });
  prompt(s);
  assert.deepStrictEqual(Object.keys(s.archive.cards), []);
  assert.ok(s.board.cards.s1.turnAt);
});

test('Done is never written by the backstop, turn or not', () => {
  const s = fixture([card({ column: 'done' })]);
  prompt(s);
  s.applyStopBackstop('s1', 'new answer');
  const c = s.board.cards.s1;
  assert.strictEqual(c.column, 'done');
  assert.strictEqual(c.leftOff.text, 'old answer');
  assert.strictEqual(c.turnAt, null);
});

test('an empty last message leaves the old text, and still ends the turn', () => {
  const s = fixture([card()]);
  prompt(s);
  s.applyStopBackstop('s1', '');
  assert.strictEqual(s.board.cards.s1.leftOff.text, 'old answer');
  assert.strictEqual(s.board.cards.s1.turnAt, null);
});

test('a reply to Needs Input still moves to Working (#47), and Stop returns it', () => {
  const s = fixture([card({ column: 'needs_input' })]);
  prompt(s);
  assert.strictEqual(s.board.cards.s1.column, 'working');
  s.applyStopBackstop('s1', 'new answer');
  const c = s.board.cards.s1;
  assert.strictEqual(c.column, 'needs_input');
  assert.strictEqual(c.autoMoved, true);
  assert.strictEqual(c.turnAt, null);
});

test('a new card from a reply starts in a turn; one from the CLI does not', () => {
  const s = fixture([]);
  assert.ok(s.upsertSession('n1', 'C:\\Sites\\beta', 'prompt').turnAt);
  assert.strictEqual(s.upsertSession('n2', 'C:\\Sites\\beta').turnAt, null);
});

test('archiving ends the turn, so a restore brings back no stale flag', () => {
  const s = fixture([card()]);
  prompt(s);
  s.archiveCard('s1');
  assert.strictEqual(s.archive.cards.s1.turnAt, null);
  s.restoreCard('s1');
  assert.strictEqual(s.board.cards.s1.turnAt, null);
});

test('a card saved before #52 (no turnAt field) behaves as before', () => {
  const old = card();
  delete old.turnAt;
  const s = fixture([old]);
  s.applyStopBackstop('s1', 'new answer');
  assert.strictEqual(s.board.cards.s1.leftOff.text, 'old answer');
});

// ----- the Hibearnate lease -----

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const fresh = (over) => card(Object.assign({ lastActiveAt: new Date(NOW - 60 * 1000).toISOString() }, over));

test('lease: a card in a turn counts as Working, in any column but Done', () => {
  const rules = hb.busyRules({ columns: ['working'] }, [{ key: 'working', kind: 'root' }, { key: 'task_completed', kind: 'root' }]);
  assert.strictEqual(hb.isBusyCard(fresh({ turnAt: 'x' }), NOW, rules), true);
  assert.strictEqual(hb.isBusyCard(fresh({ column: 'my_column', turnAt: 'x' }), NOW, rules), true);
  assert.strictEqual(hb.isBusyCard(fresh({ turnAt: null }), NOW, rules), false);
  assert.strictEqual(hb.isBusyCard(fresh({ column: 'done', turnAt: 'x' }), NOW, rules), false);
  // Default (no rules passed) is Working only, so a turn counts there too.
  assert.strictEqual(hb.isBusyCard(fresh({ turnAt: 'x' }), NOW), true);
});

test('lease: no turn counts when Working is not watched', () => {
  const rules = hb.busyRules({ columns: [] }, [{ key: 'working', kind: 'root' }]);
  assert.strictEqual(hb.isBusyCard(fresh({ turnAt: 'x' }), NOW, rules), false);
});

test('lease: ended, archived and stale turns are not busy', () => {
  const rules = new Map([['working', 30 * 60 * 1000]]);
  assert.strictEqual(hb.isBusyCard(fresh({ turnAt: 'x', sessionEndedAt: 'y' }), NOW, rules), false);
  assert.strictEqual(hb.isBusyCard(fresh({ turnAt: 'x', archivedAt: 'y' }), NOW, rules), false);
  const stale = card({ turnAt: 'x', lastActiveAt: new Date(NOW - 31 * 60 * 1000).toISOString() });
  assert.strictEqual(hb.isBusyCard(stale, NOW, rules), false, 'a crashed turn ends with Working\'s window');
});

test('lease: a turn in a watched column uses the longer window', () => {
  const rules = new Map([['working', 6 * 60 * 60 * 1000], ['my_column', 30 * 60 * 1000]]);
  const hourAgo = new Date(NOW - 60 * 60 * 1000).toISOString();
  assert.strictEqual(hb.isBusyCard(card({ column: 'my_column', lastActiveAt: hourAgo }), NOW, rules), false);
  assert.strictEqual(hb.isBusyCard(card({ column: 'my_column', lastActiveAt: hourAgo, turnAt: 'x' }), NOW, rules), true);
});
