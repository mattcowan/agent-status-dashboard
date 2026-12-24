'use strict';

// The Issues tab (issue #48): bugs, upstream bugs and security reports that
// sessions find while they work, tracked in one place instead of in each
// project's private notes and chat history.
//
// Two halves, like lib/project-meta.js + lib/store.js but in one file because
// nothing else shares them:
//
//   * pure validation (cleanPatch / loadIssue), testable without a port;
//   * IssueStore, which owns data/issues.json with the same debounced atomic
//     save and "backed up, not lost" load the board uses.
//
// The store is deliberately NOT part of lib/store.js. The board is rewritten on
// every prompt of every session; this file changes a few times a day. Keeping
// them apart means a bug here can never cost the user their board, and the
// board's save path stays exactly as it was.
//
// PRIVACY. Items hold unreported vulnerability details, PoC paths and client
// project names. data/ is gitignored (CLAUDE.md constraint 4), the server is
// loopback only, and nothing here ever talks to GitHub: the tab builds links
// for the USER to open, it never posts. A security item is further kept away
// from every public link builder in public/app.js — see the security branch of
// issueActions().

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const { cleanLinks } = require('./project-meta');
const cvss = require('./cvss');
const { retryDelay } = require('./save-retry');

const DEFAULT_FILE = path.join(__dirname, '..', 'data', 'issues.json');

// bug: a bug in a project we work in (GatherPress), not yet reported there.
// upstream: a bug in a project another team owns that our work runs into.
// security: a vulnerability. Only security items are kept off public links.
const KINDS = ['bug', 'upstream', 'security'];

// A bug and an upstream bug take the same road: an issue on GitHub, then a fix
// pull request. One list, so the two cannot drift.
const GITHUB_FLOW = [
  { key: 'found', label: 'Found' },
  { key: 'verified', label: 'Verified' },
  { key: 'drafted', label: 'Issue drafted, not filed' },
  { key: 'fix-ready', label: 'Fix ready, not submitted' },
  { key: 'filed', label: 'Issue filed' },
  { key: 'pr-open', label: 'PR open' },
  { key: 'merged', label: 'Merged' },
  { key: 'closed', label: 'Closed' },
];

// Statuses per kind, in the order the select lists them. An item's status must
// be one of its kind's keys. The order is a suggestion of the usual path, not
// a state machine: an upstream fix is often ready before its issue is filed
// ("Fix ready, not submitted"), so nothing enforces a sequence.
//
// MIRRORED in public/app.js only through GET /api/issues, which sends this
// table, so there is nothing to keep in step by hand.
const STATUSES = {
  bug: GITHUB_FLOW,
  upstream: GITHUB_FLOW,
  security: [
    { key: 'found', label: 'Found' },
    { key: 'verified', label: 'Verified' },
    { key: 'drafted', label: 'Report drafted, not sent' },
    { key: 'reported', label: 'Reported' },
    { key: 'acknowledged', label: 'Acknowledged' },
    { key: 'fixed', label: 'Fixed' },
    { key: 'disclosed', label: 'Disclosed' },
    { key: 'closed', label: 'Closed' },
  ],
};
// Statuses that mean "nothing left to do". The tab's count and its "Open"
// filter leave these out. 'fixed' is NOT here: a vendor fix still leaves the
// disclosure (or a local update) to do.
const DONE_STATUSES = new Set(['merged', 'closed', 'disclosed']);

// The items the user can put in the archive: the done ones, and a security
// item that is Fixed. Fixed is not "done" (above), so nothing archives it by
// itself; the user decides that no disclosure is left to do, and the tab names
// the statuses before it archives several.
//
// An item with a triage flag is never archived, and update() brings an
// archived item back when it gets one, or when its status leaves this set. The
// archive must only ever hold what needs nobody, because nothing on the tab
// shows it until the user asks for it.
const ARCHIVABLE_STATUSES = new Set([...DONE_STATUSES, 'fixed']);
function canArchive(issue) { return ARCHIVABLE_STATUSES.has(issue.status) && !issue.triage; }

// The columns of the tab's board (issue #75), left to right. They group the
// statuses of all kinds, because a bug and a security report take different
// roads and a board with one column per status would be twelve columns wide.
//
// `statuses[kind]` lists what a column holds, and its FIRST entry is the
// status a move to the column sets, so the order inside a list is behavior,
// not style. An empty list means the kind never gets there (a bug has no
// Fixed): the page refuses that move and says so.
//
// Every status of every kind must be in exactly one column. A status that is
// in none would take its items off the board with nothing on screen to say
// so, which is why test/issue-board.test.js checks STATUSES against this
// table and fails when a status is added without a column. `done` marks the
// one column that holds DONE_STATUSES (the same test holds the two together);
// the page hides it while the Status filter is on Open, which leaves exactly
// those items out.
//
// The table travels in GET /api/issues like STATUSES, so the page has no copy.
const boardColumn = (key, label, github, security, more) =>
  Object.assign({ key, label, statuses: { bug: github, upstream: github, security } }, more);
const COLUMNS = [
  boardColumn('found', 'Found', ['found'], ['found']),
  boardColumn('verified', 'Verified', ['verified'], ['verified']),
  boardColumn('ready', 'Ready to send', ['drafted', 'fix-ready'], ['drafted']),
  boardColumn('sent', 'Sent', ['filed'], ['reported']),
  boardColumn('review', 'In review', ['pr-open'], ['acknowledged']),
  boardColumn('fixed', 'Fixed', [], ['fixed']),
  boardColumn('done', 'Done', ['merged', 'closed'], ['disclosed', 'closed'], { done: true }),
];

// Severity as a level the tab can sort on, most severe first. `severity` stays
// the free text a session writes ("high (medium if no Contributor accounts)");
// `severityLevel` is the sortable choice. With no level set, the level comes
// from the text (effectiveSeverity), so a session that writes only the text
// still sorts in the right place.
const SEVERITY_LEVELS = [
  { key: 'critical', label: 'Critical' },
  { key: 'high', label: 'High' },
  { key: 'medium', label: 'Medium' },
  { key: 'low', label: 'Low' },
  { key: 'info', label: 'Informational' },
];
const SEVERITY_ALIASES = { moderate: 'medium', informational: 'info', none: 'info' };

// Bug bounty eligibility. "maybe" is the honest state for most finds: the
// program rules (install counts, access level, vendor programs that exclude
// third-party bounties) need checking before a report goes out.
const BOUNTY_LEVELS = [
  { key: 'eligible', label: 'Eligible' },
  { key: 'maybe', label: 'Maybe, check the rules' },
  { key: 'ineligible', label: 'Not eligible' },
];
const BOUNTY_ALIASES = { yes: 'eligible', no: 'ineligible', unknown: 'maybe', check: 'maybe', 'to-check': 'maybe' };

const MAX_ONE_LINE = 300;
const MAX_TEXT = 20000;
const MAX_BODY = 60000;
// Lines of history, with one exception: see capHistory().
const MAX_HISTORY = 100;
const MAX_ITEMS = 2000;

