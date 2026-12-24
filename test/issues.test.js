'use strict';

// Tests for the Issues tab's store and validation (issue #48). Every store
// here writes to a temp file, never to data/issues.json, so the user's real
// tracker is untouched — the same property the board tests keep.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { IssueStore, cleanPatch, loadIssue, effectiveSeverity, sessionLinks, STATUSES, MAX_LINKS } = require('../lib/issues');

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issues-test-'));
  return path.join(dir, 'issues.json');
}

function freshStore() {
  const s = new IssueStore(tmpFile());
  s._scheduleSave = () => {};
  return s;
}

const UPSTREAM = { kind: 'upstream', title: 'Enter selects a hidden option', repo: 'WordPress/gutenberg' };

test('create needs a kind and a title', () => {
  const s = freshStore();
  assert.match(s.create({ title: 'x' }).error, /kind is required/);
  assert.match(s.create({ kind: 'upstream' }).error, /title is required/);
  assert.match(s.create({ kind: 'feature', title: 'x' }).error, /kind must be one of/);
});

test('a value of any type is an error in every field, and never a throw', () => {
  // String({ toString: null }) throws. For an extension that is more than a
  // bad answer: a throw in a store ends the server (claimException() in
  // lib/extensions.js), so the stores answer bad input with { error }.
  const s = freshStore();
  const id = s.create(Object.assign({ id: 'typed' }, UPSTREAM)).issue.id;
  const odd = [{ toString: null }, { toString: 7, valueOf: null }, [{ toString: null }], {}, [], 7, true];
  for (const value of odd) {
    const what = JSON.stringify(value);
    assert.match(s.update(id, { kind: value }).error, /kind must be one of/, what);
    assert.match(s.update(id, { status: value }).error, /^status for a upstream item must be one of/, what);
    assert.match(s.create({ kind: value, title: 'x' }).error, /kind must be one of/, what);
    assert.match(s.create(Object.assign({ id: value }, UPSTREAM)).error, /^id must be text/, what);
    for (const key of Object.keys(s.get(id)).concat(['note', 'prUrls', 'addPrUrl', 'cve', 'triage', 'issueDraft', 'sessions', 'role', 'nosuchkey'])) {
      assert.doesNotThrow(() => s.update(id, { [key]: value }), key + ' ' + what);
      assert.doesNotThrow(() => s.link(id, { session: 'sess-1', [key]: value }), key + ' ' + what);
    }
  }
  assert.strictEqual(s.get(id).kind, 'upstream');
  assert.strictEqual(s.get(id).status, 'found');
});

test('a file with an item whose kind is not text still loads the others', () => {
  const file = tmpFile();
  const s = new IssueStore(file);
  s.create(Object.assign({ id: 'good' }, UPSTREAM));
  s.create(Object.assign({ id: 'odd' }, UPSTREAM));
  s.flushSync();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  (saved.issues || saved.items).odd.kind = { toString: null };
  fs.writeFileSync(file, JSON.stringify(saved));
  const realError = console.error;
  console.error = () => {};
  try { assert.deepStrictEqual(new IssueStore(file).list().map((i) => i.id), ['good']); } finally { console.error = realError; }
});

test('a bug in our own project takes the GitHub statuses', () => {
  const s = freshStore();
  const r = s.create({ kind: 'bug', title: 'Low bug', repo: 'GatherPress/gatherpress', status: 'drafted' });
  assert.ifError(r.error);
  assert.strictEqual(r.issue.kind, 'bug');
  assert.match(s.create({ kind: 'bug', title: 'y', status: 'reported' }).error, /status for a bug item/);
});

test('create defaults the status to found and records who added it', () => {
  const s = freshStore();
  const r = s.create(UPSTREAM, { by: 'gutenberg', session: 'abc-123' });
  assert.ifError(r.error);
  assert.strictEqual(r.issue.status, 'found');
  assert.strictEqual(r.issue.id, 'enter-selects-a-hidden-option');
  assert.deepStrictEqual(r.issue.source, { by: 'gutenberg', session: 'abc-123' });
  assert.strictEqual(r.issue.history.length, 1);
  assert.match(r.issue.history[0].text, /^Added as Found/);
});

