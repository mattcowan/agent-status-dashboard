#!/usr/bin/env node
'use strict';

// Single CLI entrypoint for the Claude Session Status Dashboard.
//
// Hook subcommands (fed hook JSON on stdin by Claude Code):
//   hook-session-start   hook-stop   hook-post-edit   hook-session-end
//
// Claude-facing subcommands (called via Bash; resolve session from cwd):
//   set --headline "…" --body "…"       -> keep/move card to Working
//   note --bullet "…"                    -> append a bullet to the body
//   needs-input [--body "…"]             -> deliberate hand-off (Needs Input)
//   done-for-review                      -> ready for review (Task Completed)
//   end                                  -> mark this session ended, if the
//                                           dashboard setting allows it (#33)
//
// Issues tab (issue #48) — bugs, upstream bugs and security reports:
//   issue add --file item.json           -> add one item, or an array of them
//   issue add --kind bug|upstream|security --title "…" --repo owner/repo [--status …]
//   issue set <id> [--status …] [--note "…"] [--file patch.json] [--<field> …]
//   issue set <id> --triage "dead reporting link"  -> flag for a person; --triage "" clears
//   issue set <id> --cve-eligible yes|no           -> a CNA would assign a CVE
//   issue set <id> --cvss "AV:N/AC:L/…"             -> the CVSS 3.1 vector; the tab shows the score
//   issue set <id> --add-pr-url "https://…"        -> one more pull request link (#49);
//                                           --pr-url changes the first link only,
//                                           --pr-urls "a b" replaces the whole list
//   issue list [--kind …] [--project owner/repo|slug] [--bounty eligible|maybe|ineligible|none]
//              [--cve eligible|hunt|unmarked] [--triage]
//              [--sort updated|severity|bounty] [--json]
//              columns: id, kind, status, severity, bounty, project, title
//              (a flagged item's title starts with "⚑ ")
//   issue link <id> [--role …] [--note "…"] -> link this session to the item (#54);
//                                           roles: discovered, verified, fixing,
//                                           reviewed, reported, mentioned (default)
//   issue add|set … --role fixing        -> the same link, in the same write
//   issue notes <id> [--json]            -> each linked session's card text
//   issue list --archived                -> the items the user archived, instead of the others
//   issue show <id>                      -> the item as JSON
//   issue prompt <id>                    -> the item's starter prompt only
//   issue statuses                       -> the status keys for each kind
//
// Search (issue #69) — earlier work on the same thing. Reads only: it creates
// no card and does not count as activity:
//   search <words>                       -> cards, issue items and projects that hold
//                                           all the words, newest first
//          [--all | --project <folder>]     default: the folder on this session's
//                                           card, else the current folder
//          [--kind card|issue|project] [--limit N] [--json]
//              columns: kind, id, date, state, folder, title
//
// One card (issue #86), from the board or the archive. Reads only, like search:
//   card show <id> [--json]              -> headline, project, column, dates, card text,
//                                           the user's note and where it left off.
//                                           <id> is a card's id from search
//
// Utility:
//   ensure-server        start the dashboard server if it is not running
//   url                  print the dashboard URL
//   whoami               print the session id the CLI would resolve for this cwd

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const config = require('../lib/config');
const { normalizePath, folderSessionId } = require('../lib/store');
const transcript = require('../lib/transcript');
const skipPrompts = require('../lib/skip-prompts');
const pendingEnds = require('../lib/pending-ends');
const logRotate = require('../lib/log-rotate');

// ---------- tiny HTTP client ----------

function request(method, reqPath, body, timeoutMs) {
  return new Promise((resolve) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({
      host: config.HOST,
      port: config.resolvePort(),
      path: reqPath,
      method: method,
      headers: data
        ? { 'Content-Type': 'application/json', 'Content-Length': data.length }
        : {},
    }, (res) => {
      let raw = '';
      // As readBody() does in server.js: a long answer arrives in chunks, and a
      // chunk that ended in the middle of a character put U+FFFD in the text of
      // a long card (issue #86). With an encoding set, the character is whole.
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch (_) { /* ignore */ }
        resolve({ ok: res.statusCode < 400, status: res.statusCode, json: json });
      });
    });
    req.on('error', () => resolve({ ok: false, status: 0, json: null, down: true }));
    req.setTimeout(timeoutMs || 4000, () => { req.destroy(); resolve({ ok: false, status: 0, json: null, down: true }); });
    if (data) req.write(data);
    req.end();
  });
}

// ---------- server lifecycle ----------

async function isHealthy() {
  const r = await request('GET', '/api/health', null, 500);
  return r.ok && r.json && r.json.ok;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function ensureServer() {
  if (await isHealthy()) return true;
  // Spawn detached so it outlives this short-lived hook/CLI process.
  try {
    if (!fs.existsSync(config.DATA_DIR)) fs.mkdirSync(config.DATA_DIR, { recursive: true });
    // Rotate before the open, while no server holds the file (lib/log-rotate.js).
    // rotate() never throws, so a log problem cannot stop the spawn.
    logRotate.rotate(config.logFile);
    const out = fs.openSync(config.logFile, 'a');
    const child = spawn(process.execPath, [config.serverPath], config.serverSpawnOptions(out));
    child.unref();
  } catch (err) {
    process.stderr.write('[status] could not spawn server: ' + err.message + '\n');
    return false;
  }
  // Poll for readiness (up to ~5s).
  for (let i = 0; i < 25; i++) {
    await sleep(200);
    if (await isHealthy()) return true;
  }
  return false;
}

// ---------- input helpers ----------

// `complete(data)`, when given, lets the read finish as soon as the input is
// whole rather than waiting for stdin to close. Hook input is one JSON object,
// and an object only parses once its closing brace has arrived, so "parses" is
// a safe test for "done". It matters for SessionEnd (issue #32): that hook runs
// under a 1.5 s budget by default, and a parent that is slow to close the pipe
// would otherwise spend up to 2.5 s of it here on the fallback timer.
function readStdin(complete) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => {
      data += d;
      if (complete && complete(data)) resolve(data);
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
    setTimeout(() => resolve(data), 2500).unref();
  });
}

