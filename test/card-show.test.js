'use strict';

// Tests for `status.js card show <id>` (issue #86): the arguments, the printed
// text, the JSON, the errors, and that the command changes nothing.
//
// As in test/search.test.js, runCard() is called in this process, against a
// server on port 0 with stand-ins, and bin/status.js is never spawned: a child
// would call ensureServer(), and a health check that timed out on a busy
// machine would then start a real server on the user's data/. So what these
// tests see of a failure is { error }. fail() in cardCommand() is what turns
// it into a line on stderr and exit code 1, as for every other subcommand.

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
const cli = require('../bin/status');

const ALPHA = 'C:\\demo\\alpha';

function day(n) { return '2026-08-' + String(n).padStart(2, '0') + 'T10:20:00.000Z'; }

// What the text must show for a stored time: the machine's own zone, worked
// out here from the Date getters so the suite passes in any zone.
function shown(iso) {
  const d = new Date(iso);
  const two = (n) => String(n).padStart(2, '0');
  return [d.getFullYear(), two(d.getMonth() + 1), two(d.getDate())].join('-') + ' ' + two(d.getHours()) + ':' + two(d.getMinutes());
}

function card(over) {
  return Object.assign({
    id: 'c1', project: ALPHA, projectLabel: 'alpha', repoUrl: null, gitBranch: null, column: 'working',
    headline: '', body: '', userNote: '', userNoteAt: null, leftOff: null, autoTitle: null, externalEdits: [],
    createdAt: day(1), updatedAt: day(1), lastActiveAt: day(1), sessionEndedAt: null, archivedAt: null, history: [],
  }, over);
}

let app = null;
let port = 0;
let saves = 0;
let tempDir = '';
const savedEnv = {};