test('a chosen id is kept, a duplicate id is refused with 409, a bad id with 400', () => {
  const s = freshStore();
  assert.strictEqual(s.create(Object.assign({ id: 'gb-combobox' }, UPSTREAM)).issue.id, 'gb-combobox');
  const dup = s.create(Object.assign({ id: 'gb-combobox' }, UPSTREAM));
  assert.strictEqual(dup.status, 409);
  for (const id of ['__proto__', 'A', 'has space', 'x', '-lead']) {
    assert.strictEqual(s.create(Object.assign({ id: id }, UPSTREAM)).status, 400, id);
  }
});

test('generated ids do not collide', () => {
  const s = freshStore();
  const a = s.create(UPSTREAM).issue.id;
  const b = s.create(UPSTREAM).issue.id;
  assert.notStrictEqual(a, b);
  assert.strictEqual(b, a + '-2');
});

test('status must belong to the kind', () => {
  const s = freshStore();
  assert.match(s.create(Object.assign({ status: 'reported' }, UPSTREAM)).error, /status for a upstream item/);
  const sec = s.create({ kind: 'security', title: 'XSS', status: 'reported' });
  assert.ifError(sec.error);
  // A kind change that strands the status is refused, not silently reset.
  assert.match(s.update(sec.issue.id, { kind: 'upstream' }).error, /does not exist for a upstream item/);
  assert.ifError(s.update(sec.issue.id, { kind: 'upstream', status: 'filed' }).error);
});

test('repo accepts owner/repo and github.com URLs, and refuses anything that could break a link', () => {
  assert.strictEqual(cleanPatch(null, Object.assign({}, UPSTREAM, { repo: 'https://github.com/WordPress/gutenberg.git' }), { create: true }).issue.repo, 'WordPress/gutenberg');
  for (const bad of ['gutenberg', 'a/b/c', '../x', 'o/r?x=1', 'o/r#x', 'javascript:alert(1)']) {
    assert.match(cleanPatch(null, Object.assign({}, UPSTREAM, { repo: bad }), { create: true }).error || '', /repo must be/, bad);
  }
});

test('a repo part of "." or ".." is refused, and other dotted names are kept', () => {
  // Both would be read as path segments in every link built from the value.
  for (const bad of ['owner/.', 'owner/..', 'https://github.com/owner/..']) {
    assert.match(cleanPatch(null, Object.assign({}, UPSTREAM, { repo: bad }), { create: true }).error || '', /repo must be/, bad);
  }
  for (const good of ['owner/.github', 'owner/x.js', 'owner/...', 'owner/a..b']) {
    assert.strictEqual(cleanPatch(null, Object.assign({}, UPSTREAM, { repo: good }), { create: true }).issue.repo, good, good);
  }
});

test('links must be http(s) without credentials', () => {
  const base = Object.assign({}, UPSTREAM);
  assert.match(cleanPatch(null, Object.assign({ issueUrl: 'javascript:alert(1)' }, base), { create: true }).error, /issueUrl must start with http/);
  assert.match(cleanPatch(null, Object.assign({ prUrl: 'https://u:p@github.com/x' }, base), { create: true }).error, /prUrl/);
  assert.ifError(cleanPatch(null, Object.assign({ channelUrl: 'https://www.wordfence.com/threat-intel/' }, base), { create: true }).error);
});

test('snake_case keys from agents are accepted', () => {
  const r = cleanPatch(null, Object.assign({ found_in: 'a plugin', draft_path: 'C:\\x\\d.md', local_mitigation: 'mu-plugin' }, UPSTREAM), { create: true });
  assert.ifError(r.error);
  assert.strictEqual(r.issue.foundIn, 'a plugin');
  assert.strictEqual(r.issue.draftPath, 'C:\\x\\d.md');
  assert.strictEqual(r.issue.localMitigation, 'mu-plugin');
});

