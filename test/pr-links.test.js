'use strict';

// Pull request links on an item (issue #49): the list `prUrls`, and `prUrl`,
// which is always its first link. The rules are in lib/issues.js, "pull
// request links"; each test here is one of them.
//
// Every store writes to a temp file, never to data/issues.json, as in
// test/issues.test.js.

const test = require('node:test');
const assert = require('node:assert');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const vm = require('vm');

const { IssueStore, cleanPatch, loadIssue, MAX_PR_URLS } = require('../lib/issues');
const config = require('../lib/config');
const { Store } = require('../lib/store');
const settingsLib = require('../lib/settings');
const { createServer } = require('../server');
const { parseArgs, issueFlags } = require('../bin/status');

const A = 'https://github.com/example/alpha/pull/1';
const B = 'https://github.com/example/alpha/pull/2';
const C = 'https://github.com/example/beta/pull/3';
const BUG = { kind: 'bug', title: 'A made-up bug', repo: 'example/alpha' };

function tmpFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-links-')), 'issues.json');
}

function freshStore() {
  const s = new IssueStore(tmpFile());
  s._scheduleSave = () => {};
  return s;
}

// An item with these links, and what a patch makes of them.
function patched(start, patch) {
  const base = cleanPatch(null, Object.assign({}, BUG, start.length ? { prUrls: start } : {}), { create: true });
  assert.ifError(base.error);
  const r = cleanPatch(base.issue, patch);
  return r.error ? { error: r.error } : { prUrl: r.issue.prUrl, prUrls: r.issue.prUrls };
}

function quietly(fn) {
  const errors = [];
  const orig = console.error;
  console.error = (m) => errors.push(String(m));
  try { return { value: fn(), errors: errors }; } finally { console.error = orig; }
}

test('a stored item with only prUrl reads as a list of one, and nothing is reported as lost', () => {
  const r = loadIssue('old-item', Object.assign({ prUrl: A, status: 'pr-open', history: [] }, BUG));
  assert.deepStrictEqual(r.dropped, []);
  assert.deepStrictEqual(r.issue.prUrls, [A]);
  assert.strictEqual(r.issue.prUrl, A);
  // An item with no pull request has neither key, like every other empty field.
  const none = loadIssue('no-pr', Object.assign({ history: [] }, BUG));
  assert.ok(!('prUrl' in none.issue) && !('prUrls' in none.issue));
});

test('a file from an older version loads, saves and loads again with the same links', () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ version: 1, items: { 'old-item': Object.assign({ prUrl: A, status: 'pr-open' }, BUG) } }));
  const a = new IssueStore(file);
  assert.deepStrictEqual(a.list().map((i) => [i.prUrl, i.prUrls]), [[A, [A]]]);
  a.update('old-item', { addPrUrl: B });
  a.flushSync();
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')).items['old-item'];
  // Both keys are on disk: an older server reads prUrl and knows no prUrls.
  assert.strictEqual(stored.prUrl, A);
  assert.deepStrictEqual(stored.prUrls, [A, B]);
  const b = new IssueStore(file);
  b._scheduleSave = () => {};
  assert.deepStrictEqual(b.get('old-item'), a.get('old-item'));
});

test('on load, a prUrl that is not in the list goes first: no link is lost', () => {
  const r = loadIssue('edited', Object.assign({ prUrl: C, prUrls: [A, B] }, BUG));
  assert.deepStrictEqual(r.issue.prUrls, [C, A, B]);
  assert.strictEqual(r.issue.prUrl, C);
});

test('on load, a bad link is dropped and named, and the good ones stay', () => {
  const r = loadIssue('mixed', Object.assign({ prUrl: 'javascript:alert(1)', prUrls: [A, 7, 'data:text/html,x', B, A] }, BUG));
  assert.deepStrictEqual(r.issue.prUrls, [A, B]);
  assert.strictEqual(r.issue.prUrl, A);
  assert.strictEqual(r.dropped.length, 3, r.dropped.join('\n'));
  assert.ok(r.dropped.some((m) => /^prUrl: /.test(m)) && r.dropped.some((m) => /^prUrls\[1\]: /.test(m)) && r.dropped.some((m) => /^prUrls\[2\]: /.test(m)), r.dropped.join('\n'));
  const notList = loadIssue('odd', Object.assign({ prUrl: A, prUrls: { 0: B } }, BUG));
  assert.deepStrictEqual(notList.issue.prUrls, [A]);
  assert.ok(notList.dropped.some((m) => /prUrls/.test(m)));
  const many = Array.from({ length: MAX_PR_URLS + 3 }, (_, n) => 'https://github.com/example/alpha/pull/' + (n + 1));
  const cut = loadIssue('many', Object.assign({ prUrls: many }, BUG));
  assert.deepStrictEqual(cut.issue.prUrls, many.slice(0, MAX_PR_URLS));
  assert.ok(cut.dropped.some((m) => /prUrls/.test(m)));
});

