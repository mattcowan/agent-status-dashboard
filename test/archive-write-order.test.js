'use strict';

// A card that moves between the board and the archive is in at least one of
// the two files at each moment (issue #80). The save wrote board.json and then
// archive.json, so a process that stopped between the two had already taken a
// card that was just archived out of the one file and not yet put it in the
// other. The next start did not have it.
//
// These tests need real files, and a Store has no option for its folder: it
// uses the data/ folder beside lib/. So the suite copies lib/ to a temp folder
// and loads the store from there. That runs the plain constructor the server
// runs, and it cannot reach the user's data/.
//
// A stop is a save whose next write throws: what is on the disk is then what
// a stop at that place leaves, down to the .tmp file. The last test ends a
// real process there.

const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const LIB = path.join(__dirname, '..', 'lib');
const FOLDER = 'C:\\work\\alpha';
const FILES = ['board.json', 'archive.json', 'projects.json'];

let dir = null;
let data = null;
let Store = null;

test.before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asd-order-'));
  data = path.join(dir, 'data');
  fs.mkdirSync(path.join(dir, 'lib'));
  for (const name of fs.readdirSync(LIB)) fs.copyFileSync(path.join(LIB, name), path.join(dir, 'lib', name));
  const lib = require(path.join(dir, 'lib', 'store'));
  Store = lib.Store;
  assert.strictEqual(path.resolve(lib.DATA_DIR), path.resolve(data), 'the copy has a data/ of its own');
});

test.after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

// ---------- helpers ----------

const onDisk = (name) => JSON.parse(fs.readFileSync(path.join(data, name), 'utf8')).cards;
const has = (cards, id) => Object.keys(cards).includes(id);
const backups = () => fs.readdirSync(data).filter((f) => f.includes('.bak-') || f.includes('.corrupt-'));

// Rename, and try again while another program (a virus scanner) has the file
// open. atomicWrite() would then write the file in place, which is right for
// the server and would make the count of the renames here depend on the
// machine.
const realRename = fs.renameSync;
function rename(from, to) {
  for (const end = Date.now() + 3000; ;) {
    try { return realRename.call(fs, from, to); } catch (err) {
      if ((err.code !== 'EPERM' && err.code !== 'EACCES') || Date.now() > end) throw err;
    }
  }
}

// Save now, with at most `limit` writes: the next one throws, or each write
// that `refuse` names. Returns the names of the files that were written, in
// order.
function save(store, limit, refuse) {
  const max = limit === undefined ? Infinity : limit;
  const written = [];
  let failed = null;
  fs.renameSync = function (from, to) {
    const name = path.basename(to);
    if (path.dirname(to) !== data || !FILES.includes(name)) return rename(from, to);
    if (written.length >= max || (refuse && refuse(name))) throw new Error('stopped before ' + name);
    rename(from, to);
    written.push(name);
    return undefined;
  };
  try { store.flushSync(); } catch (err) {
    if (!/^stopped before/.test(err.message)) throw err;
    failed = err;
  } finally {
    fs.renameSync = realRename;
  }
  // A failed flush schedules another save, and a process that stopped does not.
  if (failed) { clearTimeout(store._saveTimer); store._saveTimer = null; }
  written.failed = !!failed;
  return written;
}

// Start with: `a` and `b` on the board, `x` and `y` in the archive, all saved.
// The store makes these files once, and each later call puts them back. They
// are replaced and not deleted first: on Windows, a deleted file that a virus
// scanner still has open keeps its name, and a write to that name fails.
let seed = null;
function seeded() {
  if (seed) {
    for (const name of backups().concat('projects.json')) fs.rmSync(path.join(data, name), { force: true });
    for (const [name, text] of Object.entries(seed)) {
      fs.writeFileSync(path.join(data, name + '.seed'), text);
      rename(path.join(data, name + '.seed'), path.join(data, name));
    }
    return new Store();
  }
  const s = new Store();
  for (const id of ['a', 'b', 'x', 'y']) {
    s.upsertSession(id, FOLDER, 'prompt');
    s.updateCard(id, { headline: 'Headline ' + id, body: 'Text of ' + id + '.', userNote: 'note ' + id, column: 'task_completed' });
    s.updateCard(id, { leftOff: 'left off ' + id });
  }
  s.archiveCard('x');
  s.archiveCard('y');
  save(s);
  assert.deepStrictEqual(Object.keys(onDisk('board.json')).sort(), ['a', 'b']);
  assert.deepStrictEqual(Object.keys(onDisk('archive.json')).sort(), ['x', 'y']);
  seed = {};
  for (const name of ['board.json', 'archive.json']) seed[name] = fs.readFileSync(path.join(data, name), 'utf8');
  return s;
}