test('multi-line fields keep line breaks; one-line fields fold them', () => {
  const r = cleanPatch(null, Object.assign({ steps: '1. a\r\n2. b  ', product: 'x\n y' }, UPSTREAM), { create: true });
  assert.strictEqual(r.issue.steps, '1. a\n2. b');
  assert.strictEqual(r.issue.product, 'x y');
});

test('drafts: unknown keys dropped, empty draft removed, branch checked', () => {
  const r = cleanPatch(null, Object.assign({
    issueDraft: { title: 'T', body: 'B', junk: 'x' },
    prDraft: { branch: 'fix/combobox-enter-no-match', base: 'trunk' },
  }, UPSTREAM), { create: true });
  assert.deepStrictEqual(r.issue.issueDraft, { title: 'T', body: 'B' });
  assert.deepStrictEqual(r.issue.prDraft, { base: 'trunk', branch: 'fix/combobox-enter-no-match' });
  assert.strictEqual(cleanPatch(r.issue, { issueDraft: {} }).issue.issueDraft, undefined);
  assert.match(cleanPatch(r.issue, { prDraft: { branch: 'a..b' } }).error, /branch/);
  assert.match(cleanPatch(r.issue, { prDraft: 'x' }).error, /must be an object/);
});

test('non-text values are refused instead of stringified', () => {
  assert.match(cleanPatch(null, Object.assign({ summary: { a: 1 } }, UPSTREAM), { create: true }).error, /summary must be text/);
});

test('update: patch semantics, history names the status change and the fields', () => {
  const s = freshStore();
  const id = s.create(Object.assign({ summary: 'keep me' }, UPSTREAM)).issue.id;
  const r = s.update(id, { status: 'fix-ready', prUrl: 'https://github.com/WordPress/gutenberg/pull/1', note: 'branch pushed' }, { by: 'dashboard' });
  assert.ifError(r.error);
  assert.strictEqual(r.issue.summary, 'keep me');
  const last = r.issue.history[r.issue.history.length - 1];
  assert.strictEqual(last.by, 'dashboard');
  assert.match(last.text, /Found → Fix ready, not submitted; changed prUrl; branch pushed/);
  // Clearing a field with null or ''.
  assert.strictEqual(s.update(id, { summary: '' }).issue.summary, undefined);
});

test('an update that changes nothing writes no history', () => {
  const s = freshStore();
  const id = s.create(UPSTREAM).issue.id;
  const r = s.update(id, { title: UPSTREAM.title });
  assert.strictEqual(r.unchanged, true);
  assert.strictEqual(s.get(id).history.length, 1);
});

test('update and remove of a missing id', () => {
  const s = freshStore();
  assert.strictEqual(s.update('nope', { status: 'found' }).status, 404);
  assert.strictEqual(s.remove('nope'), false);
  assert.strictEqual(s.get('__proto__'), null);
});

test('openCount leaves out merged, closed and disclosed but not fixed', () => {
  const s = freshStore();
  s.create(UPSTREAM);
  s.create(Object.assign({ status: 'merged' }, UPSTREAM));
  s.create({ kind: 'security', title: 'a', status: 'fixed' });
  s.create({ kind: 'security', title: 'b', status: 'disclosed' });
  assert.strictEqual(s.openCount(), 2);
});

test('save and reload round-trip through the file', () => {
  const file = tmpFile();
  const a = new IssueStore(file);
  const id = a.create(Object.assign({ status: 'verified', issueDraft: { title: 'T' } }, UPSTREAM), { by: 'x' }).issue.id;
  a.flushSync();
  const b = new IssueStore(file);
  b._scheduleSave = () => {};
  assert.deepStrictEqual(b.get(id), a.get(id));
});

test('load drops a bad field, keeps the rest, and backs the file up', () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ version: 1, items: {
    good: Object.assign({ issueUrl: 'javascript:alert(1)', summary: 'ok', status: 'filed' }, UPSTREAM),
    'BAD ID': UPSTREAM,
    notitle: { kind: 'upstream' },
  } }));
  const errors = [];
  const orig = console.error;
  console.error = (m) => errors.push(m);
  let s;
  try { s = new IssueStore(file); } finally { console.error = orig; }
  assert.deepStrictEqual(Object.keys(s.items), ['good']);
  assert.strictEqual(s.get('good').issueUrl, undefined);
  assert.strictEqual(s.get('good').summary, 'ok');
  assert.strictEqual(s.get('good').status, 'filed');
  assert.ok(fs.existsSync(file + '.bak-invalid'));
  assert.ok(errors.some((m) => /good — issueUrl/.test(m)), errors.join('\n'));
});