test('prUrls replaces the whole list, as an array or as text with one link on each line', () => {
  assert.deepStrictEqual(patched([A], { prUrls: [B, C] }), { prUrl: B, prUrls: [B, C] });
  assert.deepStrictEqual(patched([], { prUrls: ' ' + A + '\r\n\n' + B + '  ' + C + '\n' }), { prUrl: A, prUrls: [A, B, C] });
  assert.deepStrictEqual(patched([], { pr_urls: [A] }), { prUrl: A, prUrls: [A] }, 'snake_case, like every other field');
});

test('an empty prUrls clears every link', () => {
  for (const empty of [null, '', '  \n ', []]) {
    assert.deepStrictEqual(patched([A, B], { prUrls: empty }), { prUrl: undefined, prUrls: undefined }, JSON.stringify(empty));
  }
});

test('prUrl alone changes the first link only', () => {
  assert.deepStrictEqual(patched([], { prUrl: A }), { prUrl: A, prUrls: [A] });
  // One link: exactly what `--pr-url` did before there was a list.
  assert.deepStrictEqual(patched([A], { prUrl: B }), { prUrl: B, prUrls: [B] });
  assert.deepStrictEqual(patched([A], { prUrl: '' }), { prUrl: undefined, prUrls: undefined });
  assert.deepStrictEqual(patched([A], { prUrl: null }), { prUrl: undefined, prUrls: undefined });
  // More than one: the others stay.
  assert.deepStrictEqual(patched([A, B], { prUrl: C }), { prUrl: C, prUrls: [C, B] });
  assert.deepStrictEqual(patched([A, B], { prUrl: '' }), { prUrl: B, prUrls: [B] });
  // A link that is already in the list moves to the front; none is lost.
  assert.deepStrictEqual(patched([A, B, C], { prUrl: C }), { prUrl: C, prUrls: [C, A, B] });
});

test('with prUrl and prUrls together the list decides, and prUrl says which is first', () => {
  assert.deepStrictEqual(patched([A], { prUrl: B, prUrls: [A, B] }), { prUrl: B, prUrls: [B, A] });
  // An item read with `issue show`, changed and sent back whole.
  assert.deepStrictEqual(patched([A], { prUrl: A, prUrls: [A, C] }), { prUrl: A, prUrls: [A, C] });
  // An empty one of the two says nothing.
  assert.deepStrictEqual(patched([], { prUrl: A, prUrls: [] }), { prUrl: A, prUrls: [A] });
  assert.deepStrictEqual(patched([], { prUrl: '', prUrls: [A] }), { prUrl: A, prUrls: [A] });
  // Two answers to one question are refused, not guessed at.
  assert.match(patched([A], { prUrl: C, prUrls: [A, B] }).error, /prUrl must be one of the links in prUrls/);
});

test('addPrUrl adds one link at the end, and only once', () => {
  assert.deepStrictEqual(patched([], { addPrUrl: A }), { prUrl: A, prUrls: [A] });
  assert.deepStrictEqual(patched([A], { addPrUrl: B }), { prUrl: A, prUrls: [A, B] });
  assert.deepStrictEqual(patched([A, B], { addPrUrl: A }), { prUrl: A, prUrls: [A, B] });
  assert.deepStrictEqual(patched([A], { addPrUrl: '' }), { prUrl: A, prUrls: [A] }, 'nothing to add');
  const s = freshStore();
  const id = s.create(Object.assign({ addPrUrl: A }, BUG)).issue.id;
  assert.strictEqual(s.update(id, { addPrUrl: A }).unchanged, true, 'the same link again writes no history');
  assert.ok(!('addPrUrl' in s.get(id)), 'the word is an instruction, not a stored field');
});

test('duplicates are removed, and the limit refuses the whole change', () => {
  assert.deepStrictEqual(patched([], { prUrls: [A, B, A] }), { prUrl: A, prUrls: [A, B] });
  const full = Array.from({ length: MAX_PR_URLS }, (_, n) => 'https://github.com/example/alpha/pull/' + (n + 1));
  assert.strictEqual(patched([], { prUrls: full }).prUrls.length, MAX_PR_URLS);
  assert.match(patched([], { prUrls: full.concat([C]) }).error, new RegExp('at most ' + MAX_PR_URLS));
  assert.match(patched(full, { addPrUrl: C }).error, new RegExp('at most ' + MAX_PR_URLS));
});

