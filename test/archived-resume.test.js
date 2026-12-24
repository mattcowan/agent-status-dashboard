'use strict';

// One card for each session id (issue #74). A prompt in a session whose card
// was archived used to mint a second, empty card under the same id: the text
// stayed in the archive, `issue notes` read the empty card, and archiving that
// one replaced the old entry and lost its text for good.
//
//   upsertSession()     brings the archived card back to Working, with its text
//   mergeDoubledCards() repairs the pairs an older version left behind
//   POST /api/cards     the same through the route, with the skip rules intact
//
// Stores are built with { files: false } and their saves stubbed, except in
// the one test about the backup file, which uses a temp folder.

const test = require('node:test');
const assert = require('node:assert');
const { execFile } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { Store, LIMITS, folderSessionId } = require('../lib/store');
const issues = require('../lib/issues');
const settingsLib = require('../lib/settings');
const { createServer } = require('../server');

const FOLDER = 'C:\\Sites\\alpha';

function fixture() {
  const s = new Store({ files: false });
  s.saves = 0;
  s._scheduleSave = () => { s.saves++; };
  s.board = { version: 1, columns: s.board.columns, cards: {} };
  s.archive = { version: 1, cards: {} };
  s.projectMeta = { version: 1, projects: {} };
  return s;
}

function card(over) {
  return Object.assign({
    id: 's1', project: FOLDER, projectLabel: 'alpha', repoUrl: null, model: null, column: 'needs_input',
    headline: 'The upload limit', body: 'Found the cause.', userNote: 'ask Sam', userNoteAt: '2026-10-01T10:00:00.000Z',
    leftOff: { text: 'left off here', auto: true, at: '2026-10-01T10:00:00.000Z' },
    autoTitle: null, slug: null, gitBranch: null, transcriptPath: null, externalEdits: [], autoMoved: true,
    skippedBefore: null, skipCommands: null,
    createdAt: '2026-10-01T09:00:00.000Z', updatedAt: '2026-10-01T10:00:00.000Z', lastActiveAt: '2026-10-01T10:00:00.000Z',
    sessionEndedAt: '2026-10-01T11:00:00.000Z', endedBy: 'hook', archivedAt: null, turnAt: null,
    history: [{ at: '2026-10-01T09:00:00.000Z', kind: 'created', text: 'Session started in Working', auto: false }],
  }, over);
}

function onlyOnBoard(s, id) {
  assert.ok(s.getCard(id), 'the card is on the board');
  assert.ok(!Object.keys(s.archive.cards).includes(id), 'the card is not in the archive');
}

// ---------- upsertSession() ----------

test('prompt, archive, prompt again: the same card comes back with its text', () => {
  const s = fixture();
  s.upsertSession('s1', FOLDER, 'prompt');
  s.updateCard('s1', { headline: 'The upload limit', body: 'Found the cause.', userNote: 'ask Sam' });
  s.applyStopBackstop('s1', 'left off here', {});
  const createdAt = s.getCard('s1').createdAt;
  s.archiveCard('s1');
  assert.strictEqual(s.getCard('s1'), null);

  const back = s.upsertSession('s1', FOLDER, 'prompt');
  onlyOnBoard(s, 's1');
  assert.strictEqual(back.headline, 'The upload limit');
  assert.strictEqual(back.body, 'Found the cause.');
  assert.strictEqual(back.userNote, 'ask Sam');
  assert.strictEqual(back.leftOff.text, 'left off here');
  assert.strictEqual(back.createdAt, createdAt, 'the card keeps its age');
});

test('whatever column it was archived from, it comes back to Working and in a turn', () => {
  for (const from of ['working', 'needs_input', 'task_completed', 'done', undefined]) {
    const s = fixture();
    s.archive.cards.s1 = card({ column: 'done', archivedAt: '2026-10-02T00:00:00.000Z', archivedFrom: from });
    const back = s.upsertSession('s1', FOLDER, 'prompt');
    assert.strictEqual(back.column, 'working', String(from));
    assert.strictEqual(back.archivedAt, null);
    assert.strictEqual(back.archivedFrom, null);
    assert.strictEqual(back.sessionEndedAt, null, 'the session is running again');
    assert.strictEqual(back.endedBy, null);
    assert.strictEqual(back.autoMoved, false, 'the old auto-captured flag says nothing about this turn');
    assert.ok(back.turnAt, 'the prompt started a turn');
    const last = back.history[back.history.length - 1];
    assert.strictEqual(last.kind, 'status');
    assert.strictEqual(last.text, 'Archive → ' + s.columnLabel('working'));
    assert.ok(s._archiveDirty, 'the archive file is written too');
  }
});