test('a corrupt file is copied aside, not lost, and left in place', () => {
  const file = tmpFile();
  fs.writeFileSync(file, '{ not json');
  const orig = console.error;
  console.error = () => {};
  let s;
  try { s = new IssueStore(file); } finally { console.error = orig; }
  assert.strictEqual(s.list().length, 0);
  const kept = fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith('issues.json.corrupt-'));
  assert.strictEqual(kept.length, 1);
  // A copy, so a second instance that read the owner's file mid-write does not
  // move the owner's file away. A store that changes nothing writes nothing.
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{ not json');
  s.flushSync();
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{ not json');
  // A second load of the same corrupt bytes adds no second backup.
  console.error = () => {};
  try { new IssueStore(file); } finally { console.error = orig; }
  const again = fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith('issues.json.corrupt-'));
  assert.deepStrictEqual(again, kept);
  // Different corrupt bytes get their own backup.
  fs.writeFileSync(file, '{ still not json');
  console.error = () => {};
  try { new IssueStore(file); } finally { console.error = orig; }
  const third = fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith('issues.json.corrupt-'));
  assert.strictEqual(third.length, 2);
});

test('two different corrupt backups in the same millisecond do not overwrite each other', () => {
  const file = tmpFile();
  const realNow = Date.now;
  const orig = console.error;
  Date.now = () => 1700000000000;
  console.error = () => {};
  try {
    fs.writeFileSync(file, '{ first bad');
    new IssueStore(file);
    fs.writeFileSync(file, '{ second bad');
    new IssueStore(file);
  } finally {
    Date.now = realNow;
    console.error = orig;
  }
  const dir = path.dirname(file);
  const names = fs.readdirSync(dir).filter((f) => f.startsWith('issues.json.corrupt-')).sort();
  assert.deepStrictEqual(names, ['issues.json.corrupt-1700000000000', 'issues.json.corrupt-1700000000000-1']);
  assert.strictEqual(fs.readFileSync(path.join(dir, names[0]), 'utf8'), '{ first bad');
  assert.strictEqual(fs.readFileSync(path.join(dir, names[1]), 'utf8'), '{ second bad');
});

test('a failed save stays dirty and flushSync() retries it', () => {
  const file = tmpFile();
  const s = new IssueStore(file);
  assert.strictEqual(s.hasPendingSave(), false);
  s.create(UPSTREAM);
  assert.strictEqual(s.hasPendingSave(), true);
  const realWrite = s._write;
  s._write = () => { throw new Error('disk full'); };
  assert.throws(() => s.flushSync(), /disk full/);
  assert.strictEqual(s.hasPendingSave(), true, 'still dirty after the failed write');
  s._write = realWrite;
  s.flushSync();
  assert.strictEqual(s.hasPendingSave(), false);
  assert.strictEqual(new IssueStore(file).list().length, 1);
});

test('update refuses a body that is not a JSON object', () => {
  const s = freshStore();
  const id = s.create(UPSTREAM).issue.id;
  for (const bad of [null, [], 'text']) assert.strictEqual(s.update(id, bad).status, 400, JSON.stringify(bad));
  assert.strictEqual(s.create(null).status, 400);
});

test('a kind change that leaves the status behind is refused', () => {
  const s = freshStore();
  const id = s.create(Object.assign({ status: 'pr-open' }, UPSTREAM)).issue.id;
  const r = s.update(id, { kind: 'security' });
  assert.strictEqual(r.status, 400);
  assert.match(r.error, /status/);
});