function parsesAsObject(raw) {
  try { const v = JSON.parse(raw); return !!v && typeof v === 'object'; } catch (_) { return false; }
}

async function readHookInput() {
  const raw = await readStdin(parsesAsObject);
  try { return JSON.parse(raw); } catch (_) { return {}; }
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.slice(0, 2) === '--') {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.slice(0, 2) === '--') { out[key] = true; }
      else { out[key] = next; i++; }
    } else { out._.push(a); }
  }
  return out;
}

// The session id Claude Code exposes to Bash-run commands.
function envSessionId() {
  return process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || null;
}

// Resolve which card a Claude-facing subcommand should target (read-only).
async function resolveSession(args) {
  if (args.session) return args.session;
  if (envSessionId()) return envSessionId();
  const r = await request('GET', '/api/resolve?project=' + encodeURIComponent(process.cwd()));
  if (r.json && r.json.card) return r.json.card.id;
  return null;
}

// Like resolveSession, but if no card exists yet (e.g. a session that started
// before the hooks were installed, or one invoked via /status), create one so
// the update has somewhere to land.
//
// Returns null when the server deliberately refused to create a card — a
// session whose only prompts so far were skip-listed bookkeeping commands
// (see lib/skip-prompts.js) — rather than the id of a card that doesn't
// exist, so callers can report that plainly instead of a confusing 404 on
// the follow-up update.
async function resolveOrCreateSession(args) {
  // A session's own id (explicit flag or the env var Claude Code exposes)
  // uniquely identifies its card — it must win over cwd matching, otherwise a
  // new session in a folder that already has another session's card would
  // hijack it. Ensuring the card just touches it if it already exists.
  const id = args.session || envSessionId();
  if (id) {
    const r = await request('POST', '/api/cards', { session: id, project: process.cwd() });
    if (r.json && r.json.suppressed) return null;
    return id;
  }
  // No session id available (non-Claude-Code invocation): fall back to an
  // existing card for this cwd, else create a stable cwd-keyed one.
  const r = await request('GET', '/api/resolve?project=' + encodeURIComponent(process.cwd()));
  if (r.json && r.json.card) return r.json.card.id;
  const gen = folderSessionId(process.cwd());
  await request('POST', '/api/cards', { session: gen, project: process.cwd() });
  return gen;
}

function isUnder(child, parent) {
  const c = normalizePath(child);
  const p = normalizePath(parent);
  if (!c || !p) return false;
  return c === p || c.startsWith(p + '\\');
}

// ---------- subcommand handlers ----------

// Fires on the user's FIRST (and every) prompt. Creates the session's card the
// moment a real question is asked, so opening an empty chat never makes a
// ticket. Idempotent: after the first prompt it just refreshes the card.
async function hookUserPrompt() {
  const input = await readHookInput();
  const session = input.session_id;
  const cwd = input.cwd || process.cwd();

  // Bookkeeping commands (/git-commit-message and anything else on the skip
  // list) don't earn a card. Checked BEFORE ensureServer() so a session that
  // only ever runs one never even starts the dashboard.
  //
  // This also skips the refresh POST for sessions that already HAVE a card,
  // which is harmless: the Stop hook bumps their activity clock a moment later.
  const skipped = skipPrompts.match(input.prompt);
  if (skipped) {
    if (session) skipPrompts.record(session, skipped);
    // Tell the dashboard, so a session that already HAS a card gets tagged with
    // the command it just ran. Posted directly rather than through
    // ensureServer(): the whole point of this branch is that a bookkeeping
    // prompt must never start the server, so when nothing is listening the
    // request fails fast on ECONNREFUSED and the tag is simply lost. The
    // marker file record() just wrote is the durable half — if this session
    // goes on to real work, the tag arrives with skippedBefore instead.
    if (session) {
      const r = await request('POST', '/api/hook/skipped-command',
        { session: session, command: skipped, project: cwd }, 1500);
      // "no card yet" is the normal answer and says nothing. "rejected" means
      // the skip list holds a name this can't store, which is a configuration
      // mistake the user should be able to find — stderr, because a hook must
      // still exit 0 and must never write to stdout.
      if (r.json && r.json.reason === 'rejected') {
        process.stderr.write('[status] /' + skipped + ' is on the skip list but is not a ' +
          'storable command name, so the session was not tagged.\n');
      }
    }
    process.exit(0);
  }

  await ensureServer();
  if (session) {
    // One backward read of the transcript serves both answers (see
    // lib/transcript.js). The model may be empty on a session's very first
    // prompt, before any assistant line exists — hook-stop backfills it.
    // Title/slug/branch: the ai-title only exists after the first assistant
    // turn, so hook-stop is the reliable carrier; empty values never clobber
    // stored ones server-side.
    const { model, meta } = transcript.summarize(input.transcript_path);
    await request('POST', '/api/cards', {
      session, project: cwd, source: 'prompt', model,
      aiTitle: meta.aiTitle, slug: meta.slug, gitBranch: meta.gitBranch,
      transcriptPath: input.transcript_path || '',
      // Non-null only when earlier turns in this session were skipped. The
      // server ignores it unless this POST is the one that mints the card, so
      // a mid-session /git-commit-message never flags an established card.
      //
      // takeRecord() also DELETES the marker, and that must happen here, on
      // every real prompt, before this POST: the Stop route (server.js,
      // /api/hook/stop) reads a marker that is still there as "the last prompt
      // was skip-listed" and then records nothing for a Ready for Review or
      // custom-column card (issue #52). Move or drop this call and a real
      // reply after any /git-commit-message loses its "where it left off".
      skippedBefore: skipPrompts.takeRecord(session),
    });
  }
  process.exit(0);
}

