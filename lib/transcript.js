'use strict';

// Best-effort extraction from a Claude Code transcript (JSONL): the last
// assistant text (the Stop-hook backstop's "where it left off"), the model, and
// the session metadata (ai-title, slug, git branch). Never throws.
//
// Every extractor here is a bottom-up scan that stops at its first match from
// the end. They used to be three separate functions that each read the WHOLE
// file with readFileSync and split it, and a Stop hook called all three, so a
// long session paid for three full reads and three full splits of a file that
// only grows. Now one backward walk (eachLineFromEnd) reads the file from its
// end in chunks, parses each line once, and hands it to every extractor that is
// still looking. It stops as soon as all of them have their answer, which on a
// normal transcript is within the last few lines, so the cost of a hook stays
// flat as the session gets longer. summarize() is that combined pass; the three
// original functions are kept as wrappers over the same walk, and return
// exactly what they returned before (test/transcript.test.js holds the old
// full-read versions as the reference and compares them on every fixture).

const fs = require('fs');

// The first backward read. Big enough that the answers are almost always in
// it (an assistant turn with its ai-title and user line is a few KB), small
// enough that a hook on a 50 MB transcript reads 64 KB, not 50 MB.
const TAIL_CHUNK_BYTES = 64 * 1024;
// Each further read doubles, up to this, so a transcript whose answers sit far
// up (no ai-title yet, a long run of tool output since the last text) is still
// walked in a bounded number of reads rather than 64 KB at a time.
const MAX_CHUNK_BYTES = 4 * 1024 * 1024;

const LF = 0x0a;

function oneLine(text, max) {
  const limit = max || 280;
  let s = String(text || '')
    .replace(/```[\s\S]*?```/g, ' [code] ') // collapse fenced code blocks
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > limit) s = s.slice(0, limit - 1).trimEnd() + '…';
  return s;
}

