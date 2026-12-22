'use strict';

// Tests for the search (issue #69), in three parts:
//
//   lib/search.js       pure functions over plain data, so what is searched
//                       and which project a result belongs to are tested with
//                       no store and no port.
//   GET /api/search     the join of the two stores, the 400s, the read gate,
//                       and that the route writes nothing. Real requests to a
//                       server on port 0 with stand-ins, as in
//                       test/server-routes.test.js.
//   status.js search    the flags, the default folder and the printed lines.
//                       runSearch() is called in this process, not through a
//                       child process: a child would call ensureServer(), and
//                       a health check that timed out on a busy machine would
//                       then start a real server on the user's data/.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { Store } = require('../lib/store');
const issuesLib = require('../lib/issues');
const settingsLib = require('../lib/settings');
const { createServer } = require('../server');
const { parseQuery, search, githubRepo, DEFAULT_LIMIT, MAX_LIMIT, MAX_QUERY } = require('../lib/search');
const cli = require('../bin/status');

const ALPHA = 'C:\\demo\\alpha';
const BETA = 'C:\\demo\\beta';

function day(n) { return '2026-08-' + String(n).padStart(2, '0') + 'T10:00:00.000Z'; }

function card(over) {
  return Object.assign({
    id: 'c1', project: ALPHA, projectLabel: 'alpha', repoUrl: null, gitBranch: null, column: 'working',
    headline: '', body: '', userNote: '', leftOff: null, autoTitle: null, skippedBefore: null, skipCommands: null,
    createdAt: day(1), lastActiveAt: day(1), history: [],
  }, over);
}

function item(over) {
  return Object.assign({ id: 'item-1', kind: 'bug', title: 'An item', status: 'found', createdAt: day(1), updatedAt: day(1), history: [] }, over);
}

function row(over) {
  return Object.assign({ project: ALPHA, projectLabel: 'alpha', detectedLabel: 'alpha', repoUrl: null, keywords: [], note: '', total: 1, lastActiveAt: day(1) }, over);
}

// One search over plain data. `query` is what the URL would carry.
function find(data, query) {
  const o = parseQuery(Object.assign({}, query));
  assert.ok(!o.error, o.error);
  return search(Object.assign({ cards: [], archive: [], projects: [], issues: [] }, data), o);
}
function ids(result) { return result.results.map((r) => r.id); }

// ---------- the query ----------

test('a query with no words, or with no scope, is refused', () => {
  for (const q of [undefined, '', '   ', '\t\n']) {
    assert.match(parseQuery({ q: q, all: '1' }).error || '', /q is required/, JSON.stringify(q));
  }
  // The route must never widen the search by itself: no folder and no `all`
  // is an error, and so is a folder that folds to nothing ("/"), which would
  // otherwise compare equal to every card with no folder.
  for (const query of [{}, { project: '' }, { project: '  ' }, { project: '/' }, { project: '\\' }, { all: '0' }, { all: 'false' }, { all: '' }]) {
    assert.match(parseQuery(Object.assign({ q: 'x' }, query)).error || '', /project/, JSON.stringify(query));
  }
  assert.match(parseQuery({ q: 'x', project: ALPHA, all: '1' }).error || '', /not both/);
  assert.match(parseQuery({ q: 'x'.repeat(MAX_QUERY + 1), all: '1' }).error || '', /longer than/);
});

test('a bad kind, a bad limit and a repeated parameter are refused', () => {
  const base = { q: 'x', project: ALPHA };
  for (const kind of ['', 'cards', 'Card', 'constructor', '__proto__']) {
    assert.match(parseQuery(Object.assign({ kind: kind }, base)).error || '', /kind must be one of/, kind);
  }
  for (const limit of ['', '0', '-1', '1.5', 'ten', '1e2', String(MAX_LIMIT + 1)]) {
    assert.match(parseQuery(Object.assign({ limit: limit }, base)).error || '', /limit must be/, limit);
  }
  // ?q=a&q=b arrives as a list.
  for (const key of ['q', 'project', 'all', 'kind', 'limit']) {
    assert.match(parseQuery(Object.assign({}, base, { [key]: ['1', '2'] })).error || '', new RegExp(key + ' must be given once'), key);
  }
  const ok = parseQuery(base);
  assert.ifError(ok.error);
  assert.strictEqual(ok.limit, DEFAULT_LIMIT);
  assert.strictEqual(ok.all, false);
});

// ---------- what is searched ----------

