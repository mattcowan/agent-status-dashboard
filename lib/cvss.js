'use strict';

// The CVSS 3.1 base score, worked out from a vector such as
// CVSS:3.1/AV:N/AC:L/PR:L/UI:R/S:U/C:H/I:H/A:H.
//
// Sessions write a vector for a vulnerability they find, and the tab shows the
// score as an ESTIMATE: it helps to sort the work, and the score that counts is
// the one the project or the CNA publishes. Only the vector is stored, never
// the number, so the two cannot disagree.
//
// 3.1, not 4.0, on purpose. The programs these reports go to (Wordfence,
// Patchstack, WPScan) and almost every published CVE score with 3.1, so the
// estimate can be compared with them. A 4.0 score also has no formula: it is a
// lookup in a table of 270 rows. A 4.0 vector is refused with a message rather
// than stored without a score. A 3.0 vector uses the same base formula and
// keeps its prefix.
//
// Pure functions of a string. The formula and the numbers are section 7 of the
// specification: https://www.first.org/cvss/v3-1/specification-document

const WEIGHTS = {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
  AC: { L: 0.77, H: 0.44 },
  PR: { N: 0.85, L: 0.62, H: 0.27 },
  UI: { N: 0.85, R: 0.62 },
  S: { U: 0, C: 0 },
  C: { H: 0.56, L: 0.22, N: 0 },
  I: { H: 0.56, L: 0.22, N: 0 },
  A: { H: 0.56, L: 0.22, N: 0 },
};
// The access a user needs counts for less when the scope changes.
const PR_SCOPE_CHANGED = { N: 0.85, L: 0.68, H: 0.5 };
const ORDER = Object.keys(WEIGHTS);

const EXAMPLE = 'CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N';

// { metrics } from "AV:N/AC:L/…" when each of the eight base metrics is there
// one time with a value it can have, else { error }. The order is free, as the
// specification allows.
function readMetrics(text) {
  const metrics = {};
  for (const part of text.split('/')) {
    const m = part.match(/^([A-Z]{1,3}):([A-Z])$/);
    if (!m || !Object.prototype.hasOwnProperty.call(WEIGHTS, m[1])) return { error: '"' + part.slice(0, 20) + '" is not a base metric' };
    if (metrics[m[1]]) return { error: m[1] + ' is there twice' };
    if (!Object.prototype.hasOwnProperty.call(WEIGHTS[m[1]], m[2])) return { error: m[1] + ' cannot be ' + m[2] };
    metrics[m[1]] = m[2];
  }
  const missing = ORDER.filter((k) => !metrics[k]);
  return missing.length ? { error: missing.join(', ') + (missing.length > 1 ? ' are missing' : ' is missing') } : { metrics: metrics };
}

function format(version, metrics) {
  return 'CVSS:' + version + '/' + ORDER.map((k) => k + ':' + metrics[k]).join('/');
}

// One vector and nothing else, as the item's `cvss` field takes it. The prefix
// is optional and then 3.1. { vector } in the usual order, or { error }.
//
// All white space goes first, not only at the ends: a vector copied from a PDF
// can have a line break in it. It also keeps the match below from being null
// ("." does not match a line break), which threw, and a throw here while
// data/issues.json loads would keep the server from starting (PR #95 review).
function parseVector(raw) {
  const s = String(raw).replace(/\s+/g, '').replace(/^\(|\)$/g, '').toUpperCase();
  const m = s.match(/^(?:CVSS:(\d+\.\d+)\/)?(.*)$/);
  if ((m[1] && m[1] !== '3.1' && m[1] !== '3.0') || /(?:^|\/)(?:AT|VC):/.test(m[2])) {
    return { error: 'only CVSS 3.1 (or 3.0) vectors have a score here' };
  }
  const r = readMetrics(m[2]);
  return r.error ? r : { vector: format(m[1] || '3.1', r.metrics) };
}

// The first complete vector inside free text, or null. Sessions wrote vectors
// into the severity text before there was a field for them ("High, CVSS 3.1
// 8.0 (AV:N/AC:L/…)"). A 2.0 or a 4.0 vector has other metrics, so it is never
// complete here and gives null. The order is free, as in the field.
function findVector(text) {
  for (const m of String(text).matchAll(/(?:CVSS:(3\.[01])\/)?((?<![A-Z])[A-Z]{1,3}:[A-Z](?:\/[A-Z]{1,3}:[A-Z])+)/g)) {
    // What follows the base metrics (a temporal metric) does not change the
    // base score, so only the known ones are read.
    const base = m[2].split('/').filter((p) => Object.prototype.hasOwnProperty.call(WEIGHTS, p.split(':')[0])).join('/');
    if (/(?:^|\/)(?:AT|VC):/.test(m[2])) continue;
    const r = readMetrics(base);
    if (r.metrics) return format(m[1] || '3.1', r.metrics);
  }
  return null;
}

// Up to one decimal, the way the specification defines it (appendix A): on
// whole numbers, because 4.02 * 100000 is not exact in floating point and a
// plain ceil() gives some vectors a tenth too much.
function roundUp(x) {
  const n = Math.round(x * 100000);
  return n % 10000 === 0 ? n / 100000 : (Math.floor(n / 10000) + 1) / 10;
}

// The base score of a vector parseVector() or findVector() returned, 0 to 10,
// or null for anything else.
function baseScore(vector) {
  const m = String(vector).match(/^CVSS:3\.[01]\/(.*)$/);
  const v = m && readMetrics(m[1]).metrics;
  if (!v) return null;
  const changed = v.S === 'C';
  const w = (k) => WEIGHTS[k][v[k]];
  const lost = 1 - (1 - w('C')) * (1 - w('I')) * (1 - w('A'));
  const impact = changed ? 7.52 * (lost - 0.029) - 3.25 * Math.pow(lost - 0.02, 15) : 6.42 * lost;
  if (impact <= 0) return 0;
  const ease = 8.22 * w('AV') * w('AC') * (changed ? PR_SCOPE_CHANGED[v.PR] : w('PR')) * w('UI');
  return roundUp(Math.min((changed ? 1.08 : 1) * (impact + ease), 10));
}

// The severity level for a score: the bands of the specification, with the
// dashboard's own key for "None".
function levelOf(score) {
  return score >= 9 ? 'critical' : score >= 7 ? 'high' : score >= 4 ? 'medium' : score > 0 ? 'low' : 'info';
}

module.exports = { parseVector, findVector, baseScore, levelOf, EXAMPLE };
