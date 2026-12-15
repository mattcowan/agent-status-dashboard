'use strict';

// lib/transcript.js reads a transcript backward from its end, once per hook,
// instead of reading and splitting the whole file three times. These tests
// hold that change to two promises:
//   1. Every extractor returns exactly what the old full-read version
//      returned. The old versions are copied below, unchanged, as the
//      reference, and both are run over the same fixtures, with chunk sizes
//      small enough to cut lines, '\r\n' pairs and multi-byte characters.
//   2. One summarize() call opens the file once and serves all three answers,
//      and on a long transcript reads only its tail.
//
// Fixtures are written to the OS temp dir; nothing touches data/.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const transcript = require('../lib/transcript');

// ---------- the old full-read versions (reference only) ----------

const { oneLine } = transcript;

function refExtractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (!block) continue;
      if (typeof block === 'string') parts.push(block);
      else if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
    return parts.join(' ');
  }
  return '';
}

function refModel(transcriptPath) {
  try {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return '';
    const lines = fs.readFileSync(transcriptPath, 'utf8').split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let evt;
      try { evt = JSON.parse(line); } catch (_) { continue; }
      const role = evt.role || (evt.message && evt.message.role) || evt.type;
      if (role !== 'assistant') continue;
      const model = evt.message && evt.message.model;
      if (typeof model === 'string' && model) return model;
    }
  } catch (_) { /* best effort */ }
  return '';
}

function refText(transcriptPath, max) {
  try {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return '';
    const lines = fs.readFileSync(transcriptPath, 'utf8').split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let evt;
      try { evt = JSON.parse(line); } catch (_) { continue; }
      const role = evt.role || (evt.message && evt.message.role) || evt.type;
      if (role !== 'assistant') continue;
      const content = (evt.message && evt.message.content) != null
        ? evt.message.content
        : evt.content;
      const text = oneLine(refExtractText(content), max);
      if (text) return text;
    }
  } catch (_) { /* best effort */ }
  return '';
}

function refMeta(transcriptPath) {
  const meta = { aiTitle: '', slug: '', gitBranch: '' };
  try {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return meta;
    const lines = fs.readFileSync(transcriptPath, 'utf8').split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let evt;
      try { evt = JSON.parse(line); } catch (_) { continue; }
      if (!meta.aiTitle && evt.type === 'ai-title' && typeof evt.aiTitle === 'string' && evt.aiTitle) {
        meta.aiTitle = evt.aiTitle;
      }
      if (!meta.slug && evt.type === 'user' && typeof evt.slug === 'string' && evt.slug) {
        meta.slug = evt.slug;
      }
      if (!meta.gitBranch && typeof evt.gitBranch === 'string' && evt.gitBranch) {
        meta.gitBranch = evt.gitBranch;
      }
      if (meta.aiTitle && meta.slug && meta.gitBranch) break;
    }
  } catch (_) { /* best effort */ }
  return meta;
}

// ---------- fixtures ----------

function tempFile(t, name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csd-transcript-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

// Replace fs[name] for one test and put it back when the test ends.
function patch(t, name, make) {
  const real = fs[name];
  fs[name] = make(real);
  t.after(() => { fs[name] = real; });
}

const J = (o) => JSON.stringify(o);

const user = (text, extra) => J(Object.assign({ type: 'user', slug: 'brave-otter', gitBranch: 'main',
  message: { role: 'user', content: text } }, extra || {}));
const assistant = (content, extra) => J(Object.assign({ type: 'assistant', gitBranch: 'main',
  message: { role: 'assistant', model: 'claude-test-1', content: content } }, extra || {}));
const tool = (n) => J({ type: 'user', gitBranch: 'main',
  message: { role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(n) }] } });