test('an update from the session itself brings the card back as well, with no turn', () => {
  // status.js posts to the same route with no source. A second card must not
  // come from there either.
  const s = fixture();
  s.archive.cards.s1 = card({ column: 'done', archivedAt: '2026-10-02T00:00:00.000Z', archivedFrom: 'done' });
  const back = s.upsertSession('s1', FOLDER);
  onlyOnBoard(s, 's1');
  assert.strictEqual(back.column, 'working');
  assert.strictEqual(back.turnAt, null);
});

test('a session with no card anywhere still gets a new one', () => {
  const s = fixture();
  s.archive.cards.other = card({ id: 'other', archivedAt: '2026-10-02T00:00:00.000Z' });
  const c = s.upsertSession('s1', FOLDER, 'prompt');
  assert.strictEqual(c.headline, '');
  assert.ok(s.archive.cards.other, 'another archived card is left alone');
  assert.strictEqual(s._archiveDirty, false);
});

// ---------- mergeDoubledCards() ----------

test('a doubled pair becomes one card on the board, empty fields filled from the archive', () => {
  const s = fixture();
  s.board.cards.s1 = card({
    column: 'needs_input', headline: '', body: '', userNote: '', userNoteAt: null, leftOff: null, sessionEndedAt: null, endedBy: null,
    createdAt: '2026-12-01T09:00:00.000Z', history: [{ at: '2026-12-01T09:00:00.000Z', kind: 'created', text: 'Session started in Working', auto: false }],
  });
  s.archive.cards.s1 = card({ column: 'done', archivedAt: '2026-10-02T00:00:00.000Z', archivedFrom: 'done', gitBranch: 'main' });
  assert.strictEqual(s.mergeDoubledCards(), 1);
  onlyOnBoard(s, 's1');
  const c = s.getCard('s1');
  assert.strictEqual(c.column, 'needs_input', 'the board card keeps its place');
  assert.strictEqual(c.headline, 'The upload limit');
  assert.strictEqual(c.body, 'Found the cause.');
  assert.strictEqual(c.userNote, 'ask Sam');
  assert.strictEqual(c.userNoteAt, '2026-10-01T10:00:00.000Z');
  assert.strictEqual(c.leftOff.text, 'left off here');
  assert.strictEqual(c.gitBranch, 'main');
  assert.strictEqual(c.sessionEndedAt, null, 'the state of the session is the board card\'s');
  assert.strictEqual(c.createdAt, '2026-10-01T09:00:00.000Z', 'the session is as old as its first card');
  assert.deepStrictEqual(c.history.map((h) => h.at).slice(0, 2), ['2026-10-01T09:00:00.000Z', '2026-12-01T09:00:00.000Z']);
  assert.match(c.history[c.history.length - 1].text, /archived card/);
});

test('where both cards have text, none of it is lost', () => {
  const s = fixture();
  s.board.cards.s1 = card({ headline: 'New headline', body: 'New body.', userNote: 'new note', leftOff: { text: 'new end', auto: true, at: '2026-12-01T10:00:00.000Z' } });
  s.archive.cards.s1 = card({ column: 'done', archivedAt: '2026-10-02T00:00:00.000Z', archivedFrom: 'done' });
  s.mergeDoubledCards();
  const c = s.getCard('s1');
  assert.strictEqual(c.headline, 'New headline');
  assert.strictEqual(c.userNote, 'new note');
  assert.strictEqual(c.leftOff.text, 'new end');
  assert.match(c.body, /^From the archived card \(archived 2026-10-02\):\n/, 'the older text comes first');
  assert.ok(c.body.endsWith('\n\nAfter the session was resumed:\nNew body.'), 'then the board card\'s own: ' + c.body);
  for (const old of ['The upload limit', 'left off here', 'ask Sam', 'Found the cause.']) {
    assert.ok(c.body.includes(old), 'kept: ' + old);
  }
});