// Legacy: kept for anyone wiring SessionStart, but no longer used by default.
async function hookSessionStart() {
  const input = await readHookInput();
  await ensureServer();
  const session = input.session_id;
  const cwd = input.cwd || process.cwd();
  if (session) {
    await request('POST', '/api/cards', { session, project: cwd, source: input.source || 'startup' });
  }
  process.exit(0);
}

async function hookStop() {
  const input = await readHookInput();
  await ensureServer();
  const session = input.session_id;
  if (session) {
    // One read of the transcript for all three (see lib/transcript.js).
    const { lastText: leftOff, model, meta } = transcript.summarize(input.transcript_path, 280);
    await request('POST', '/api/hook/stop', {
      session, leftOff, model,
      aiTitle: meta.aiTitle, slug: meta.slug, gitBranch: meta.gitBranch,
      transcriptPath: input.transcript_path || '',
    });
  }
  process.exit(0);
}

async function hookPostEdit() {
  const input = await readHookInput();
  const session = input.session_id;
  const cwd = input.cwd || process.cwd();
  const filePath = input.tool_input && (input.tool_input.file_path || input.tool_input.path);
  // Only act on external edits; in-project edits exit fast (keeps per-edit cost low).
  if (session && filePath && !isUnder(filePath, cwd)) {
    await ensureServer();
    await request('POST', '/api/cards/' + encodeURIComponent(session) + '/external-edit', { file: filePath });
  }
  process.exit(0);
}

// Deliberately does NOT call ensureServer() (issue #32). Claude Code gives the
// whole SessionEnd phase 1.5 s by default and kills the hook when it runs out,
// and ensureServer() on a down server is a spawn plus up to 5 s of polling —
// the hook used to die there, before its POST, and the card never left "idle".
// Starting the dashboard just to write one timestamp was never worth it anyway.
//
// So: one POST with a timeout well inside the budget, and if it did not
// succeed — nothing answered (server down, or too slow), or the server answered
// with an error status — a marker file the server applies when it next runs;
// see lib/pending-ends.js. An error status counts too: a 500 can come from
// before markSessionEnded() ran, and treating it as delivered lost the end. A
// timeout or error can also follow an end the server did apply; the marker is
// then a no-op, because markSessionEnded() leaves an already-ended card alone.
async function hookSessionEnd() {
  const input = await readHookInput();
  const session = input.session_id;
  if (session) {
    const at = new Date().toISOString();
    const r = await request('POST', '/api/hook/session-end', { session }, 900);
    if (!r.ok) pendingEnds.write(session, at);
  }
  process.exit(0);
}

async function claudeUpdate(fields, label) {
  const args = parseArgs(process.argv.slice(3));
  await ensureServer();
  const session = await resolveOrCreateSession(args);
  if (!session) {
    process.stderr.write('[status] No card created: this session has only run skip-listed ' +
      'bookkeeping commands (e.g. /git-review, /git-commit-message) so far — see ' +
      'lib/skip-prompts.js. If real work follows, the next prompt will create the card.\n');
    process.exit(1);
  }
  // Merge CLI-provided text into the update.
  if ('headline' in args && typeof args.headline === 'string') fields.headline = args.headline;
  if ('body' in args && typeof args.body === 'string') fields.body = args.body;
  if ('bullet' in args && typeof args.bullet === 'string') fields.appendBullet = args.bullet;

  const r = await request('POST', '/api/cards/' + encodeURIComponent(session), fields);
  if (!r.ok) {
    process.stderr.write('[status] update failed (' + r.status + ').\n');
    process.exit(1);
  }
  process.stdout.write('[status] ' + label + ' — card ' + session + '\n');
  process.exit(0);
}

// `status.js end`: the session marks its own card ended (issue #33). Read-only
// resolution, not resolveOrCreateSession(): a session with no card has nothing
// to end, and minting a card only to end it would put a ticket on the board for
// a session that never earned one.
//
// The dashboard setting is off by default. A refusal on that ground exits 0
// with a plain sentence, because it is not a failure Claude should retry or
// report as an error — the user simply has not opted in.
//
// Run it LAST: every other subcommand goes through POST /api/cards, whose
// upsert treats any write as the session resuming and clears the end.
//
// The session must be named (--session, or CLAUDE_CODE_SESSION_ID); there is
// no cwd fallback here, unlike resolveSession(). The fallback returns the
// most recently active card in the folder, which with two sessions open in
// one project is as likely to be the OTHER one — and ending a live session's
// card by mistake is worse than ending nothing.
async function claudeEnd() {
  const args = parseArgs(process.argv.slice(3));
  const session = args.session || envSessionId();
  if (!session) {
    process.stderr.write('[status] Not ended: no session id. Pass --session, or run this from ' +
      'inside a Claude Code session (CLAUDE_CODE_SESSION_ID).\n');
    process.exit(1);
  }
  await ensureServer();
  const r = await request('POST', '/api/cards/' + encodeURIComponent(session) + '/self-end');
  if (r.json && r.json.disabled) {
    process.stdout.write('[status] Not ended: the dashboard setting "Let sessions mark themselves ' +
      'ended" is off. Nothing else to do; do not retry.\n');
    process.exit(0);
  }
  if (r.status === 404) {
    process.stderr.write('[status] No card found for session ' + session + ', so there is nothing to end.\n');
    process.exit(1);
  }
  if (!r.ok) {
    process.stderr.write('[status] end failed (' + r.status + ').\n');
    process.exit(1);
  }
  process.stdout.write('[status] Session marked ended — card ' + session +
    '. A later prompt in this session reopens it.\n');
  process.exit(0);
}

// ---------- issue (the Issues tab, issue #48) ----------
//
// Sessions add what they find here instead of only mentioning it in chat. Rich
// content (drafts, evidence, a starter prompt) comes in a JSON file, which the
// session writes with its Write tool: multi-line text survives that intact,
// where shell quoting would not. One-line fields can also go as flags.
//
// There is no delete: removing an item is the user's, from the tab, the same
// way Done is the user's on the board.