test('loadIssue keeps history entries and trims bad ones', () => {
  const r = loadIssue('x1', Object.assign({ history: [{ at: '2026-12-02T00:00:00Z', text: 'a', by: 'me' }, 'junk', { text: 'no at' }] }, UPSTREAM));
  assert.deepStrictEqual(r.issue.history, [{ at: '2026-12-02T00:00:00Z', by: 'me', text: 'a' }]);
});

test('severityLevel and bounty take their keys, any case, or an alias', () => {
  const ok = (patch) => cleanPatch(null, Object.assign({}, UPSTREAM, patch), { create: true });
  assert.strictEqual(ok({ severityLevel: 'HIGH' }).issue.severityLevel, 'high');
  assert.strictEqual(ok({ severity_level: 'moderate' }).issue.severityLevel, 'medium');
  assert.strictEqual(ok({ bounty: 'yes' }).issue.bounty, 'eligible');
  assert.strictEqual(ok({ bounty: 'unknown' }).issue.bounty, 'maybe');
  assert.match(ok({ severityLevel: 'severe' }).error, /severityLevel must be one of: critical, high/);
  assert.match(ok({ bounty: 'paid' }).error, /bounty must be one of/);
  // Cleared like any other field.
  const r = ok({ bounty: 'no' });
  assert.strictEqual(cleanPatch(r.issue, { bounty: '' }).issue.bounty, undefined);
});

test('slug takes plugin slugs and package names, nothing that could break a filter', () => {
  const ok = (slug) => cleanPatch(null, Object.assign({}, UPSTREAM, { slug }), { create: true });
  assert.strictEqual(ok('SearchWP').issue.slug, 'searchwp');
  assert.strictEqual(ok('@wordpress/components').issue.slug, '@wordpress/components');
  for (const bad of ['two words', '../x', 'a/b/c', '<b>']) assert.match(ok(bad).error, /slug must be/, bad);
});

test('effectiveSeverity: the set level wins, else the most severe word before "(", else CVSS', () => {
  assert.strictEqual(effectiveSeverity({ severityLevel: 'low', severity: 'critical' }), 'low');
  assert.strictEqual(effectiveSeverity({ severity: 'high' }), 'high');
  assert.strictEqual(effectiveSeverity({ severity: 'low-medium' }), 'medium');
  assert.strictEqual(effectiveSeverity({ severity: 'high (medium if no Contributor accounts)' }), 'high');
  assert.strictEqual(effectiveSeverity({ severity: 'Moderate' }), 'medium');
  assert.strictEqual(effectiveSeverity({ severity: 'CVSS 9.8' }), 'critical');
  assert.strictEqual(effectiveSeverity({ severity: 'CVSS 6.4' }), 'medium');
  assert.strictEqual(effectiveSeverity({ severity: 'follow-up later' }), null);
  assert.strictEqual(effectiveSeverity({}), null);
  // "highlight" is not "high".
  assert.strictEqual(effectiveSeverity({ severity: 'highlight bug' }), null);
});

test('effectiveSeverity reads the CVSS score, not the CVSS version', () => {
  const lvl = (severity) => effectiveSeverity({ severity });
  assert.strictEqual(lvl('cvss:3.1 score 5.3'), 'medium');
  assert.strictEqual(lvl('CVSS 3.1 base 9.8'), 'critical');
  assert.strictEqual(lvl('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H 9.8'), 'critical');
  assert.strictEqual(lvl('CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N 8.7'), 'high');
  assert.strictEqual(lvl('CVSS 7.5 (CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N)'), 'high');
  // A version with no score after it gives no level; a lone 3.1 is a score.
  assert.strictEqual(lvl('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'), null);
  assert.strictEqual(lvl('CVSS 3.1'), 'low');
  assert.strictEqual(lvl('CVSS 11'), null);
  // The known cost: a score of 4.0 followed by a number reads as a version.
  assert.strictEqual(lvl('CVSS 4.0 (5 affected sites)'), 'medium');
  // A score after a long CVSS 4.0 vector (past 120 characters) is still found.
  const longVector = 'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N/E:A/CR:H/IR:H/AR:H/MAV:N/MAC:L/MAT:N/MPR:N/MUI:N/MVC:H/MVI:H/MVA:H/S:N/AU:N/R:A';
  assert.ok(longVector.length > 120 && longVector.length < 195, String(longVector.length));
  assert.strictEqual(lvl(longVector + ' 9.8'), 'critical');
  // Only a number that directly follows "cvss" (or its version and vector) counts.
  assert.strictEqual(lvl('CVSS not computed, 3 sites affected'), null);
  assert.strictEqual(lvl('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H, affects 3 sites'), null);
  assert.strictEqual(lvl('CVSS base score: 9.8'), 'critical');
  assert.strictEqual(lvl('CVSS v3.1 base score 7.5'), 'high');
  assert.strictEqual(lvl('CVSS 9.8.'), 'critical');
  // A bare major version before the score is skipped too; alone it is a score.
  assert.strictEqual(lvl('CVSS v3: 9.8'), 'critical');
  assert.strictEqual(lvl('CVSS v4: 9.3'), 'critical');
  assert.strictEqual(lvl('CVSS 3 9.8'), 'critical');
  assert.strictEqual(lvl('CVSS 3'), 'low');
});