// The start of a server on what is on the disk: the constructor, then the
// repair that server.js runs once it listens.
function start() {
  const s = new Store();
  s.mergeDoubledCards();
  save(s);
  return s;
}

function where(s, id) {
  const places = [];
  if (has(s.board.cards, id)) places.push('board');
  if (has(s.archive.cards, id)) places.push('archive');
  return places.join('+') || 'nowhere';
}

// The card has the text it had, once, and nothing that a merge adds.
function sameText(card, id) {
  assert.strictEqual(card.headline, 'Headline ' + id);
  assert.strictEqual(card.body, 'Text of ' + id + '.', 'the description is not doubled');
  assert.strictEqual(card.userNote, 'note ' + id);
  assert.strictEqual(card.leftOff.text, 'left off ' + id);
  assert.strictEqual(card.history.filter((h) => h.kind === 'created').length, 1);
  assert.ok(!card.history.some((h) => /Merged with/.test(h.text)), 'no line about a merge');
}

// Do `change` on a seeded store, and stop its save after 0 writes, 1 write and
// so on, up to the whole save. `expected[id]` says where a new start has the
// card for each of these: one place for all of them, or a list. Returns the
// files the whole save wrote.
function stopEverywhere(change, expected, check) {
  for (let n = 0; ; n++) {
    const s = seeded();
    change(s);
    const written = save(s, n);
    const at = 'stopped after ' + n + ' write(s) (' + written.join(', ') + ')';
    // Before anything is repaired: each card is in a file.
    const again = new Store();
    const placeOf = (id) => (Array.isArray(expected[id]) ? expected[id][n] : expected[id]);
    for (const id of ['a', 'b', 'x', 'y']) {
      if (placeOf(id) !== 'nowhere') assert.ok(again.getCardAnywhere(id), at + ': card ' + id + ' is in a file');
    }
    again.mergeDoubledCards();
    save(again);
    for (const id of ['a', 'b', 'x', 'y']) {
      const place = placeOf(id);
      assert.strictEqual(where(again, id), place, at + ': card ' + id);
      if (place !== 'nowhere') sameText(again.getCardAnywhere(id), id);
      if (place === 'board') assert.strictEqual(again.getCard(id).archivedAt, null, at + ': a board card is not marked archived');
      if (place === 'archive') assert.ok(again.archive.cards[id].archivedAt, at + ': an archived card has its date');
    }
    assert.deepStrictEqual(backups(), [], at + ': no copy of a file is made');
    // What the repair did is on the disk, and a second start has nothing to do.
    const twice = new Store();
    assert.deepStrictEqual(twice.board.cards, again.board.cards, at);
    assert.deepStrictEqual(twice.archive.cards, again.archive.cards, at);
    assert.strictEqual(twice.mergeDoubledCards(), 0, at);
    if (check) check(again, n, at);
    if (!written.failed) return written;
  }
}

// ---------- a stop between two writes ----------

test('a card that goes to the archive is never in neither file', () => {
  const written = stopEverywhere((s) => s.archiveCard('a'), {
    // Nothing written: the change was not saved. From the first write on, the
    // card is where the user put it.
    a: ['board', 'archive', 'archive', 'archive'], b: 'board', x: 'archive', y: 'archive',
  });
  assert.deepStrictEqual(written.slice(), ['board.json', 'archive.json', 'board.json']);
});

test('a card that comes back from the archive is never in neither file', () => {
  for (const back of [(s) => s.restoreCard('x'), (s) => s.upsertSession('x', FOLDER, 'prompt')]) {
    const written = stopEverywhere(back, { a: 'board', b: 'board', x: ['archive', 'board', 'board'], y: 'archive' });
    assert.deepStrictEqual(written.slice(), ['board.json', 'archive.json'], 'the same two writes as before');
  }
});

