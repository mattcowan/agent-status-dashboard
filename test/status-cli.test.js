'use strict';

// The pure helpers of bin/status.js. Requiring the file starts nothing: main()
// runs only when the file is the command (require.main === module), so these
// tests never send a hook, make a request or start the server.

const test = require('node:test');
const assert = require('node:assert');

const { parseArgs, issueFlags, cveFilter, roleLinkMissing } = require('../bin/status');

const flags = (argv) => issueFlags(parseArgs(argv));

test('a bare --cveEligible or --cve-eligible means yes; a bare text flag is left out', () => {
  // PR #70 review: the camelCase spelling, bare, was dropped, because the
  // value was tested for a string before the spelling was chosen.
  assert.deepStrictEqual(flags(['--cveEligible']), { cveEligible: 'yes' });
  assert.deepStrictEqual(flags(['--cve-eligible']), { cveEligible: 'yes' });
  assert.deepStrictEqual(flags(['--cveEligible', 'no']), { cveEligible: 'no' });
  assert.deepStrictEqual(flags(['--cve-eligible', 'no']), { cveEligible: 'no' });
  // A text flag with no value has nothing to send, and must not clear the
  // field: it stays out of the patch.
  assert.deepStrictEqual(flags(['--foundIn']), {});
  assert.deepStrictEqual(flags(['--found-in']), {});
  // An empty value is sent: that is how a field is cleared.
  assert.deepStrictEqual(flags(['--triage', '']), { triage: '' });
});

test('--cve takes eligible, hunt or unmarked, and nothing an object inherits', () => {
  // PR #70 review: `constructor` returned the whole list and `__proto__`
  // made filter() throw, because the lookup found Object.prototype members.
  const items = [
    { id: 'a', cveEligible: true },
    { id: 'b', cveEligible: true, cve: 'CVE-2026-0001' },
    { id: 'c' },
  ];
  const ids = (choice) => items.filter(cveFilter(choice)).map((i) => i.id);
  assert.deepStrictEqual(ids('eligible'), ['a', 'b']);
  assert.deepStrictEqual(ids('hunt'), ['a']);
  assert.deepStrictEqual(ids('unmarked'), ['c']);
  for (const bad of ['constructor', '__proto__', 'toString', 'hasOwnProperty', '', 'Eligible', true, undefined]) {
    assert.strictEqual(cveFilter(bad), null, String(bad));
  }
});

test('a --role the server did not store is reported, a stored one is not', () => {
  // PR #73 review: a server older than the role feature drops the role, still
  // writes the rest and answers 200. The CLI now checks the returned item.
  const body = { role: 'Fixing', session: 'sess-a' };
  assert.strictEqual(roleLinkMissing(body, { sessions: [{ session: 'sess-a', role: 'fixing' }] }), false);
  assert.strictEqual(roleLinkMissing(body, { sessions: [{ session: 'sess-a', role: 'verified' }] }), true);
  assert.strictEqual(roleLinkMissing(body, {}), true, 'an old server returns no sessions at all');
  // The server trims the session id, so a spaced --session that worked is not
  // reported as missing (PR #73 review, round 2).
  assert.strictEqual(roleLinkMissing({ role: 'fixing', session: ' sess-a ' }, { sessions: [{ session: 'sess-a', role: 'fixing' }] }), false);
  // Nothing to check without a role or without a session.
  assert.strictEqual(roleLinkMissing({ session: 'sess-a' }, {}), false);
  assert.strictEqual(roleLinkMissing({ role: 'fixing' }, {}), false);
});