// Ids are chosen by the session that adds the item ("gb-combobox-enter") or
// generated. The shape rules out "__proto__" and friends without a separate
// check, and keeps an id safe in a URL path and a CLI argument.
const ID_SHAPE = /^[a-z0-9][a-z0-9-]{1,63}$/;
// owner/repo as GitHub spells it. Every public link the tab builds starts from
// this value, so the shape is the injection guard: no "/" past the one
// separator, no "?" or "#", and no repo part that is "." or "..". The owner
// part cannot hold a dot at all. The repo part can (".github" and "x.js" are
// real names), so a lookahead refuses the two all-dot names: a URL resolver
// reads them as path segments, and https://github.com/owner/../new would open
// a page other than the one the item names. GitHub refuses both as repo names.
const REPO_SHAPE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;
const BRANCH_MAX = 200;

function oneLine(s) {
  return String(s).replace(/\s+/g, ' ').trim();
}

// CRLF folds to LF and trailing space goes, as in project-meta's cleanNote.
function multiLine(s) {
  return String(s).replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();
}

function cleanOneLine(max) {
  return (raw, what) => {
    const s = oneLine(raw);
    if (!s) return { value: null };
    if (s.length > max) return { error: what + ' is longer than ' + max + ' characters.' };
    return { value: s };
  };
}

function cleanText(max) {
  return (raw, what) => {
    const s = multiLine(raw);
    if (!s) return { value: null };
    if (s.length > max) return { error: what + ' is longer than ' + max + ' characters.' };
    return { value: s };
  };
}