test('one save with a card for the archive and another one back from it', () => {
  const changes = [
    (s) => { s.archiveCard('a'); s.restoreCard('x'); },
    (s) => { s.upsertSession('x', FOLDER, 'prompt'); s.bulk(['a'], 'archive'); },
  ];
  for (const change of changes) {
    const written = stopEverywhere(change, {
      a: ['board', 'archive', 'archive', 'archive'], b: 'board', x: ['archive', 'board', 'board', 'board'], y: 'archive',
    });
    assert.deepStrictEqual(written.slice(), ['board.json', 'archive.json', 'board.json'], 'the archive is written once');
  }
});

test('a card archived because its column goes, and the changes around it, survive a stop', () => {
  stopEverywhere((s) => {
    const col = s.addColumn('Merging');
    s.moveCard('a', col.key, false);
    s.updateCard('b', { headline: 'Headline b', column: 'needs_input' });
    s.removeColumn(col.key, { archive: true });
  }, { a: ['board', 'archive', 'archive', 'archive'], b: 'board', x: 'archive', y: 'archive' }, (s, n, at) => {
    if (n) assert.strictEqual(s.getCard('b').column, 'needs_input', at);
    // On no state is a card left on the board in a column that is not there.
    for (const c of s.listCards()) assert.ok(s.validColumn(c.column), at + ': ' + c.column);
  });
});

test('there and back, and back and there, inside one save', () => {
  const change = (s, id, steps) => { for (const step of steps) s[step + 'Card'](id); };
  stopEverywhere((s) => change(s, 'a', ['archive', 'restore']), { a: 'board', b: 'board', x: 'archive', y: 'archive' });
  stopEverywhere((s) => { change(s, 'a', ['archive', 'restore', 'archive']); change(s, 'x', ['restore', 'archive']); }, {
    a: ['board', 'archive', 'archive', 'archive'], b: 'board', x: 'archive', y: 'archive',
  });
  // The entry in archive.json is older than the last one the card had. It is
  // still known as the same card: a merge would add its line and its copy.
  stopEverywhere((s) => { change(s, 'x', ['restore', 'archive', 'restore']); change(s, 'y', ['restore', 'archive', 'restore', 'archive']); }, {
    a: 'board', b: 'board', x: ['archive', 'board', 'board', 'board'], y: 'archive',
  });
});

test('the newest text wins when a card was changed just before it moved', () => {
  const s = seeded();
  s.updateCard('a', { body: 'Rewritten.', userNote: '' });
  s.archiveCard('a');
  save(s, 2);
  let again = start();
  assert.strictEqual(where(again, 'a'), 'archive');
  assert.strictEqual(again.archive.cards.a.body, 'Rewritten.');
  assert.strictEqual(again.archive.cards.a.userNote, '', 'a note that was cleared stays cleared');

  again.restoreCard('a');
  again.updateCard('a', { body: 'Rewritten again.' });
  save(again, 1);
  again = start();
  assert.strictEqual(where(again, 'a'), 'board');
  assert.strictEqual(again.getCard('a').body, 'Rewritten again.');
});

// ---------- a card deleted for good ----------

test('a deleted card does not come back with a card that is archived', () => {
  const others = { b: ['board', 'archive', 'archive', 'archive'] };
  // Deleted from the board, from the archive, and in the middle of a move. A
  // stop before the file that has the card is written leaves the delete
  // unsaved, like any other change. No stop puts the card in a second place.
  stopEverywhere((s) => { s.deleteCard('a'); s.archiveCard('b'); },
    Object.assign({ a: ['board', 'nowhere', 'nowhere', 'nowhere'], x: 'archive', y: 'archive' }, others));
  stopEverywhere((s) => { s.deleteCard('x'); s.archiveCard('b'); },
    Object.assign({ a: 'board', x: ['archive', 'archive', 'nowhere', 'nowhere'], y: 'archive' }, others));
  stopEverywhere((s) => { s.archiveCard('a'); s.archiveCard('b'); s.deleteCard('a'); },
    Object.assign({ a: ['board', 'nowhere', 'nowhere', 'nowhere'], x: 'archive', y: 'archive' }, others));
  stopEverywhere((s) => { s.restoreCard('x'); s.archiveCard('b'); s.deleteCard('x'); },
    Object.assign({ a: 'board', x: ['archive', 'archive', 'nowhere', 'nowhere'], y: 'archive' }, others));
});

