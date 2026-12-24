'use strict';

// How long to wait before a failed save is tried again (issue #97). Shared by
// lib/store.js and lib/issues.js, which each hold their own timer.
//
// The usual cause is short: a virus scanner or a backup program that has the
// file open. So the first wait is one second. The other cause, a full disk,
// lasts until the user does something, and each try writes the whole file to a
// temp file first. So the wait doubles, and stops at one minute: that is how
// long a change can be in memory only after the disk is good again, on a board
// where nothing else happens. A new change is saved after the usual delay,
// whatever the wait is.
const FIRST_MS = 1000;
const MAX_MS = 60 * 1000;

function retryDelay(failures) {
  return Math.min(MAX_MS, FIRST_MS * Math.pow(2, failures - 1));
}

module.exports = { retryDelay, FIRST_MS, MAX_MS };