function cleanRepo(raw) {
  let s = oneLine(raw).replace(/\.git$/, '');
  if (!s) return { value: null };
  // Accept the forms people paste: a github.com URL, or "owner/repo".
  const m = s.match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+\/[^/?#]+)/i);
  if (m) s = m[1].replace(/\.git$/, '');
  if (!REPO_SHAPE.test(s)) {
    return { error: 'repo must be a GitHub owner/repo, such as WordPress/gutenberg. Put any other link in repoUrl.' };
  }
  return { value: s };
}

// http(s) only, no credentials: every one of these lands in an href. The same
// rule as project-meta's cleanHttpUrl, reached through cleanLinks so there is
// one implementation of it.
function cleanUrl(raw, what) {
  const s = oneLine(raw);
  if (!s) return { value: null };
  const r = cleanLinks([{ url: s }]);
  if (r.error) return { error: r.error.replace(/\blink 1\b/i, what) };
  return { value: r.value[0].url };
}

// A CVSS 3.1 vector. A score alone is refused: it cannot be checked, and the
// severity text already has a place for one.
function cleanCvss(raw, what) {
  if (!oneLine(raw)) return { value: null };
  const r = cvss.parseVector(raw);
  return r.error ? { error: what + ' must be a CVSS 3.1 vector, such as ' + cvss.EXAMPLE + ': ' + r.error + '.' } : { value: r.vector };
}

function cleanDate(raw, what) {
  const s = oneLine(raw);
  if (!s) return { value: null };
  if (!/^\d{4}-\d{2}-\d{2}(?:[T ][0-9:.]+Z?)?$/.test(s) || isNaN(new Date(s).getTime())) {
    return { error: what + ' must be a date such as 2026-12-02.' };
  }
  return { value: s.slice(0, 10) };
}

// One key from a { key, label } list, in any case, or one of its aliases.
function cleanEnum(list, aliases) {
  const keys = list.map((x) => x.key);
  return (raw, what) => {
    let s = oneLine(raw).toLowerCase().replace(/\s+/g, '-');
    if (!s) return { value: null };
    if (Object.prototype.hasOwnProperty.call(aliases, s)) s = aliases[s];
    if (!keys.includes(s)) return { error: what + ' must be one of: ' + keys.join(', ') + '.' };
    return { value: s };
  };
}

// The slug of the affected plugin or theme ("searchwp"), or a package name
// ("@wordpress/components"). The Project filter groups by it when an item has
// no repo, and a future site inventory can match it against installed plugins.
const SLUG_SHAPE = /^@?[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?$/;
function cleanSlug(raw, what) {
  const s = oneLine(raw).toLowerCase();
  if (!s) return { value: null };
  if (s.length > 120 || !SLUG_SHAPE.test(s)) {
    return { error: what + ' must be a plugin, theme or package slug, such as searchwp or @wordpress/components.' };
  }
  return { value: s };
}

// A yes/no flag stored as `true` or not at all. "No" clears the field rather
// than storing false: absent and false would otherwise be two spellings of
// one state, and every filter would have to treat them alike. The tab's
// checkbox sends a boolean; the CLI and agents' JSON files send text, so the
// usual words are accepted too. Anything else is refused, not guessed at: a
// typo such as "ye" must not silently clear the flag.
const BOOL_YES = ['true', 'yes', 'y', '1', 'on'];
const BOOL_NO = ['false', 'no', 'n', '0', 'off'];
function cleanBool(raw, what) {
  if (raw === true) return { value: true };
  if (raw === false) return { value: null };
  const s = oneLine(raw).toLowerCase();
  if (!s || BOOL_NO.includes(s)) return { value: null };
  if (BOOL_YES.includes(s)) return { value: true };
  return { error: what + ' must be yes or no.' };
}

function cleanBranch(raw, what) {
  const s = oneLine(raw);
  if (!s) return { value: null };
  // git's own rules are wider; this is the subset that is safe to show and to
  // encode into a compare URL. encodeURIComponent handles the rest.
  if (s.length > BRANCH_MAX || /[\s~^:?*[\\]|\.\.|@\{/.test(s)) {
    return { error: what + ' is not a valid branch name.' };
  }
  return { value: s };
}

// Nested drafts. An empty draft is removed rather than stored as {}.
function cleanDraft(fields) {
  return (raw, what) => {
    if (raw === null || raw === undefined || raw === '') return { value: null };
    if (typeof raw !== 'object' || Array.isArray(raw)) return { error: what + ' must be an object.' };
    const out = {};
    for (const [key, clean] of Object.entries(fields)) {
      const v = pick(raw, key);
      if (v === undefined || v === null) continue;
      if (typeof v !== 'string') return { error: what + '.' + key + ' must be text.' };
      const r = clean(v, what + '.' + key);
      if (r.error) return r;
      if (r.value !== null) out[key] = r.value;
    }
    return { value: Object.keys(out).length ? out : null };
  };
}

// Field table. `text` fields keep line breaks; everything else is one line.
// Agents send these from a JSON file (status.js issue add --file), and they
// tend to write snake_case (found_in, draft_path), so every key is also
// accepted in that spelling — see pick().
const FIELDS = {
  title: cleanOneLine(200),
  repo: cleanRepo,
  repoUrl: cleanUrl,              // a non-GitHub home: wordpress.org page, vendor site
  product: cleanOneLine(MAX_ONE_LINE),
  slug: cleanSlug,
  foundIn: cleanOneLine(MAX_ONE_LINE),
  versions: cleanText(2000),
  // 200, not 80: sessions write the level with its reason ("high (proposed;
  // anonymous read of another person's upload …)"), and the first real batch
  // was refused at 80.
  severity: cleanOneLine(200),
  severityLevel: cleanEnum(SEVERITY_LEVELS, SEVERITY_ALIASES),
  // The vector of the estimated score. The score is never stored: see
  // cvssEstimate().
  cvss: cleanCvss,
  bounty: cleanEnum(BOUNTY_LEVELS, BOUNTY_ALIASES),
  bountyProgram: cleanOneLine(200),
  bountyUrl: cleanUrl,
  bountyNotes: cleanText(2000),
  class: cleanOneLine(MAX_ONE_LINE),   // vulnerability class and CWE
  auth: cleanOneLine(120),
  cve: cleanOneLine(80),
  // Whether a CNA (Wordfence, Patchstack, WPScan, GitHub, the vendor) would
  // assign a CVE to this find. Set by hand, or by a triage pass, so the tab can
  // list the third-party finds still worth a CVE; the user's own unreleased
  // code is the usual "no".
  cveEligible: cleanBool,
  trackingId: cleanOneLine(120),
  fixedIn: cleanOneLine(80),
  reportedAt: cleanDate,
  deadline: cleanDate,
  summary: cleanText(MAX_TEXT),
  impact: cleanText(MAX_TEXT),
  steps: cleanText(MAX_TEXT),
  expected: cleanText(MAX_TEXT),
  actual: cleanText(MAX_TEXT),
  evidence: cleanText(MAX_TEXT),
  workaround: cleanText(MAX_TEXT),
  localMitigation: cleanText(MAX_TEXT),
  search: cleanText(MAX_TEXT),
  fix: cleanText(MAX_TEXT),
  channel: cleanText(2000),
  channelUrl: cleanUrl,
  poc: cleanText(2000),           // paths to private PoC files; never a link
  draftPath: cleanOneLine(500),
  localRepo: cleanOneLine(500),
  verification: cleanText(MAX_TEXT), // how THIS tracker's verifier checked it
  notes: cleanText(MAX_TEXT),
  // A reason the item needs a person to look again: a dead reporting link,
  // bounty data that contradicts itself, a possible duplicate of a public CVE.
  // Text, not a yes/no, because the reason is the useful part; any text at all
  // marks the item, and clearing it ends the flag. Kept apart from `status`, so
  // a triage pass can mark an item without moving it along its road.
  triage: cleanOneLine(500),
  starterPrompt: cleanText(MAX_TEXT),
  issueUrl: cleanUrl,
  // No prUrl here: it is one half of the pull request list, and the two are
  // written together. See "pull request links" below.
  advisoryUrl: cleanUrl,
  issueDraft: cleanDraft({
    title: cleanOneLine(200),
    body: cleanText(MAX_BODY),
    template: cleanOneLine(100),  // GitHub issue form file name, e.g. Bug_report.yml
  }),
  prDraft: cleanDraft({
    title: cleanOneLine(200),
    body: cleanText(MAX_BODY),
    base: cleanBranch,
    branch: cleanBranch,
    head: cleanOneLine(100),      // the fork owner, when the branch is on a fork
  }),
};

// Labels for error messages and the tab's field list.
const FIELD_KEYS = Object.keys(FIELDS);
// Fields whose value is not text. cleanPatch() refuses a non-string for every
// other field, so that a number or an object is never stringified into one.
const OBJECT_FIELDS = new Set(['issueDraft', 'prDraft']);
const BOOL_FIELDS = new Set(['cveEligible']);

function snake(key) {
  return key.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
}

// Own-property read in either spelling. hasOwnProperty, not `in`, so a key
// on Object.prototype can never be read as a field.
function pick(obj, key) {
  if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
  const alt = snake(key);
  if (alt !== key && Object.prototype.hasOwnProperty.call(obj, alt)) return obj[alt];
  return undefined;
}

function has(obj, key) {
  return pick(obj, key) !== undefined;
}

// ---------- pull request links (issue #49) ----------
//
// An item can have more than one pull request: a fix and its follow-up, or
// one fix on two branches. `prUrls` is the list, in the order it was given.
// `prUrl` is always its first link, and it is STORED beside the list, not
// worked out by each reader: the page, the CLI, an extension and sessions' own
// scripts read `prUrl` from every answer, and an older server started over the
// same file still finds it (that server drops `prUrls`, a key it does not
// know, so the first link is what survives a step back).
//
// setPrUrls() is the only place that writes either key, so the two cannot
// disagree. An item with no pull request has neither, like any empty field.
const MAX_PR_URLS = 20;

function prUrlList(issue) {
  return issue && Array.isArray(issue.prUrls) ? issue.prUrls : [];
}

function setPrUrls(issue, urls) {
  if (urls.length) { issue.prUrls = urls; issue.prUrl = urls[0]; } else { delete issue.prUrls; delete issue.prUrl; }
}

// A list as a caller sends it: an array, or text with a space or a line break
// between the links (the edit dialog's box, `--pr-urls "a b"`). A URL cannot
// hold either, so there is nothing to escape; a comma it can hold. { value }
// with the duplicates gone, or { error } that names the link by its place.
function cleanPrUrls(raw) {
  const list = typeof raw === 'string' ? raw.split(/\s+/) : raw;
  if (!Array.isArray(list) || !list.every((x) => typeof x === 'string')) return { error: 'prUrls must be a list of links.' };
  const links = list.filter((x) => x.trim());
  const out = [];
  for (let n = 0; n < links.length; n++) {
    // In words and not the key, as the other fields have it: the edit dialog
    // shows this text beside a box with many links, and which one is the point.
    const r = cleanUrl(links[n], 'pull request link ' + (n + 1));
    if (r.error) return { error: r.error.charAt(0).toUpperCase() + r.error.slice(1) };
    if (!out.includes(r.value)) out.push(r.value);
  }
  return { value: out };
}

// The list a patch asks for: { urls }, { error }, or {} when the patch names
// no pull request. Three keys:
//
//   prUrls     the whole list. Empty clears every link.
//   prUrl      the FIRST link only. This is what the key meant while there was
//              one link, and what sessions still send: on an item with one
//              link it replaces it, and empty clears it. The other links stay,
//              because a caller that knows only prUrl cannot mean them. A link
//              that is already in the list moves to the front.
//   addPrUrl   one more link at the end; nothing when it is there already. An
//              instruction, not a stored field: a session that opens a
//              follow-up need not read the list first, and two that do so at
//              once cannot lose one of the two links.
//
// prUrl and prUrls together are normal (an item read with `issue show`,
// changed and sent back whole): the list decides and prUrl names its first
// link. When prUrl is not in the list the two disagree, and that is refused
// rather than guessed at; an empty one of the two says nothing.
function patchPrUrls(current, patch) {
  if (!has(patch, 'prUrl') && !has(patch, 'prUrls') && !has(patch, 'addPrUrl')) return {};
  const link = {};
  for (const key of ['prUrl', 'addPrUrl']) {
    const raw = pick(patch, key);
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== 'string') return { error: key + ' must be text.' };
    const r = cleanUrl(raw, key);
    if (r.error) return r;
    if (r.value) link[key] = r.value;
  }
  let urls = prUrlList(current);
  if (has(patch, 'prUrls')) {
    const raw = pick(patch, 'prUrls');
    const r = raw === null ? { value: [] } : cleanPrUrls(raw);
    if (r.error) return r;
    if (link.prUrl && r.value.length && !r.value.includes(link.prUrl)) {
      return { error: 'prUrl must be one of the links in prUrls. Send only one of the two.' };
    }
    urls = link.prUrl ? [link.prUrl].concat(r.value.filter((u) => u !== link.prUrl)) : r.value;
  } else if (has(patch, 'prUrl')) {
    urls = link.prUrl && urls.includes(link.prUrl)
      ? [link.prUrl].concat(urls.filter((u) => u !== link.prUrl))
      : (link.prUrl ? [link.prUrl] : []).concat(urls.slice(1));
  }
  if (link.addPrUrl && !urls.includes(link.addPrUrl)) urls = urls.concat([link.addPrUrl]);
  if (urls.length > MAX_PR_URLS) return { error: 'An item can have at most ' + MAX_PR_URLS + ' pull request links.' };
  return { urls: urls };
}

// The links of a stored item, each checked on its own like the session links:
// a bad one is dropped and named in `dropped`, the others stay. An item from
// before there was a list has only prUrl and reads as a list of one. A prUrl
// that is missing from the list (a file edited by hand) goes first: losing it
// is the worse mistake.
function loadPrUrls(raw, dropped) {
  const found = [];
  if (raw.prUrl != null && raw.prUrl !== '') found.push(['prUrl', raw.prUrl]);
  if (Array.isArray(raw.prUrls)) raw.prUrls.forEach((u, n) => found.push(['prUrls[' + n + ']', u]));
  else if (raw.prUrls != null) dropped.push('prUrls: not a list');
  const urls = [];
  for (const [where, u] of found) {
    const r = typeof u === 'string' ? cleanUrl(u, 'the link') : { error: 'not text' };
    if (r.error) dropped.push(where + ': ' + r.error);
    else if (r.value && !urls.includes(r.value)) urls.push(r.value);
  }
  if (urls.length > MAX_PR_URLS) dropped.push('prUrls: more than ' + MAX_PR_URLS + ' links');
  return urls.slice(0, MAX_PR_URLS);
}

function statusKeys(kind) {
  return (STATUSES[kind] || []).map((s) => s.key);
}

// Apply `patch` over `current` (null on create). Patch semantics, as in
// project-meta: only keys present change, and null or '' clears a field.
// Returns { issue } or { error }. `kind` and `status` are checked together at
// the end, because a patch may change both.
//
// Each value is checked to be text before any conversion, as in cleanLink():
// String({ toString: null }) throws. From loadIssue() that throw would stop the
// server from starting, and from a patch that an extension's timer sent it
// would end a server that runs: a throw in a store is the dashboard's own fault
// to claimException() in lib/extensions.js.
function cleanPatch(current, patch, opts) {
  const create = !!(opts && opts.create);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { error: 'Send a JSON object.' };
  const next = Object.assign({}, current || {});

  if (has(patch, 'kind')) {
    const raw = pick(patch, 'kind');
    const k = typeof raw === 'string' ? oneLine(raw).toLowerCase() : '';
    if (!KINDS.includes(k)) return { error: 'kind must be one of: ' + KINDS.join(', ') + '.' };
    next.kind = k;
  }
  if (create && !next.kind) return { error: 'kind is required (' + KINDS.join(', ') + ').' };

  for (const key of FIELD_KEYS) {
    if (!has(patch, key)) continue;
    const raw = pick(patch, key);
    if (raw === null || raw === '') { delete next[key]; continue; }
    if (BOOL_FIELDS.has(key) ? typeof raw !== 'string' && typeof raw !== 'boolean'
      : !OBJECT_FIELDS.has(key) && typeof raw !== 'string') {
      return { error: key + (BOOL_FIELDS.has(key) ? ' must be yes or no.' : ' must be text.') };
    }
    const r = FIELDS[key](raw, key);
    if (r.error) return { error: r.error };
    if (r.value === null) delete next[key];
    else next[key] = r.value;
  }
  const prs = patchPrUrls(current, patch);
  if (prs.error) return { error: prs.error };
  if (prs.urls) setPrUrls(next, prs.urls);
  if (!next.title) return { error: 'title is required.' };

  if (has(patch, 'status')) {
    const raw = pick(patch, 'status');
    const s = typeof raw === 'string' ? oneLine(raw).toLowerCase() : '';
    if (!statusKeys(next.kind).includes(s)) {
      return { error: 'status for a ' + next.kind + ' item must be one of: ' + statusKeys(next.kind).join(', ') + '.' };
    }
    next.status = s;
  }
  if (!next.status) next.status = 'found';
  // A kind change can strand the old status ("pr-open" on a security item).
  if (!statusKeys(next.kind).includes(next.status)) {
    return { error: 'status "' + next.status + '" does not exist for a ' + next.kind + ' item. Send a status with the kind.' };
  }
  return { issue: next };
}

// Revalidate one stored item, field by field, as project-meta's loadEntry
// does: a value that no longer passes is dropped and reported, the rest of the
// item survives. An item with no usable kind or title is dropped whole.
function loadIssue(id, raw) {
  const dropped = [];
  if (!ID_SHAPE.test(id) || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { issue: null, dropped: ['not a valid item'] };
  }
  const base = cleanPatch(null, { kind: raw.kind, title: raw.title }, { create: true });
  if (base.error) return { issue: null, dropped: [base.error] };
  let issue = base.issue;
  for (const key of FIELD_KEYS.concat(['status'])) {
    if (key === 'title' || !(key in raw)) continue;
    const r = cleanPatch(issue, { [key]: raw[key] });
    if (r.error) dropped.push(key + ': ' + r.error);
    else issue = r.issue;
  }
  setPrUrls(issue, loadPrUrls(raw, dropped));
  issue.id = id;
  for (const key of ['createdAt', 'updatedAt']) {
    if (typeof raw[key] === 'string' && !isNaN(new Date(raw[key]).getTime())) issue[key] = raw[key];
  }
  if (raw.source && typeof raw.source === 'object') issue.source = cleanWho(raw.source);
  // Dropped when the item may not be in the archive (a file edited by hand):
  // it would be work that no list shows.
  if (raw.archivedAt !== undefined) {
    const t = typeof raw.archivedAt === 'string' ? new Date(raw.archivedAt).getTime() : NaN;
    if (isNaN(t) || !canArchive(issue)) dropped.push('archivedAt: ' + (isNaN(t) ? 'not a date' : 'the item is not finished'));
    else issue.archivedAt = new Date(t).toISOString();
  }
  // Session links: each entry is checked on its own, like the fields above.
  // A bad one is dropped and reported; the others stay. An entry with no real
  // date is dropped too, because sessionLinks() sorts on it.
  if (Array.isArray(raw.sessions)) {
    const kept = [];
    raw.sessions.forEach((l, n) => {
      const r = cleanLink(l);
      if (r.error || !r.link.at) dropped.push('sessions[' + n + ']: ' + (r.error || 'no valid date'));
      else kept.push(r.link);
    });
    if (kept.length) issue.sessions = kept.slice(-MAX_LINKS);
  } else if (raw.sessions !== undefined) {
    dropped.push('sessions: not a list');
  }
  issue.history = Array.isArray(raw.history)
    ? capHistory(raw.history.filter((h) => h && typeof h === 'object' && typeof h.at === 'string')
      .map((h) => Object.assign({ at: h.at }, cleanWho(h),
        typeof h.text === 'string' ? { text: oneLine(h.text).slice(0, 500) } : {})))
    : [];
  return { issue: issue, dropped: dropped };
}

// A Claude Code session id as cards and history store it. One shape for
// cleanWho() and the session links, so a link can never name a session that a
// history line could not.
const SESSION_SHAPE = /^[A-Za-z0-9-]{1,80}$/;

// Who made a change: a free label plus, when a session made it, its id. The
// label is shown; the session id lets the tab say which card it was.
function cleanWho(raw) {
  const out = {};
  if (raw && typeof raw.by === 'string' && oneLine(raw.by)) out.by = oneLine(raw.by).slice(0, 80);
  if (raw && typeof raw.session === 'string' && SESSION_SHAPE.test(raw.session)) out.session = raw.session;
  return out;
}

// ---------- session links (issue #54) ----------
//
// Which sessions worked on an item, and as what. Stored as `sessions`, a list
// of { session, role, at, note? }, written only through IssueStore.link() or
// a `role` on create/update — never through cleanPatch(), which does not know
// the key, so a patch body cannot overwrite the list.
//
// The stored list is only part of the answer. Every item already names the
// session that added it (source.session) and each session that changed it
// (history[].session); sessionLinks() folds those in at READ time, so items
// added before this feature show their sessions with no migration and no
// rewrite of data/issues.json.
//
// The card details (headline, branch, folder) are joined in server.js: this
// file stays free of the board store, so a bug here cannot cost the board.

// The order is the usual life of an item, and the order the tab lists roles.
// 'updated' is derived only (a history line from a session with no stored
// role); it is not accepted from a caller.
const LINK_ROLES = ['discovered', 'verified', 'fixing', 'reviewed', 'reported', 'mentioned'];
const MAX_LINKS = 50;
const MAX_LINK_NOTE = 300;

// { link } or { error }. `at` is kept only when it is a real date (the load
// path); a new link gets the time of the write from the caller.
function cleanLink(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Send a JSON object.' };
  const session = typeof raw.session === 'string' ? raw.session.trim() : '';
  if (!SESSION_SHAPE.test(session)) {
    return { error: 'session must be a Claude Code session id. Run the command inside the session, or pass --session.' };
  }
  // Text only, checked before any conversion: String() on a hand-edited
  // { "toString": null } throws, and from loadIssue() that throw took the
  // whole store down at boot instead of dropping one link (PR #73 review).
  if (raw.role != null && typeof raw.role !== 'string') return { error: 'role must be text.' };
  const role = raw.role == null || raw.role === '' ? 'mentioned' : oneLine(raw.role).toLowerCase();
  if (!LINK_ROLES.includes(role)) return { error: 'role must be one of: ' + LINK_ROLES.join(', ') + '.' };
  const link = { session: session, role: role };
  // Stored as ISO 8601 UTC, whatever form the file held ("Dec 3 2026", an
  // offset such as +02:00), so every stored `at` compares like every other.
  if (typeof raw.at === 'string' && !isNaN(new Date(raw.at).getTime())) link.at = new Date(raw.at).toISOString();
  if (typeof raw.note === 'string' && oneLine(raw.note)) link.note = oneLine(raw.note).slice(0, MAX_LINK_NOTE);
  return { link: link };
}

// Adds `link` (already clean, with `at`) to a copy of `issue`. One entry per
// session and role: linking again replaces the entry, so a session that runs
// `issue link` on every turn keeps one row, not fifty. Returns the new item,
// or null when the same session, role and note are already there — the
// caller then writes no history line.
function withLink(issue, link) {
  const list = Array.isArray(issue.sessions) ? issue.sessions : [];
  const same = list.find((l) => l.session === link.session && l.role === link.role);
  if (same && (same.note || '') === (link.note || '')) return null;
  const next = list.filter((l) => l !== same).concat([link]).slice(-MAX_LINKS);
  return Object.assign({}, issue, { sessions: next });
}

function linkWords(link, renewed) {
  return (renewed ? 'Session link updated: ' : 'Linked a session as ') + link.role +
    (link.note ? ' (' + link.note + ')' : '');
}

// Every session that touched the item, one row each, newest first:
// { session, roles: [...], at, notes: [...] }. Roles come from the stored
// links, 'discovered' for the session that added the item, and 'updated' for
// a session that only appears in the history. 'updated' is dropped from a row
// that has any other role, because the other role says more.
function sessionLinks(issue) {
  const rows = new Map();
  // Times compare as instants, not strings: history and createdAt keep any
  // form Date parses, and "…T10:00:00+02:00" is older than "…T09:00:00Z"
  // though it sorts after it as text (PR #73 review). `t` is the instant,
  // `at` the stored text it came from.
  const add = (session, role, at, note) => {
    if (typeof session !== 'string' || !SESSION_SHAPE.test(session)) return;
    let r = rows.get(session);
    if (!r) { r = { session: session, roles: [], at: '', t: -Infinity, notes: [] }; rows.set(session, r); }
    if (!r.roles.includes(role)) r.roles.push(role);
    const t = typeof at === 'string' ? Date.parse(at) : NaN;
    if (!isNaN(t) && t > r.t) { r.t = t; r.at = new Date(t).toISOString(); }
    if (note && !r.notes.includes(note)) r.notes.push(note);
  };
  if (!issue) return [];
  if (issue.source && issue.source.session) add(issue.source.session, 'discovered', issue.createdAt);
  for (const l of Array.isArray(issue.sessions) ? issue.sessions : []) add(l.session, l.role, l.at, l.note);
  for (const h of Array.isArray(issue.history) ? issue.history : []) if (h && h.session) add(h.session, 'updated', h.at);
  const order = LINK_ROLES.concat(['updated']);
  return Array.from(rows.values()).sort((a, b) => b.t - a.t).map((r) => {
    if (r.roles.length > 1) r.roles = r.roles.filter((x) => x !== 'updated');
    r.roles.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    delete r.t;
    return r;
  });
}

// The history at its limit: the oldest line goes, but never the last line that
// names a session. sessionLinks() reads the history, and securitySessions() in
// server.js hides the cards of those sessions from extensions: a line that was
// dropped to make room for "Archived" could have been the only thing that kept
// such a card hidden (PR #95 review). An item with more than MAX_HISTORY
// different sessions therefore keeps one line for each. The newest line, the one
// that was just written, always stays.
function capHistory(lines) {
  const out = lines.slice();
  while (out.length > MAX_HISTORY) {
    const n = out.findIndex((h, k) => k < out.length - 1 && (!h.session || out.some((o, j) => j > k && o.session === h.session)));
    if (n === -1) break;
    out.splice(n, 1);
  }
  return out;
}

function nowIso() { return new Date().toISOString(); }

function makeId(title, taken) {
  const slug = String(title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
    .replace(/-+$/, '') || 'item';
  let id = slug.length >= 2 ? slug : 'item-' + slug;
  for (let n = 2; taken(id); n++) id = slug.slice(0, 36) + '-' + n;
  return id;
}

// Words for the history line of an update that changed more than the status.
function changedFields(before, after) {
  const keys = new Set(FIELD_KEYS.concat(['kind']));
  const out = [];
  for (const k of keys) {
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) out.push(k);
  }
  // One word for the pull request links, not two: prUrl and prUrls always
  // change together. It is the singular while the item never had more than one
  // link, as every history line before the list said.
  const prs = [prUrlList(before), prUrlList(after)];
  if (JSON.stringify(prs[0]) !== JSON.stringify(prs[1])) out.push(prs.some((l) => l.length > 1) ? 'prUrls' : 'prUrl');
  return out;
}

// The note in a history line (`issue set --note`, `issue link --note`), without
// the words the store puts before it: "Added as Found — ", "Found → Verified; ",
// "changed summary; ", "Linked a session as fixing (". The search
// (lib/search.js) reads it: a note is text a session left for the next one, but
// the other words are on almost every item. Here, beside the code that writes
// those words (create(), update(), linkWords()), so the two are changed
// together. Each part is checked against the real labels, field names and
// roles, because a note can hold an arrow or start with "changed" too; a part
// it does not know stays in, which costs a match too many and never a note.
//
// A link's note is kept, though the link holds it as well: linking the same
// session and role again replaces the note there, and then this line is the
// only place that has the earlier one. Only the words before it are taken out,
// so its closing ")" stays. That is why the link is not split off at "; " like
// the parts before it: the note can hold one.
const HISTORY_LINK = new RegExp('^(?:Linked a session as |Session link updated: )(?:' + LINK_ROLES.join('|') + ')(?: \\(|; |$)');
const HISTORY_LABELS = new Set(Object.values(STATUSES).flat().map((s) => s.label));
// 'prUrl' and 'prUrls' by name: the pull request links are not fields of the
// table once an item can have more than one (issue #49).
const HISTORY_FIELDS = new Set(FIELD_KEYS.concat(['kind', 'prUrl', 'prUrls']));
// What setArchived() and update() write about the archive.
const ARCHIVE_WORDS = { on: 'Archived', off: 'Restored from the archive', back: 'back from the archive' };
function historyNote(text) {
  if (typeof text !== 'string' || text === ARCHIVE_WORDS.on || text === ARCHIVE_WORDS.off) return '';
  const parts = text.replace(/^Added as [^—]*(?:— )?/, '').split('; ');
  const move = parts[0].split(' → ');
  if (move.length === 2 && move.every((x) => HISTORY_LABELS.has(x))) parts.shift();
  if (parts.length && /^changed /.test(parts[0]) && parts[0].slice(8).split(', ').every((k) => HISTORY_FIELDS.has(k))) parts.shift();
  if (parts[0] === ARCHIVE_WORDS.back) parts.shift();
  return parts.join('; ').replace(HISTORY_LINK, '');
}

// The estimated CVSS score of an item: { score, vector, from }, or null when
// nothing in it names one. Three places, the most certain first:
//
//   from 'vector'  the item's own cvss field
//   from 'text'    a complete vector in the severity text, where sessions
//                  wrote it before there was a field, and the score is worked
//                  out from it; else a score in that text ("CVSS 3.0 6.5"),
//                  with no vector
//
// It is an estimate in every case. Nothing guesses a vector from the class or
// the access level: a made-up number looks the same as a considered one.
function cvssEstimate(issue) {
  if (!issue) return null;
  const vector = issue.cvss || (issue.severity && cvss.findVector(issue.severity)) || '';
  const score = vector ? cvss.baseScore(vector) : cvssScore(String(issue.severity || '').toLowerCase());
  return score === null ? null : { score: score, vector: vector, from: issue.cvss ? 'vector' : 'text' };
}

// The level an item sorts by: its severityLevel, else the level of its cvss
// vector, else the level its severity text names, else null. From the text: the
// MOST severe level word before any "(" — so "low-medium" is medium and "high
// (medium if …)" is high — or, with no level word, a CVSS score in the v3 bands.
function effectiveSeverity(issue) {
  if (!issue) return null;
  if (issue.severityLevel) return issue.severityLevel;
  const own = issue.cvss ? cvss.baseScore(issue.cvss) : null;
  if (own !== null) return cvss.levelOf(own);
  const text = String(issue.severity || '').toLowerCase();
  if (!text) return null;
  const head = text.split('(')[0];
  const order = SEVERITY_LEVELS.map((x) => x.key);
  let best = null;
  for (const m of head.matchAll(/\b(critical|high|medium|moderate|low|info(?:rmational)?)\b/g)) {
    const key = SEVERITY_ALIASES[m[1]] || m[1];
    if (best === null || order.indexOf(key) < order.indexOf(best)) best = key;
  }
  if (best) return best;
  const n = cvssScore(text);
  if (n === null) return null;
  return cvss.levelOf(n);
}

// The score in text that names CVSS, or null. Only a number that directly
// follows "cvss" counts, with nothing between but separators and the words
// v, base, score, version or of: "CVSS: 9.8", "cvss base score 9.8". A number
// further away is not a score ("CVSS not computed, 3 sites" gives null).
// The first number can be the CVSS version: "CVSS:3.1/AV:N/… 9.8", "cvss:3.1
// score 5.3", "CVSS v3: 9.8". A version (2, 2.0, 3, 3.0, 3.1, 4, 4.0) is
// skipped, with the vector after it, when a vector or another number follows
// it directly. A vector can be long (a full CVSS 4.0 one passes 100
// characters), so it has no length limit, but the score must follow it
// directly. A vector with no score after it gives null, and so does a version
// that is called one ("CVSS v3.1", "CVSS version 3.1"): the tab would show it as
// an estimate of 3.1. "CVSS 3.1" or "CVSS 3" alone stays a score. The known
// cost: a real score of 2, 3, 3.1, 4 and so on followed by another number
// ("CVSS 4.0 (5 sites)") reads as a version.
const CVSS_NUM = new RegExp('^[\\s:=(,-]*((?:(?:v|base|score|version|of)[\\s:=]*)*)(\\d{1,2}(?:\\.\\d)?)(?!\\d)(?!\\.\\d)');
function cvssScore(text) {
  const at = text.indexOf('cvss');
  if (at === -1) return null;
  let rest = text.slice(at + 4);
  const first = rest.match(CVSS_NUM);
  if (!first) return null;
  let score = first[2];
  rest = rest.slice(first[0].length);
  if (/^(?:2|2\.0|3|3\.0|3\.1|4|4\.0)$/.test(score)) {
    const vector = rest.match(/^(?:\/[a-z]+:[a-z]+)+/);
    if (vector) rest = rest.slice(vector[0].length);
    const next = rest.match(CVSS_NUM);
    if (next) score = next[2];
    else if (vector || /(?:^|[^a-z])v(?:ersion)?[\s:=]*$/.test(first[1])) return null;
  }
  const n = Number(score);
  return n > 10 ? null : n;
}

function statusLabel(kind, key) {
  const s = (STATUSES[kind] || []).find((x) => x.key === key);
  return s ? s.label : key;
}

class IssueStore extends EventEmitter {
  constructor(file) {
    super();
    this.file = file || DEFAULT_FILE;
    // Prototype-less, like the project edits: keys come from a file a person
    // can edit.
    this.items = Object.create(null);
    this._saveTimer = null;
    // True from a change until a write succeeds. Kept apart from the timer so
    // that flushSync() at exit writes after a failed save as well. An
    // instance that never changed anything (an EADDRINUSE loser) stays clean
    // and so never writes over the owner's file.
    this._dirty = false;
    // As in lib/store.js: the open pages still have to hear of a change, how
    // many writes failed in a row, and whether _saveTimer is the wait before
    // another try.
    this._unannounced = false;
    this._failedSaves = 0;
    this._retryWaits = false;
    this._load();
  }

  _load() {
    let raw = null;
    try {
      if (fs.existsSync(this.file)) {
        const text = fs.readFileSync(this.file, 'utf8');
        raw = text.trim() ? JSON.parse(text) : null;
      }
    } catch (err) {
      // Corrupt: copy the file aside and start empty. A copy, not a rename:
      // the store is built before listen(), so an EADDRINUSE loser loads too,
      // and a read that caught the owner mid-write (the Windows EPERM
      // in-place fallback in _write) must not move the owner's good file
      // away. The owner's next save replaces a really corrupt file.
      const where = this._backupCorrupt();
      // eslint-disable-next-line no-console
      console.error('[issues] corrupt ' + path.basename(this.file) + ', ' + where + ': ' + err.message);
      return;
    }
    if (!raw || !raw.items || typeof raw.items !== 'object') return;
    const dropped = [];
    for (const [id, entry] of Object.entries(raw.items)) {
      const r = loadIssue(id, entry);
      r.dropped.forEach((m) => dropped.push(id + ' — ' + m));
      if (r.issue) this.items[id] = r.issue;
    }
    if (dropped.length) {
      // The next save will not write the dropped values back, so keep the
      // original first.
      try { fs.copyFileSync(this.file, this.file + '.bak-invalid'); } catch (_) { /* best effort */ }
      // eslint-disable-next-line no-console
      dropped.forEach((m) => console.error('[issues] dropped ' + m));
    }
  }

  // Copies a corrupt file to "<file>.corrupt-<ms>", unless a backup with the
  // same bytes is already there. A corrupt file stays in place until the owner
  // saves, so without this check every boot (and every EADDRINUSE loser) adds
  // another identical copy. The copy is created exclusively ('wx'): when a
  // backup of other bytes already has that millisecond's name, "-1", "-2", …
  // is added, so one backup never overwrites another. Returns the words for
  // the log line.
  _backupCorrupt() {
    let data;
    try { data = fs.readFileSync(this.file); } catch (_) { return 'not backed up'; }
    const dir = path.dirname(this.file);
    const prefix = path.basename(this.file) + '.corrupt-';
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith(prefix)) continue;
        try {
          if (fs.readFileSync(path.join(dir, name)).equals(data)) return 'already backed up as ' + name;
        } catch (_) { /* unreadable backup: compare the next one */ }
      }
    } catch (_) { /* no listing: back up anyway */ }
    const base = this.file + '.corrupt-' + Date.now();
    for (let n = 0; n < 100; n++) {
      const name = n ? base + '-' + n : base;
      try {
        fs.writeFileSync(name, data, { flag: 'wx' });
        return 'backed up as ' + path.basename(name);
      } catch (err) {
        if (err.code !== 'EEXIST') return 'not backed up';
      }
    }
    return 'not backed up';
  }

  _write() {
    const dir = path.dirname(this.file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const json = JSON.stringify({ version: 1, items: this.items }, null, 2);
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, json, 'utf8');
    try {
      fs.renameSync(tmp, this.file);
    } catch (err) {
      // Same Windows EPERM fallback as lib/store.js atomicWrite.
      if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
      fs.writeFileSync(this.file, json, 'utf8');
      try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    }
  }

  _scheduleSave() {
    this._dirty = true;
    this._unannounced = true;
    if (this._saveTimer && !this._retryWaits) return;
    this._setSaveTimer(120, false);
  }

  // The same as in lib/store.js, where the comments say why: a write that
  // fails is tried again until it succeeds, with one log line for all the
  // failures in a row and no second event for the same change (issue #97).
  // Written out here and not shared, like the rest of the save: a fault in this
  // file must never cost the board.
  _setSaveTimer(ms, retry) {
    clearTimeout(this._saveTimer);
    this._retryWaits = retry;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      try {
        this._write();
        this._saveWorked();
      } catch (err) {
        this._saveFailed(err);
      }
      if (this._unannounced) {
        this._unannounced = false;
        this.emit('change');
      }
    }, ms);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  _saveFailed(err) {
    this._failedSaves += 1;
    if (this._failedSaves === 1) {
      // eslint-disable-next-line no-console
      console.error('[issues] save failed, and is tried again until it succeeds: ' + err.message);
    }
    this._setSaveTimer(retryDelay(this._failedSaves), true);
  }

  _saveWorked() {
    this._dirty = false;
    if (this._failedSaves) {
      // eslint-disable-next-line no-console
      console.error('[issues] saved again, after ' + this._failedSaves + ' failed');
    }
    this._failedSaves = 0;
  }

  hasPendingSave() { return this._dirty; }

  // Writes only when there are unsaved changes, including after a failed
  // write. Throws when the write fails, with a debounced save scheduled again:
  // the server can go on after this (issue #77), and the timer cleared here
  // was the one that would have tried, logged and told the open pages.
  flushSync() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (!this._dirty) return;
    try {
      this._write();
    } catch (err) {
      this._scheduleSave();
      throw err;
    }
    this._saveWorked();
    // The timer cleared above was also the one that tells the open pages. A
    // change that a failed save has already told them is not told again.
    if (this._unannounced) {
      this._unannounced = false;
      this.emit('change');
    }
  }

  // Newest change first. Every item, or with { archived: false } or
  // { archived: true } one of the two halves. A caller that hides something
  // because of an item (securitySessions() in server.js), or that looks for
  // earlier work (the search), needs every item.
  list(opts) {
    const half = opts && typeof opts.archived === 'boolean' ? opts.archived : null;
    return Object.values(this.items)
      .filter((i) => half === null || !!i.archivedAt === half)
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  get(id) {
    return Object.prototype.hasOwnProperty.call(this.items, id) ? this.items[id] : null;
  }

  openCount() {
    return Object.values(this.items).filter((i) => !DONE_STATUSES.has(i.status) && !i.archivedAt).length;
  }

  archivedCount() {
    return Object.values(this.items).filter((i) => i.archivedAt).length;
  }

  // Put items in the archive (on) or take them out. For the user only: the
  // tab calls it, the CLI and the extension api do not offer it, like Done.
  // `seen` holds, for each id, the updatedAt of the item as the user saw it,
  // and an item that changed since then is skipped. The status alone is not
  // enough: the question before a batch counts the items of each status, and a
  // report that went from Disclosed to Fixed while it was on screen can still be
  // archived, but it is not what the user said yes to (PR #95 review).
  // { changed: [id], skipped: [id] }. updatedAt stays, because the item did
  // not change, and the archive is then in the order of the real work.
  setArchived(ids, on, who, seen) {
    const changed = [];
    const skipped = [];
    const at = nowIso();
    for (const id of new Set(ids)) {
      const cur = this.get(id);
      if (!cur || !!cur.archivedAt === on || (on && !canArchive(cur)) || (seen && seen[id] !== (cur.updatedAt || ''))) {
        skipped.push(id);
        continue;
      }
      const next = Object.assign({}, cur);
      if (on) next.archivedAt = at; else delete next.archivedAt;
      next.history = capHistory((cur.history || []).concat([Object.assign({ at: at, text: on ? ARCHIVE_WORDS.on : ARCHIVE_WORDS.off }, cleanWho(who))]));
      this.items[id] = next;
      changed.push(id);
    }
    if (changed.length) this._scheduleSave();
    return { changed: changed, skipped: skipped };
  }

  // body: the fields, plus optional `id`, `by`, `session`, `note`.
  create(body, who) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Send a JSON object.', status: 400 };
    if (Object.keys(this.items).length >= MAX_ITEMS) return { error: 'The tracker is full (' + MAX_ITEMS + ' items).', status: 400 };
    if (body.id != null && typeof body.id !== 'string') return { error: 'id must be text.', status: 400 };
    let id = body.id == null || body.id === '' ? null : oneLine(body.id).toLowerCase();
    if (id !== null && !ID_SHAPE.test(id)) {
      return { error: 'id must be 2 to 64 lower-case letters, digits and hyphens.', status: 400 };
    }
    if (id && this.get(id)) return { error: 'An item with id "' + id + '" exists. Use issue set to change it.', status: 409 };
    const r = cleanPatch(null, body, { create: true });
    if (r.error) return { error: r.error, status: 400 };
    // Checked before anything is stored, so a bad role refuses the whole add.
    const rl = roleLink(body, who);
    if (rl.error) return { error: rl.error, status: 400 };
    if (!id) id = makeId(r.issue.title, (x) => !!this.get(x));
    const at = nowIso();
    const by = cleanWho(who);
    let issue = Object.assign(r.issue, { id: id, createdAt: at, updatedAt: at, source: by });
    const note = typeof body.note === 'string' && oneLine(body.note) ? ' — ' + oneLine(body.note).slice(0, 400) : '';
    // The adding session is a "discovered" link already (sessionLinks reads
    // source). A role stores what it says beyond that, such as "verified".
    if (rl.link) issue = withLink(issue, Object.assign(rl.link, { at: at })) || issue;
    issue.history = [Object.assign({ at: at, text: 'Added as ' + statusLabel(issue.kind, issue.status) + note }, by)];
    this.items[id] = issue;
    this._scheduleSave();
    return { issue: issue };
  }

  update(id, patch, who) {
    const cur = this.get(id);
    if (!cur) return { error: 'No item with id "' + id + '".', status: 404 };
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { error: 'Send a JSON object.', status: 400 };
    const r = cleanPatch(cur, patch);
    if (r.error) return { error: r.error, status: 400 };
    const rl = roleLink(patch, who);
    if (rl.error) return { error: rl.error, status: 400 };
    const at = nowIso();
    let next = r.issue;
    let linked = null;
    if (rl.link) {
      const renewed = (cur.sessions || []).some((l) => l.session === rl.link.session && l.role === rl.link.role);
      const withIt = withLink(next, Object.assign(rl.link, { at: at }));
      if (withIt) { next = withIt; linked = linkWords(rl.link, renewed); }
    }
    const fields = changedFields(cur, next);
    const statusChanged = cur.status !== next.status;
    const note = patch && typeof patch.note === 'string' ? oneLine(patch.note).slice(0, 400) : '';
    if (!fields.length && !statusChanged && !note && !linked) return { issue: cur, unchanged: true };
    const parts = [];
    if (statusChanged) parts.push(statusLabel(cur.kind, cur.status) + ' → ' + statusLabel(next.kind, next.status));
    const others = fields.filter((f) => f !== 'status');
    if (others.length) parts.push('changed ' + others.join(', '));
    // Work again, so back where the user sees it (ARCHIVABLE_STATUSES). A note
    // or a link on a finished item does not bring it back.
    if (next.archivedAt && !canArchive(next)) {
      delete next.archivedAt;
      parts.push(ARCHIVE_WORDS.back);
    }
    if (linked) parts.push(linked);
    if (note) parts.push(note);
    next.updatedAt = at;
    next.history = capHistory((cur.history || []).concat([Object.assign({ at: at, text: parts.join('; ') }, cleanWho(who))]));
    this.items[id] = next;
    this._scheduleSave();
    return { issue: next };
  }

  // Link a session to an item (issue #54). body: { session, role, note }.
  // Linking the same session with the same role and note again changes
  // nothing and writes no history, so a session may run `issue link` on every
  // turn without filling the history.
  link(id, body, who) {
    const cur = this.get(id);
    if (!cur) return { error: 'No item with id "' + id + '".', status: 404 };
    const r = cleanLink(body && typeof body === 'object' ? { session: body.session, role: body.role, note: body.note } : body);
    if (r.error) return { error: r.error, status: 400 };
    const at = nowIso();
    const renewed = (cur.sessions || []).some((l) => l.session === r.link.session && l.role === r.link.role);
    const next = withLink(cur, Object.assign(r.link, { at: at }));
    if (!next) return { issue: cur, unchanged: true };
    next.updatedAt = at;
    next.history = capHistory((cur.history || []).concat([Object.assign({ at: at, text: linkWords(r.link, renewed) }, cleanWho(who))]));
    this.items[id] = next;
    this._scheduleSave();
    return { issue: next };
  }

  remove(id) {
    if (!this.get(id)) return false;
    delete this.items[id];
    this._scheduleSave();
    return true;
  }
}

// A `role` on an add or a set links the calling session in the same write.
// { link } with no `at`, {} when there is no role, or { error } when there is
// a role but no usable session: a role with nobody to give it to is a caller
// mistake, and silently dropping it would leave the link the caller asked for
// missing.
function roleLink(body, who) {
  const role = body && typeof body === 'object' ? body.role : undefined;
  if (role == null || role === '') return {};
  if (typeof role !== 'string') return { error: 'role must be text.' };
  const session = who && typeof who.session === 'string' ? who.session : '';
  if (!session) return { error: 'role needs a session: run the command inside a Claude Code session, or pass --session.' };
  return cleanLink({ session: session, role: role });
}

module.exports = {
  historyNote,
  IssueStore, cleanPatch, loadIssue, makeId, effectiveSeverity, cvssEstimate, sessionLinks,
  KINDS, STATUSES, DONE_STATUSES, ARCHIVABLE_STATUSES, COLUMNS, SEVERITY_LEVELS, BOUNTY_LEVELS, FIELD_KEYS, ID_SHAPE, REPO_SHAPE,
  LINK_ROLES, MAX_LINKS,
  MAX_PR_URLS, MAX_ITEMS,
};