test('the first note on a long merged card drops archived lines, not the board card\'s own', () => {
  // A note trims the description from the top (_capBody). The archived text is
  // in the backup of archive.json; the board card's text is in no backup.
  const s = fixture();
  const lines = (word, n) => Array.from({ length: n }, (_, i) => '- ' + word + ' ' + i + '.');
  s.board.cards.s1 = card({ body: lines('current', 40).join('\n') });
  s.archive.cards.s1 = card({ body: lines('archived', 50).join('\n'), archivedAt: '2026-10-02T00:00:00.000Z' });
  s.mergeDoubledCards();
  s.updateCard('s1', { appendBullet: 'the new note' });
  const body = s.getCard('s1').body;
  for (const line of lines('current', 40)) assert.ok(body.includes(line), 'kept: ' + line);
  assert.ok(!body.includes('- archived 0.'), 'the oldest line is the one that went');
  assert.match(body, /the new note$/);
});

test('a pair with the same text gains no copy of it', () => {
  // A version from before takenFromArchive left such a pair when it stopped
  // between its two file writes, after a card came back. The pairs a stop
  // leaves now are in test/archive-write-order.test.js.
  const s = fixture();
  s.board.cards.s1 = card({ column: 'working' });
  s.archive.cards.s1 = card({ column: 'done', archivedAt: '2026-10-02T00:00:00.000Z', archivedFrom: 'done' });
  s.mergeDoubledCards();
  const c = s.getCard('s1');
  onlyOnBoard(s, 's1');
  assert.strictEqual(c.body, 'Found the cause.');
  assert.strictEqual(c.history.filter((h) => h.kind === 'created').length, 1, 'a history line both hold is kept once');
});

test('a merge that repeats adds nothing a second time', () => {
  const s = fixture();
  const old = () => card({ column: 'done', archivedAt: '2026-10-02T00:00:00.000Z', archivedFrom: 'done' });
  s.board.cards.s1 = card({ headline: 'New headline', body: 'New body.' });
  s.archive.cards.s1 = old();
  s.mergeDoubledCards();
  const body = s.getCard('s1').body;
  s.archive.cards.s1 = old();
  s.mergeDoubledCards();
  assert.strictEqual(s.getCard('s1').body, body);
});

test('values of the wrong type in a hand-edited file do not stop the merge', () => {
  const s = fixture();
  s.board.cards.s1 = card({ headline: null, body: 7, leftOff: 'text', history: null, externalEdits: null, userNote: undefined });
  s.archive.cards.s1 = card({ headline: { a: 1 }, body: null, leftOff: null, history: [null, 3], externalEdits: 'x', archivedAt: 5 });
  s.board.cards.s2 = card({ id: 's2' });
  s.archive.cards.s2 = null;
  assert.doesNotThrow(() => s.mergeDoubledCards());
  assert.strictEqual(typeof s.getCard('s1').body, 'string');
  assert.ok(Array.isArray(s.getCard('s1').history));
});

test('the history and the external edits stay inside their limits', () => {
  const s = fixture();
  const lines = (n, year) => Array.from({ length: n }, (_, i) => ({ at: year + '-01-01T00:00:00.' + String(i).padStart(3, '0') + 'Z', kind: 'update', text: 'line ' + year + ' ' + i, auto: false }));
  s.board.cards.s1 = card({ history: lines(LIMITS.history, '2026'), externalEdits: ['C:\\a.txt', 'C:\\b.txt'] });
  s.archive.cards.s1 = card({ history: lines(LIMITS.history, '2025'), externalEdits: ['C:\\b.txt', 'C:\\c.txt'], archivedAt: '2026-10-02T00:00:00.000Z' });
  s.mergeDoubledCards();
  const c = s.getCard('s1');
  assert.strictEqual(c.history.length, LIMITS.history);
  assert.match(c.history[c.history.length - 1].text, /archived card/, 'the newest lines are the ones kept');
  assert.deepStrictEqual(c.externalEdits.slice().sort(), ['C:\\a.txt', 'C:\\b.txt', 'C:\\c.txt']);
});