test('a card deleted after its move failed half way is gone after the next save', () => {
  for (const n of [0, 1, 2]) {
    const s = seeded();
    s.archiveCard('a');
    assert.strictEqual(save(s, n).failed, true);
    s.deleteCard('a');
    save(s);
    for (const name of ['board.json', 'archive.json']) assert.ok(!has(onDisk(name), 'a'), name + ', after ' + n + ' write(s)');
    assert.strictEqual(where(start(), 'a'), 'nowhere');
  }
});

// ---------- a write that fails, in a process that goes on ----------

test('a save that fails half way is completed by the next one', () => {
  for (const n of [0, 1, 2]) {
    const s = seeded();
    s.archiveCard('a');
    s.restoreCard('x');
    assert.strictEqual(save(s, n).failed, true);
    const at = 'failed after ' + n + ' write(s)';
    assert.strictEqual(s._archiveDirty, n < 2, at + ': the archive is still to be written until it was');
    s.updateCard('b', { headline: 'Changed since' });
    save(s);
    assert.strictEqual(s._archiveDirty, false, at);
    assert.deepStrictEqual(onDisk('board.json'), JSON.parse(JSON.stringify(s.board.cards)), at);
    assert.deepStrictEqual(onDisk('archive.json'), JSON.parse(JSON.stringify(s.archive.cards)), at);
    assert.deepStrictEqual(Object.keys(onDisk('board.json')).sort(), ['b', 'x'], at);
    assert.deepStrictEqual(Object.keys(onDisk('archive.json')).sort(), ['a', 'y'], at);
  }
});

test('a move that is undone after a failed save stays undone', () => {
  for (const n of [0, 1, 2]) {
    const s = seeded();
    s.archiveCard('a');
    save(s, n);
    s.restoreCard('a');
    // Stopped at each place of the second save as well.
    for (const m of [1, 2]) {
      save(s, m);
      const copy = new Store();
      copy.mergeDoubledCards();
      clearTimeout(copy._saveTimer);
      assert.strictEqual(where(copy, 'a'), 'board', 'failed after ' + n + ', then stopped after ' + m);
      sameText(copy.getCard('a'), 'a');
    }
  }
});

test('an archive file that cannot be written does not keep the board off the disk', () => {
  const s = seeded();
  s.archiveCard('a');
  for (const text of ['First change', 'Second change']) {
    s.updateCard('b', { headline: text });
    const written = save(s, undefined, (name) => name === 'archive.json');
    assert.deepStrictEqual(written.slice(), ['board.json']);
    assert.strictEqual(onDisk('board.json').b.headline, text);
    assert.ok(has(onDisk('board.json'), 'a'), 'the archived card is still in the one file that can have it');
  }
  save(s);
  assert.ok(!has(onDisk('board.json'), 'a'));
  assert.ok(has(onDisk('archive.json'), 'a'));
});

// ---------- what the save must keep ----------

test('a save writes the archive and the project edits only when they changed', () => {
  const s = seeded();
  s.updateCard('a', { headline: 'New' });
  assert.deepStrictEqual(save(s).slice(), ['board.json']);
  s.upsertSession('new', FOLDER, 'prompt');
  s.moveCard('a', 'done', false);
  assert.deepStrictEqual(save(s).slice(), ['board.json'], 'a move to Done is not a move to the archive');
  s.deleteCard('x');
  assert.deepStrictEqual(save(s).slice(), ['board.json', 'archive.json']);
  s.setProjectMeta(FOLDER, { label: 'Alpha' });
  assert.deepStrictEqual(save(s).slice(), ['board.json', 'projects.json']);
  s.setProjectMeta(FOLDER, { label: 'Beta' });
  s.archiveCard('a');
  assert.deepStrictEqual(save(s).slice(), ['board.json', 'archive.json', 'board.json', 'projects.json'], 'after the cards, as before');
  assert.deepStrictEqual(save(s).slice(), ['board.json'], 'and nothing is left over for the next save');
});