test('every kind has found and closed, and status keys are unique', () => {
  for (const kind of Object.keys(STATUSES)) {
    const keys = STATUSES[kind].map((s) => s.key);
    assert.ok(keys.includes('found') && keys.includes('closed'), kind);
    assert.strictEqual(new Set(keys).size, keys.length, kind);
  }
});

// cveEligible is the one yes/no field. Only `true` is stored: "no" clears the
// field, so absent and false are never two spellings of one state.
test('cveEligible takes a boolean or yes/no words, stores only true, and refuses the rest', () => {
  const s = freshStore();
  const id = s.create(Object.assign({ cveEligible: true }, UPSTREAM)).issue.id;
  assert.strictEqual(s.get(id).cveEligible, true);
  assert.strictEqual(s.update(id, { cveEligible: 'no' }).issue.cveEligible, undefined);
  assert.strictEqual(s.update(id, { cveEligible: 'YES' }).issue.cveEligible, true);
  assert.strictEqual(s.update(id, { cveEligible: false }).issue.cveEligible, undefined);
  assert.strictEqual(s.update(id, { cve_eligible: '1' }).issue.cveEligible, true);
  assert.match(s.update(id, { cveEligible: 'ye' }).error, /cveEligible must be yes or no/);
  assert.match(s.update(id, { cveEligible: 1 }).error, /cveEligible must be yes or no/);
  assert.match(s.update(id, { cveEligible: { a: 1 } }).error, /cveEligible must be yes or no/);
  // A boolean on any text field is still refused.
  assert.match(s.update(id, { summary: true }).error, /summary must be text/);
});

test('a false cveEligible on an item that never had one writes no history', () => {
  const s = freshStore();
  const id = s.create(UPSTREAM).issue.id;
  assert.strictEqual(s.update(id, { cveEligible: false }).unchanged, true);
});

test('cveEligible and triage survive a save and reload; a bad stored value is dropped', () => {
  const file = tmpFile();
  const a = new IssueStore(file);
  const id = a.create(Object.assign({ cveEligible: 'yes', triage: 'reporting link is dead' }, UPSTREAM)).issue.id;
  a.flushSync();
  const b = new IssueStore(file);
  b._scheduleSave = () => {};
  assert.strictEqual(b.get(id).cveEligible, true);
  assert.strictEqual(b.get(id).triage, 'reporting link is dead');

  const file2 = tmpFile();
  fs.writeFileSync(file2, JSON.stringify({ version: 1, items: {
    hand: Object.assign({ cveEligible: 'maybe', triage: 'kept' }, UPSTREAM),
  } }));
  const orig = console.error;
  console.error = () => {};
  let c;
  try { c = new IssueStore(file2); } finally { console.error = orig; }
  assert.strictEqual(c.get('hand').cveEligible, undefined);
  assert.strictEqual(c.get('hand').triage, 'kept');
});

