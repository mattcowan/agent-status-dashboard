'use strict';

// new Store({ files: false }) is the fixture constructor every suite uses.
//
// The plain constructor reads data/board.json, data/archive.json and
// data/projects.json, and when one of them is not valid JSON, readJsonSafe()
// renames it aside. A suite that only wanted an in-memory board could so
// rename a file in the user's data/ folder. With files: false the store
// touches no file at all: it starts empty with the default columns, and a
// save or a flush writes nothing, though the 'change' event still fires so
// listeners behave as they do on a real board.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { Store, DEFAULT_COLUMNS, DATA_DIR } = require('../lib/store');

// The fs calls watched. It must cover every call lib/store.js makes (today:
// existsSync, readFileSync, writeFileSync, renameSync, unlinkSync,
// copyFileSync, mkdirSync), or a new kind of call would go unseen. The rest
// are the other common sync calls, watched in case the store adopts one.
const FS_CALLS = ['existsSync', 'readFileSync', 'writeFileSync', 'renameSync', 'unlinkSync',
  'copyFileSync', 'mkdirSync', 'statSync', 'openSync', 'appendFileSync', 'readdirSync', 'rmSync'];

// Every fs call this test makes on a path inside data/: data/ itself or a
// path under it, not a sibling such as data-old/.
function watchDataDir(t) {
  const seen = [];
  const dir = path.resolve(DATA_DIR).toLowerCase();
  const inData = (p) => {
    if (typeof p !== 'string') return false;
    const r = path.resolve(p).toLowerCase();
    return r === dir || r.startsWith(dir + path.sep);
  };
  for (const name of FS_CALLS) {
    const real = fs[name];
    t.mock.method(fs, name, function (p, ...rest) {
      if (inData(p)) seen.push(name + ' ' + p);
      return real.call(fs, p, ...rest);
    });
  }
  return seen;
}

test('a store built with files: false reads and writes nothing in data/', (t) => {
  const seen = watchDataDir(t);
  const s = new Store({ files: false });
  s.upsertSession('files-test', 'C:\\work\\files-test', 'prompt', null, null);
  s.flushSync();
  assert.deepStrictEqual(seen, []);
});

test('a store built with files: false starts empty, with the default columns', () => {
  const s = new Store({ files: false });
  assert.deepStrictEqual(Object.keys(s.board.cards), []);
  assert.deepStrictEqual(s.board.columns.map((c) => c.key), DEFAULT_COLUMNS.map((c) => c.key));
  assert.deepStrictEqual(Object.keys(s.archive.cards), []);
  assert.deepStrictEqual(Object.keys(s.projectMeta.projects), []);
});

test('a save with files: false still announces the change', async () => {
  const s = new Store({ files: false });
  const changed = new Promise((resolve) => s.once('change', resolve));
  s.upsertSession('files-change', 'C:\\work\\files-change', 'prompt', null, null);
  await changed;
});