test.before(async () => {
  for (const key of ['PORT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID']) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  const store = new Store({ files: false });
  store._scheduleSave = () => { saves++; };
  const put = (map, c) => { map[c.id] = c; };
  put(store.board.cards, card({
    id: 'sess-full', headline: 'Fix the upload limit', gitBranch: 'fix/upload', column: 'task_completed',
    body: 'First line\n\n- a point\n  - a point below it', userNote: 'Ask for the server log', userNoteAt: day(4),
    leftOff: { text: 'The limit is in php.ini', auto: true, at: day(5) }, lastActiveAt: day(6),
    history: [{ at: day(1), kind: 'created', text: 'Session started in Working', auto: false }],
  }));
  put(store.board.cards, card({ id: 'sess-bare', autoTitle: 'A title from the transcript' }));
  put(store.board.cards, card({ id: 'sess-ended', headline: 'Ended work', sessionEndedAt: day(7), column: 'my-column' }));
  put(store.archive.cards, card({
    id: 'sess-old', headline: 'Old work', body: 'The upload limit, last month', column: 'done',
    archivedAt: day(9), sessionEndedAt: day(8), lastActiveAt: day(2),
  }));
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asd-card-show-'));
  const items = new issuesLib.IssueStore(path.join(tempDir, 'issues.json'));
  items._scheduleSave = () => { saves++; };
  assert.ifError(items.create({ id: 'only-an-item', kind: 'bug', title: 'Upload limit is wrong', localRepo: ALPHA }, { by: 'cli' }).error);
  saves = 0;
  app = createServer({
    store: store,
    issueStore: items,
    settings: settingsLib.createSettingsStore(null),
    usage: { maybeRefresh() { throw new Error('card show must not start a usage read'); }, getSnapshot() { return {}; }, async fetchUsage() { return {}; }, MIN_INTERVAL_MS: 300000 },
    repo: { webUrl() { throw new Error('no git'); }, webUrlAsync() { throw new Error('card show must not run git'); } },
    skipPrompts: { hasPendingSkip: () => false },
    background: false,
    extensions: false,
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  port = app.server.address().port;
});

test.after(async () => {
  if (app) await new Promise((resolve) => app.close(resolve));
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

// The command as cardCommand() runs it, without ensureServer(). runCard()
// talks to the port PORT names, as every subcommand does.
async function command(argv, otherPort) {
  process.env.PORT = String(otherPort || port);
  try {
    const args = cli.cardArgs(argv);
    return args.error ? args : await cli.runCard(args);
  } finally { delete process.env.PORT; }
}
async function show(id) {
  const r = await command(['show', id]);
  assert.ifError(r.error);
  return r.text;
}

// A server that is not the dashboard's, for the answers this one never gives.
async function withServer(handler, run) {
  const other = http.createServer(handler);
  await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
  try { return await run(other.address().port); } finally {
    await new Promise((resolve) => { if (other.closeAllConnections) other.closeAllConnections(); other.close(resolve); });
  }
}

// ---------- the arguments ----------

test('the id is read with --json before it, after it, or not there', () => {
  assert.deepStrictEqual(cli.cardArgs(['show', 'abc']), { id: 'abc', json: false });
  assert.deepStrictEqual(cli.cardArgs(['show', 'abc', '--json']), { id: 'abc', json: true });
  assert.deepStrictEqual(cli.cardArgs(['show', '--json', 'abc']), { id: 'abc', json: true });
  assert.deepStrictEqual(cli.cardArgs(['--json', 'show', 'abc']), { id: 'abc', json: true });
});

test('no subcommand, a wrong one, no id, two ids and an unknown flag are errors that show the usage', () => {
  for (const argv of [[], ['--json'], ['list'], ['abc'], ['show'], ['show', ''], ['show', '  '], ['show', '--json'],
    ['show', 'abc', 'def'], ['constructor', 'abc']]) {
    assert.match(cli.cardArgs(argv).error || '', /usage: status\.js card show <id>/, JSON.stringify(argv));
  }
  for (const flag of ['--jsn', '--constructor', '--session', '--']) {
    assert.match(cli.cardArgs(['show', 'abc', flag]).error || '', /unknown option --/, flag);
  }
});

// ---------- the text ----------

test('the text holds the headline, project, column label, dates, body, note and "left off"', async () => {
  assert.strictEqual(await show('sess-full'), [
    'Fix the upload limit',
    'Session: sess-full',
    'Project: alpha',
    'Folder: ' + ALPHA + ' (branch fix/upload)',
    'Column: ' + app.store.columnLabel('task_completed'),
    'Started: ' + shown(day(1)),
    'Last active: ' + shown(day(6)),
    '',
    'Card text:',
    'First line',
    '',
    '- a point',
    '  - a point below it',
    '',
    'The user\'s note (' + shown(day(4)) + '):',
    'Ask for the server log',
    '',
    'Where it left off (' + shown(day(5)) + '):',
    'The limit is in php.ini',
    '',
  ].join('\n'));
  assert.notStrictEqual(app.store.columnLabel('task_completed'), 'task_completed', 'the label, not the key');
});

test('an archived card is printed, and the text says that it is archived and ended', async () => {
  const text = await show('sess-old');
  assert.match(text, /^Old work\nSession: sess-old, archived, ended\n/);
  assert.ok(text.includes('\nSession ended: ' + shown(day(8)) + '\nArchived: ' + shown(day(9)) + '\n'), text);
  assert.match(text, /\nCard text:\nThe upload limit, last month\n$/);
});

test('an ended card on the board says ended and not archived, and an unknown column shows its key', async () => {
  const text = await show('sess-ended');
  assert.match(text, /\nSession: sess-ended, ended\n/);
  assert.match(text, /\nColumn: my-column\n/);
  assert.doesNotMatch(text, /archived/i);
});

test('empty fields are left out, and the automatic title stands in for a headline', async () => {
  assert.strictEqual(await show('sess-bare'), ['A title from the transcript', 'Session: sess-bare', 'Project: alpha',
    'Folder: ' + ALPHA, 'Column: Working', 'Started: ' + shown(day(1)), 'Last active: ' + shown(day(1)), ''].join('\n'));
});

test('the project has the name the user gave it on the Projects view', async () => {
  const meta = app.store.projectMeta.projects;
  try {
    // The key is the normalized folder, as setProjectMeta() stores it.
    meta['c:\\demo\\alpha'] = { label: 'The alpha site' };
    assert.match(await show('sess-old'), /\nProject: The alpha site\n/);
    assert.strictEqual(JSON.parse((await command(['show', 'sess-old', '--json'])).text).projectLabel, 'The alpha site');
  } finally { delete meta['c:\\demo\\alpha']; }
});

test('line breaks in the stored text stay, and no other control character reaches the terminal', async () => {
  const cards = app.store.board.cards;
  cards.messy = card({
    id: 'messy', headline: 'one\r\ntwo\u001b]0;title\u0007', gitBranch: 'a\u001b[2Jb', project: ALPHA + '\u009b1m',
    body: '\r\n  indented\r\nsecond\rthird\u2028fourth\n\n\tred \u001b[31mtext\u0000\u0008\u007f\u009b2J 🚀\n\n',
    userNote: 'note\u001b[1A\nline', leftOff: { text: 'end\u001b[2K\nline', at: day(2) },
  });
  try {
    const text = await show('messy');
    assert.doesNotMatch(text, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/);
    assert.match(text, /^one two \]0;title\n/);
    assert.ok(text.includes('\nCard text:\n  indented\nsecond\nthird\nfourth\n\n red  [31mtext    2J 🚀\n\nThe user\'s note:\nnote [1A\nline\n'), JSON.stringify(text));

    // JSON.stringify() escapes the C0 characters only. The rest is escaped as
    // well, and a reader gets the stored value back.
    const json = (await command(['show', 'messy', '--json'])).text;
    assert.doesNotMatch(json, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/);
    assert.strictEqual(JSON.parse(json).body, cards.messy.body);
  } finally { delete cards.messy; }
});

test('a stored value of the wrong type is left out and does not throw', async () => {
  const odd = { toString: null };
  const cards = app.store.board.cards;
  cards.odd = card({
    id: 'odd', headline: odd, autoTitle: 7, project: odd, projectLabel: odd, gitBranch: true, column: odd,
    body: [odd], userNote: 5, userNoteAt: odd, leftOff: 'text', createdAt: 'not a date', lastActiveAt: odd, sessionEndedAt: 'x',
  });
  cards.odder = card({ id: 'odder', headline: 'Odder', leftOff: { text: odd, at: odd } });
  // The project summary would throw on such a folder, and answer 500. The card
  // is still printed.
  try {
    assert.strictEqual(await show('odd'), '(no title)\nSession: odd, ended\n');
    assert.match(await show('odder'), /^Odder\nSession: odder\nProject: alpha\n/);
    assert.doesNotMatch(await show('odder'), /left off/);
    assert.strictEqual(JSON.parse((await command(['show', 'odd', '--json'])).text).id, 'odd');
  } finally { delete cards.odd; delete cards.odder; }
});

test('a character that arrives in two parts is not broken', async () => {
  // A long card arrives in several chunks, and a chunk can end in the middle
  // of a character. The server below cuts one there on purpose.
  const answer = Buffer.from(JSON.stringify({ card: card({ id: 'split', headline: 'Split', body: 'before 🚀 after' }) }));
  const at = answer.indexOf(Buffer.from('🚀')) + 2;
  await withServer((req, res) => {
    if (!req.url.startsWith('/api/resolve')) { res.writeHead(500); res.end('{}'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write(answer.subarray(0, at));
    setTimeout(() => res.end(answer.subarray(at)), 50);
  }, async (other) => {
    const r = await command(['show', 'split'], other);
    assert.ifError(r.error);
    assert.match(r.text, /\nCard text:\nbefore 🚀 after\n$/);
    // The two other reads failed. The key and the stored name stand in.
    assert.match(r.text, /\nProject: alpha\n/);
    assert.match(r.text, /\nColumn: working\n/);
  });
});

// ---------- --json ----------

test('--json prints the whole card, with its column label and whether it is archived', async () => {
  const full = JSON.parse((await command(['show', 'sess-full', '--json'])).text);
  assert.deepStrictEqual(full, Object.assign({}, app.store.board.cards['sess-full'],
    { archived: false, columnLabel: app.store.columnLabel('task_completed') }));
  const old = JSON.parse((await command(['show', '--json', 'sess-old'])).text);
  assert.deepStrictEqual([old.id, old.archived, old.columnLabel, old.body], ['sess-old', true, 'Done', 'The upload limit, last month']);
});

// ---------- an id from search, and an id that is not a card ----------

test('every card id that search prints is an id that card show prints', async () => {
  process.env.PORT = String(port);
  let out;
  try { out = await cli.runSearch(cli.searchArgs(['upload', 'limit', '--kind', 'card', '--all']), { cwd: ALPHA, session: null }); } finally { delete process.env.PORT; }
  const ids = out.text.trim().split('\n').map((l) => l.split('\t')[1]);
  assert.deepStrictEqual(ids.slice().sort(), ['sess-full', 'sess-old']);
  for (const id of ids) assert.ok((await show(id)).includes('\nSession: ' + id), id);
});

test('an id with no card is an error that names the id', async () => {
  for (const id of ['no-such-session', '__proto__', 'constructor', 'toString', 'a/b', '../board', 'a b', 'sess-full&project=x', '%', '%00',
    ALPHA, 'only-an-item', '-j', 'SESS-FULL', 'x'.repeat(2000)]) {
    for (const argv of [['show', id], ['show', id, '--json']]) {
      const r = await command(argv);
      assert.strictEqual(r.text, undefined, id);
      assert.ok(r.error.startsWith('no card with id "' + id + '"'), id + ': ' + r.error);
      assert.doesNotMatch(r.error, /\n|\bat /, 'one line, no stack trace');
    }
  }
  // An item's id is in the search results too, so the message says how to read one.
  assert.match((await command(['show', 'only-an-item'])).error, /issue show/);
});

test('a server that does not answer, refuses, or is too old to look up an id is named as the cause', async () => {
  const dead = await withServer(() => {}, async (other) => other);
  assert.match((await command(['show', 'sess-full'], dead)).error, /did not answer/);
  await withServer((req, res) => { res.writeHead(403, { 'content-type': 'application/json' }); res.end('{"error":"forbidden host"}'); },
    async (other) => { assert.strictEqual((await command(['show', 'sess-full'], other)).error, 'forbidden host'); });
  await withServer((req, res) => { res.writeHead(200); res.end('<html>'); },
    async (other) => { assert.match((await command(['show', 'sess-full'], other)).error, /HTTP 200/); });
  // Before issue #69 the route did not know ?session= and answered "no card"
  // for every id, and there was no search route.
  await withServer((req, res) => {
    const known = req.url.startsWith('/api/resolve');
    res.writeHead(known ? 200 : 404, { 'content-type': 'application/json' });
    res.end(known ? '{"card":null}' : '{"error":"no such endpoint"}');
  }, async (other) => { assert.match((await command(['show', 'sess-full'], other)).error, /older than this CLI/); });
});

// ---------- it changes nothing ----------

// Runs after every command above, on purpose.
test('no card show created a card, moved one, touched a date or scheduled a save', async () => {
  const state = () => JSON.stringify([app.store.board, app.store.archive, app.store.projectMeta, app.issueStore.items]);
  const before = state();
  // Run it as a session, and as one that has no card: the caller's own card
  // must not be made or touched either.
  for (const caller of ['a-session-with-no-card', 'sess-ended', 'sess-old']) {
    process.env.CLAUDE_CODE_SESSION_ID = caller;
    try {
      for (const id of ['sess-full', 'sess-ended', 'sess-old', 'no-such-session', '__proto__']) {
        await command(['show', id]);
        await command(['show', id, '--json']);
      }
    } finally { delete process.env.CLAUDE_CODE_SESSION_ID; }
  }
  assert.strictEqual(state(), before);
  assert.strictEqual(saves, 0, 'no save since the server started');
  assert.strictEqual(app.store.hasPendingSave(), false);
  assert.deepStrictEqual(Object.keys(app.store.board.cards).sort(), ['sess-bare', 'sess-ended', 'sess-full']);
  assert.deepStrictEqual(Object.keys(app.store.archive.cards), ['sess-old']);
  assert.ok(app.store.board.cards['sess-ended'].sessionEndedAt, 'still ended');
});