test('triage is one line of at most 500 characters, and an empty value clears it', () => {
  const s = freshStore();
  const id = s.create(Object.assign({ triage: 'dead\nlink' }, UPSTREAM)).issue.id;
  assert.strictEqual(s.get(id).triage, 'dead link');
  assert.match(s.update(id, { triage: 'x'.repeat(501) }).error, /triage is longer than 500/);
  const r = s.update(id, { triage: '' });
  assert.strictEqual(r.issue.triage, undefined);
  assert.match(r.issue.history[r.issue.history.length - 1].text, /changed triage/);
});

// ---------- session links (issue #54) ----------

test('sessionLinks: the adder is "discovered", a history-only session is "updated", a stored role replaces "updated"', () => {
  const s = freshStore();
  const id = s.create(UPSTREAM, { session: 'sess-a' }).issue.id;
  s.update(id, { summary: 'x' }, { session: 'sess-b' });
  s.update(id, { summary: 'y' }, { session: 'sess-c' });
  s.link(id, { session: 'sess-c', role: 'fixing' }, { session: 'sess-c' });
  const rows = Object.fromEntries(sessionLinks(s.get(id)).map((r) => [r.session, r.roles]));
  assert.deepStrictEqual(rows, { 'sess-a': ['discovered'], 'sess-b': ['updated'], 'sess-c': ['fixing'] });
  // The order is tested with fixed times below: these writes can share a
  // millisecond, and then the order would depend on the clock (PR #73 review).
  // An item with no sessions anywhere has no rows.
  assert.deepStrictEqual(sessionLinks(freshStore().create(UPSTREAM).issue), []);
});

test('link: same session, role and note twice writes once; a new note updates the entry; roles are checked', () => {
  const s = freshStore();
  const id = s.create(UPSTREAM).issue.id;
  assert.ifError(s.link(id, { session: 'sess-a', role: 'verified' }).error);
  const n = s.get(id).history.length;
  assert.strictEqual(s.link(id, { session: 'sess-a', role: 'verified' }).unchanged, true);
  assert.strictEqual(s.get(id).history.length, n);
  const r = s.link(id, { session: 'sess-a', role: 'verified', note: 'second look' });
  assert.strictEqual(r.issue.sessions.length, 1);
  assert.strictEqual(r.issue.sessions[0].note, 'second look');
  assert.match(r.issue.history[r.issue.history.length - 1].text, /Session link updated: verified \(second look\)/);
  // No role means "mentioned".
  assert.strictEqual(s.link(id, { session: 'sess-b' }).issue.sessions[1].role, 'mentioned');
  assert.match(s.link(id, { session: 'sess-a', role: 'owner' }).error, /role must be one of/);
  assert.match(s.link(id, { session: 'bad id!', role: 'fixing' }).error, /session must be/);
  assert.strictEqual(s.link('nope', { session: 'sess-a' }).status, 404);
});

test('a patch cannot write the sessions list; the list keeps at most MAX_LINKS entries', () => {
  const s = freshStore();
  const id = s.create(UPSTREAM).issue.id;
  s.link(id, { session: 'sess-a', role: 'fixing' });
  s.update(id, { sessions: [{ session: 'forged', role: 'fixing', at: '2026-01-01T00:00:00Z' }], summary: 'z' });
  assert.deepStrictEqual(s.get(id).sessions.map((l) => l.session), ['sess-a']);
  for (let n = 0; n < MAX_LINKS + 5; n++) s.link(id, { session: 'sess-' + n, role: 'mentioned' });
  assert.strictEqual(s.get(id).sessions.length, MAX_LINKS);
  assert.strictEqual(s.get(id).sessions[MAX_LINKS - 1].session, 'sess-' + (MAX_LINKS + 4), 'the newest is kept');
});

test('a role on create stores the link; a role without a session refuses the add', () => {
  const s = freshStore();
  const r = s.create(Object.assign({ role: 'verified' }, UPSTREAM), { session: 'sess-a' });
  assert.ifError(r.error);
  assert.deepStrictEqual(r.issue.sessions.map((l) => [l.session, l.role]), [['sess-a', 'verified']]);
  assert.deepStrictEqual(sessionLinks(r.issue)[0].roles, ['discovered', 'verified']);
  const before = Object.keys(s.items).length;
  assert.match(s.create(Object.assign({ role: 'verified', title: 'other' }, { kind: 'bug' }), { by: 'cli' }).error, /role needs a session/);
  assert.strictEqual(Object.keys(s.items).length, before, 'nothing was added');
});

