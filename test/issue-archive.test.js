'use strict';

// The archive of the Issues tab: which items can go in, that nothing which
// needs a person stays in, and that every list which must still see an
// archived item does.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const { Store } = require('../lib/store');
const issues = require('../lib/issues');
const settingsLib = require('../lib/settings');
const searchLib = require('../lib/search');
const { issueFlags } = require('../bin/status');
const { createServer } = require('../server');

const { IssueStore, historyNote, loadIssue } = issues;
const WHO = { by: 'dashboard' };

let tmp = null;
let app = null;
let base = '';
let store = null;
let items = null;

const add = (s, id, kind, status, more) => {
  const r = s.create(Object.assign({ id: id, kind: kind, title: 'Item ' + id, status: status }, more), WHO);
  assert.ifError(r.error);
  return r.issue;
};
const fresh = () => {
  const s = new IssueStore(path.join(tmp, 'none-' + Math.random().toString(36).slice(2) + '.json'));
  s._scheduleSave = () => {};
  return s;
};
const ids = (list) => list.map((i) => i.id).sort();
// What the page sends with the ids: the version of each item that it showed.
const seenOf = (s, list) => Object.fromEntries(list.map((id) => [id, s.get(id) ? s.get(id).updatedAt : '']));
const call = async (method, at, body, headers) => {
  const res = await fetch(base + at, { method: method, headers: Object.assign({ 'content-type': 'application/json' }, headers), body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => null) };
};

