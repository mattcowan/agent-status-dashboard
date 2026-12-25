'use strict';

// The state of the laptop, as Hibearnate reports it: which power mode is on,
// what keeps it awake, why it slept last, and what is wrong (memory, disk,
// battery, heat, changed power settings).
//
// The other half of lib/hibearnate.js. That file tells Hibearnate that a
// session is working; this one reads what Hibearnate says back, from
// %LOCALAPPDATA%\Hibearnate\status.json (format: Hibearnate's readme, "Status
// file"). A file and not a port, for the same reasons as the lease: neither
// program has to be up for the other to work, and nobody opens a socket.
//
// It only reads. Nothing here can change a power mode, and there is no route
// that could: a click in Hibearnate's own menu does that.
//
// What this module adds to the file is the one thing the file cannot say:
// that Hibearnate is gone. A run that is killed while it keeps the laptop
// awake leaves "the lid does nothing" in the power plan, so the laptop stays
// on in a bag. Nobody else can notice that.

const fs = require('fs');
const path = require('path');
const hibearnate = require('./hibearnate');

// Hibearnate writes at least once a minute, so this is three missed writes.
const STALE_MS = 3 * 60 * 1000;
// How often startBackground() calls tick(), and how many ticks in a row must
// see the same old file before "it is gone" is said. Ticks and not the clock
// alone: while the laptop sleeps, no tick runs. Right after a wake the file is
// hours old with Hibearnate perfectly well, and it writes again within its
// next poll (10 s), which is one tick at most.
const TICK_MS = 30 * 1000;
const SILENT_TICKS = 4;
// The file is about 1 KB. The cap is for something else at that path.
const MAX_BYTES = 64 * 1024;
const MAX_ALERTS = 20;
const LEVELS = ['warning', 'critical'];

function statusFile(env, platform) {
  const dir = hibearnate.leaseDir(env, platform);
  return dir ? path.join(path.dirname(dir), 'status.json') : null;
}