test('one debounced save with moves both ways: one change event, and each file whole at each moment', async () => {
  const s = seeded();
  let changes = 0;
  let writes = 0;
  s.on('change', () => { changes++; });
  const realWrite = fs.writeFileSync;
  const parses = () => { for (const name of ['board.json', 'archive.json']) assert.ok(onDisk(name)); };
  const wrong = [];
  fs.writeFileSync = function (file, ...rest) {
    if (path.dirname(String(file)) === data && !String(file).endsWith('.tmp')) wrong.push(file);
    return realWrite.call(fs, file, ...rest);
  };
  fs.renameSync = function (from, to) {
    parses();
    rename(from, to);
    if (path.dirname(to) === data) writes++;
    parses();
  };
  // The save timer does not keep the process alive by itself.
  const hold = setTimeout(() => {}, 5000);
  try {
    const saved = new Promise((resolve) => s.once('change', resolve));
    s.archiveCard('a');
    s.restoreCard('x');
    s.updateCard('b', { headline: 'Changed too' });
    await saved;
    await new Promise((resolve) => setTimeout(resolve, 200));
  } finally {
    clearTimeout(hold);
    fs.writeFileSync = realWrite;
    fs.renameSync = realRename;
  }
  assert.strictEqual(changes, 1);
  assert.strictEqual(writes, 3);
  assert.deepStrictEqual(wrong, [], 'a file is only ever replaced, never written in place');
  assert.strictEqual(s.hasPendingSave(), false);
});

// ---------- the repair at the start ----------

test('a card of an older version is not taken for one on its way to the archive', () => {
  // An older version that reads a board.json from the middle of a save shows
  // the card in Done, and does not clear archivedAt when the user moves it out.
  const s = seeded();
  s.board.cards.a.archivedAt = '2026-10-02T00:00:00.000Z';
  s.moveCard('b', 'done', false);
  save(s);
  const again = start();
  assert.strictEqual(where(again, 'a'), 'board');
  assert.strictEqual(where(again, 'b'), 'board', 'and Done alone does not archive a card');
});

test('a pair of two different cards is still merged after a copy, beside a move that was cut off', () => {
  const s = seeded();
  s.archiveCard('b');
  save(s, 1);
  // The pair an older version left: a second card under the id of x.
  const file = path.join(data, 'board.json');
  const board = JSON.parse(fs.readFileSync(file, 'utf8'));
  board.cards.x = Object.assign({}, board.cards.a, { id: 'x', body: 'Newer text.', userNote: '' });
  fs.writeFileSync(file, JSON.stringify(board));
  const kept = fs.readFileSync(path.join(data, 'archive.json'), 'utf8');

  const blocked = new Store();
  blocked._backupArchive = () => false;
  const realError = console.error;
  console.error = () => {};
  try { assert.strictEqual(blocked.mergeDoubledCards(), 1); } finally { console.error = realError; clearTimeout(blocked._saveTimer); }
  assert.strictEqual(where(blocked, 'x'), 'board+archive', 'with no copy there is no merge');
  assert.strictEqual(where(blocked, 'b'), 'archive', 'and the move, which needs no copy, is finished');

  const again = start();
  assert.strictEqual(where(again, 'b'), 'archive');
  assert.strictEqual(where(again, 'x'), 'board');
  assert.match(again.getCard('x').body, /Text of x\.[^]*Newer text\./);
  assert.strictEqual(again.getCard('x').userNote, 'note x');
  assert.strictEqual(backups().length, 1);
  assert.strictEqual(fs.readFileSync(path.join(data, backups()[0]), 'utf8'), kept, 'the copy is the file as it was');
});

// ---------- a real stop ----------

test('a process that is killed between two writes loses no card', () => {
  const child = `
    const fs = require('fs');
    const [lib, n] = process.argv.slice(1);
    const { Store } = require(lib);
    const s = new Store();
    s.archiveCard('a');
    s.restoreCard('x');
    const real = fs.renameSync;
    let writes = 0;
    fs.renameSync = (from, to) => {
      if (writes === Number(n)) process.kill(process.pid, 'SIGKILL');
      for (let done = false; !done;) {
        try { real(from, to); done = true; } catch (err) { if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err; }
      }
      writes++;
    };
    s.flushSync();
    console.log('saved');`;
  for (const n of [1, 2]) {
    seeded();
    const r = spawnSync(process.execPath, ['-e', child, path.join(dir, 'lib', 'store.js'), String(n)], { encoding: 'utf8', timeout: 20000 });
    assert.ok(!/saved/.test(r.stdout), 'the process did not finish its save: ' + r.stderr);
    assert.strictEqual(r.stderr, '');
    const s = start();
    assert.strictEqual(where(s, 'a'), 'archive', 'killed after ' + n);
    assert.strictEqual(where(s, 'x'), 'board', 'killed after ' + n);
    sameText(s.getCardAnywhere('a'), 'a');
    sameText(s.getCard('x'), 'x');
  }
});