test('every link is http(s) with no user name or token, however it is sent', () => {
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'file:///c:/x', 'https://user:pass@github.com/x/y/pull/1', 'not a link']) {
    assert.match(patched([A], { prUrl: bad }).error || '', /prUrl/i, bad);
    // In words, not "prUrls link 2": the edit dialog shows this text.
    assert.match(patched([A], { prUrls: [A, bad] }).error || '', /^Pull request link 2 |^[A-Z].* pull request link 2\b/, bad);
    assert.match(patched([A], { addPrUrl: bad }).error || '', /addPrUrl/i, bad);
  }
});

test('a value of the wrong type is refused', () => {
  assert.match(patched([], { prUrl: 7 }).error, /prUrl must be text/);
  assert.match(patched([], { addPrUrl: {} }).error, /addPrUrl must be text/);
  for (const bad of [7, true, { url: A }, [A, 7], [[A]], [null]]) {
    assert.match(patched([], { prUrls: bad }).error || '', /prUrls must be a list of links/, JSON.stringify(bad));
  }
});

test('the history names one field, and a stored list is never shared with a caller', () => {
  const s = freshStore();
  const sent = [A, B];
  const id = s.create(Object.assign({ prUrl: A }, BUG)).issue.id;
  const last = () => s.get(id).history[s.get(id).history.length - 1].text;
  s.update(id, { prUrl: B });
  assert.strictEqual(last(), 'changed prUrl');
  s.update(id, { prUrls: sent });
  assert.strictEqual(last(), 'changed prUrls');
  sent.push(C);
  assert.deepStrictEqual(s.get(id).prUrls, [A, B]);
  s.update(id, { addPrUrl: C });
  assert.deepStrictEqual(s.get(id).prUrls, [A, B, C]);
});

// ---------- the command ----------

test('the command takes --pr-url, --pr-urls and --add-pr-url in both spellings', () => {
  const flags = (argv) => issueFlags(parseArgs(argv));
  assert.deepStrictEqual(flags(['--pr-url', A]), { prUrl: A });
  assert.deepStrictEqual(flags(['--pr-urls', A + ' ' + B]), { prUrls: A + ' ' + B });
  assert.deepStrictEqual(flags(['--prUrls', '']), { prUrls: '' });
  assert.deepStrictEqual(flags(['--add-pr-url', B]), { addPrUrl: B });
  assert.deepStrictEqual(flags(['--add-pr-url']), {}, 'a bare flag sends nothing');
});

test('a server that does not know the list is reported, not taken for success', async () => {
  // The real command against a stand-in server. An older server drops prUrls
  // and addPrUrl, writes the rest and answers 200.
  let known = false;
  const server = http.createServer((req, res) => {
    req.resume();
    const issue = Object.assign({ id: 'it', status: 'found', title: 'x', prUrl: A }, known ? { prUrls: [A, B] } : {});
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, issue: issue }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const env = Object.assign({}, process.env, { PORT: String(server.address().port) });
  const run = (...args) => new Promise((resolve) => {
    execFile(process.execPath, [path.join(config.ROOT, 'bin', 'status.js'), 'issue'].concat(args), { env: env }, (err, out, stderr) => {
      resolve({ code: err ? err.code : 0, reported: /did not store the pull request links/.test(stderr) });
    });
  });
  const reported = { code: 1, reported: true };
  const fine = { code: 0, reported: false };
  try {
    assert.deepStrictEqual(await Promise.all([
      run('add', '--kind', 'bug', '--title', 'x', '--pr-urls', A + ' ' + B),
      run('set', 'it', '--add-pr-url', B),
      run('set', 'it', '--pr-url', A), // works on every version
      run('set', 'it', '--pr-urls', ''), // a clear leaves no list on a new server either
    ]), [reported, reported, fine, fine]);
    known = true;
    assert.deepStrictEqual(await run('set', 'it', '--add-pr-url', B), fine);
  } finally {
    server.close();
  }
});

test('the command starts the server in the folder of the dashboard, not in its own', async () => {
  // With the options ensureServer() uses, and a script in place of server.js:
  // the real one would write its pid file into data/.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-links-'));
  const log = path.join(dir, 'out.log');
  const out = fs.openSync(log, 'a');
  const before = process.cwd();
  process.chdir(dir);
  try {
    const child = spawn(process.execPath, ['-e', 'console.log(process.cwd())'], config.serverSpawnOptions(out));
    await new Promise((resolve) => child.on('exit', resolve));
  } finally {
    process.chdir(before);
    fs.closeSync(out);
  }
  assert.strictEqual(fs.readFileSync(log, 'utf8').trim().toLowerCase(), config.ROOT.toLowerCase());
});

// ---------- every answer ----------

test('each route that answers with an item gives prUrl and prUrls', async () => {
  const store = new Store({ files: false });
  store._scheduleSave = () => {};
  const app = createServer({
    store: store, issueStore: freshStore(), settings: settingsLib.createSettingsStore(null),
    usage: { maybeRefresh() {}, getSnapshot() { return {}; }, async fetchUsage() { return {}; }, MIN_INTERVAL_MS: 300000 },
    repo: { webUrl: () => null, webUrlAsync: async () => null }, skipPrompts: { hasPendingSkip: () => false },
    background: false, extensions: false,
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const send = (method, p, body) => new Promise((resolve, reject) => {
    const text = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port: port, method: method, path: p, agent: false, headers: text ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } : {} }, (res) => {
      let out = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(out) }));
    });
    req.on('error', reject);
    req.end(text || undefined);
  });
  try {
    const links = (i) => [i.prUrl, i.prUrls];
    const add = await send('POST', '/api/issues', Object.assign({ id: 'two-prs', prUrl: A }, BUG));
    assert.deepStrictEqual(links(add.json.issue), [A, [A]]);
    const set = await send('POST', '/api/issues/two-prs', { addPrUrl: B });
    assert.deepStrictEqual(links(set.json.issue), [A, [A, B]]);
    assert.deepStrictEqual(links((await send('GET', '/api/issues/two-prs')).json.issue), [A, [A, B]]);
    assert.deepStrictEqual(links((await send('GET', '/api/issues')).json.issues[0]), [A, [A, B]]);
    assert.strictEqual((await send('POST', '/api/issues/two-prs', { prUrls: ['javascript:alert(1)'] })).status, 400);
  } finally {
    await new Promise((resolve) => app.close(resolve));
  }
});

