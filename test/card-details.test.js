'use strict';

// The lighter board answer: GET /api/board?light=1 leaves out each card's
// history and its files edited outside the project, and POST /api/card-details
// gives them for the cards that are open.
//
// Two halves. The server half goes through createServer(), like
// test/server-routes.test.js. The page half lifts the real functions out of
// public/app.js and runs them in a vm context, like test/issue-board.test.js,
// with a stand-in for api() and for the few DOM calls they make.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const { Store, LIMITS } = require('../lib/store');
const issues = require('../lib/issues');
const settingsLib = require('../lib/settings');
const { createServer } = require('../server');

// ---------- the server ----------

let app = null;
let base = '';
let tmpDir = null;
let store = null;

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asd-details-'));
  store = new Store({ files: false });
  store._scheduleSave = () => {};
  store.board = { version: 1, columns: store.board.columns, cards: {} };
  store.archive = { version: 1, cards: {} };
  store.projectMeta = { version: 1, projects: {} };
  const issueStore = new issues.IssueStore(path.join(tmpDir, 'issues.json'));
  issueStore._scheduleSave = () => {};
  app = createServer({
    store: store,
    issueStore: issueStore,
    settings: settingsLib.createSettingsStore(null),
    usage: { maybeRefresh() {}, getSnapshot() { return {}; }, async fetchUsage() { return {}; }, MIN_INTERVAL_MS: 300000 },
    repo: { webUrl: () => null, webUrlAsync: async () => null },
    skipPrompts: { hasPendingSkip: () => false },
    extensions: false,
    background: false,
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + app.server.address().port;

  store.upsertSession('one', 'C:\\work\\one', 'startup', null, null);
  store.addExternalEdit('one', 'C:\\elsewhere\\a.js');
  store.addExternalEdit('one', 'C:\\elsewhere\\b.js');
  store.upsertSession('two', 'C:\\work\\two', 'startup', null, null);
});