// One-line fields a flag may set. Multi-line fields go through --file.
const ISSUE_FLAG_FIELDS = ['kind', 'title', 'repo', 'repoUrl', 'product', 'slug', 'foundIn', 'severity',
  'severityLevel', 'cvss', 'bounty', 'bountyProgram', 'bountyUrl',
  'class', 'auth', 'cve', 'cveEligible', 'trackingId', 'fixedIn', 'reportedAt', 'deadline', 'status', 'note',
  'draftPath', 'localRepo', 'issueUrl', 'prUrl', 'advisoryUrl', 'channel', 'channelUrl', 'triage', 'id',
  // The pull request list (issue #49). prUrls is one flag with a space between
  // the links, because parseArgs() keeps only the last of a repeated flag.
  // addPrUrl is an instruction to the server, not a stored field.
  'prUrls', 'addPrUrl',
  // Not a stored field: a role links the calling session to the item in the
  // same write (issue #54). The server refuses it when there is no session.
  'role'];

function readJsonFile(file) {
  let text;
  try { text = fs.readFileSync(path.resolve(file), 'utf8'); } catch (err) {
    return { error: 'cannot read ' + file + ': ' + err.message };
  }
  try { return { value: JSON.parse(text.replace(/^﻿/, '')) }; } catch (err) {
    return { error: file + ' is not valid JSON: ' + err.message };
  }
}

function issueFlags(args) {
  const out = {};
  for (const key of ISSUE_FLAG_FIELDS) {
    // Flags in either spelling: --found-in, --foundIn. Whichever spelling was
    // given wins, whatever its type: testing for a string first sent a bare
    // --cveEligible (true) to the kebab key, which was absent, and the flag
    // was dropped (PR #70 review).
    const kebab = key.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
    const v = args[key] !== undefined ? args[key] : args[kebab];
    if (typeof v === 'string') out[key] = v;
    // parseArgs() reads a bare flag as true. For the one yes/no field that
    // means yes; for a text field a bare flag has no value and is left out,
    // as before, rather than clearing the field.
    else if (v === true && key === 'cveEligible') out[key] = 'yes';
  }
  return out;
}

// True when `body` asked to link a session with a role and the item the server
// returned has no such link. A server older than the role feature drops the
// unknown `role` key, still writes the rest, and answers 200, so without this
// check the CLI reported success for a link that was never made (PR #73
// review). A role the server refused never gets here: that is a 400.
function roleLinkMissing(body, issue) {
  const role = body && typeof body.role === 'string' ? body.role.trim().toLowerCase() : '';
  // Trimmed, as cleanLink() does on the server: a --session with spaces is
  // stored trimmed, and comparing the raw value gave a false "restart the
  // server" after a write that worked (PR #73 review, round 2).
  const session = body && typeof body.session === 'string' ? body.session.trim() : '';
  if (!role || !session) return false;
  const links = issue && Array.isArray(issue.sessions) ? issue.sessions : [];
  return !links.some((l) => l && l.session === session && l.role === role);
}

const ROLE_IGNORED = 'the server did not store the session link (--role). It is probably older than ' +
  'this CLI: restart it (stop the process in data/server.pid, then run ensure-server).';

// The same check for the pull request list (issue #49), for the same reason: a
// server from before the list drops prUrls and addPrUrl and answers 200. Every
// item with a link has a prUrls list on a server that knows the key.
function prUrlsIgnored(body, issue) {
  const sent = [body && body.prUrls, body && body.addPrUrl].some((v) => v && v.length);
  return sent && !(issue && Array.isArray(issue.prUrls));
}

const PR_URLS_IGNORED = 'the server did not store the pull request links (--pr-urls, --add-pr-url). It is ' +
  'probably older than this CLI: restart it (stop the process in data/server.pid, then run ensure-server).';

// And for the CVSS vector, which such a server drops the same way.
function cvssIgnored(body, issue) {
  return !!(body && typeof body.cvss === 'string' && body.cvss.trim()) && !(issue && issue.cvss);
}

const CVSS_IGNORED = 'the server did not store the CVSS vector (--cvss). It is probably older than ' +
  'this CLI: restart it (stop the process in data/server.pid, then run ensure-server).';

// The same three choices as the tab's CVE filter, as a filter callback, or
// null for anything else. "hunt" is the working list: marked eligible and no
// CVE id recorded yet. An own-key lookup: a plain `table[choice]` also found
// Object.prototype members, so `--cve constructor` returned the whole list
// and `--cve __proto__` made filter() throw (PR #70 review).
const CVE_FILTERS = {
  eligible: (i) => !!i.cveEligible,
  hunt: (i) => !!i.cveEligible && !i.cve,
  unmarked: (i) => !i.cveEligible,
};
function cveFilter(choice) {
  return typeof choice === 'string' && Object.prototype.hasOwnProperty.call(CVE_FILTERS, choice)
    ? CVE_FILTERS[choice] : null;
}

// Who made the change, for the item's history. A session sends its id; with no
// session and no --by (a person at a terminal), the entry says "cli" rather
// than nothing. A by or session inside the --file JSON (`body`) still counts.
function issueWho(args, body) {
  const who = {};
  if (typeof args.by === 'string') who.by = args.by;
  const s = args.session || envSessionId();
  if (s) who.session = s;
  const fromBody = body && typeof body === 'object' && (body.by || body.session);
  if (!who.by && !who.session && !fromBody) who.by = 'cli';
  return who;
}

function fail(msg) {
  process.stderr.write('[status] ' + msg + '\n');
  process.exit(1);
}

