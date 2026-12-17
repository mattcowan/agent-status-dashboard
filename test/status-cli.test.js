'use strict';

// The pure helpers of bin/status.js. Requiring the file starts nothing: main()
// runs only when the file is the command (require.main === module), so these
// tests never send a hook, make a request or start the server.

const test = require('node:test');
const assert = require('node:assert');

const { parseArgs, issueFlags, cveFilter } = require('../bin/status');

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