test('a copy left in the archive by a failed write does not undo a later edit', () => {
  // board.json was written and archive.json was not, so the old copy is still
  // there at the next start. The card holds its text already: filling empty
  // fields from it again would bring back a note the user has cleared.
  const ways = {
    merged(s) { s.board.cards.s1 = card({ headline: '', userNote: '' }); s.mergeDoubledCards(); },
    prompted(s) { s.upsertSession('s1', FOLDER, 'prompt'); },
    restored(s) { s.restoreCard('s1'); },
  };
  for (const [name, bring] of Object.entries(ways)) {
    const s = fixture();
    s.archive.cards.s1 = card({ column: 'done', archivedAt: '2026-10-02T00:00:00.000Z', archivedFrom: 'done' });
    const left = JSON.parse(JSON.stringify(s.archive.cards.s1));
    bring(s);
    assert.strictEqual(s.getCard('s1').userNote, 'ask Sam', name);
    s.updateCard('s1', { userNote: '' });
    s.updateCard('s1', { body: 'Rewritten.' });
    s.archive.cards.s1 = JSON.parse(JSON.stringify(left));
    s.mergeDoubledCards();
    onlyOnBoard(s, 's1');
    assert.strictEqual(s.getCard('s1').userNote, '', name + ': the note stays cleared');
    assert.strictEqual(s.getCard('s1').body, 'Rewritten.', name + ': the text stays as rewritten');

    // Archived again and doubled by an older version: a new pair, not a copy
    // that was left behind, so its text is merged.
    s.archive.cards.s1 = Object.assign(left, { archivedAt: '2026-11-05T00:00:00.000Z' });
    s.mergeDoubledCards();
    assert.strictEqual(s.getCard('s1').userNote, 'ask Sam', name + ': a later archive entry is merged');
  }
});

test('two folders that shared an id keep a card each', () => {
  // With no session id, the command made the id from the first eight bytes of
  // the folder path, so these two are cards of different projects.
  const id = 'cwd-433a5c5573657273';
  const other = 'C:\\Users\\sam\\beta';
  const s = fixture();
  s.board.cards[id] = card({ id: id, headline: 'Beta work', body: 'Beta text.', userNote: '', project: other, projectLabel: 'beta' });
  s.archive.cards[id] = card({ id: id, project: 'C:\\Users\\sam\\alpha', column: 'done', archivedAt: '2026-10-02T00:00:00.000Z', archivedFrom: 'done' });
  const [onBoard, archived] = [s.board.cards[id], s.archive.cards[id]].map((c) => JSON.parse(JSON.stringify(c)));
  assert.strictEqual(s.mergeDoubledCards(), 1);

  assert.deepStrictEqual(s.getCard(id), onBoard, 'the card on the board is as it was');
  assert.deepStrictEqual(s.listCards().length, 1);
  const left = s.listArchive();
  assert.strictEqual(left.length, 1, 'the other one is still archived');
  assert.notStrictEqual(left[0].id, id);
  assert.strictEqual(s.archive.cards[left[0].id], left[0], 'under its new id');
  assert.deepStrictEqual(Object.assign({}, left[0], { id: id }), archived, 'and only the id changed');
  // The id the command now makes for that folder, so the card comes back to it.
  assert.strictEqual(left[0].id, folderSessionId('c:/users/sam/alpha/'));
  assert.strictEqual(s.mergeDoubledCards(), 0, 'nothing is left to repair');

  // That id is in use already: a card is never written over.
  const taken = left[0].id;
  s.archive.cards[id] = Object.assign({}, archived, { body: 'An older one.' });
  s.mergeDoubledCards();
  assert.strictEqual(s.archive.cards[taken].body, 'Found the cause.');
  assert.deepStrictEqual(s.listArchive().map((c) => c.body).sort(), ['An older one.', 'Found the cause.']);

  // One folder, written in two ways, is one card.
  s.archive.cards[id] = card({ id: id, project: 'c:/Users/sam/BETA', body: 'Older beta text.', archivedAt: '2026-10-02T00:00:00.000Z' });
  s.mergeDoubledCards();
  onlyOnBoard(s, id);
  assert.match(s.getCard(id).body, /Older beta text\./);

  // A real session can change its folder, and stays one session.
  s.board.cards.s1 = card({ project: other, body: 'New body.' });
  s.archive.cards.s1 = card({ archivedAt: '2026-10-02T00:00:00.000Z' });
  s.mergeDoubledCards();
  onlyOnBoard(s, 's1');
  assert.match(s.getCard('s1').body, /Found the cause\./);
});