test('a card is found by headline, body, left-off text, user note and branch, on the board and in the archive', () => {
  const fields = {
    headline: { headline: 'The needle here' },
    body: { headline: 'x', body: '- one\n- the needle' },
    leftOff: { headline: 'x', leftOff: { at: day(1), text: 'stopped at the needle' } },
    userNote: { headline: 'x', userNote: 'needle: ask first' },
    gitBranch: { headline: 'x', gitBranch: 'fix/needle-2' },
    // What the board shows as the headline when a card has none.
    autoTitle: { autoTitle: 'Needle hunt' },
  };
  for (const [name, over] of Object.entries(fields)) {
    for (const place of ['cards', 'archive']) {
      const r = find({ [place]: [card(over), card({ id: 'other', headline: 'nothing' })] }, { q: 'needle', project: ALPHA });
      assert.deepStrictEqual(ids(r), ['c1'], name + ' in ' + place);
      assert.strictEqual(r.results[0].archived, place === 'archive');
    }
  }
});

test('all the words must be in one result, in any of its fields and in any case', () => {
  const cards = [
    card({ id: 'both', headline: 'UPLOAD fails', body: 'the Limit is wrong' }),
    card({ id: 'one', headline: 'upload only' }),
    card({ id: 'two', headline: 'limit only' }),
    // "uploadlimit" must not come from two fields that happen to touch.
    card({ id: 'split', headline: 'up', body: 'load limit' }),
  ];
  assert.deepStrictEqual(ids(find({ cards: cards }, { q: 'upload  LIMIT', project: ALPHA })), ['both']);
  assert.deepStrictEqual(ids(find({ cards: cards }, { q: 'upload limit absent', project: ALPHA })), []);
  // Characters that mean something in a pattern are plain text here.
  assert.deepStrictEqual(ids(find({ cards: [card({ headline: 'a.b (c)' }), card({ id: 'n', headline: 'axb c' })] },
    { q: 'a.b (c)', project: ALPHA })), ['c1']);
});

test('an item is found by its title and by every text field, the drafts included', () => {
  // Driven by FIELD_KEYS, so a field added to lib/issues.js is covered the
  // day it is added. cveEligible is the one field that is not text.
  const fields = {};
  for (const key of issuesLib.FIELD_KEYS) {
    if (key === 'cveEligible') continue;
    if (key === 'issueDraft') for (const k of ['title', 'body', 'template']) fields[key + '.' + k] = { [key]: { [k]: 'a needle b' } };
    else if (key === 'prDraft') for (const k of ['title', 'body', 'base', 'branch', 'head']) fields[key + '.' + k] = { [key]: { [k]: 'a needle b' } };
    else fields[key] = { [key]: 'a Needle b' };
  }
  assert.ok(Object.keys(fields).length > 30, 'the loop covers the field table');
  for (const [name, over] of Object.entries(fields)) {
    const r = find({ issues: [item(over), item({ id: 'item-2' })] }, { q: 'needle', all: '1' });
    assert.deepStrictEqual(ids(r), ['item-1'], name);
  }
  assert.deepStrictEqual(ids(find({ issues: [item({ id: 'gb-needle' })] }, { q: 'needle', all: '1' })), ['gb-needle'], 'the id');
  assert.doesNotThrow(() => find({ issues: [item({ cveEligible: true })] }, { q: 'needle', all: '1' }));
});

test('an item is found by each of its pull request links', () => {
  // Written together by the store (issue #49), so they are not in FIELD_KEYS,
  // which the loop above covers.
  const one = item({ prUrl: 'https://github.com/example/alpha/pull/4711' });
  const two = item({ id: 'item-2', prUrl: 'https://github.com/example/alpha/pull/1', prUrls: ['https://github.com/example/alpha/pull/1', 'https://github.com/example/alpha/pull/4712'] });
  assert.deepStrictEqual(ids(find({ issues: [one, two] }, { q: 'pull/4711', all: '1' })), ['item-1']);
  assert.deepStrictEqual(ids(find({ issues: [one, two] }, { q: 'pull/4712', all: '1' })), ['item-2']);
  assert.doesNotThrow(() => find({ issues: [item({ prUrls: { a: 1 } }), item({ prUrls: [null, 7] })] }, { q: 'x', all: '1' }));
  for (const line of ['changed prUrl', 'changed summary, prUrls']) assert.strictEqual(issuesLib.historyNote(line), '', line);
});