test.before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-archive-'));
  store = new Store({ files: false });
  store._scheduleSave = () => {};
  items = fresh();
  app = createServer({
    store: store, issueStore: items, settings: settingsLib.createSettingsStore(null), background: false, extensions: false,
    usage: { getUsage: () => null, refresh() {} }, repo: { webUrl: () => null, webUrlAsync: async () => null }, skipPrompts: { isSkipped: () => false },
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + app.server.address().port;
});
test.after(async () => {
  await new Promise((resolve) => app.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---------- the store ----------

test('only a finished item goes in, a fixed report included, and never one with a triage flag', () => {
  const s = fresh();
  for (const kind of issues.KINDS) for (const st of issues.STATUSES[kind]) add(s, kind + '-' + st.key, kind, st.key);
  add(s, 'flagged', 'security', 'fixed', { triage: 'the link is dead' });
  const all = ids(s.list());
  const r = s.setArchived(all.concat(['no-such-item']), true, WHO);
  assert.deepStrictEqual(r.changed.slice().sort(), ['bug-closed', 'bug-merged', 'security-closed', 'security-disclosed', 'security-fixed', 'upstream-closed', 'upstream-merged']);
  assert.ok(r.skipped.includes('flagged') && r.skipped.includes('no-such-item') && r.skipped.includes('bug-pr-open'));
  assert.deepStrictEqual(ids(s.list({ archived: true })), r.changed.slice().sort());
  assert.strictEqual(s.list({ archived: false }).length + s.list({ archived: true }).length, s.list().length);
  assert.strictEqual(s.archivedCount(), 7);
  assert.deepStrictEqual(s.setArchived(['bug-closed'], true, WHO), { changed: [], skipped: ['bug-closed'] }, 'twice changes nothing');
});

test('a fixed report in the archive does not count as open', () => {
  const s = fresh();
  add(s, 'one', 'security', 'fixed');
  assert.strictEqual(s.openCount(), 1);
  s.setArchived(['one'], true, WHO);
  assert.strictEqual(s.openCount(), 0);
});

test('archive and restore keep the item as it was, with a history line each', () => {
  const s = fresh();
  const before = add(s, 'one', 'bug', 'merged', { summary: 'x' });
  s.setArchived(['one'], true, WHO);
  assert.strictEqual(s.get('one').updatedAt, before.updatedAt, 'the item itself did not change');
  s.setArchived(['one'], false, WHO);
  const after = s.get('one');
  assert.deepStrictEqual(after.history.slice(-2).map((h) => [h.text, h.by]), [['Archived', 'dashboard'], ['Restored from the archive', 'dashboard']]);
  assert.deepStrictEqual(Object.assign({}, after, { history: 0 }), Object.assign({}, before, { history: 0 }));
});

test('an archived item that needs work comes back by itself; a note or a link leaves it there', () => {
  const s = fresh();
  for (const id of ['status', 'flag', 'note', 'link', 'done']) { add(s, id, 'security', 'fixed'); s.setArchived([id], true, WHO); }
  assert.ok(!s.update('status', { status: 'verified', note: 'it is back' }, WHO).issue.archivedAt);
  assert.strictEqual(s.get('status').history.at(-1).text, 'Fixed → Verified; back from the archive; it is back');
  assert.ok(!s.update('flag', { triage: 'the fix does not hold' }, WHO).issue.archivedAt);
  assert.ok(s.update('note', { note: 'see the advisory' }, WHO).issue.archivedAt);
  assert.ok(s.link('link', { session: 'abc-1', role: 'reviewed' }, WHO).issue.archivedAt);
  assert.ok(s.update('done', { status: 'disclosed' }, WHO).issue.archivedAt, 'from one finished status to another');
  assert.deepStrictEqual(ids(s.list({ archived: true })), ['done', 'link', 'note']);
});

test('an item that changed after the user saw it is left as it is, also when it could still go in', () => {
  const s = fresh();
  for (const id of ['same', 'moved', 'noted', 'gone', 'dated']) add(s, id, 'security', 'disclosed');
  delete s.items.dated.updatedAt;
  const seen = Object.assign(seenOf(s, ['same', 'moved', 'noted', 'gone']), { dated: '' });
  for (const id of Object.keys(s.items)) if (s.items[id].updatedAt) s.items[id].updatedAt = seen[id] = '2026-12-01T00:00:00.000Z';
  s.update('moved', { status: 'fixed' }, WHO);
  s.update('noted', { note: 'the vendor wrote back' }, WHO);
  s.remove('gone');
  add(s, 'gone', 'security', 'closed');
  assert.deepStrictEqual(s.setArchived(Object.keys(seen), true, WHO, seen), { changed: ['same', 'dated'], skipped: ['moved', 'noted', 'gone'] });
});

test('a full history never loses the last line that names a session', () => {
  const s = fresh();
  add(s, 'one', 'security', 'fixed');
  s.items.one.history = [{ at: '2026-12-01T00:00:00Z', text: 'x', session: 'only-here' }, { at: '2026-12-01T00:00:01Z', text: 'x', session: 'twice' }]
    .concat(Array.from({ length: 98 }, () => ({ at: '2026-12-01T00:00:02Z', text: 'x', session: 'twice' })));
  const linked = () => issues.sessionLinks(s.get('one')).map((r) => r.session).sort();
  s.setArchived(['one'], true, WHO);
  s.setArchived(['one'], false, WHO);
  s.update('one', { note: 'n' }, WHO);
  s.link('one', { session: 'linked', role: 'reviewed' }, WHO);
  assert.strictEqual(s.get('one').history.length, 100);
  assert.deepStrictEqual(linked(), ['linked', 'only-here', 'twice']);
  assert.deepStrictEqual(s.get('one').history.slice(-4).map((h) => h.text), ['Archived', 'Restored from the archive', 'n', s.get('one').history.at(-1).text]);
  // Each line with a session of its own: all stay, and the newest line too.
  s.items.one.history = Array.from({ length: 100 }, (_, n) => ({ at: '2026-12-01T00:00:00Z', text: 'x', session: 's-' + n }));
  s.setArchived(['one'], true, WHO);
  s.setArchived(['one'], false, WHO);
  assert.strictEqual(s.get('one').history.at(-1).text, 'Restored from the archive');
  assert.strictEqual(new Set(s.get('one').history.map((h) => h.session).filter(Boolean)).size, 100);
  assert.strictEqual(s.get('one').history.length, 101, 'and it does not grow with each write');
  const raw = Object.assign({}, s.get('one'));
  assert.strictEqual(loadIssue('one', raw).issue.history.length, 101, 'the same after a restart');
});

test('a patch cannot archive an item, or take it out', () => {
  const s = fresh();
  add(s, 'one', 'bug', 'closed');
  assert.ok(s.update('one', { archivedAt: '2026-12-01T00:00:00Z' }, WHO).unchanged);
  assert.deepStrictEqual(issueFlags({ archivedAt: 'x', archived: 'x' }), {}, 'and the CLI has no flag for it');
});

test('the archive survives a restart, and a file edited by hand cannot hide open work in it', () => {
  const file = path.join(tmp, 'load.json');
  const s = new IssueStore(file);
  add(s, 'one', 'bug', 'closed');
  s.setArchived(['one'], true, WHO);
  s.flushSync();
  const at = s.get('one').archivedAt;
  assert.strictEqual(new IssueStore(file).get('one').archivedAt, at);
  const load = (raw) => loadIssue('one', Object.assign({ kind: 'bug', title: 't', status: 'closed', archivedAt: at }, raw));
  assert.strictEqual(load({}).issue.archivedAt, at);
  for (const raw of [{ status: 'found' }, { triage: 'look' }, { archivedAt: 'soon' }, { archivedAt: { toString: null } }]) {
    const r = load(raw);
    assert.ok(!('archivedAt' in r.issue), JSON.stringify(raw));
    assert.match(r.dropped.join(), /archivedAt/);
  }
});

test('the words of the archive in a history line are not a note to search for', () => {
  assert.strictEqual(historyNote('Archived'), '');
  assert.strictEqual(historyNote('Restored from the archive'), '');
  assert.strictEqual(historyNote('Fixed → Verified; back from the archive; it is back'), 'it is back');
  assert.strictEqual(historyNote('Archived the old branch'), 'Archived the old branch', 'a real note stays');
});

// ---------- the routes ----------

test('the list leaves the archived items out unless they are asked for, and says how many there are', async () => {
  add(items, 'open-one', 'bug', 'found');
  add(items, 'fixed-one', 'security', 'fixed', { cvss: 'AV:N/AC:L/PR:L/UI:N/S:C/C:L/I:L/A:N' });
  add(items, 'merged-one', 'upstream', 'merged');
  const both = ['fixed-one', 'open-one'];
  const old = await call('POST', '/api/issues-archive', { ids: ['fixed-one'], seen: { 'fixed-one': '2026-01-01T00:00:00.000Z' }, archived: true, by: 'dashboard' });
  assert.deepStrictEqual(old.json, { changed: [], skipped: ['fixed-one'] }, 'the page showed an older version');
  const r = await call('POST', '/api/issues-archive', { ids: both, seen: seenOf(items, both), archived: true, by: 'dashboard' });
  assert.deepStrictEqual(r.json, { changed: ['fixed-one'], skipped: ['open-one'] });
  const live = (await call('GET', '/api/issues')).json;
  assert.deepStrictEqual(ids(live.issues), ['merged-one', 'open-one']);
  assert.strictEqual(live.archivedCount, 1);
  assert.deepStrictEqual(live.archivable.slice().sort(), ['closed', 'disclosed', 'fixed', 'merged']);
  const put = (await call('GET', '/api/issues?archived=1')).json;
  assert.deepStrictEqual(ids(put.issues), ['fixed-one']);
  assert.strictEqual(put.issues[0].cvssEstimate.score, 6.4, 'the estimate travels with the item');
  assert.ok((await call('GET', '/api/issues/fixed-one')).json.issue.archivedAt, 'by its id it is there');
  assert.strictEqual((await call('GET', '/api/board')).json.counts.issues, 1, 'the open ones');
});

test('the route refuses what is not a list of ids with a yes or no and the version seen, and another origin', async () => {
  const seen = seenOf(items, ['fixed-one']);
  for (const [body, why] of [
    [{}, /^ids/], [{ ids: [], archived: true, seen: seen }, /^ids/], [{ ids: 'fixed-one', archived: false, seen: seen }, /^ids/], [{ ids: [1], archived: false, seen: seen }, /^ids/],
    [{ ids: ['fixed-one'], seen: seen }, /^archived/], [{ ids: ['fixed-one'], archived: 'no', seen: seen }, /^archived/],
    [{ ids: ['fixed-one'], archived: false }, /^seen/], [{ ids: ['fixed-one'], archived: false, seen: [] }, /^seen/], [{ ids: ['fixed-one', 'open-one'], archived: false, seen: seen }, /^seen/],
    [{ ids: ['constructor'], archived: false, seen: {} }, /^seen/],
  ]) {
    const r = await call('POST', '/api/issues-archive', body);
    assert.strictEqual(r.status, 400, JSON.stringify(body));
    assert.match(r.json.error, why);
  }
  assert.strictEqual((await call('POST', '/api/issues-archive', { ids: ['fixed-one'], seen: seen, archived: false }, { origin: 'https://example.com' })).status, 403);
  assert.ok(items.get('fixed-one').archivedAt);
});

test('a card does not count an archived item in its Issues button', async () => {
  store.board.cards['sess-1'] = { id: 'sess-1', project: 'C:\\work\\a', projectLabel: 'a', column: 'working', headline: 'h', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', lastActiveAt: '2026-12-01T00:00:00Z' };
  items.link('fixed-one', { session: 'sess-1', role: 'fixing' }, WHO);
  items.link('open-one', { session: 'sess-1', role: 'fixing' }, WHO);
  const card = (await call('GET', '/api/board')).json.cards.find((c) => c.id === 'sess-1');
  assert.deepStrictEqual(card.issueLinks.map((l) => l.id), ['open-one']);
});

test('the search still finds an archived item, and says that it is archived', () => {
  const find = (q) => searchLib.search({ cards: [], archive: [], projects: [], issues: items.list() }, searchLib.parseQuery({ q: q, all: '1' }));
  assert.deepStrictEqual(find('fixed-one').results.map((r) => [r.id, r.archived]), [['fixed-one', true]]);
  assert.deepStrictEqual(find('open-one').results.map((r) => [r.id, r.archived]), [['open-one', false]]);
});

// ---------- the page ----------

const APP = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
// Lifted out of the page by name, as in issue-board.test.js.
function page(names, globals) {
  const ctx = vm.createContext(Object.assign({}, globals));
  vm.runInContext(names.map((name) => {
    const at = APP.search(new RegExp('^function ' + name + '\\(', 'm'));
    assert.notStrictEqual(at, -1, name);
    return APP.slice(at, APP.indexOf('\n}\n', at) + 2);
  }).join('\n'), ctx);
  return ctx;
}
const FILTERS = { issueSession: null, issueKind: '', issueStatus: 'open', issueProject: '', issueBounty: '', issueCve: '', issueQuery: '' };
const META = { done: Array.from(issues.DONE_STATUSES), archivable: Array.from(issues.ARCHIVABLE_STATUSES) };
const NAMES = ['issueMatches', 'issueMatchesStatus', 'issueMatchesRest', 'issueIsDone', 'issueProjectKey', 'issueLinkedTo', 'issueCanArchive', 'issuesToArchive'];
const LIST = [
  { id: 'a', kind: 'bug', status: 'merged' }, { id: 'b', kind: 'security', status: 'fixed' }, { id: 'c', kind: 'security', status: 'closed' },
  { id: 'd', kind: 'security', status: 'fixed', triage: 'look' }, { id: 'e', kind: 'security', status: 'found' },
];
const pageWith = (state, archivedShown) => page(NAMES, { state: Object.assign({ issueMeta: META, issues: LIST }, FILTERS, state), issuesArchivedShown: !!archivedShown });

test('page: "Archive finished" takes the finished items under every filter but Status', () => {
  const take = (state, shown) => Array.from(pageWith(state, shown).issuesToArchive(), (i) => i.id);
  assert.deepStrictEqual(take({}), ['a', 'b', 'c'], 'also those that the Status filter hides, and not the flagged one');
  assert.deepStrictEqual(take({ issueKind: 'security' }), ['b', 'c']);
  assert.deepStrictEqual(take({ issueStatus: 'archived' }, true), [], 'not in the archive itself');
  assert.deepStrictEqual(take({ issueSession: { id: 's' } }), []);
  assert.deepStrictEqual(take({ issueMeta: { done: META.done, archivable: null } }), [], 'nothing under a server that has no archive');
});

test('page: a choice that is not saved yet stays while the item is in the other half', () => {
  const settle = (list, saving) => {
    const drafts = new Map([['here', 'fixed'], ['same', 'found'], ['other-half', 'verified']]);
    page(['settleIssueDrafts'], { issueStatusSaveEnds: new Map([['late', 9]]), issueStatusSaving: new Map(saving || []) })
      .settleIssueDrafts(drafts, new Map(list.map((i) => [i.id, i])), (i) => i.status, 5);
    return Array.from(drafts.keys());
  };
  const list = [{ id: 'here', status: 'found' }, { id: 'same', status: 'found' }];
  assert.deepStrictEqual(settle(list), ['here', 'other-half'], 'only the one that the server has now goes');
  assert.deepStrictEqual(settle(list, [['same', 1]]), ['here', 'same', 'other-half'], 'not while a save runs');
});

test('page: the clock formatters are made again only when the time zone changes', () => {
  let zone = [420, 420]; // Phoenix; Denver has the same offset in winter
  let made = 0;
  class FakeDate { constructor(y, m) { this.m = m; } getFullYear() { return 2026; } getTimezoneOffset() { return zone[this.m === 6 ? 1 : 0]; } }
  const p = page(['clockFormat'], { clockFormats: null, Date: FakeDate, Intl: { DateTimeFormat: class { constructor() { made += 1; } } } });
  const first = p.clockFormat('time');
  assert.strictEqual(p.clockFormat('time'), first);
  assert.notStrictEqual(p.clockFormat('day'), first);
  assert.strictEqual(made, 2);
  zone = [420, 360];
  assert.notStrictEqual(p.clockFormat('time'), first);
  assert.strictEqual(made, 4);
});

test('page: an archived item shows only while Status is on Archived', () => {
  const put = { id: 'z', kind: 'bug', status: 'closed', archivedAt: '2026-12-01T00:00:00Z' };
  const shows = (status, i) => pageWith({ issueStatus: status }).issueMatches(i);
  assert.deepStrictEqual(['open', '', 'closed', 'triage', 'archived'].map((s) => shows(s, put)), [false, false, false, false, true]);
  assert.deepStrictEqual(['open', '', 'merged', 'archived'].map((s) => shows(s, LIST[0])), [false, true, true, false]);
});