// Each fixture is a list of lines plus how they are joined. The shapes cover
// what the walk has to get right: no trailing newline, CRLF, blank and broken
// lines, multi-byte text, a JSON null line, very long lines, and answers that
// sit far from the end.
const FIXTURES = {
  'ordinary session, LF': [
    user('hello'),
    assistant([{ type: 'text', text: 'First answer.' }]),
    J({ type: 'ai-title', aiTitle: 'Fix the thing' }),
    user('next'),
    assistant([{ type: 'text', text: 'Second answer, with ```code\nblock``` inside.' }]),
    '',
  ].join('\n'),
  'CRLF line endings': [
    user('hello'),
    assistant('Plain string content — with “quotes”.'),
    J({ type: 'ai-title', aiTitle: 'Titled — ünïcödé 🎉' }),
    '',
  ].join('\r\n'),
  'no trailing newline': [
    user('hi'),
    assistant([{ type: 'text', text: 'Last line has no newline.' }]),
  ].join('\n'),
  'blank, broken and non-object lines': [
    user('hi'),
    assistant([{ type: 'text', text: 'Before the junk.' }], { message: { role: 'assistant', model: 'm-old', content: 'old' } }),
    '   ',
    '{"type":"assistant", broken',
    '42',
    '"a string"',
    '[]',
    '',
    '',
  ].join('\n'),
  'a JSON null line ends the scan, as it always did': [
    J({ type: 'ai-title', aiTitle: 'Above the null' }),
    assistant([{ type: 'text', text: 'Above the null too.' }]),
    'null',
    user('below'),
    J({ type: 'system', gitBranch: 'feature/x' }),
  ].join('\n'),
  'answers far up, under long tool output': [
    J({ type: 'ai-title', aiTitle: 'Far up' }),
    user('go'),
    assistant([{ type: 'text', text: 'The only text, far from the end. ' + 'é'.repeat(50) }]),
    tool(9000),
    tool(20000),
    J({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash' }] } }),
    tool(5000),
    '',
  ].join('\n'),
  'assistant role on the outer object, content outside message': [
    J({ role: 'assistant', content: 'Outer role and content.' }),
    J({ type: 'user', slug: 'outer-slug' }),
    '',
  ].join('\n'),
  'empty file': '',
  'only newlines': '\n\r\n\n',
  'no assistant at all': [user('just a question'), ''].join('\n'),
  'long text gets the oneLine cap': [
    assistant([{ type: 'text', text: 'word '.repeat(400) }]),
    '',
  ].join('\n'),
};

// Chunk sizes from 1 byte (every byte its own read) up past the fixture size.
const CHUNKS = [1, 2, 3, 5, 7, 13, 64, 1000, 4096, undefined];

for (const [name, content] of Object.entries(FIXTURES)) {
  test('summarize() matches the old full-read extractors: ' + name, (t) => {
    const file = tempFile(t, 'session.jsonl', content);
    for (const max of [undefined, 280, 40]) {
      const want = { lastText: refText(file, max), model: refModel(file), meta: refMeta(file) };
      for (const chunk of CHUNKS) {
        const got = transcript.summarize(file, max, { firstChunkBytes: chunk });
        assert.deepStrictEqual(got, want, 'chunk=' + chunk + ' max=' + max);
      }
      // The three single-purpose functions are wrappers over the same walk.
      assert.strictEqual(transcript.lastAssistantText(file, max), want.lastText);
      assert.strictEqual(transcript.lastAssistantModel(file), want.model);
      assert.deepStrictEqual(transcript.sessionMeta(file), want.meta);
    }
  });
}

test('eachLineFromEnd() yields the same lines as a full split, in reverse', (t) => {
  const content = 'a\r\nbé\n\n€€€\r\n' + 'x'.repeat(300) + '\nlast';
  const file = tempFile(t, 'lines.txt', content);
  const want = content.split(/\r?\n/).reverse();
  for (const chunk of CHUNKS) {
    const got = [];
    assert.strictEqual(transcript.eachLineFromEnd(file, (l) => { got.push(l); }, chunk), true);
    assert.deepStrictEqual(got, want, 'chunk=' + chunk);
  }
});

// The last line has no line break and ends in a lone \r. A full split keeps
// that \r; so must the backward walk, also when the first chunk it reads holds
// no line break at all.
test('a last line with no line break keeps a trailing \\r', (t) => {
  const content = 'a\n' + 'b'.repeat(40) + '\r';
  const file = tempFile(t, 'cr.txt', content);
  const want = content.split(/\r?\n/).reverse();
  for (const chunk of [4, 16, 64]) {
    const got = [];
    assert.strictEqual(transcript.eachLineFromEnd(file, (l) => { got.push(l); }, chunk), true);
    assert.deepStrictEqual(got, want, 'chunk=' + chunk);
  }
});

test('a missing file, a folder, or no path gives the empty answers', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csd-transcript-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const empty = { lastText: '', model: '', meta: { aiTitle: '', slug: '', gitBranch: '' } };
  for (const p of [path.join(dir, 'nope.jsonl'), dir, '', undefined, null, 42, {}]) {
    assert.deepStrictEqual(transcript.summarize(p), empty, String(p));
    assert.strictEqual(transcript.lastAssistantText(p), '');
    assert.strictEqual(transcript.lastAssistantModel(p), '');
    assert.deepStrictEqual(transcript.sessionMeta(p), empty.meta);
  }
});

test('one summarize() call opens the transcript once and serves all three answers', (t) => {
  const file = tempFile(t, 'session.jsonl', FIXTURES['ordinary session, LF']);
  let opens = 0;
  let fullReads = 0;
  // Patched by hand rather than with t.mock (Node 18.13+): the repo supports
  // every Node 18. lib/transcript.js calls through the fs object, so a patch
  // here is what it sees.
  patch(t, 'openSync', (real) => function (p) {
    if (p === file) opens += 1;
    return real.apply(fs, arguments);
  });
  patch(t, 'readFileSync', (real) => function (p) {
    if (p === file) fullReads += 1;
    return real.apply(fs, arguments);
  });
  const got = transcript.summarize(file, 280);
  assert.strictEqual(opens, 1, 'one open for all three extractors');
  assert.strictEqual(fullReads, 0, 'no whole-file read');
  assert.strictEqual(got.lastText, 'Second answer, with [code] inside.');
  assert.strictEqual(got.model, 'claude-test-1');
  assert.deepStrictEqual(got.meta, { aiTitle: 'Fix the thing', slug: 'brave-otter', gitBranch: 'main' });
});

test('on a long transcript, summarize() reads only the tail', (t) => {
  // About 4 MB of older history, then a normal last turn.
  const older = [];
  for (let i = 0; i < 400; i++) older.push(user('q' + i), tool(10000));
  const tail = [
    J({ type: 'ai-title', aiTitle: 'Long one' }),
    user('last question'),
    assistant([{ type: 'text', text: 'Last answer.' }]),
    '',
  ];
  const file = tempFile(t, 'long.jsonl', older.concat(tail).join('\n'));
  const size = fs.statSync(file).size;
  let bytes = 0;
  patch(t, 'readSync', (real) => function () {
    const n = real.apply(fs, arguments);
    bytes += n;
    return n;
  });
  const got = transcript.summarize(file, 280);
  assert.strictEqual(got.lastText, 'Last answer.');
  assert.deepStrictEqual(got.meta, { aiTitle: 'Long one', slug: 'brave-otter', gitBranch: 'main' });
  assert.ok(size > 4000000, 'fixture is large: ' + size);
  assert.ok(bytes <= transcript.TAIL_CHUNK_BYTES, 'read ' + bytes + ' of ' + size + ' bytes');
});