// A real IssueStore on a temp file, so the history lines are the ones the
// store writes: a change to its wording fails here.
function issueStore() {
  const s = new issuesLib.IssueStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'asd-search-')), 'issues.json'));
  s._scheduleSave = () => {};
  return s;
}

test('an item is found by its link notes and history notes, and not by the words the history writes itself', () => {
  const s = issueStore();
  assert.ifError(s.create({ id: 'it', kind: 'bug', title: 'Plain', note: 'seen on staging' }, { session: 'sess-1' }).error);
  assert.ifError(s.update('it', { status: 'verified', summary: 'text', note: 'vendor replied; moved A → B' }, { session: 'sess-1' }).error);
  assert.ifError(s.update('it', { note: 'reopened → again' }).error);
  assert.ifError(s.update('it', { status: 'drafted', role: 'reported' }, { session: 'sess-1' }).error);
  assert.ifError(s.link('it', { session: 'sess-2', role: 'fixing', note: 'branch fix/x' }).error);
  const hit = (q) => ids(find({ issues: s.list() }, { q: q, all: '1' })).length === 1;
  // Linking the same session and role again replaces the note on the link, so
  // the earlier one is in the history only.
  assert.ifError(s.link('it', { session: 'sess-2', role: 'fixing', note: 'cause is quokka overflow; see parser' }).error);
  assert.ifError(s.link('it', { session: 'sess-2', role: 'fixing', note: 'now writing tests' }).error);
  assert.ifError(s.update('it', { role: 'reviewed', note: 'looks right (mostly)' }, { session: 'sess-3' }).error);
  for (const q of ['staging', 'vendor replied', 'moved → B', 'reopened again', 'branch fix/x',
    'quokka overflow', 'see parser', 'writing tests', 'right (mostly)']) assert.ok(hit(q), q);
  // Every item has these: "Added as Found", "Found → Verified", "changed
  // summary", "Linked a session as fixing", "Session link updated: fixing".
  for (const q of ['added', 'found', 'verified', 'changed', 'summary', 'linked', 'session', 'reported', 'fixing', 'drafted', 'updated', 'reviewed']) {
    assert.ok(!hit(q), q);
  }
});

test('a project is found by its name, its folder name, its keywords and its note', () => {
  const rows = {
    name: { projectLabel: 'Needle Shop' },
    'detected name': { projectLabel: 'Renamed', detectedLabel: 'needle-shop' },
    keyword: { keywords: ['one', 'needle'] },
    note: { note: 'Client\nneedle project' },
  };
  for (const [name, over] of Object.entries(rows)) {
    const r = find({ projects: [row(over), row({ project: BETA, projectLabel: 'beta', detectedLabel: 'beta' })] }, { q: 'needle', all: '1' });
    assert.deepStrictEqual(r.results.map((x) => [x.kind, x.id, x.project]), [['project', ALPHA, ALPHA]], name);
  }
});

// ---------- the scope ----------

test('without all, no card, item or project of another project is a result', () => {
  const text = 'the upload limit';
  const data = {
    cards: [card({ id: 'mine', headline: text }), card({ id: 'theirs', project: BETA, headline: text }),
      card({ id: 'below', project: ALPHA + '\\src', headline: text }), card({ id: 'beside', project: ALPHA + '-2', headline: text }),
      card({ id: 'nowhere', project: '', headline: text })],
    archive: [card({ id: 'mine-old', headline: text }), card({ id: 'theirs-old', project: BETA, headline: text })],
    issues: [item({ id: 'my-item', title: text, localRepo: ALPHA }), item({ id: 'their-item', title: text, localRepo: BETA, repo: 'example/beta',
      sessions: [{ session: 'theirs', role: 'fixing', at: day(2) }] }), item({ id: 'loose-item', title: text })],
    projects: [row({ note: text, repoUrl: 'https://github.com/example/alpha' }), row({ project: BETA, projectLabel: 'beta', note: text, repoUrl: 'https://github.com/example/beta' })],
  };
  const mine = find(data, { q: 'upload limit', project: ALPHA });
  assert.deepStrictEqual(ids(mine).sort(), [ALPHA, 'mine', 'mine-old', 'my-item']);
  assert.strictEqual(mine.total, 4);
  assert.deepStrictEqual(mine.results.map((r) => r.project), [ALPHA, ALPHA, ALPHA, ALPHA]);
  const all = find(data, { q: 'upload limit', all: '1' });
  assert.strictEqual(all.total, 12, 'the others do match: only the folder kept them out');
  // The same folder, spelled another way.
  assert.deepStrictEqual(ids(find(data, { q: 'upload limit', project: 'c:/DEMO/alpha/' })).sort(), ids(mine).sort());
});

