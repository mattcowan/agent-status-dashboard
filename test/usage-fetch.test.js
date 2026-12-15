'use strict';

// The usage fetch carries the user's OAuth token, so it must not follow a
// redirect. These tests run the real fetch() with the module's own options
// against a throwaway server on an ephemeral loopback port. They call
// fetchInit() and fetchFailureMessage() directly rather than fetchUsage(),
// which would write the snapshot to data/usage.json.

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const usage = require('../lib/usage');

function startServer() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization || '' });
    if (req.url === '/moved') {
      res.writeHead(302, { Location: '/elsewhere' });
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"five_hour":{"utilization":1}}');
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({ srv, seen, base: 'http://127.0.0.1:' + srv.address().port }));
  });
}

test('the fetch options send the token and refuse redirects', () => {
  const init = usage.fetchInit('tok');
  assert.strictEqual(init.redirect, 'error');
  assert.strictEqual(init.headers.Authorization, 'Bearer tok');
  assert.ok(init.signal, 'the fetch keeps its timeout');
});

test('a redirect is not followed, and the meter says it was a redirect', async () => {
  const { srv, seen, base } = await startServer();
  try {
    let err = null;
    try { await fetch(base + '/moved', usage.fetchInit('tok')); } catch (e) { err = e; }
    assert.ok(err, 'fetch rejects on a redirect');
    assert.match(usage.fetchFailureMessage(err), /redirected/);
    assert.deepStrictEqual(seen.map((s) => s.url), ['/moved'], 'the redirect target was never requested');
  } finally {
    srv.close();
  }
});

test('a direct answer still loads with the same options', async () => {
  const { srv, base } = await startServer();
  try {
    const res = await fetch(base + '/ok', usage.fetchInit('tok'));
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(await res.json(), { five_hour: { utilization: 1 } });
  } finally {
    srv.close();
  }
});

test('other fetch failures keep their own text', () => {
  const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
  assert.strictEqual(usage.fetchFailureMessage(timeout), 'usage fetch failed: timeout');
  const refused = Object.assign(new TypeError('fetch failed'), { cause: new Error('connect ECONNREFUSED') });
  assert.strictEqual(usage.fetchFailureMessage(refused), 'usage fetch failed: fetch failed');
  assert.strictEqual(usage.fetchFailureMessage(null), 'usage fetch failed: network error');
  assert.strictEqual(usage.fetchFailureMessage({ cause: { message: 42 } }), 'usage fetch failed: network error');
});