test('load keeps good session links and drops bad ones, with the rest of the item', () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ version: 1, items: {
    linked: Object.assign({ sessions: [
      { session: 'sess-a', role: 'fixing', at: '2026-12-01T00:00:00Z' },
      { session: 'sess-b', role: 'owner', at: '2026-12-01T00:00:00Z' },
      { session: 'sess-c', role: 'verified' },
      'not an object',
    ] }, UPSTREAM),
    notalist: Object.assign({ sessions: 'sess-a' }, UPSTREAM),
  } }));
  const errors = [];
  const orig = console.error;
  console.error = (m) => errors.push(m);
  let s;
  try { s = new IssueStore(file); } finally { console.error = orig; }
  assert.deepStrictEqual(s.get('linked').sessions.map((l) => l.session), ['sess-a']);
  assert.strictEqual(s.get('linked').title, UPSTREAM.title);
  assert.strictEqual(s.get('notalist').sessions, undefined);
  assert.ok(errors.some((m) => /linked — sessions\[1\]: role must be one of/.test(m)), errors.join('\n'));
  assert.ok(errors.some((m) => /linked — sessions\[2\]: no valid date/.test(m)), errors.join('\n'));
  assert.ok(errors.some((m) => /notalist — sessions: not a list/.test(m)), errors.join('\n'));
});

test('sessionLinks orders sessions newest first by instant, not by the text of the time', () => {
  // PR #73 review: "…T10:00:00+02:00" is 08:00Z, older than "…T09:00:00Z",
  // but sorts after it as text. Fixed times, so the order does not depend on
  // the clock.
  const issue = {
    source: { session: 'sess-a' },
    createdAt: '2026-12-01T07:00:00Z',
    sessions: [{ session: 'sess-c', role: 'fixing', at: '2026-12-01T09:00:00Z' }],
    history: [
      { at: '2026-12-01T07:00:00Z', session: 'sess-a' },
      { at: '2026-12-01T10:00:00+02:00', session: 'sess-b' },
    ],
  };
  const rows = sessionLinks(issue);
  assert.deepStrictEqual(rows.map((r) => r.session), ['sess-c', 'sess-b', 'sess-a']);
  // The time shown is the instant, in UTC.
  assert.strictEqual(rows[1].at, '2026-12-01T08:00:00.000Z');
});

test('a link time from the file is stored as ISO UTC', () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ version: 1, items: {
    linked: Object.assign({ sessions: [{ session: 'sess-a', role: 'fixing', at: '2026-12-01T10:00:00+02:00' }] }, UPSTREAM),
  } }));
  const s = new IssueStore(file);
  s._scheduleSave = () => {};
  assert.strictEqual(s.get('linked').sessions[0].at, '2026-12-01T08:00:00.000Z');
});

test('a stored role that is not text drops that link, not the store', () => {
  // PR #73 review: String() on { toString: null } threw from loadIssue(), and
  // the dashboard could not start.
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ version: 1, items: {
    linked: Object.assign({ sessions: [
      { session: 'sess-a', role: { toString: null }, at: '2026-12-01T00:00:00Z' },
      { session: 'sess-b', role: 'verified', at: '2026-12-01T00:00:00Z' },
    ] }, UPSTREAM),
  } }));
  const orig = console.error;
  console.error = () => {};
  let s;
  try { s = new IssueStore(file); } finally { console.error = orig; }
  assert.deepStrictEqual(s.get('linked').sessions.map((l) => l.session), ['sess-b']);
  // And through link(): a 400-style error, not a throw.
  assert.match(s.link('linked', { session: 'sess-c', role: { toString: null } }).error, /role must be text/);
  assert.match(s.link('linked', { session: 'sess-c', role: 7 }).error, /role must be text/);
});