async function issueCommand() {
  const sub = process.argv[3];
  const args = parseArgs(process.argv.slice(4));
  await ensureServer();

  if (sub === 'add') {
    let items = [issueFlags(args)];
    if (typeof args.file === 'string') {
      const r = readJsonFile(args.file);
      if (r.error) fail(r.error);
      const list = Array.isArray(r.value) ? r.value : [r.value];
      // Flags fill in what the file leaves out (a --status for a whole batch).
      items = list.map((item) => Object.assign({}, issueFlags(args), item));
    }
    let failed = 0;
    for (const item of items) {
      const body = Object.assign({}, item, issueWho(args, item));
      const r = await request('POST', '/api/issues', body);
      if (r.ok && r.json && r.json.issue) {
        process.stdout.write('[status] added ' + r.json.issue.id + ' (' + r.json.issue.status + ') — ' + r.json.issue.title + '\n');
        if (roleLinkMissing(body, r.json.issue)) {
          failed++;
          process.stderr.write('[status] ' + r.json.issue.id + ': ' + ROLE_IGNORED + '\n');
        }
        if (prUrlsIgnored(body, r.json.issue)) {
          failed++;
          process.stderr.write('[status] ' + r.json.issue.id + ': ' + PR_URLS_IGNORED + '\n');
        }
        if (cvssIgnored(body, r.json.issue)) {
          failed++;
          process.stderr.write('[status] ' + r.json.issue.id + ': ' + CVSS_IGNORED + '\n');
        }
      } else {
        failed++;
        const title = item && item.title ? ' "' + String(item.title).slice(0, 60) + '"' : '';
        process.stderr.write('[status] not added' + title + ': ' + ((r.json && r.json.error) || ('HTTP ' + r.status)) + '\n');
      }
    }
    process.exit(failed ? 1 : 0);
  }

  if (sub === 'set') {
    const id = args._[0];
    if (!id) fail('usage: status.js issue set <id> [--status …] [--note "…"] [--file patch.json]');
    let patch = issueFlags(args);
    if (typeof args.file === 'string') {
      const r = readJsonFile(args.file);
      if (r.error) fail(r.error);
      if (!r.value || typeof r.value !== 'object' || Array.isArray(r.value)) fail(args.file + ' must hold one JSON object.');
      patch = Object.assign({}, r.value, patch);
    }
    const body = Object.assign(patch, issueWho(args, patch));
    const r = await request('POST', '/api/issues/' + encodeURIComponent(id), body);
    if (!r.ok) fail('not changed: ' + ((r.json && r.json.error) || ('HTTP ' + r.status)));
    process.stdout.write('[status] ' + (r.json.unchanged ? 'no change to ' : 'updated ') + id + ' (' + r.json.issue.status + ')\n');
    if (roleLinkMissing(body, r.json.issue)) fail(id + ': ' + ROLE_IGNORED);
    if (prUrlsIgnored(body, r.json.issue)) fail(id + ': ' + PR_URLS_IGNORED);
    if (cvssIgnored(body, r.json.issue)) fail(id + ': ' + CVSS_IGNORED);
    process.exit(0);
  }

  if (sub === 'list' || sub === 'statuses') {
    const archived = sub === 'list' && args.archived !== undefined;
    const r = await request('GET', '/api/issues' + (archived ? '?archived=1' : ''));
    if (!r.ok || !r.json) fail('could not read the issues (HTTP ' + r.status + ').');
    if (sub === 'statuses') {
      for (const kind of r.json.kinds) {
        process.stdout.write(kind + ': ' + r.json.statuses[kind].map((s) => s.key + ' (' + s.label + ')').join(', ') + '\n');
      }
      process.exit(0);
    }
    // A server from before the archive ignores ?archived=1 and sends every item.
    if (archived && !Array.isArray(r.json.archivable)) {
      fail('the server has no archive. It is probably older than this CLI: restart it (stop the process in data/server.pid, then run ensure-server).');
    }
    // On stderr and before the output, so that --json has it too and stdout
    // stays what a script can read. A session that looks for an earlier item
    // must know that there are others.
    if (!archived && r.json.archivedCount) {
      process.stderr.write('[status] ' + r.json.archivedCount + ' archived left out (issue list --archived shows them)\n');
    }
    let list = r.json.issues;
    if (typeof args.kind === 'string') list = list.filter((i) => i.kind === args.kind);
    // --project matches the repo or, for an item with no repo, the slug: the
    // same grouping as the tab's Project filter.
    if (typeof args.project === 'string') {
      const p = args.project.toLowerCase();
      list = list.filter((i) => String(i.repo || i.slug || '').toLowerCase() === p);
    }
    if (typeof args.bounty === 'string') {
      list = list.filter((i) => (args.bounty === 'none' ? !i.bounty : i.bounty === args.bounty));
    }
    if (args.cve !== undefined) {
      const keep = cveFilter(args.cve);
      if (!keep) fail('--cve must be eligible, hunt or unmarked.');
      list = list.filter(keep);
    }
    if (args.triage === true) list = list.filter((i) => !!i.triage);
    const rank = (keys, k) => { const n = keys.indexOf(k); return n < 0 ? keys.length : n; };
    const sevKeys = (r.json.severities || []).map((s) => s.key);
    const bountyKeys = ['eligible', 'maybe', undefined, 'ineligible'];
    if (args.sort === 'severity') {
      list = list.slice().sort((a, b) => rank(sevKeys, a.severityKey) - rank(sevKeys, b.severityKey));
    } else if (args.sort === 'bounty') {
      list = list.slice().sort((a, b) => rank(bountyKeys, a.bounty) - rank(bountyKeys, b.bounty)
        || rank(sevKeys, a.severityKey) - rank(sevKeys, b.severityKey));
    } else if (args.sort !== undefined && args.sort !== 'updated') {
      fail('--sort must be updated, severity or bounty.');
    }
    process.stdout.write(args.json ? jsonText(list) : issueListText(list));
    process.exit(0);
  }

  // Issue #54. `link` records that this session worked on the item, and as
  // what; `notes` prints what every linked session left on its card, so a new
  // session can pick up an item without reading old transcripts.
  if (sub === 'link') {
    const id = args._[0];
    if (!id) fail('usage: status.js issue link <id> [--role discovered|verified|fixing|reviewed|reported|mentioned] [--note "…"]');
    const session = typeof args.session === 'string' ? args.session : envSessionId();
    if (!session) fail('no session id: run this inside a Claude Code session, or pass --session <id>.');
    const body = Object.assign({ session: session }, issueWho(args, {}));
    if (typeof args.role === 'string') body.role = args.role;
    if (typeof args.note === 'string') body.note = args.note;
    const r = await request('POST', '/api/issues/' + encodeURIComponent(id) + '/sessions', body);
    if (!r.ok) fail('not linked: ' + ((r.json && r.json.error) || ('HTTP ' + r.status)));
    process.stdout.write('[status] ' + (r.json.unchanged ? 'already linked to ' : 'linked to ') + id +
      ' as ' + (body.role || 'mentioned') + '\n');
    process.exit(0);
  }

  if (sub === 'notes') {
    const id = args._[0];
    if (!id) fail('usage: status.js issue notes <id>');
    const r = await request('GET', '/api/issues/' + encodeURIComponent(id) + '/notes');
    if (!r.ok || !r.json) fail((r.json && r.json.error) || ('HTTP ' + r.status));
    process.stdout.write(args.json ? jsonText(r.json) : issueNotesText(r.json));
    process.exit(0);
  }

  if (sub === 'show' || sub === 'prompt') {
    const id = args._[0];
    if (!id) fail('usage: status.js issue ' + sub + ' <id>');
    const r = await request('GET', '/api/issues/' + encodeURIComponent(id));
    if (!r.ok || !r.json) fail((r.json && r.json.error) || ('HTTP ' + r.status));
    if (sub === 'show') { process.stdout.write(jsonText(r.json.issue)); process.exit(0); }
    if (!r.json.issue.starterPrompt) fail(id + ' has no starter prompt yet.');
    process.stdout.write(block(r.json.issue.starterPrompt) + '\n');
    process.exit(0);
  }

  fail('usage: status.js issue <add|set|link|notes|list|show|prompt|statuses> — see the header of bin/status.js');
}