test('search() itself matches nothing when it is given no folder and no all', () => {
  const data = { cards: [card({ project: '', headline: 'x' })], archive: [], issues: [item({ title: 'x' })], projects: [] };
  assert.strictEqual(search(data, { q: 'x', words: ['x'], project: '', all: false, kind: '', limit: 20 }).total, 0);
});

test('an item belongs to the folder of a linked session, on the board or in the archive', () => {
  const links = {
    'a stored link': { sessions: [{ session: 's-a', role: 'fixing', at: day(2) }] },
    'the session that added it': { source: { session: 's-a' } },
    'a session that changed it': { history: [{ at: day(2), session: 's-a', text: 'changed summary' }] },
  };
  for (const [name, over] of Object.entries(links)) {
    for (const place of ['cards', 'archive']) {
      const data = { [place]: [card({ id: 's-a', headline: 'x' }), card({ id: 's-b', project: BETA, headline: 'x' })], issues: [item(Object.assign({ title: 'needle' }, over))] };
      assert.deepStrictEqual(ids(find(data, { q: 'needle', project: ALPHA })), ['item-1'], name + ' in ' + place);
      assert.deepStrictEqual(ids(find(data, { q: 'needle', project: BETA })), [], name + ' in ' + place + ', from the other folder');
    }
  }
  // A linked session with no card says nothing about a folder.
  assert.deepStrictEqual(ids(find({ issues: [item({ title: 'needle', source: { session: 'gone' } })] }, { q: 'needle', project: ALPHA })), []);
});

test('an item belongs to its localRepo folder, also when no session ran there', () => {
  for (const localRepo of [ALPHA, 'c:/demo/ALPHA/']) {
    const data = { issues: [item({ title: 'needle', localRepo: localRepo })] };
    assert.deepStrictEqual(ids(find(data, { q: 'needle', project: ALPHA })), ['item-1'], localRepo);
    assert.deepStrictEqual(ids(find(data, { q: 'needle', project: BETA })), [], localRepo);
  }
});

test('an item belongs to the folder whose GitHub repository is its repo', () => {
  const from = (repoUrl, repo) => ids(find({ projects: [row({ repoUrl: repoUrl })], issues: [item({ title: 'needle', repo: repo })] },
    { q: 'needle', project: ALPHA })).length === 1;
  assert.ok(from('https://github.com/Example/Alpha', 'example/alpha'), 'letter case');
  assert.ok(from('https://github.com/example/alpha.git', 'example/alpha'), '.git on the folder');
  assert.ok(from('https://github.com/example/alpha', 'example/alpha.git'), '.git on the item');
  assert.ok(!from('https://github.com/example/beta', 'example/alpha'), 'another repository');
  assert.ok(!from('https://gitlab.com/example/alpha', 'example/alpha'), 'another host');
  assert.ok(!from(null, 'example/alpha'), 'a folder with no repository');
  assert.ok(!from(null, undefined), 'nothing on either side is not a match');
});

test('githubRepo() reads owner/repo from a github.com link and from nothing else', () => {
  for (const [url, want] of [
    ['https://github.com/Owner/Repo', 'owner/repo'],
    ['http://www.github.com/owner/repo.git', 'owner/repo'],
    ['https://github.com/owner/repo/tree/main?x=1', 'owner/repo'],
    ['https://github.com/owner/repo.js#readme', 'owner/repo.js'],
    ['https://github.com.example.test/owner/repo', ''],
    ['https://example.test/github.com/owner/repo', ''],
    ['https://notgithub.com/owner/repo', ''],
    ['https://github.com/owner', ''],
    ['', ''], [null, ''], [{ toString: null }, ''],
  ]) assert.strictEqual(githubRepo(url), want, String(typeof url === 'string' ? url : typeof url));
});

// ---------- order, kind, limit ----------

