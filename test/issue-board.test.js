'use strict';

// The Issues tab as a board (issue #75).
//
// Two halves. The column table lives in lib/issues.js, and the first tests
// hold the property the board depends on: every status of every kind is in
// exactly one column, so an item is never drawn twice and a status added
// later cannot fall off the board without a red test.
//
// The page half has no module to require: public/app.js is one browser script.
// The few decisions in it that are pure (which column an item is in, what a
// move does, which columns show, how the preference is read) are top-level
// functions, and pageFunction() below lifts them out of the file by name and
// runs the real source in a vm context. Nothing here copies page code, so a
// change to the page is a change to what these tests run.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { IssueStore, KINDS, STATUSES, DONE_STATUSES, COLUMNS } = require('../lib/issues');

const APP = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');

// The source of one top-level function of the page: from its `function name(`
// at the start of a line to the first `}` at the start of a line.
function pageFunction(name) {
  const at = APP.search(new RegExp('^function ' + name + '\\(', 'm'));
  assert.notStrictEqual(at, -1, 'public/app.js has a top-level function ' + name + '()');
  const end = APP.indexOf('\n}\n', at);
  return APP.slice(at, end + 2);
}

// A context with those functions and the state they read.
function page(names, globals) {
  const ctx = vm.createContext(Object.assign({}, globals));
  vm.runInContext(names.map(pageFunction).join('\n'), ctx);
  return ctx;
}

const META = { statuses: STATUSES, done: Array.from(DONE_STATUSES), columns: COLUMNS };
const column = (key) => COLUMNS.find((c) => c.key === key);
// Objects made inside the vm have that context's prototypes, which
// deepStrictEqual tells apart from this file's.
const plain = (x) => JSON.parse(JSON.stringify(x));

// ---------- the column table ----------

test('every status of every kind is in exactly one column', () => {
  for (const kind of KINDS) {
    for (const s of STATUSES[kind]) {
      const holders = COLUMNS.filter((c) => (c.statuses[kind] || []).includes(s.key)).map((c) => c.key);
      assert.strictEqual(holders.length, 1, kind + '/' + s.key + ' is in ' + JSON.stringify(holders));
    }
  }
});

test('the column table names no status that its kind does not have, and no unknown kind', () => {
  for (const c of COLUMNS) {
    assert.deepStrictEqual(Object.keys(c.statuses).sort(), KINDS.slice().sort(), c.key);
    for (const kind of KINDS) {
      const known = STATUSES[kind].map((s) => s.key);
      for (const key of c.statuses[kind]) assert.ok(known.includes(key), c.key + ' names ' + kind + '/' + key);
    }
  }
  assert.strictEqual(new Set(COLUMNS.map((c) => c.key)).size, COLUMNS.length, 'the keys are unique');
  assert.strictEqual(new Set(COLUMNS.map((c) => c.label)).size, COLUMNS.length, 'the labels are unique');
});

test('the columns and their first statuses are the table of issue #75', () => {
  // The first status is the one a move sets, so its place in the list is
  // behavior: "drafted" before "fix-ready", "merged" before "closed".
  assert.deepStrictEqual(COLUMNS.map((c) => [c.label, c.statuses.bug, c.statuses.security]), [
    ['Found', ['found'], ['found']],
    ['Verified', ['verified'], ['verified']],
    ['Ready to send', ['drafted', 'fix-ready'], ['drafted']],
    ['Sent', ['filed'], ['reported']],
    ['In review', ['pr-open'], ['acknowledged']],
    ['Fixed', [], ['fixed']],
    ['Done', ['merged', 'closed'], ['disclosed', 'closed']],
  ]);
  for (const c of COLUMNS) assert.deepStrictEqual(c.statuses.upstream, c.statuses.bug, c.key);
});

test('the Done column holds the done statuses and no other', () => {
  // The Open filter leaves out DONE_STATUSES, and the board then hides the
  // column marked done. If the two sets differ, an open item is in a hidden
  // column, or the hidden column was not empty.
  const done = COLUMNS.filter((c) => c.done);
  assert.strictEqual(done.length, 1);
  for (const c of COLUMNS) {
    for (const kind of KINDS) {
      for (const key of c.statuses[kind]) {
        assert.strictEqual(DONE_STATUSES.has(key), !!c.done, c.key + ' and ' + kind + '/' + key);
      }
    }
  }
});

