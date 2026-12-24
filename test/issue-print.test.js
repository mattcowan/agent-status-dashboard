'use strict';

// What `status.js issue list`, `issue notes` and `issue prompt` print from
// stored text (issue #98). An item and the card of a linked session can hold a
// terminal escape sequence, and these commands printed it as it was.
//
// As in test/card-show.test.js, bin/status.js is never spawned: a child would
// call ensureServer(). The last test reads the source instead, because the
// printing itself is in issueCommand(), which starts the server and exits.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const cli = require('../bin/status');

// Every control character except the line break, and the two Unicode ones that
// some terminals take for one.
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/;

const NOTES = {
  id: 'demo-item', title: 'Upload\u001b]0;other title\u0007 limit',
  sessions: [
    { session: 's1', text: 'Fix it (Fixing)\nSession: s1\n\nCard text:\n  - one\u001b[2J\r\n  - two\u009b31m' },
    { session: 's2', text: 'hidden\rshown\u001b[1A' },
  ],
};

test('issue notes: line breaks and indents stay, and no other control character is printed', () => {
  const text = cli.issueNotesText(NOTES);
  assert.doesNotMatch(text, CONTROL);
  assert.strictEqual(text, 'Upload ]0;other title limit (demo-item)\n' +
    '\n---\nFix it (Fixing)\nSession: s1\n\nCard text:\n  - one [2J\n  - two 31m\n' +
    '\n---\nhidden\nshown [1A\n');
  assert.strictEqual(cli.issueNotesText({ id: 'x', title: 'No links', sessions: [] }), 'No links (x)\n\nNo session is linked to this item.\n');
});

test('issue list: one line and the same number of columns for each item, whatever its text holds', () => {
  const item = { id: 'demo-item', kind: 'bug', status: 'found', repo: 'a/b', title: 'Red \u001b[31mtext\tand a tab', triage: { at: 'x' } };
  const text = cli.issueListText([item, { id: 'second', kind: 'security', status: 'found', severityKey: 'high', bounty: 'maybe', product: 'A\u009bB', title: 'Plain' }]);
  assert.strictEqual(text, 'demo-item\tbug\tfound\t-\t-\ta/b\t⚑ Red [31mtext and a tab\n' +
    'second\tsecurity\tfound\thigh\tmaybe\tA B\tPlain\n');
  assert.strictEqual(cli.issueListText([]), '(no items)\n');
});

test('issue prompt: the prompt keeps its lines and holds no other control character', () => {
  const text = cli.block('Read the file.\r\n\n    node x.js\u001b[8m --hidden\u001b[0m\nThen stop.\n');
  assert.doesNotMatch(text, CONTROL);
  assert.strictEqual(text, 'Read the file.\n\n    node x.js [8m --hidden [0m\nThen stop.');
});

test('--json: nothing for the terminal to obey, and the exact text after a parse', () => {
  const text = cli.jsonText(NOTES);
  assert.doesNotMatch(text, CONTROL);
  assert.deepStrictEqual(JSON.parse(text), NOTES);
});

test('issueCommand() prints stored text through these functions only', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bin', 'status.js'), 'utf8');
  const start = source.indexOf('async function issueCommand()');
  const body = source.slice(start, source.indexOf('\n}', start));
  assert.ok(start > 0 && body.length > 1000, 'the function was found');
  assert.doesNotMatch(body, /JSON\.stringify\(/, 'jsonText() is what prints JSON');
  for (const name of ['issueListText(list)', 'issueNotesText(r.json)', 'block(r.json.issue.starterPrompt)', 'jsonText(list)', 'jsonText(r.json)', 'jsonText(r.json.issue)']) {
    assert.ok(body.includes(name), name);
  }
});
