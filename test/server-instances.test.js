'use strict';

// Two createServer() instances, one after the other, in one process.
//
// The routes read module-level bindings, which createServer() rebinds. A repo
// lookup is fire-and-forget (refreshCardRepo): it can still be in flight when
// its instance closes, and if it then read the module's `store` when it
// resolved, it would write the first instance's link into the second
// instance's board. A test file that builds a server per test, or a future
// restart-in-process, would see a card relinked by a request it never sent.
//
// Same stand-ins as server-routes.test.js: a real Store with its save stubbed
// and a fixture board, and no background work.

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');

const { Store } = require('../lib/store');
const settingsLib = require('../lib/settings');
const { createServer } = require('../server');

function fixtureStore() {
  const s = new Store({ files: false });
  s._scheduleSave = () => {};
  s._archiveDirty = false;
  s.board = { version: 1, columns: s.board.columns, cards: {} };
  s.archive = { version: 1, cards: {} };
  s.projectMeta = { version: 1, projects: {} };
  return s;
}

function stubIssues() {
  const { EventEmitter } = require('events');
  return Object.assign(new EventEmitter(), { list: () => [] });
}

function build(repoStub) {
  return createServer({
    store: fixtureStore(),
    issueStore: stubIssues(),
    settings: settingsLib.createSettingsStore(null),
    usage: { maybeRefresh() {}, getSnapshot() { return {}; }, async fetchUsage() { return {}; }, MIN_INTERVAL_MS: 300000 },
    repo: repoStub,
    skipPrompts: { hasPendingSkip: () => false },
    background: false,
  });
}

function post(port, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port: port, method: 'POST', path: urlPath, agent: false,
      headers: { host: '127.0.0.1:' + port, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(payload);
  });
}

const listen = (app) => new Promise((resolve) => app.listen(0, '127.0.0.1', () => resolve(app.server.address().port)));
const close = (app) => new Promise((resolve) => app.close(resolve));

test('a repo lookup that resolves after close() writes to no later instance', async () => {
  const ID = 'instance-test-session';
  const FOLDER = 'C:\\work\\instance-test';
  let resolveLookup = null;
  const pending = new Promise((r) => { resolveLookup = r; });

  const first = build({ webUrl: () => null, webUrlAsync: () => pending });
  const port1 = await listen(first);
  assert.strictEqual(await post(port1, '/api/cards', { session: ID, project: FOLDER }), 200);
  // The second POST finds the card and starts the background refresh.
  assert.strictEqual(await post(port1, '/api/cards', { session: ID, project: FOLDER }), 200);
  await close(first);

  const second = build({ webUrl: () => null, webUrlAsync: async () => null });
  try {
    await listen(second);
    second.store.upsertSession(ID, FOLDER, 'prompt', null, null);

    resolveLookup('https://github.com/first/instance');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const card = second.store.getCard(ID);
    assert.ok(card, 'the second instance has the card');
    assert.ok(!card.repoUrl, 'the first instance\'s lookup did not relink it: ' + card.repoUrl);
  } finally {
    await close(second);
  }
});
