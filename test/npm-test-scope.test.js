'use strict';

// `npm test` runs the dashboard's own tests and no installed extension's
// (issue #87). It ran `node --test` in the repository folder, which finds
// every test file below it, and extensions/ is below it: the count was
// different on each computer, and a failing extension read as a failing
// dashboard.
//
// The script in package.json is run here as npm runs it (through the shell,
// from the folder that holds package.json), over a small tree of the same
// shape as this repository. A check of the text of the script would not be
// enough, because the same words mean different things to different versions
// of Node: `node --test test/` is right on 18 and 20 and an error on 22 and
// later, and `node --test test/*.test.js` is the other way round on Windows,
// where the shell does not expand the glob.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const pkg = require('../package.json');

test('npm test runs the tests in test/ and not those of an extension', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asd-npm-test-'));
  try {
    const add = (rel, name) => {
      const file = path.join(root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "require('node:test')('" + name + "', () => {});\n");
    };
    add('test/own.test.js', 'own test ran');
    add('extensions/demo/test/demo.test.js', 'extension test ran');
    add('extensions/demo/demo.test.js', 'extension root test ran');

    // Without NODE_TEST_CONTEXT, which the runner sets for the files it runs:
    // with it, the inner runner reports in a binary form to an outer runner
    // that is not reading. The folder of this node goes first in PATH, so the
    // version under test is the one that runs the script.
    const env = Object.assign({}, process.env);
    delete env.NODE_TEST_CONTEXT;
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
    env[pathKey] = path.dirname(process.execPath) + path.delimiter + (env[pathKey] || '');
    const r = spawnSync(pkg.scripts.test, { cwd: root, env, shell: true, encoding: 'utf8', timeout: 60000 });
    const out = r.stdout + r.stderr;

    assert.strictEqual(r.status, 0, out);
    assert.match(out, /own test ran/);
    assert.doesNotMatch(out, /extension (root )?test ran/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
