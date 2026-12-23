'use strict';

// The CVSS estimate: the formula (lib/cvss.js), where an item's estimate comes
// from (cvssEstimate() in lib/issues.js), and the field that holds the vector.

const test = require('node:test');
const assert = require('node:assert');

const cvss = require('../lib/cvss');
const { cleanPatch, cvssEstimate, effectiveSeverity, loadIssue } = require('../lib/issues');

const V31 = (s) => 'CVSS:3.1/' + s;

test('the base score is the one the specification gives', () => {
  // Published scores: examples of the specification's own document, and the
  // edges of the formula (no impact, the cap at 10, a changed scope).
  for (const [vector, score] of [
    ['AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', 9.8],
    ['AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H', 10],
    ['AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N', 6.1],
    ['AV:N/AC:L/PR:L/UI:N/S:C/C:L/I:L/A:N', 6.4],
    ['AV:N/AC:L/PR:L/UI:N/S:C/C:H/I:H/A:H', 9.9],
    ['AV:N/AC:H/PR:N/UI:R/S:U/C:L/I:N/A:N', 3.1],
    ['AV:N/AC:L/PR:L/UI:R/S:U/C:H/I:H/A:H', 8],
    ['AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H', 7.2],
    ['AV:N/AC:L/PR:H/UI:N/S:C/C:L/I:L/A:N', 5.5],
    ['AV:L/AC:L/PR:N/UI:R/S:U/C:H/I:H/A:H', 7.8],
    ['AV:P/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', 6.8],
    ['AV:A/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', 8.8],
    ['AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N', 0],
  ]) assert.strictEqual(cvss.baseScore(V31(vector)), score, vector);
  assert.strictEqual(cvss.baseScore('AV:N'), null);
  assert.strictEqual(cvss.baseScore(null), null);
});

test('the bands of the levels', () => {
  assert.deepStrictEqual([0, 0.1, 3.9, 4, 6.9, 7, 8.9, 9, 10].map(cvss.levelOf),
    ['info', 'low', 'low', 'medium', 'medium', 'high', 'high', 'critical', 'critical']);
});

test('the field takes a vector in the forms people paste, and refuses the rest by name', () => {
  const set = (v) => cleanPatch(null, { kind: 'security', title: 't', cvss: v }, { create: true });
  const stored = V31('AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N');
  for (const v of [stored, 'AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N', ' (av:n/ac:l/pr:l/ui:n/s:u/c:h/i:n/a:n) ', 'C:H/I:N/A:N/AV:N/AC:L/PR:L/UI:N/S:U']) {
    assert.strictEqual(set(v).issue.cvss, stored, v);
  }
  assert.strictEqual(set('CVSS:3.0/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N').issue.cvss, stored.replace('3.1', '3.0'), 'its own version stays');
  assert.match(set('7.5').error, /^cvss must be a CVSS 3\.1 vector, such as CVSS:3\.1\//);
  assert.match(set('AV:N/AC:L/PR:L/UI:N/S:U/C:H').error, /I, A are missing/);
  assert.match(set('AV:X/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N').error, /AV cannot be X/);
  assert.match(set('AV:N/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N').error, /AV is there twice/);
  assert.match(set('CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N').error, /only CVSS 3\.1/);
  assert.ok(set('constructor:N/__proto__:N').error);
  // A line break used to throw, and a throw while the file loads stops the server.
  assert.strictEqual(set('CVSS:3.1/AV:N/AC:L/PR:L/\r\nUI:N/S:U/C:H/I:N/A:N\u2028').issue.cvss, stored, 'copied with a line break in it');
  assert.match(set('AV:N/\nAC:L').error, /are missing/);
  assert.match(loadIssue('one-item', { kind: 'security', title: 't', status: 'found', cvss: 'AV:N/\nAC:L' }).dropped.join(), /^cvss: /);
  const cur = set(stored).issue;
  assert.ok(!('cvss' in cleanPatch(cur, { cvss: '' }).issue), 'empty clears it');
});

test('the estimate comes from the field, else from a vector or a score in the severity text', () => {
  const est = (i) => cvssEstimate(Object.assign({ kind: 'security' }, i));
  const vector = V31('AV:N/AC:L/PR:L/UI:R/S:U/C:H/I:H/A:H');
  assert.deepStrictEqual(est({ cvss: vector, severity: 'CVSS 3.1 5.3' }), { score: 8, vector: vector, from: 'vector' });
  assert.deepStrictEqual(est({ severity: 'High by the formula, CVSS 3.1 8.0 (AV:N/AC:L/PR:L/UI:R/S:U/C:H/I:H/A:H). In practice less.' }), { score: 8, vector: vector, from: 'text' });
  assert.strictEqual(est({ severity: 'High (CVSS 3.1 AV:L/AC:L/PR:N/UI:R/S:U/C:H/I:H/A:H as published)' }).score, 7.8, 'a vector with no number beside it');
  assert.strictEqual(est({ severity: 'Medium, CVSS 3.1 6.5 (AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N) on networks; 4.9 (PR:H) on others.' }).score, 6.5);
  assert.deepStrictEqual(est({ severity: 'CVSS 3.0 6.5' }), { score: 6.5, vector: '', from: 'text' });
  assert.strictEqual(est({ severity: 'High (CVSS:3.1/C:H/I:N/A:N/AV:N/AC:L/PR:L/UI:N/S:U)' }).score, 6.5, 'in any order, as in the field');
  assert.strictEqual(est({ severity: 'CVSS:4.0/VC:H/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }), null);
  // A 2.0 and a 4.0 vector have other metrics, and no 3.1 score.
  assert.strictEqual(est({ severity: 'AV:N/AC:L/Au:N/C:P/I:P/A:P' }), null);
  assert.strictEqual(est({ severity: 'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N' }), null);
  assert.strictEqual(est({ severity: 'high' }), null, 'a level is not turned into a number');
  for (const s of ['High (CVSS version 3.1)', 'CVSS v3.1', 'cvss v3', 'CVSS base v4.0']) assert.strictEqual(est({ severity: s }), null, s + ' is a version');
  for (const [s, n] of [['CVSS v3.1 8.0', 8], ['CVSS version 3.1, score 8.0', 8], ['CVSS score of 3.1', 3.1], ['CVSS 3.1', 3.1], ['CVSS v3: 9.8', 9.8]]) assert.strictEqual(est({ severity: s }).score, n, s);
  assert.strictEqual(est({}), null);
  assert.strictEqual(cvssEstimate(null), null);
});

test('the vector gives the level an item sorts by, unless a level was set', () => {
  const vector = V31('AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H');
  assert.strictEqual(effectiveSeverity({ cvss: vector, severity: 'low' }), 'critical');
  assert.strictEqual(effectiveSeverity({ cvss: vector, severityLevel: 'medium' }), 'medium');
  assert.strictEqual(effectiveSeverity({ severity: 'low' }), 'low');
});