test.after(async () => {
  if (app) await new Promise((resolve) => app.close(resolve));
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function call(method, url, body) {
  const res = await fetch(base + url, {
    method: method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}
const cardOf = (r, id) => r.json.cards.find((c) => c.id === id);

test('light=1 leaves the two lists out and says how long they are and which version they are', async () => {
  const card = cardOf(await call('GET', '/api/board?light=1'), 'one');
  assert.ok(!('history' in card) && !('externalEdits' in card));
  assert.strictEqual(card.historyCount, store.getCard('one').history.length);
  assert.strictEqual(card.externalEditCount, 2);
  const lists = (await call('POST', '/api/card-details', { ids: ['one'] })).json.cards[0];
  assert.match(card.listsKey, /^[0-9a-f]{12}$/);
  assert.strictEqual(lists.listsKey, card.listsKey, 'the lists come with the key the board shows');
});

test('the key moves with a list, and with nothing else', async () => {
  const key = async () => cardOf(await call('GET', '/api/board?light=1'), 'two').listsKey;
  const before = await key();
  store.getCard('two').headline = 'Another headline';
  store.getCard('two').lastActiveAt = new Date().toISOString();
  assert.strictEqual(await key(), before);
  store.updateCard('two', { appendBullet: 'a note' });
  assert.notStrictEqual(await key(), before);
});

test('everything else on a light card is the same as on a whole one', async () => {
  store.setProjectMeta('C:\\work\\one', { label: 'Renamed' });
  await call('POST', '/api/issues', { id: 'linked', kind: 'bug', title: 'Linked item', session: 'one' });
  const whole = cardOf(await call('GET', '/api/board'), 'one');
  const light = cardOf(await call('GET', '/api/board?light=1'), 'one');
  assert.strictEqual(whole.projectLabel, 'Renamed');
  assert.strictEqual(whole.issueLinks.length, 1);
  delete whole.history;
  delete whole.externalEdits;
  delete light.historyCount;
  delete light.externalEditCount;
  delete light.listsKey;
  assert.deepStrictEqual(light, whole);
});

test('without light=1 the answer has the whole cards, and the stored card is never touched', async () => {
  await call('GET', '/api/board?light=1');
  for (const url of ['/api/board', '/api/board?light=0', '/api/board?light=']) {
    const card = cardOf(await call('GET', url), 'one');
    assert.deepStrictEqual(card.externalEdits, ['C:\\elsewhere\\a.js', 'C:\\elsewhere\\b.js'], url);
    assert.ok(card.history.length >= 3, url);
    assert.ok(!('historyCount' in card), url);
  }
  assert.ok(!('historyCount' in store.getCard('one')));
});

test('light=1 works together with the project filter', async () => {
  const r = await call('GET', '/api/board?light=1&project=' + encodeURIComponent('c:/work/two'));
  assert.deepStrictEqual(r.json.cards.map((c) => c.id), ['two']);
  assert.strictEqual(r.json.cards[0].externalEditCount, 0);
});

test('a card from an old file with neither list reads as empty', async () => {
  store.board.cards.bare = { id: 'bare', project: 'C:\\work\\two', column: 'working', lastActiveAt: '2026-01-01T00:00:00.000Z' };
  const card = cardOf(await call('GET', '/api/board?light=1'), 'bare');
  assert.deepStrictEqual([card.historyCount, card.externalEditCount], [0, 0]);
  const d = await call('POST', '/api/card-details', { ids: ['bare'] });
  assert.deepStrictEqual(d.json.cards, [{ id: 'bare', listsKey: card.listsKey, history: [], externalEdits: [] }]);
  delete store.board.cards.bare;
});

test('card-details gives the lists of the cards that were asked for, and only those', async () => {
  const r = await call('POST', '/api/card-details', { ids: ['one', 'one', 'no-such-card', '__proto__'] });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.cards.length, 1);
  assert.deepStrictEqual(Object.keys(r.json.cards[0]).sort(), ['externalEdits', 'history', 'id', 'listsKey']);
  assert.deepStrictEqual(r.json.cards[0].history, store.getCard('one').history);
  assert.deepStrictEqual(r.json.cards[0].externalEdits, store.getCard('one').externalEdits);
});

test('card-details refuses a body with no list of ids', async () => {
  for (const body of [{}, { ids: 'one' }, { ids: [1] }, { ids: null }, { ids: [['one']] }]) {
    assert.strictEqual((await call('POST', '/api/card-details', body)).status, 400, JSON.stringify(body));
  }
});

test('card-details is behind the write gate', async () => {
  const res = await fetch(base + '/api/card-details', {
    method: 'POST', headers: { origin: 'https://elsewhere.example' }, body: JSON.stringify({ ids: ['one'] }),
  });
  assert.strictEqual(res.status, 403);
});

// The case of the PR #96 review: nothing but the newest entries can tell the
// two versions apart. The new line is given the time of the one before it, as
// when two hooks add a line in the same millisecond.
test('a change in the same millisecond, with both lists at their limits, moves the key', async () => {
  store.upsertSession('full', 'C:\\work\\full', 'startup', null, null);
  const card = store.getCard('full');
  const old = '2026-01-01T00:00:00.000Z';
  card.history = Array.from({ length: LIMITS.history }, (_, i) => ({ at: old, kind: 'update', text: 'line ' + i, auto: false }));
  card.externalEdits = Array.from({ length: LIMITS.externalEdits }, (_, i) => 'C:\\elsewhere\\' + i + '.js');
  const sizes = (c) => [c.historyCount, c.externalEditCount];
  const before = cardOf(await call('GET', '/api/board?light=1'), 'full');
  store.addExternalEdit('full', 'C:\\elsewhere\\new.js');
  card.history[card.history.length - 1].at = old;
  const after = cardOf(await call('GET', '/api/board?light=1'), 'full');
  assert.deepStrictEqual(sizes(after), sizes(before), 'the counts stand still');
  assert.notStrictEqual(after.listsKey, before.listsKey);
});

// ---------- the page ----------

const APP = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');

function pageFunction(name) {
  const at = APP.search(new RegExp('^(async )?function ' + name + '\\(', 'm'));
  assert.notStrictEqual(at, -1, 'public/app.js has a top-level function ' + name + '()');
  return APP.slice(at, APP.indexOf('\n}\n', at) + 2);
}

// The sentences the page shows, read from it.
const SAY = Object.fromEntries(['LISTS_WAIT', 'LISTS_FAILED', 'LISTS_OLD'].map((name) => {
  const m = APP.match(new RegExp('^const ' + name + " = '([^']+)';$", 'm'));
  assert.ok(m, 'public/app.js has ' + name);
  return [name, m[1]];
}));

// The page's list loading over stand-ins. `answers` is what api() does: each
// call takes the next one, a function of the ids. `filled` records what was
// put into the cards that are on the page: the id, the number of history rows
// (null for none yet) and the sentence above them.
function page(cards, expanded) {
  const calls = [];
  const filled = [];
  const answers = [];
  const ctx = vm.createContext({
    ...SAY,
    state: { cards: cards, expanded: new Set(expanded) },
    cardDetails: new Map(),
    detailsAsked: new Map(),
    detailsFailed: new Set(),
    api: (method, url, body) => {
      calls.push({ method, url, ids: body.ids });
      return answers.shift()(body.ids);
    },
    document: { querySelectorAll: () => ctx.state.cards.map((c) => ({ dataset: { id: c.id } })) },
    fillCardLists: (node, lists) => filled.push([node.dataset.id, lists.history ? lists.history.length : null, lists.say]),
  });
  vm.runInContext(['cardLists', 'detailsToLoad', 'loadCardDetails'].map(pageFunction).join('\n'), ctx);
  return {
    ctx, calls, filled, answers,
    load: (shown) => ctx.loadCardDetails(new Set(shown || ctx.state.cards.map((c) => c.id))),
  };
}
// A card and an answer with n history lines. The key is 'k' + n unless given.
const light = (id, n, key) => ({ id: id, historyCount: n, externalEditCount: 0, listsKey: key || 'k' + n });
const rows = (n, key) => (ids) => Promise.resolve({
  ok: true, json: { cards: ids.map((id) => ({ id: id, listsKey: key || 'k' + n, history: Array(n).fill({}), externalEdits: [] })) },
});
const away = () => Promise.reject(new Error('away'));

test('the page asks for light cards, and loads the lists from the end of render()', () => {
  assert.match(pageFunction('refresh'), /'\?light=1'/);
  assert.match(pageFunction('render'), /loadCardDetails\(shown\);\n}\n?$/);
  // Only an answer from the server gives a failed card its next try, and it
  // does so before the render that makes it.
  assert.match(pageFunction('refresh'), /if \(data\) detailsFailed\.clear\(\);\n(.*\n)*?  render\(\);/);
});

test('only an open card on the board that has something to show is asked for', async () => {
  const p = page([light('open', 3), light('closed', 3), light('hidden', 3), light('empty', 0)], ['open', 'hidden', 'empty']);
  p.answers.push(rows(3));
  await p.load(['open', 'closed', 'empty']);
  assert.deepStrictEqual(p.calls.map((c) => Array.from(c.ids)), [['open']]);
  assert.deepStrictEqual(p.filled, [['open', 3, '']]);
});

test('a card is asked for once, and again only when one of its lists changed', async () => {
  const p = page([light('a', 3)], ['a']);
  p.answers.push(rows(3), rows(4), rows(4, 'later'));
  assert.strictEqual(p.ctx.cardLists(p.ctx.state.cards[0]).say, SAY.LISTS_WAIT);
  await p.load();
  await p.load();
  assert.strictEqual(p.calls.length, 1, 'nothing changed');
  p.ctx.state.cards = [light('a', 4)];
  const meanwhile = p.ctx.cardLists(p.ctx.state.cards[0]);
  assert.deepStrictEqual([meanwhile.history.length, meanwhile.say], [3, ''], 'the old list shows meanwhile');
  await p.load();
  assert.strictEqual(p.ctx.cardLists(p.ctx.state.cards[0]).history.length, 4);
  // At the limit the counts stand still and only the key moves.
  p.ctx.state.cards = [light('a', 4, 'later')];
  await p.load();
  await p.load();
  assert.strictEqual(p.calls.length, 3);
});

// The PR #96 review's case: the lists are newer than the board the page holds,
// and the server stops before it saves them. Its board then never changes, and
// the page must not take the lists it holds for that board's.
test('the lists are kept under the version the server sent, not the one that was asked for', async () => {
  const p = page([light('a', 3)], ['a']);
  p.answers.push(rows(4), rows(3));
  await p.load();
  assert.strictEqual(p.ctx.cardDetails.get('a').key, 'k4');
  await p.load();
  assert.strictEqual(p.calls.length, 2, 'the board still says version 3, so it asks again');
  assert.deepStrictEqual(p.filled, [['a', 4, ''], ['a', 3, '']]);
  await p.load();
  assert.strictEqual(p.calls.length, 2);
});

test('a render during the request does not ask twice', async () => {
  const p = page([light('a', 3)], ['a']);
  p.answers.push(rows(3));
  await Promise.all([p.load(), p.load(), p.load()]);
  assert.strictEqual(p.calls.length, 1);
});

test('an answer that a newer request overtook is dropped', async () => {
  const p = page([light('a', 3)], ['a']);
  let slow;
  p.answers.push(() => new Promise((resolve) => { slow = resolve; }), rows(4));
  const first = p.load();
  p.ctx.state.cards = [light('a', 4)];
  await p.load();
  slow(await rows(3)(['a']));
  await first;
  assert.strictEqual(p.ctx.cardDetails.get('a').history.length, 4);
  assert.deepStrictEqual(p.filled, [['a', 4, '']], 'the old rows never reach the page');
});

test('a failed request says so in the card, and waits for the next refresh', async () => {
  const p = page([light('a', 3)], ['a']);
  p.answers.push(away, () => Promise.resolve({ ok: false, json: null }), rows(3));
  await p.load();
  await p.load();
  await p.load();
  assert.strictEqual(p.calls.length, 1, 'a render that is not a refresh does not ask again');
  assert.strictEqual(p.ctx.cardLists(p.ctx.state.cards[0]).say, SAY.LISTS_FAILED, 'and still says so');
  p.ctx.detailsFailed.clear(); // what refresh() does
  await p.load();
  p.ctx.detailsFailed.clear();
  await p.load();
  assert.deepStrictEqual(p.filled, [['a', null, SAY.LISTS_FAILED], ['a', null, SAY.LISTS_FAILED], ['a', 3, '']]);
});

test('a failed reload keeps the old rows and says that they are not the newest', async () => {
  const p = page([light('a', 3)], ['a']);
  p.answers.push(rows(3), away, rows(4));
  await p.load();
  p.ctx.state.cards = [light('a', 4)];
  await p.load();
  assert.deepStrictEqual(p.filled[1], ['a', 3, SAY.LISTS_OLD]);
  p.ctx.detailsFailed.clear();
  await p.load();
  assert.deepStrictEqual(p.filled[2], ['a', 4, '']);
});

test('a card that left the board takes its lists with it', async () => {
  const p = page([light('a', 3), light('b', 3)], ['a', 'b']);
  p.answers.push(rows(3));
  await p.load();
  p.ctx.state.cards = [light('b', 3)];
  await p.load();
  assert.deepStrictEqual(Array.from(p.ctx.cardDetails.keys()), ['b']);
});

test('a whole card, from the archive or an older server, needs no request', async () => {
  const whole = { id: 'w', history: [{}, {}], externalEdits: ['x'] };
  const p = page([whole], ['w']);
  await p.load();
  assert.strictEqual(p.calls.length, 0);
  const l = p.ctx.cardLists(whole);
  assert.deepStrictEqual([l.historyCount, l.editCount, l.history.length, l.edits.length, l.say], [2, 1, 2, 1, '']);
  const bare = p.ctx.cardLists({ id: 'old' });
  assert.deepStrictEqual([bare.historyCount, bare.editCount], [0, 0]);
});