// ---------- search (issue #69) ----------

const SEARCH_USAGE = 'usage: status.js search <words> [--all | --project <folder>] ' +
  '[--kind card|issue|project] [--limit N] [--json]';
// Each flag, and whether it takes a value.
const SEARCH_FLAGS = { all: false, json: false, kind: true, limit: true, project: true, session: true };

// Not parseArgs(): that reads the word after any flag as its value, so
// `search --all upload limit` would search for "limit" only. The other
// subcommands depend on that rule (`--headline "…"`), so this one has a parser
// that knows which flags take a value. A flag it does not know is an error:
// `--projects x` read as a word, or dropped, would answer another question
// than the one asked. Everything after a bare `--` is words.
function searchArgs(argv) {
  const out = {};
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { words.push(...argv.slice(i + 1)); break; }
    if (a.slice(0, 2) !== '--') { words.push(a); continue; }
    const key = a.slice(2);
    if (!Object.prototype.hasOwnProperty.call(SEARCH_FLAGS, key)) return { error: 'unknown option ' + a + '. ' + SEARCH_USAGE };
    if (!SEARCH_FLAGS[key]) { out[key] = true; continue; }
    const value = argv[++i];
    if (value === undefined || !value.trim() || value.slice(0, 2) === '--') return { error: a + ' needs a value. ' + SEARCH_USAGE };
    out[key] = value;
  }
  out.q = words.join(' ').trim();
  if (!out.q) return { error: SEARCH_USAGE };
  if (out.all && out.project) return { error: 'use --all or --project, not both.' };
  return out;
}

// The folder to search when neither --project nor --all is given: the one on
// this session's card, because a session often runs a command from a
// sub-folder or from another folder entirely. GET /api/resolve and not
// resolveOrCreateSession(): a search must not put a card on the board or
// reopen an ended one. With no card, the current folder as it is.
async function searchFolder(session, cwd) {
  if (session) {
    const r = await request('GET', '/api/resolve?session=' + encodeURIComponent(session));
    const card = r.json && r.json.card;
    if (card && typeof card.project === 'string' && card.project.trim()) return card.project;
  }
  return cwd;
}

// Stored text on one line of a terminal: line breaks, tabs (they separate the
// columns) and control characters (an escape sequence can move the cursor)
// become spaces, and a long title is cut. By code point, so an emoji is never
// cut in half.
const MAX_SEARCH_TITLE = 100;
function cell(value) {
  return String(value).replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
}
function clip(text, max) {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : text;
}