// ---------- the page ----------
//
// public/app.js is one browser script with no exports. These take the text of
// single top-level functions out of it and run them with stand-ins, so the
// rules can be checked without a browser. A function that was renamed fails
// here with its name.

const APP = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');

function fromPage(names, context) {
  const src = names.map((name) => {
    const at = APP.indexOf('\nfunction ' + name + '(');
    assert.notStrictEqual(at, -1, 'public/app.js has no function ' + name);
    return APP.slice(at + 1, APP.indexOf('\n}\n', at) + 2);
  }).join('\n');
  return vm.runInNewContext('(() => {' + src + '\nreturn { ' + names.join(', ') + ' }; })()', context || {});
}

test('the page reads the list, and an item from an older server as a list of one', () => {
  const page = fromPage(['issuePrUrls']);
  const read = (i) => Array.from(page.issuePrUrls(i));
  assert.deepStrictEqual(read({ prUrl: A, prUrls: [A, B] }), [A, B]);
  assert.deepStrictEqual(read({ prUrl: A }), [A]);
  assert.deepStrictEqual(read({}), []);
});

test('each pull request button has a name of its own', () => {
  const page = fromPage(['prLinkLabel']);
  const item = { repo: 'Example/alpha' };
  assert.strictEqual(page.prLinkLabel(item, A, 0, 1), 'Open pull request ↗', 'one link: the words of before');
  assert.strictEqual(page.prLinkLabel(item, A, 0, 2), 'Open pull request #1 ↗');
  // The same number in another repository is another pull request.
  assert.strictEqual(page.prLinkLabel(item, C, 1, 2), 'Open pull request example/beta#3 ↗');
  assert.strictEqual(page.prLinkLabel(item, 'https://git.example.com/x/merge_requests/4', 1, 2), 'Open pull request 2 of 2 ↗');
});

test('an issueBadge hook that throws is removed, and the others still draw', () => {
  class Node {}
  const errors = [];
  const ext = { hooks: { issueBadge: [
    { name: 'bad', fn: () => { throw new Error('boom'); } },
    { name: 'good', fn: ({ issue }) => { const n = new Node(); n.id = issue.id; return n; } },
    { name: 'quiet', fn: () => null },
  ] } };
  const page = fromPage(['extNodes'], { ext: ext, Node: Node, console: { error: (m) => errors.push(m) } });
  assert.deepStrictEqual(Array.from(page.extNodes('issueBadge', { issue: { id: 'x' } }), (n) => n.id), ['x']);
  assert.deepStrictEqual(ext.hooks.issueBadge.map((h) => h.name), ['good', 'quiet']);
  assert.match(errors[0], /bad.*issueBadge/);
});

test('the page offers issueBadge as it does the other two hooks', () => {
  // One place each: the list extNodes() reads, the api an extension gets, and
  // the closed row of an item.
  assert.match(APP, /hooks: \{[^}]*issueBadge: \[\]/);
  assert.match(APP, /issueBadge: hook\('issueBadge'\)/);
  assert.match(APP, /extNodes\('issueBadge', \{ issue: i \}\)/);
});