test('results are newest first across the kinds, and the kind and limit narrow them', () => {
  const data = {
    cards: [card({ id: 'c-old', headline: 'needle', lastActiveAt: day(2) }), card({ id: 'c-undated', headline: 'needle', lastActiveAt: 7, createdAt: null })],
    // 23:00-05:00 on day 5 is later than 10:00Z on day 5, though it sorts
    // before it as text on the day alone.
    archive: [card({ id: 'c-new', headline: 'needle', lastActiveAt: '2026-08-05T23:00:00-05:00', archivedAt: day(1) })],
    issues: [item({ id: 'i-mid', title: 'needle', updatedAt: day(5), localRepo: ALPHA })],
    projects: [row({ note: 'needle', lastActiveAt: day(4) })],
  };
  const r = find(data, { q: 'needle', project: ALPHA });
  assert.deepStrictEqual(ids(r), ['c-new', 'i-mid', ALPHA, 'c-old', 'c-undated']);
  assert.strictEqual(r.results[0].at, '2026-08-06T04:00:00.000Z');
  assert.strictEqual(r.results[4].at, null);
  assert.deepStrictEqual(ids(find(data, { q: 'needle', project: ALPHA, kind: 'card' })), ['c-new', 'c-old', 'c-undated']);
  assert.deepStrictEqual(ids(find(data, { q: 'needle', project: ALPHA, kind: 'issue' })), ['i-mid']);
  assert.deepStrictEqual(ids(find(data, { q: 'needle', project: ALPHA, kind: 'project' })), [ALPHA]);
  const two = find(data, { q: 'needle', project: ALPHA, limit: '2' });
  assert.deepStrictEqual(ids(two), ['c-new', 'i-mid']);
  assert.strictEqual(two.total, 5, 'total counts what the limit cut');
});

test('a session on both the board and the archive is one result', () => {
  const pair = { cards: [card({ id: 'twin', headline: 'needle now' })], archive: [card({ id: 'twin', headline: 'needle then', body: 'older text' })] };
  const r = find(pair, { q: 'needle', project: ALPHA });
  assert.deepStrictEqual(r.results.map((x) => [x.id, x.archived]), [['twin', false]]);
  // Text that only the archived copy holds is still found.
  assert.deepStrictEqual(find(pair, { q: 'older', project: ALPHA }).results.map((x) => [x.id, x.archived]), [['twin', true]]);
});

test('a stored value of the wrong type does not throw and is not searched', () => {
  const odd = { toString: null };
  const cards = [
    card({ id: 'odd', headline: odd, body: 7, userNote: ['needle'], gitBranch: true, leftOff: 'needle', project: ALPHA }),
    card({ id: 'no-text', headline: 'needle', leftOff: {} }),
    card({ id: 'odd-text', headline: 'needle', leftOff: { text: odd } }),
  ];
  const issues = [item({ id: 'odd-item', title: 'needle', summary: odd, issueDraft: [odd], prDraft: null, sessions: 'x', history: [null, { text: odd }], localRepo: ALPHA })];
  const projects = [row({ projectLabel: odd, keywords: [odd, 'needle'], note: 5, repoUrl: odd })];
  const r = find({ cards: cards, issues: issues, projects: projects }, { q: 'needle', project: ALPHA });
  assert.deepStrictEqual(ids(r).sort(), [ALPHA, 'no-text', 'odd-item', 'odd-text'].sort());
  assert.strictEqual(r.results.find((x) => x.kind === 'project').title, '');
});

// ---------- the route ----------

let app = null;
let port = 0;
let saves = 0;
const savedEnv = {};