// The day in the machine's own time zone, as the board shows it.
function localDay(iso) {
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

function searchLine(r) {
  const state = r.kind === 'card' ? (r.archived ? 'archived' : r.column)
    : r.kind === 'issue' ? r.issueKind + ', ' + r.status + (r.archived ? ', archived' : '')
      : r.sessions + (r.sessions === 1 ? ' session' : ' sessions');
  // A project's only id is its folder, which has its own column.
  return [r.kind, r.kind === 'project' ? '' : r.id, r.at ? localDay(r.at) : '', state, r.project || r.repo || '']
    .map((v) => cell(v) || '-').concat(clip(cell(r.title), MAX_SEARCH_TITLE) || '(no title)').join('\t');
}

// What to print when nothing matched. It names the folder, because the reader
// did not always choose it, and says how to look further. When no session
// ever ran in that folder, a parent folder that has sessions is offered and
// not searched: a parent is often a folder that holds many projects, and a
// search must not reach another project unless it is asked to.
async function noResults(q, folder) {
  const head = 'No results for "' + cell(q) + '" in ';
  if (!folder) return head + 'any project.\n';
  let text = head + folder + '.\n';
  const r = await request('GET', '/api/projects/summary');
  const folders = ((r.json && r.json.projects) || []).map((p) => p.project);
  if (folders.length && !folders.some((f) => normalizePath(f) === normalizePath(folder))) {
    const parent = folders.filter((f) => isUnder(folder, f)).sort((a, b) => normalizePath(b).length - normalizePath(a).length)[0];
    text += 'No session has worked in that folder.' +
      (parent ? ' To search the parent folder that has sessions, add --project "' + parent + '".' : '') + '\n';
  }
  return text + 'To search every project, add --all.\n';
}

// args: what searchArgs() returned. ctx: { cwd, session }. Returns { text } to
// print or { error }. Apart from main() so a test can run it against its own
// server without ensureServer().
async function runSearch(args, ctx) {
  const params = new URLSearchParams({ q: args.q });
  let folder = null;
  if (args.all) params.set('all', '1');
  else {
    folder = args.project ? path.resolve(ctx.cwd, args.project) : await searchFolder(args.session || ctx.session, ctx.cwd);
    params.set('project', folder);
  }
  if (args.kind) params.set('kind', args.kind);
  if (args.limit) params.set('limit', args.limit);
  const r = await request('GET', '/api/search?' + params.toString());
  if (r.down) return { error: 'the dashboard server did not answer.' };
  if (r.status === 404) {
    return { error: 'the running server has no search. It is older than this CLI: restart it ' +
      '(stop the process in data/server.pid, then run ensure-server).' };
  }
  if (!r.ok || !r.json) return { error: (r.json && r.json.error) || ('HTTP ' + r.status) };
  if (args.json) return { text: jsonText(r.json) };
  const list = r.json.results;
  if (!list.length) return { text: await noResults(args.q, folder) };
  const more = r.json.total > list.length
    ? '(' + list.length + ' of ' + r.json.total + ' results. Add a word, or use --limit.)\n' : '';
  return { text: list.map(searchLine).join('\n') + '\n' + more };
}

async function searchCommand() {
  const args = searchArgs(process.argv.slice(3));
  if (args.error) fail(args.error);
  await ensureServer();
  const r = await runSearch(args, { cwd: process.cwd(), session: envSessionId() });
  if (r.error) fail(r.error);
  process.stdout.write(r.text);
  process.exit(0);
}

// ---------- card (issue #86) ----------
//
// `card show <id>` prints one card in full, so that a session can read what an
// earlier session did after `search` has found it. It only reads. Do not add a
// `card` command that writes: `set` and the others are how a session changes its
// card, and the note is the user's alone (see upsertSession() in lib/store.js).

const CARD_USAGE = 'usage: status.js card show <id> [--json]';

// Not parseArgs(), for the reason searchArgs() gives: that reads the word after
// a flag as its value, so `card show --json <id>` would have no id. A second id
// is an error and not ignored, because the reader would take the one card that
// was printed for the answer to both.
function cardArgs(argv) {
  const words = [];
  let json = false;
  for (const a of argv) {
    if (a === '--json') json = true;
    else if (a.slice(0, 2) === '--') return { error: 'unknown option ' + a + '. ' + CARD_USAGE };
    else words.push(a);
  }
  if (words[0] !== 'show' || words.length !== 2 || !words[1].trim()) return { error: CARD_USAGE };
  return { id: words[1], json: json };
}

// A stored value as text. The board file can be edited by hand, and String()
// throws on a value such as { "toString": null }, so what is not text is
// nothing: one such field must not keep the rest of the card from the reader.
function str(v) { return typeof v === 'string' ? v : ''; }

// Stored text that keeps its lines, for a terminal. cell() is for one line and
// makes a space of every control character. Here a line break stays, whichever
// way it was written: a bare \r left as it is would send the cursor back to the
// start of the line, and the text after it would hide the text before it. The
// indent of the first line stays too, because a body is often a list.
function block(value) {
  return str(value).replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, ' ')
    .replace(/^\n+/, '').trimEnd();
}

// JSON.stringify() escapes the control characters below U+0020 and lets the
// ones from U+007F to U+009F through. U+009B starts an escape sequence in some
// terminals, so those are escaped here. The parsed value is the same.
function jsonText(value) {
  return JSON.stringify(value, null, 2).replace(/[\u007f-\u009f\u2028\u2029]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + '\n';
}

// What `issue list` and `issue notes` print (issue #98). The text of an item
// comes from anywhere: a session pastes the output of a program or somebody
// else's bug report into it, and the store keeps every character. Printed as
// it was, an escape sequence in it could move the cursor and hide other lines.
// Functions of their own so that a test can read the text: issueCommand()
// starts the server and exits.
function issueListText(list) {
  if (!list.length) return '(no items)\n';
  return list.map((i) => [i.id, i.kind, i.status, i.severityKey || '-', i.bounty || '-',
    i.repo || i.slug || i.product || '-', (i.triage ? '⚑ ' : '') + i.title].map(cell).join('\t') + '\n').join('');
}
function issueNotesText(json) {
  const blocks = json.sessions.map((s) => block(s.text));
  return cell(json.title) + ' (' + cell(json.id) + ')\n' +
    (blocks.length ? blocks.map((b) => '\n---\n' + b).join('\n') : '\nNo session is linked to this item.') + '\n';
}

// The day and the time in the machine's own time zone, as localDay() gives the
// day, or '' for a value that is not a time.
function localTime(iso) {
  const d = new Date(str(iso));
  if (Number.isNaN(d.getTime())) return '';
  const two = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) + ' ' + two(d.getHours()) + ':' + two(d.getMinutes());
}

