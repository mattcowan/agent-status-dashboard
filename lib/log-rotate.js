'use strict';

// Size-based rotation for data/server.log, run by bin/status.js just before it
// spawns the server with the log as its stdout and stderr.
//
// The log was opened for append on every spawn and never trimmed, so on a
// machine that has run the dashboard for months it only grew. Rotation keeps
// one older copy: when the log has reached MAX_LOG_BYTES it is renamed to
// server.log.1 (replacing any older .1), and the new server starts a fresh
// file. That bounds the pair at roughly twice the limit, and the copy still
// holds the run before the last restart, which is the one worth reading after
// a crash.
//
// It is checked at spawn and nowhere else, because the spawn is the one moment
// no healthy server is writing to the file: a running server writes through
// the file descriptor it inherited, and renaming the file under it would only
// move the growing file, not trim it. A server that runs for weeks can
// therefore pass the limit; the next spawn rotates it. (If a hung server that
// failed the health check still holds the file, it keeps writing to the .1
// copy after the rename, or the rename fails and nothing changes. Either way
// the new server gets a working log.)

const fs = require('fs');

// 1 MB: tens of thousands of lines of the server's one-line messages, far more
// than anyone reads back, and small enough that a forgotten log never matters.
const MAX_LOG_BYTES = 1024 * 1024;

// Rotate `file` if it is at least `maxBytes` long. Never throws: the caller is
// often a hook, and a hook must not fail over a log. Every failure (no file
// yet, the file held open by another process on Windows, a read-only folder)
// leaves things as they were, and the server appends to the old file as it
// always did. Returns true only when the file was rotated.
function rotate(file, maxBytes) {
  const limit = maxBytes > 0 ? maxBytes : MAX_LOG_BYTES;
  try {
    if (typeof file !== 'string' || !file) return false;
    let size;
    try { size = fs.statSync(file).size; } catch (_) { return false; }
    if (!(size >= limit)) return false;
    const old = file + '.1';
    // rename replaces an existing target on POSIX and on Windows alike, but
    // removing it first means a .1 that cannot be replaced (held open, or a
    // folder of that name) fails here, alone, and the rename still gets a try.
    try { fs.rmSync(old, { force: true }); } catch (_) { /* ignore */ }
    fs.renameSync(file, old);
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = { rotate, MAX_LOG_BYTES };