// Every value below ends up on the page, in an extension and perhaps in a
// prompt, so each field is checked for its type and size here, once. The file
// is in the user's own profile, but any program of the user can write it.
function text(v, max) {
  if (typeof v !== 'string') return '';
  // Control characters, the line separators and the bidi controls: one line of
  // plain text, whatever is in the file.
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ').trim().slice(0, max);
}
function number(v, min, max) {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null;
}
function time(v) {
  if (typeof v !== 'string') return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
function oneOf(v, list) { return list.includes(v) ? v : ''; }
function bool(v) { return typeof v === 'boolean' ? v : null; }
function object(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : null; }

// The file's JSON as the shape the rest of the dashboard uses, or null when it
// is not a status file. A field with a wrong value is null, and the others
// stay: a newer Hibearnate can add or change one.
function clean(json) {
  const j = object(json);
  if (!j || !time(j.WrittenAt) || typeof j.Running !== 'boolean') return null;
  const memory = object(j.Memory);
  const disk = object(j.Disk);
  const sleep = object(j.LastSleep);
  return {
    writtenAt: time(j.WrittenAt),
    running: j.Running,
    startedAt: time(j.StartedAt),
    mode: oneOf(j.Mode, ['Away', 'KeepWorking', 'Auto']),
    effective: oneOf(j.Effective, ['Away', 'KeepWorking', 'None']),
    keepUntil: time(j.KeepUntil),
    busy: text(j.Busy, 80),
    capped: j.Capped === true,
    capAt: time(j.CapAt),
    hibernatePending: j.HibernatePending === true,
    screenOn: j.ScreenOn === true,
    lidOpen: bool(j.LidOpen),
    onAC: bool(j.OnAC),
    batteryPercent: number(j.BatteryPercent, 0, 100),
    lastWakeAt: time(j.LastWakeAt),
    lastSleep: sleep && time(sleep.At) ? {
      at: time(sleep.At),
      kind: text(sleep.Kind, 20),
      cause: text(sleep.Cause, 20),
      text: text(sleep.Text, 200),
      awakeSeconds: number(sleep.AwakeSeconds, 0, 1e9),
    } : null,
    thermalCount: number(j.ThermalCount, 0, 1e6),
    thermalDays: number(j.ThermalDays, 1, 1e4),
    memory: memory ? {
      usedPercent: number(memory.UsedPercent, 0, 100),
      commitPercent: number(memory.CommitPercent, 0, 100),
      totalMb: number(memory.TotalMb, 0, 1e9),
      freeMb: number(memory.FreeMb, 0, 1e9),
    } : null,
    disk: disk ? {
      drive: text(disk.Drive, 10),
      freeGb: number(disk.FreeGb, 0, 1e7),
      totalGb: number(disk.TotalGb, 0, 1e7),
    } : null,
    alerts: (Array.isArray(j.Alerts) ? j.Alerts : []).slice(0, MAX_ALERTS).map((a) => {
      const o = object(a) || {};
      return { id: text(o.Id, 40), level: oneOf(o.Level, LEVELS) || 'warning', text: text(o.Text, 600), since: time(o.Since) };
    }).filter((a) => a.id && a.text),
  };
}

// opts.file  the status file (statusFile()); null: this feature is off
// opts.now   clock, injectable for tests
// opts.fs    fs, injectable for tests
class Machine {
  constructor(opts) {
    const o = opts || {};
    this.file = o.file || null;
    this.now = o.now || Date.now;
    this.fs = o.fs || fs;
    this._staleTicks = 0;
    this._staleStamp = '';
    this._last = null;
    this._sig = '';
  }

  // The parsed file, null when there is none, or the last good answer when it
  // is there and cannot be read now: Hibearnate replaces it under us, and on
  // Windows an open can fail for that moment.
  _load() {
    try {
      if (this.fs.statSync(this.file).size > MAX_BYTES) return null;
      this._last = clean(JSON.parse(this.fs.readFileSync(this.file, 'utf8').replace(/^\ufeff/, '')));
    } catch (err) {
      if (err && err.code === 'ENOENT') this._last = null;
    }
    return this._last;
  }

  // { state, ...clean() } where state is one of
  //   off      not Windows, or turned off with AGENT_STATUS_HIBEARNATE=0
  //   absent   no file: Hibearnate is not installed, or older than the file
  //   running  the file is fresh, or it got old just now (see SILENT_TICKS)
  //   stopped  a clean exit
  //   silent   no write for a while with no clean exit: it was killed
  // The answer is a new object on every call, so a caller may keep it.
  read() {
    if (!this.file) return { state: 'off', alerts: [] };
    const s = this._load();
    if (!s) return { state: 'absent', alerts: [] };
    const out = JSON.parse(JSON.stringify(s));
    out.stale = this._isStale(s);
    if (!s.running) {
      out.state = 'stopped';
      // They were about a run that is over, and nothing updates them now.
      out.alerts = [];
      return out;
    }
    if (!out.stale || this._staleTicks < SILENT_TICKS || this._staleStamp !== s.writtenAt) {
      out.state = 'running';
      return out;
    }
    out.state = 'silent';
    out.alerts = [s.effective === 'KeepWorking' ? {
      id: 'hibearnate-gone',
      level: 'critical',
      text: 'Hibearnate stopped without a clean exit while it kept the laptop awake. Closing the lid does nothing now, and the laptop does not go to sleep. Start Hibearnate again from the Start menu.',
      since: s.writtenAt,
    } : {
      id: 'hibearnate-gone',
      level: 'warning',
      text: 'Hibearnate stopped without a clean exit. Nothing keeps the laptop awake for a working session until you start it again from the Start menu.',
      since: s.writtenAt,
    }];
    return out;
  }

  // A clock that was set back makes the file look like it is from the future.
  // That is not stale; it catches up.
  _isStale(s) { return this.now() - Date.parse(s.writtenAt) > STALE_MS; }

  // Called every TICK_MS. Returns true when the open pages should look again:
  // the state changed, or an alert came or went. Not for a number that moves.
  tick() {
    if (!this.file) return false;
    const s = this._load();
    if (s && s.running && this._isStale(s)) {
      this._staleTicks = this._staleStamp === s.writtenAt ? this._staleTicks + 1 : 1;
      this._staleStamp = s.writtenAt;
    } else {
      this._staleTicks = 0;
      this._staleStamp = '';
    }
    const now = this.read();
    const sig = [now.state, now.mode, now.effective].concat(now.alerts.map((a) => a.id + ' ' + a.since)).join('|');
    const changed = this._sig !== '' && sig !== this._sig;
    this._sig = sig;
    return changed;
  }
}

module.exports = { Machine, statusFile, clean, STALE_MS, TICK_MS, SILENT_TICKS };