// The card as text. The words are those of sessionNotesText() in server.js
// (what `issue notes` prints), so that the two read alike, except for the note:
// "Your note" is right for text that the user copies from the page, and wrong
// here, where the reader is most often a session. The two are not one function
// because that one runs in the server, for a row that has roles and link notes
// and no dates. An empty field has no line.
function cardText(card) {
  const lines = [cell(str(card.headline)) || cell(str(card.autoTitle)) || '(no title)'];
  // The two states are said here, and not only by their dates below, because a
  // date that cannot be read has no line.
  lines.push('Session: ' + cell(str(card.id)) + (card.archived ? ', archived' : '') + (card.sessionEndedAt ? ', ended' : ''));
  const folder = cell(str(card.project));
  const branch = cell(str(card.gitBranch));
  for (const [label, value] of [
    // A card with no folder has the label "(unknown)", which says nothing.
    ['Project', folder && cell(str(card.projectLabel))],
    ['Folder', folder && folder + (branch ? ' (branch ' + branch + ')' : '')],
    ['Column', cell(str(card.columnLabel))],
    ['Started', localTime(card.createdAt)],
    ['Last active', localTime(card.lastActiveAt)],
    ['Session ended', localTime(card.sessionEndedAt)],
    ['Archived', localTime(card.archivedAt)],
  ]) if (value) lines.push(label + ': ' + value);
  const leftOff = card.leftOff || {};
  for (const [label, value, at] of [
    ['Card text', card.body],
    ['The user\'s note', card.userNote, card.userNoteAt],
    ['Where it left off', leftOff.text, leftOff.at],
  ]) {
    const text = block(value);
    const when = localTime(at);
    if (text) lines.push('', label + (when ? ' (' + when + ')' : '') + ':', text);
  }
  return lines.join('\n') + '\n';
}

// args: what cardArgs() returned. Returns { text } to print or { error }. Apart
// from cardCommand() for the reason runSearch() is apart from searchCommand().
//
// Three reads, and no route of its own. GET /api/resolve?session= answers with
// the whole card, from the board or the archive, and it came with the search
// (issue #69), so a server that found the id can also print the card. The card
// holds a column key and the name the folder had, so the column labels and the
// names the user gave to projects come from the routes that have them. When
// one of those two fails, the stored value is printed: the text is what the
// reader asked for. Never resolveOrCreateSession(): it makes a card, counts as
// activity, and reopens an ended session.
async function runCard(args) {
  const r = await request('GET', '/api/resolve?' + new URLSearchParams({ session: args.id }));
  if (r.down) return { error: 'the dashboard server did not answer.' };
  if (!r.ok || !r.json) return { error: (r.json && r.json.error) || ('HTTP ' + r.status) };
  const stored = r.json.card;
  if (!stored) {
    // A server from before the search does not know ?session= and answers "no
    // card" for every id. Its missing search route is what tells it apart: one
    // that has the route refuses this request with a 400.
    if ((await request('GET', '/api/search')).status === 404) {
      return { error: 'the running server cannot find a card by its id. It is older than this CLI: restart it ' +
        '(stop the process in data/server.pid, then run ensure-server).' };
    }
    return { error: 'no card with id "' + cell(args.id) + '" on the board or in the archive. ' +
      'For an item of the Issues tab, use: status.js issue show <id>' };
  }
  const [columns, projects] = await Promise.all([request('GET', '/api/columns'), request('GET', '/api/projects/summary')]);
  const column = ((columns.json && columns.json.columns) || []).find((c) => c.key === stored.column);
  const folder = normalizePath(str(stored.project));
  const project = folder && ((projects.json && projects.json.projects) || []).find((p) => normalizePath(p.project) === folder);
  const card = Object.assign({}, stored, {
    // As the board and the archive show it (withProjectMeta() in lib/store.js).
    projectLabel: project ? project.projectLabel : stored.projectLabel,
    columnLabel: column ? column.label : stored.column,
    // Only archiveCard() sets the date, and every way back to the board clears it.
    archived: !!stored.archivedAt,
  });
  return { text: args.json ? jsonText(card) : cardText(card) };
}

async function cardCommand() {
  const args = cardArgs(process.argv.slice(3));
  if (args.error) fail(args.error);
  await ensureServer();
  const r = await runCard(args);
  if (r.error) fail(r.error);
  // Exit when the text is written, not before: a card can be longer than what
  // a pipe takes at once, and process.exit() drops what is still waiting.
  process.stdout.write(r.text, () => process.exit(0));
}

async function main() {
  const cmd = process.argv[2];
  switch (cmd) {
    case 'hook-user-prompt': return hookUserPrompt();
    case 'hook-session-start': return hookSessionStart();
    case 'hook-stop': return hookStop();
    case 'hook-post-edit': return hookPostEdit();
    case 'hook-session-end': return hookSessionEnd();

    case 'set': return claudeUpdate({ column: 'working', auto: false }, 'Working');
    case 'note': return claudeUpdate({ auto: false }, 'noted');
    case 'needs-input': return claudeUpdate({ column: 'needs_input', auto: false }, 'Needs Input');
    case 'done-for-review': return claudeUpdate({ column: 'task_completed', auto: false }, 'Ready for Review');
    case 'end': return claudeEnd();
    case 'issue': return issueCommand();
    case 'search': return searchCommand();
    case 'card': return cardCommand();

    case 'ensure-server': {
      const ok = await ensureServer();
      process.stdout.write(ok ? ('[status] server up at ' + config.baseUrl() + '\n')
                               : '[status] server did NOT come up\n');
      process.exit(ok ? 0 : 1);
      return;
    }
    case 'url':
      process.stdout.write(config.baseUrl() + '\n');
      process.exit(0);
      return;
    case 'whoami': {
      const session = await resolveSession(parseArgs(process.argv.slice(3)));
      process.stdout.write((session || '(none)') + '\n');
      process.exit(0);
      return;
    }
    default:
      process.stderr.write('Usage: status.js <hook-user-prompt|hook-stop|hook-post-edit|hook-session-end|' +
        'set|note|needs-input|done-for-review|end|issue|search|card|ensure-server|url|whoami> [--flags]\n');
      process.exit(1);
  }
}

// Run only as the command. A test can then require this file for its pure
// helpers without starting a hook, a request or the server: the same split
// server.js makes with createServer() and main().
if (require.main === module) main();

module.exports = { parseArgs, issueFlags, cveFilter, roleLinkMissing, searchArgs, runSearch, cardArgs, runCard, issueListText, issueNotesText, block, jsonText };