test('the merge keeps the spaces and empty lines at the ends of a description', () => {
  // An indented first line is a code block in Markdown.
  const own = '    npm test\nNew body.\n\n';
  const s = fixture();
  s.board.cards.s1 = card({ headline: 'New headline', body: own });
  s.archive.cards.s1 = card({ body: '    npm start\nOld body.', archivedAt: '2026-10-02T00:00:00.000Z' });
  s.mergeDoubledCards();
  const both = s.getCard('s1').body;
  assert.ok(both.endsWith('\n\nAfter the session was resumed:\n' + own), both);
  assert.ok(both.includes('\n    npm start\nOld body.'), both);

  // Nothing to add: the description is the same string as before.
  s.board.cards.s2 = card({ id: 's2', body: own });
  s.archive.cards.s2 = card({ id: 's2', body: '', archivedAt: '2026-10-02T00:00:00.000Z' });
  // Only the archived card has one.
  s.board.cards.s3 = card({ id: 's3', body: '' });
  s.archive.cards.s3 = card({ id: 's3', body: own, archivedAt: '2026-10-02T00:00:00.000Z' });
  s.mergeDoubledCards();
  assert.strictEqual(s.getCard('s2').body, own);
  assert.strictEqual(s.getCard('s3').body, own);
});

test('with no pair, nothing is written and no backup is made', () => {
  const s = fixture();
  s.board.cards.s1 = card({});
  s.archive.cards.s2 = card({ id: 's2' });
  let backups = 0;
  s._backupArchive = () => { backups++; return true; };
  assert.strictEqual(s.mergeDoubledCards(), 0);
  assert.strictEqual(s.saves, 0);
  assert.strictEqual(backups, 0);
});