test.before(async () => {
  // The suite may itself run inside a Claude Code session, whose id would
  // otherwise choose the default folder.
  for (const key of ['PORT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID']) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  const store = new Store({ files: false });
  store._scheduleSave = () => { saves++; };
  const put = (map, c) => { map[c.id] = c; };
  put(store.board.cards, card({ id: 'sess-alpha', headline: 'Fix the upload limit', repoUrl: 'https://github.com/example/alpha', lastActiveAt: day(9) }));
  put(store.board.cards, card({ id: 'sess-beta', project: BETA, headline: 'The upload limit in beta', repoUrl: 'https://github.com/example/beta', lastActiveAt: day(8) }));
  put(store.board.cards, card({ id: 'sess-nofolder', project: '', headline: 'A session with no folder' }));
  put(store.archive.cards, card({ id: 'sess-old', headline: 'Old work', leftOff: { text: 'the upload limit is in php.ini' }, column: 'done', archivedAt: day(3), lastActiveAt: day(2) }));
  const items = issueStore();
  items._scheduleSave = () => { saves++; };
  for (const [body, who] of [
    [{ id: 'by-session', kind: 'security', title: 'Upload limit bypass' }, { session: 'sess-old' }],
    [{ id: 'by-repo', kind: 'bug', title: 'Upload limit is wrong', repo: 'Example/Alpha' }, { by: 'cli' }],
    [{ id: 'by-folder', kind: 'bug', title: 'Upload limit text', localRepo: ALPHA }, { by: 'cli' }],
    [{ id: 'beta-item', kind: 'bug', title: 'Upload limit in beta', repo: 'example/beta' }, { session: 'sess-beta' }],
  ]) assert.ifError(items.create(body, who).error);
  saves = 0;
  app = createServer({
    store: store,
    issueStore: items,
    settings: settingsLib.createSettingsStore(null),
    usage: { maybeRefresh() { throw new Error('search must not start a usage read'); }, getSnapshot() { return {}; }, async fetchUsage() { return {}; }, MIN_INTERVAL_MS: 300000 },
    repo: { webUrl() { throw new Error('no git'); }, webUrlAsync() { throw new Error('search must not run git'); } },
    skipPrompts: { hasPendingSkip: () => false },
    background: false,
    extensions: false,
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  port = app.server.address().port;
});

test.after(async () => {
  if (app) await new Promise((resolve) => app.close(resolve));
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

function get(urlPath, headers) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: port, path: urlPath, agent: false, headers: Object.assign({ host: '127.0.0.1:' + port }, headers) }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
    }).on('error', reject);
  });
}

test('GET /api/search joins the cards, the archive, the items and the projects of one folder', async () => {
  const r = await get('/api/search?q=upload+limit&project=' + encodeURIComponent('c:/demo/alpha'));
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(ids(r.json).sort(), ['by-folder', 'by-repo', 'by-session', 'sess-alpha', 'sess-old']);
  assert.strictEqual(r.json.total, 5);
  assert.strictEqual(r.json.all, false);
  for (const x of r.json.results) {
    assert.deepStrictEqual([typeof x.kind, typeof x.id, x.project], ['string', 'string', ALPHA], x.id);
  }
  const all = await get('/api/search?q=upload+limit&all=1');
  assert.strictEqual(all.json.total, 7);
  assert.strictEqual(all.json.results.find((x) => x.id === 'by-session').project, ALPHA, 'the folder of the linked session');
  assert.deepStrictEqual(ids((await get('/api/search?q=upload+limit&all=true&kind=card&limit=1')).json), ['sess-alpha']);
});

test('the repository link the user set for a folder decides which items belong to it', async () => {
  const scope = '/api/search?q=upload+limit&kind=issue&project=';
  const meta = app.store.projectMeta.projects;
  try {
    // The key is the normalized folder, as setProjectMeta() stores it.
    meta['c:\\demo\\alpha'] = { repoUrl: 'https://github.com/example/BETA.git' };
    assert.deepStrictEqual(ids((await get(scope + encodeURIComponent(ALPHA))).json).sort(), ['beta-item', 'by-folder', 'by-session']);
  } finally { delete meta['c:\\demo\\alpha']; }
  assert.deepStrictEqual(ids((await get(scope + encodeURIComponent(ALPHA))).json).sort(), ['by-folder', 'by-repo', 'by-session']);
});

test('GET /api/search refuses an empty query and a query with no scope', async () => {
  for (const [urlPath, message] of [
    ['/api/search', /q is required/], ['/api/search?q=&all=1', /q is required/], ['/api/search?q=%20+&all=1', /q is required/],
    ['/api/search?q=upload', /project/], ['/api/search?q=upload&project=', /project/], ['/api/search?q=upload&all=0', /project/],
    ['/api/search?q=upload&all=1&kind=nope', /kind must be/], ['/api/search?q=upload&all=1&limit=0', /limit must be/],
    ['/api/search?q=upload&q=limit&all=1', /given once/],
  ]) {
    const r = await get(urlPath);
    assert.strictEqual(r.status, 400, urlPath);
    assert.match(r.json.error, message, urlPath);
    assert.strictEqual(r.json.results, undefined, urlPath);
  }
});

test('GET /api/search with a non-loopback Host gets a 403', async () => {
  const r = await get('/api/search?q=upload&all=1', { host: 'example.test:' + port });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(r.json.results, undefined);
});

// ---------- the command ----------