test('the page has no copy of the column table', () => {
  assert.doesNotMatch(APP, /Ready to send'/);
  assert.doesNotMatch(APP, /'In review'/);
});

// ---------- the page's decisions ----------

test('an item is in the column its status maps to', () => {
  const p = page(['issueColumnOf'], { state: { issueMeta: META } });
  assert.strictEqual(p.issueColumnOf({ kind: 'bug', status: 'fix-ready' }).key, column('ready').key);
  assert.strictEqual(p.issueColumnOf({ kind: 'security', status: 'acknowledged' }).label, 'In review');
  assert.strictEqual(p.issueColumnOf({ kind: 'upstream', status: 'closed' }).label, 'Done');
  for (const kind of KINDS) {
    for (const s of STATUSES[kind]) assert.ok(p.issueColumnOf({ kind, status: s.key }), kind + '/' + s.key);
  }
  // An older server under a newer page sends no table. That is "no column",
  // not a throw in the middle of a render.
  const old = page(['issueColumnOf'], { state: { issueMeta: { statuses: STATUSES, done: [], columns: [] } } });
  assert.strictEqual(old.issueColumnOf({ kind: 'bug', status: 'found' }), null);
});

test('a move takes the first status of the column that the kind has', () => {
  const p = page(['issueMovePlan'], {});
  assert.deepStrictEqual(plain(p.issueMovePlan({ kind: 'bug', status: 'found' }, column('ready'))), { status: 'drafted' });
  assert.deepStrictEqual(plain(p.issueMovePlan({ kind: 'security', status: 'verified' }, column('sent'))), { status: 'reported' });
  assert.deepStrictEqual(plain(p.issueMovePlan({ kind: 'security', status: 'fixed' }, column('done'))), { status: 'disclosed' });
  assert.deepStrictEqual(plain(p.issueMovePlan({ kind: 'upstream', status: 'pr-open' }, column('done'))), { status: 'merged' });
});

test('a move to the column the item is in keeps its status', () => {
  const p = page(['issueMovePlan'], {});
  // "Fix ready" is the second status of Ready to send. Writing the first one
  // would throw away what the user knows about the item.
  assert.deepStrictEqual(plain(p.issueMovePlan({ kind: 'bug', status: 'fix-ready' }, column('ready'))), { status: 'fix-ready', same: true });
  assert.deepStrictEqual(plain(p.issueMovePlan({ kind: 'security', status: 'closed' }, column('done'))), { status: 'closed', same: true });
});

test('a move to a column with no status for the kind is refused', () => {
  const p = page(['issueMovePlan'], {});
  assert.deepStrictEqual(plain(p.issueMovePlan({ kind: 'bug', status: 'pr-open' }, column('fixed'))), { refused: true });
  assert.deepStrictEqual(plain(p.issueMovePlan({ kind: 'upstream', status: 'pr-open' }, column('fixed'))), { refused: true });
  assert.deepStrictEqual(plain(p.issueMovePlan({ kind: 'security', status: 'acknowledged' }, column('fixed'))), { status: 'fixed' });
});

test('Done is hidden only while the Status filter is on Open, and a jump from a card shows it', () => {
  const shown = (state) => plain(page(['issueShownColumns'], { state: Object.assign({ issueMeta: META, issueSession: null }, state) })
    .issueShownColumns().map((c) => c.label));
  const all = COLUMNS.map((c) => c.label);
  assert.deepStrictEqual(shown({ issueStatus: 'open' }), all.slice(0, -1));
  for (const status of ['', 'triage', 'found', 'merged']) assert.deepStrictEqual(shown({ issueStatus: status }), all, status || 'any');
  assert.deepStrictEqual(shown({ issueStatus: 'open', issueSession: { id: 's', label: 'x' } }), all);
});

// ---------- the List / Board preference ----------

function loadWith(prefs) {
  const state = {};
  const ctx = page(['loadPrefs'], {
    state,
    localStorage: { getItem: () => (prefs === undefined ? null : JSON.stringify(prefs)) },
    PREFS_KEY: 'k', PROJECT_SORT_DEFAULT_DIR: {}, EXT_KEY_RE: /^x$/, ext: {},
  });
  ctx.loadPrefs();
  return state.issueLayout;
}

test('the List/Board choice is checked when it is read', () => {
  assert.strictEqual(loadWith({ issueLayout: 'board' }), 'board');
  assert.strictEqual(loadWith({ issueLayout: 'list' }), 'list');
  assert.strictEqual(loadWith(undefined), 'list', 'List is the default');
  assert.strictEqual(loadWith({}), 'list');
  for (const bad of ['grid', '', null, 7, ['board'], { a: 1 }]) {
    assert.strictEqual(loadWith({ issueLayout: bad }), 'list', JSON.stringify(bad));
  }
});

test('the List/Board choice is written with the other preferences', () => {
  let saved = null;
  const ctx = page(['savePrefs'], {
    state: { cards: [], expanded: new Set(), hiddenAlerts: new Set(['battery 2026-03-02']), issueLayout: 'board' },
    localStorage: { setItem: (k, v) => { saved = JSON.parse(v); } },
    PREFS_KEY: 'k', ext: {},
  });
  ctx.savePrefs();
  assert.strictEqual(saved.issueLayout, 'board');
  assert.deepStrictEqual(saved.hiddenAlerts, ['battery 2026-03-02']);
});

// ---------- what a move writes ----------

test('each legal move writes one history line, and a move to the same status writes none', () => {
  // Only the debounced save writes the file, and it is stubbed, so this store
  // never touches the disk.
  const s = new IssueStore(path.join(__dirname, 'no-such-folder', 'issues.json'));
  s._scheduleSave = () => {};
  const p = page(['issueMovePlan'], {});
  for (const kind of KINDS) {
    const id = 'mv-' + kind;
    s.create({ id, kind, title: 'Move me' }, { by: 'test' });
    for (const col of COLUMNS) {
      const before = s.get(id);
      const plan = p.issueMovePlan(before, col);
      if (plan.refused) continue;
      const r = s.update(id, { status: plan.status, by: 'dashboard' }, { by: 'dashboard' });
      assert.ifError(r.error);
      const lines = r.issue.history.length - before.history.length;
      assert.strictEqual(lines, plan.same ? 0 : 1, kind + ' to ' + col.label);
      if (!plan.same) {
        const label = STATUSES[kind].find((x) => x.key === plan.status).label;
        assert.ok(r.issue.history[r.issue.history.length - 1].text.endsWith('→ ' + label));
        assert.strictEqual(r.issue.history[r.issue.history.length - 1].by, 'dashboard');
      }
    }
  }
});