test('the archive file is copied first, and a failed copy leaves the pair alone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asd-merge-'));
  try {
    const file = path.join(dir, 'archive.json');
    fs.writeFileSync(file, '{"version":1,"cards":{"s1":{"id":"s1"}}}');
    const s = fixture();
    assert.strictEqual(s._backupArchive(file), true);
    const copies = fs.readdirSync(dir).filter((f) => f.startsWith('archive.json.bak-doubled-'));
    assert.strictEqual(copies.length, 1);
    assert.strictEqual(fs.readFileSync(path.join(dir, copies[0]), 'utf8'), fs.readFileSync(file, 'utf8'));
    // A file that has gone since the store read it is a copy that failed. Only
    // a store that touches no file has nothing to copy.
    assert.strictEqual(s._backupArchive(path.join(dir, 'gone.json')), false);
    assert.strictEqual(s._backupArchive(), true);

    s.board.cards.s1 = card({ headline: 'New headline' });
    s.archive.cards.s1 = card({ archivedAt: '2026-10-02T00:00:00.000Z' });
    s._backupArchive = () => false;
    const realError = console.error;
    console.error = () => {};
    try { assert.strictEqual(s.mergeDoubledCards(), 0); } finally { console.error = realError; }
    assert.ok(s.archive.cards.s1, 'nothing is merged without a backup');
    assert.strictEqual(s.board.cards.s1.body, 'Found the cause.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- the route ----------

function post(port, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port: port, method: body === undefined ? 'GET' : 'POST', path: urlPath, agent: false,
      headers: { host: '127.0.0.1:' + port, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('a command with no session id never touches the card of another folder', async () => {
  // The real command, against a server with stand-in stores. With no session
  // id the command uses one made from its folder. That id was the first eight
  // bytes of the path, so all folders under C:\Users had the same one: the
  // command brought back the archived card of another project and wrote its
  // own text over it.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asd-cwd-'));
  const folder = (name) => { const p = path.join(root, name); fs.mkdirSync(p); return fs.realpathSync(p); };
  const [one, two, three] = ['one', 'two', 'three'].map(folder);
  const store = fixture();
  const app = createServer({
    store: store, issueStore: new issues.IssueStore(path.join(root, 'issues.json')), settings: settingsLib.createSettingsStore(null),
    usage: { maybeRefresh() {}, getSnapshot() { return {}; }, async fetchUsage() { return {}; }, MIN_INTERVAL_MS: 300000 },
    repo: { webUrl: () => null, webUrlAsync: async () => null },
    skipPrompts: { hasPendingSkip: () => false }, background: false, extensions: false,
  });
  try {
    const port = await new Promise((resolve) => app.listen(0, '127.0.0.1', () => resolve(app.server.address().port)));
    const env = Object.assign({}, process.env, { PORT: String(port) });
    delete env.CLAUDE_CODE_SESSION_ID;
    delete env.CLAUDE_SESSION_ID;
    const set = (cwd, text) => new Promise((resolve, reject) => {
      execFile(process.execPath, [path.join(__dirname, '..', 'bin', 'status.js'), 'set', '--headline', text, '--body', text],
        { cwd: cwd, env: env, timeout: 20000 }, (err) => (err ? reject(err) : resolve()));
    });
    const inFolder = (cards, cwd) => Object.values(cards).filter((c) => c.project.toLowerCase() === cwd.toLowerCase());

    await set(one, 'work in one');
    const [first] = inFolder(store.board.cards, one);
    store.archiveCard(first.id);
    await set(two, 'work in two');
    assert.strictEqual(inFolder(store.archive.cards, one).length, 1, 'the card of the first folder is still archived');
    assert.strictEqual(inFolder(store.archive.cards, one)[0].body, 'work in one');
    assert.deepStrictEqual(inFolder(store.board.cards, two).map((c) => c.body), ['work in two']);

    // The same with the other card on the board.
    await set(three, 'work in three');
    assert.deepStrictEqual(inFolder(store.board.cards, two).map((c) => c.body), ['work in two']);
    assert.deepStrictEqual(inFolder(store.board.cards, three).map((c) => c.body), ['work in three']);

    // One folder keeps one id, so its own card does come back.
    await set(one, 'more work in one');
    onlyOnBoard(store, first.id);
    assert.strictEqual(store.getCard(first.id).body, 'more work in one');
  } finally {
    await new Promise((resolve) => app.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('through the server: prompt, notes and the skip rules for an archived session', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asd-resume-'));
  const store = fixture();
  store.archive.cards.s1 = card({ column: 'done', archivedAt: '2026-10-02T00:00:00.000Z', archivedFrom: 'done' });
  const issueStore = new issues.IssueStore(path.join(dir, 'issues.json'));
  issueStore._scheduleSave = () => {};
  issueStore.create({ id: 'an-item', kind: 'bug', title: 'An item' }, { session: 's1' });
  let pendingSkip = true;
  const app = createServer({
    store: store, issueStore: issueStore, settings: settingsLib.createSettingsStore(null),
    usage: { maybeRefresh() {}, getSnapshot() { return {}; }, async fetchUsage() { return {}; }, MIN_INTERVAL_MS: 300000 },
    repo: { webUrl: () => null, webUrlAsync: async () => null },
    skipPrompts: { hasPendingSkip: () => pendingSkip }, background: false, extensions: false,
  });
  try {
    const port = await new Promise((resolve) => app.listen(0, '127.0.0.1', () => resolve(app.server.address().port)));

    // A skip-listed prompt reports itself here and never posts to /api/cards:
    // it must not bring the card back.
    const tag = await post(port, '/api/hook/skipped-command', { session: 's1', command: 'git-review' });
    assert.strictEqual(tag.json.reason, 'no-card');
    // A status.js call while the last prompt was a skip-listed one: as for a
    // session with no card, nothing is put on the board.
    const quiet = await post(port, '/api/cards', { session: 's1', project: FOLDER });
    assert.strictEqual(quiet.json.suppressed, true);
    assert.ok(store.archive.cards.s1, 'still archived');
    assert.strictEqual(store.getCard('s1'), null);

    pendingSkip = false;
    const r = await post(port, '/api/cards', {
      session: 's1', project: FOLDER, source: 'prompt', skippedBefore: { count: 1, commands: ['git-review'], firstAt: '2026-10-03T00:00:00.000Z' },
    });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.card.headline, 'The upload limit');
    onlyOnBoard(store, 's1');
    // "Ran commands before its first real prompt" is about a card's birth, and
    // this card is not new.
    assert.strictEqual(store.getCard('s1').skippedBefore, null);

    const notes = await post(port, '/api/issues/an-item/notes');
    assert.match(notes.json.sessions[0].text, /Found the cause\./);
    assert.match(notes.json.sessions[0].text, /left off here/);
  } finally {
    await new Promise((resolve) => app.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