// runSearch() talks to the port PORT names, as every subcommand does.
async function command(argv, ctx) {
  process.env.PORT = String((ctx && ctx.port) || port);
  try {
    const args = cli.searchArgs(argv);
    assert.ifError(args.error);
    return await cli.runSearch(args, Object.assign({ cwd: ALPHA, session: null }, ctx));
  } finally { delete process.env.PORT; }
}
function lines(r) {
  assert.ifError(r.error);
  return r.text.replace(/\n$/, '').split('\n');
}
function column(r, n) { return lines(r).map((l) => l.split('\t')[n]); }

test('words and flags mix in any order, and --all does not take the next word', () => {
  const pick = (argv) => { const a = cli.searchArgs(argv); return { q: a.q, all: !!a.all, kind: a.kind }; };
  assert.deepStrictEqual(pick(['upload limit', '--all']), { q: 'upload limit', all: true, kind: undefined });
  assert.deepStrictEqual(pick(['upload', 'limit', '--kind', 'card']), { q: 'upload limit', all: false, kind: 'card' });
  assert.deepStrictEqual(pick(['--all', 'upload', 'limit']), { q: 'upload limit', all: true, kind: undefined });
  assert.deepStrictEqual(pick(['upload', '--json', 'limit', '--limit', '5']), { q: 'upload limit', all: false, kind: undefined });
  assert.deepStrictEqual(pick(['--', '--cve', 'hunt']), { q: '--cve hunt', all: false, kind: undefined });
});

test('a search with no words, an unknown flag or a flag with no value is an error', () => {
  for (const argv of [[], [''], ['  '], ['--all'], ['--kind', 'card']]) {
    assert.match(cli.searchArgs(argv).error || '', /usage: status\.js search/, JSON.stringify(argv));
  }
  assert.match(cli.searchArgs(['x', '--kinds', 'card']).error || '', /unknown option --kinds/);
  assert.match(cli.searchArgs(['x', '--constructor']).error || '', /unknown option --constructor/);
  for (const argv of [['x', '--limit'], ['x', '--project', '--all'], ['x', '--project', ' ']]) {
    assert.match(cli.searchArgs(argv).error || '', /needs a value/, JSON.stringify(argv));
  }
  assert.match(cli.searchArgs(['x', '--all', '--project', ALPHA]).error || '', /not both/);
});

test('the default folder is the one on the session card, else the current one', async () => {
  // The session runs the command from beta, but its card says alpha.
  const own = await command(['upload', 'limit', '--kind', 'card'], { session: 'sess-alpha', cwd: BETA });
  assert.deepStrictEqual(column(own, 1), ['sess-alpha', 'sess-old']);
  // An archived card still says where its session works.
  assert.deepStrictEqual(column(await command(['upload', '--kind', 'card'], { session: 'sess-old', cwd: BETA }), 1), ['sess-alpha', 'sess-old']);
  // No card, or a card with no folder: the current folder.
  for (const session of [null, 'no-such-session', '__proto__', 'sess-nofolder']) {
    assert.deepStrictEqual(column(await command(['upload', '--kind', 'card'], { session: session, cwd: BETA }), 1), ['sess-beta'], String(session));
  }
  // --session names the card, as in the other commands.
  assert.deepStrictEqual(column(await command(['upload', '--kind', 'card', '--session', 'sess-beta']), 1), ['sess-beta']);
});

// Windows only because path.resolve() reads the fixture folders as paths.
test('--project wins over the session card, and can be relative to the current folder', { skip: process.platform !== 'win32' }, async () => {
  assert.deepStrictEqual(column(await command(['upload', '--kind', 'card', '--project', BETA], { session: 'sess-alpha' }), 1), ['sess-beta']);
  assert.deepStrictEqual(column(await command(['upload', '--kind', 'card', '--project', '..\\beta']), 1), ['sess-beta']);
});

test('an empty result names the folder, says how to widen, and points at a parent folder that has sessions', async () => {
  const known = await command(['no-such-word']);
  assert.ifError(known.error);
  assert.match(known.text, /No results for "no-such-word" in C:\\demo\\alpha\./);
  assert.match(known.text, /--all/);
  assert.doesNotMatch(known.text, /No session/);

  // A sub-folder is not searched as its parent: the parent can hold many
  // projects. The message gives the command that searches it.
  const below = await command(['upload'], { cwd: ALPHA + '\\src\\lib' });
  assert.match(below.text, /No results for "upload" in C:\\demo\\alpha\\src\\lib\./);
  assert.match(below.text, /No session has worked in that folder/);
  assert.match(below.text, /--project "C:\\demo\\alpha"/);

  const nowhere = await command(['upload'], { cwd: 'C:\\demo\\alphabet' });
  assert.match(nowhere.text, /No session has worked in that folder/);
  assert.doesNotMatch(nowhere.text, /--project/);
  assert.match(nowhere.text, /--all/);

  const all = await command(['no-such-word', '--all']);
  assert.match(all.text, /No results for "no-such-word" in any project\./);
});