// Pull readable text out of an assistant message's content, which may be a
// plain string or an array of blocks ({type:'text', text} etc.).
function extractText(content) {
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

// Read exactly buf.length bytes at `position`, or as many as the file still
// has. readSync may return fewer bytes than asked for, so it loops.
function readAt(fd, buf, position) {
  let got = 0;
  while (got < buf.length) {
    const n = fs.readSync(fd, buf, got, buf.length - got, position + got);
    if (n <= 0) break;
    got += n;
  }
  return got === buf.length ? buf : buf.subarray(0, got);
}

// Call visit(line) for every line of the file, LAST line first, until visit
// returns true. The lines are exactly what readFileSync(file, 'utf8')
// .split(/\r?\n/) would give, in reverse:
//   * The file is read backward in chunks. A chunk that does not start at
//     byte 0 begins part-way through a line, so everything up to its first
//     '\n' is held back ("carry") and joined, as bytes, to the chunk before
//     it. Bytes are joined before they are decoded, so a multi-byte character
//     cut by a chunk boundary is put back together, and each decode starts
//     just after a '\n' byte, which is never inside a UTF-8 sequence.
//   * The last line of a chunk that does not end at end of file was ended by
//     a '\n' in the file, so its '\r' is removed, as split(/\r?\n/) would.
// Returns false on an I/O error (no such file, a directory, a read that
// fails), true otherwise. A missing file is the normal case early in a
// session, not an error worth reporting.
function eachLineFromEnd(filePath, visit, firstChunkBytes) {
  if (typeof filePath !== 'string' || !filePath) return false;
  let fd;
  try { fd = fs.openSync(filePath, 'r'); } catch (_) { return false; }
  try {
    const size = fs.fstatSync(fd).size;
    let pos = size;
    let step = firstChunkBytes > 0 ? firstChunkBytes : TAIL_CHUNK_BYTES;
    let carry = null;
    // Whether the region a pass covers ends at a line break that an earlier
    // pass (a later part of the file) found, rather than at end of file. Not
    // `pos < size`: a pass that found no break carries its bytes forward, and
    // the region still ends at end of file, where a lone \r must stay.
    let terminated = false;
    while (pos > 0) {
      const start = Math.max(0, pos - step);
      const buf = readAt(fd, Buffer.allocUnsafe(pos - start), start);
      const data = carry ? Buffer.concat([buf, carry]) : buf;
      let body = data;
      carry = null;
      if (start > 0) {
        const nl = data.indexOf(LF);
        if (nl === -1) {
          // The whole chunk sits inside one long line: keep all of it.
          carry = data;
          pos = start;
          step = Math.min(step * 2, MAX_CHUNK_BYTES);
          continue;
        }
        carry = data.subarray(0, nl);
        body = data.subarray(nl + 1);
      }
      const lines = body.toString('utf8').split(/\r?\n/);
      const last = lines.length - 1;
      if (terminated && lines[last].endsWith('\r')) lines[last] = lines[last].slice(0, -1);
      for (let i = last; i >= 0; i--) {
        if (visit(lines[i]) === true) return true;
      }
      terminated = true;
      pos = start;
      step = Math.min(step * 2, MAX_CHUNK_BYTES);
    }
    return true;
  } catch (_) {
    return false;
  } finally {
    try { fs.closeSync(fd); } catch (_) { /* ignore */ }
  }
}

function roleOf(evt) {
  // Claude Code transcripts nest the message under `message`, with the role
  // sometimes on the outer object and sometimes on the inner one.
  return evt.role || (evt.message && evt.message.role) || evt.type;
}

// The extractors. Each takes one parsed line at a time, bottom-up, and sets
// `done` once it has its answer.
//
// A line that parses to JSON null makes roleOf() throw. The old full-read
// functions had one try/catch around their whole loop, so that throw ended the
// scan and returned what had been found so far ('' for the text and model, the
// partly filled object for the metadata). runStep() keeps that result: a throw
// ends that one extractor's scan, and the others carry on, exactly as they did
// when each had its own loop.
function textExtractor(max) {
  return {
    value: '',
    done: false,
    step(evt) {
      if (roleOf(evt) !== 'assistant') return;
      const content = (evt.message && evt.message.content) != null
        ? evt.message.content
        : evt.content;
      const text = oneLine(extractText(content), max);
      if (text) { this.value = text; this.done = true; }
    },
  };
}

function modelExtractor() {
  return {
    value: '',
    done: false,
    step(evt) {
      if (roleOf(evt) !== 'assistant') return;
      const model = evt.message && evt.message.model;
      if (typeof model === 'string' && model) { this.value = model; this.done = true; }
    },
  };
}

// Session metadata Claude Code persists in the transcript itself:
//   - {"type":"ai-title","aiTitle":"…"} lines carry the auto-generated session
//     title (the VS Code tab title); the LAST one wins.
//   - every {"type":"user"} line carries a stable "slug" (also the plan-file
//     name under ~/.claude/plans) and most lines carry "gitBranch".
function metaExtractor() {
  return {
    value: { aiTitle: '', slug: '', gitBranch: '' },
    done: false,
    step(evt) {
      const meta = this.value;
      if (!meta.aiTitle && evt.type === 'ai-title' && typeof evt.aiTitle === 'string' && evt.aiTitle) {
        meta.aiTitle = evt.aiTitle;
      }
      if (!meta.slug && evt.type === 'user' && typeof evt.slug === 'string' && evt.slug) {
        meta.slug = evt.slug;
      }
      if (!meta.gitBranch && typeof evt.gitBranch === 'string' && evt.gitBranch) {
        meta.gitBranch = evt.gitBranch;
      }
      if (meta.aiTitle && meta.slug && meta.gitBranch) this.done = true;
    },
  };
}

function runStep(x, evt) {
  try { x.step(evt); } catch (_) { x.done = true; }
}

// One backward walk feeding every extractor in `list`. On an I/O error every
// extractor is reset to its empty answer, which is what the old functions
// returned when their readFileSync threw.
function walk(transcriptPath, list, firstChunkBytes) {
  const ok = eachLineFromEnd(transcriptPath, (raw) => {
    const line = raw.trim();
    if (!line) return false;
    let evt;
    try { evt = JSON.parse(line); } catch (_) { return false; }
    let open = 0;
    for (const x of list) {
      if (x.done) continue;
      runStep(x, evt);
      if (!x.done) open += 1;
    }
    return open === 0;
  }, firstChunkBytes);
  return ok;
}

// Everything a hook needs from the transcript, from ONE read:
//   lastText  the last assistant text, flattened by oneLine() to `max` chars
//   model     the model id on the last assistant line that carries one
//   meta      { aiTitle, slug, gitBranch }
// Same answers as lastAssistantText(), lastAssistantModel() and
// sessionMeta() called one after another. `opts.firstChunkBytes` is for tests.
function summarize(transcriptPath, max, opts) {
  const text = textExtractor(max);
  const model = modelExtractor();
  const meta = metaExtractor();
  const ok = walk(transcriptPath, [text, model, meta], opts && opts.firstChunkBytes);
  if (!ok) return { lastText: '', model: '', meta: { aiTitle: '', slug: '', gitBranch: '' } };
  return { lastText: text.value, model: model.value, meta: meta.value };
}

function single(transcriptPath, x, empty) {
  try {
    return walk(transcriptPath, [x]) ? x.value : empty;
  } catch (_) {
    return empty;
  }
}

// Return the model id (e.g. "claude-opus-4-8") from the last assistant line
// that carries one. Returns '' when the transcript has no assistant message
// with a model yet.
function lastAssistantModel(transcriptPath) {
  return single(transcriptPath, modelExtractor(), '');
}

function lastAssistantText(transcriptPath, max) {
  return single(transcriptPath, textExtractor(max), '');
}

function sessionMeta(transcriptPath) {
  return single(transcriptPath, metaExtractor(), { aiTitle: '', slug: '', gitBranch: '' });
}

module.exports = {
  summarize, lastAssistantText, lastAssistantModel, sessionMeta, oneLine,
  eachLineFromEnd, TAIL_CHUNK_BYTES, MAX_CHUNK_BYTES,
};