test('one line per result, whatever the stored text holds', async () => {
  const cards = app.store.board.cards;
  const label = 'first\r\nsecond\tthird \u001b[31mred\u2028 ' + '🚀'.repeat(300);
  cards.messy = card({ id: 'messy', project: 'C:\\demo\\messy', headline: label, lastActiveAt: 'not a date', createdAt: null });
  cards.blank = card({ id: 'blank', project: 'C:\\demo\\messy', body: 'second' });
  try {
    const r = await command(['second', '--kind', 'card', '--all']);
    const out = lines(r).map((l) => l.split('\t'));
    assert.deepStrictEqual(out.map((c) => c.length), [6, 6]);
    const messy = out.find((c) => c[1] === 'messy');
    assert.deepStrictEqual(messy.slice(0, 5), ['card', 'messy', '-', 'working', 'C:\\demo\\messy']);
    assert.match(messy[5], /^first second third \[31mred 🚀+…$/u);
    assert.ok(Array.from(messy[5]).length <= 100, 'cut');
    assert.strictEqual(out.find((c) => c[1] === 'blank')[5], '(no title)');
    assert.doesNotMatch(r.text, /[\u0000-\u0008\u000b-\u001f\u2028]/);
  } finally { delete cards.messy; delete cards.blank; }
});

test('the lines carry the kind, id, date, state, folder and title, and say when the limit cut the list', async () => {
  const r = await command(['upload', 'limit', '--all', '--limit', '50']);
  const byId = Object.fromEntries(lines(r).map((l) => { const c = l.split('\t'); return [c[1], c]; }));
  assert.strictEqual(byId['sess-old'][3], 'archived');
  assert.strictEqual(byId['by-session'][0], 'issue');
  assert.strictEqual(byId['by-session'][3], 'security, found');
  assert.strictEqual(byId['by-session'][4], ALPHA);
  assert.strictEqual(byId['by-repo'][4], 'Example/Alpha', 'an item with no known folder shows its repository');
  assert.match(byId['sess-alpha'][2], /^2026-08-\d\d$/);

  const cut = await command(['upload', 'limit', '--all', '--limit', '2']);
  assert.strictEqual(lines(cut).length, 3);
  assert.match(lines(cut)[2], /2 of 7 results/);

  const project = await command(['alpha', '--kind', 'project']);
  assert.deepStrictEqual(lines(project)[0].split('\t').map((c, n) => (n === 2 ? 'date' : c)), ['project', '-', 'date', '2 sessions', ALPHA, 'alpha']);

  const json = JSON.parse((await command(['upload', 'limit', '--json'])).text);
  assert.strictEqual(json.total, 5);
  assert.strictEqual(json.project, ALPHA);
});

test('a refusal from the server is printed, and an older server is named as the cause of a 404', async () => {
  assert.match((await command(['x', '--kind', 'nope'])).error, /kind must be one of/);
  const old = http.createServer((req, res) => { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"no such endpoint"}'); });
  await new Promise((resolve) => old.listen(0, '127.0.0.1', resolve));
  try {
    assert.match((await command(['x'], { port: old.address().port })).error, /older than this CLI/);
  } finally { await new Promise((resolve) => { old.closeAllConnections && old.closeAllConnections(); old.close(resolve); }); }
});

// Runs after every search above, on purpose.
test('no search created a card, moved one, touched a clock or scheduled a save', async () => {
  const state = () => JSON.stringify([app.store.board, app.store.archive, app.store.projectMeta, app.issueStore.items]);
  const before = state();
  await get('/api/search?q=upload&all=1');
  await get('/api/resolve?session=no-such-session');
  await command(['upload', 'limit'], { session: 'no-such-session' });
  await command(['upload', 'limit'], { session: 'sess-old' });
  await command(['nothing-here'], { session: 'sess-alpha' });
  assert.strictEqual(state(), before);
  assert.strictEqual(saves, 0, 'no save since the server started');
  assert.deepStrictEqual(Object.keys(app.store.board.cards).sort(), ['sess-alpha', 'sess-beta', 'sess-nofolder']);
});
