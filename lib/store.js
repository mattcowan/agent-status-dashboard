'use strict';

// In-memory board with a debounced, atomic on-disk save.
// The server is a single long-lived process, so all mutations funnel through
// this one module in one event loop -> no cross-process write races even when
// many Claude sessions post concurrently.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const DATA_DIR = path.join(__dirname, '..', 'data');
const BOARD_FILE = path.join(DATA_DIR, 'board.json');
const ARCHIVE_FILE = path.join(DATA_DIR, 'archive.json');
// Per-project edits from the Projects view (name, repo link, other links,
// keywords, note). Its own file rather than a key in board.json: the board is
// rewritten on every card change, and these are hand-made, rarely changed
// values that should neither ride along with that churn nor be lost with it if
// board.json is ever reset.
const PROJECTS_FILE = path.join(DATA_DIR, 'projects.json');

const projectMeta = require('./project-meta');
const { retryDelay } = require('./save-retry');

// The three "root" columns Claude uses, plus the special "done" column (always
// last, hidden by default, archive semantics). Users may add custom columns in
// between and reorder freely; Claude only ever targets the three roots.
const DEFAULT_COLUMNS = [
  { key: 'working', label: 'Working', kind: 'root', color: '#4c8dff' },
  { key: 'needs_input', label: 'Needs Input', kind: 'root', color: '#f5a623' },
  { key: 'task_completed', label: 'Ready for Review', kind: 'root', color: '#35c46b' },
  { key: 'done', label: 'Done', kind: 'done', color: '#6b7480' },
];

// Palette used to auto-assign colors to user-created columns.
const CUSTOM_PALETTE = [
  '#a06bff', '#24b8c4', '#e0609a', '#7c9cff',
  '#38b000', '#ff8c42', '#c65cff', '#00b3a4',
];

function nowIso() {
  return new Date().toISOString();
}

// The skip-listed bookkeeping commands (see lib/skip-prompts.js) recorded
// against a card, as a deduplicated set of names sorted so the UI renders the
// tags in a stable order.
//
// Two sources feed it and both matter:
//   skippedBefore.commands — runs from BEFORE the card existed, captured by the
//     marker file and handed over on the POST that finally minted the card.
//   skipCommands           — runs on an established card, reported live by the
//     UserPromptSubmit hook (noteSkipCommand below).
// A session that ran /git-review first and again later appears in both, so the
// union is what "this command was run on this session" actually means.
// Normalize a skip-listed command name for storage, or return '' to reject it.
//
// Both paths that record a command go through this — noteSkipCommand (a run on
// an established card) and noteSkippedBefore (runs from before the card
// existed) — because a name that works on one path and is silently dropped on
// the other is worse than either rule on its own: whether your command gets a
// tag would depend on when in the session you ran it.
//
// The charset is deliberately wider than a bare identifier. Slash commands
// really do carry ':' (plugin:skill), '/' (a directory-scoped skill such as
// frontend/deploy), '.' and '-', and lib/skip-prompts.js will happily match any
// of them. What is rejected is what is not a command name at all: whitespace,
// markup, dot segments, and anything long enough to be a paste rather than a
// name. These become persisted object keys and on-screen tags, so the rule is
// about keeping junk out of board.json, not about guessing the skill registry.
const MAX_COMMAND_NAME = 60;
const COMMAND_NAME_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:+/-]*$/;

function normalizeCommandName(raw) {
  const name = String(raw == null ? '' : raw).trim().replace(/^[/]+/, '');
  // Rejected, not truncated: a 200-character "command" is not a slash command
  // that got long, it is a caller sending something else, and quietly filing
  // its first 60 characters as a tag would be worse than dropping it.
  if (!name || name.length > MAX_COMMAND_NAME) return '';
  if (!COMMAND_NAME_SHAPE.test(name)) return '';
  // The charset alone does not settle this. Leading "../" is already out
  // because the first character must be alphanumeric, but "a/../b" satisfies
  // every character rule and is still not a command name — so check the
  // segments too, rather than leave the comment above claiming a guarantee the
  // regex does not make. Empty segments ("a//b") go the same way.
  return name.split('/').every((seg) => seg && seg !== '.' && seg !== '..') ? name : '';
}

// Every skip-listed command recorded against a card, deduplicated and sorted,
// unioning the two sources: skippedBefore.commands (runs from before the card
// existed) and skipCommands (runs on an established card).
//
// Mirrored by skipCommandNames() in public/app.js, which renders the tags from
// the same two sources — the front end shares no module system with this file,
// so the pair is kept in step by hand. Change one, change the other.
function skipCommandNames(card) {
  const names = new Set();
  if (card && card.skippedBefore && Array.isArray(card.skippedBefore.commands)) {
    for (const n of card.skippedBefore.commands) if (n) names.add(n);
  }
  if (card && card.skipCommands) {
    for (const n of Object.keys(card.skipCommands)) if (n) names.add(n);
  }
  return Array.from(names).sort();
}

// Who can end a session, and the history line each one writes. Mirrored by
// ENDED_BY_TITLE in public/app.js, which words the ended badge's tooltip from
// the same keys — change both.
const ENDED_BY = {
  hook: 'Session ended',
  self: 'Session marked itself ended',
  // The user, from the board's selection bar (issue #34) — the way out for a
  // session that crashed or closed without its SessionEnd hook ever firing.
  user: 'Marked ended from the dashboard',
};

// Card ids key plain objects (board.cards, archive.cards), and every id comes
// from outside: a hook body, a URL segment, a marker file name. A bare
// cards[id] lookup of "__proto__" or "constructor" finds Object.prototype's
// members, so a "does this card exist?" check passes and the write that
// follows lands on every object in the process. Every keyed read goes through
// ownCard(); isReservedId() stops such an id from ever becoming a card,
// because assigning cards["__proto__"] = card would not even add a key — it
// would replace the object's prototype.
function ownCard(map, id) {
  return Object.prototype.hasOwnProperty.call(map, id) ? map[id] : null;
}
function isReservedId(id) {
  return String(id) in Object.prototype;
}

// A card in board.json that was on its way to the archive when the process
// stopped (_writeFiles() writes it there, mergeDoubledCards() reads it).
// archiveCard() sets archivedAt and the Done column together, and every way
// back to the board clears archivedAt, so no other board card has it. The
// column is asked for too: an older version that loads such a file shows the
// card in Done and keeps its archivedAt when the user moves it out, and that
// card must stay on the board.
function movingToArchive(card) {
  return !!card && typeof card.archivedAt === 'string' && !!card.archivedAt && card.column === 'done';
}

// Most cards one bulk request may name. Far above any real board; the cap only
// bounds what a single request can make the server loop over.
const MAX_BULK = 500;
const BULK_ACTIONS = ['end', 'archive', 'move'];

// Line prepended to a card body when old note bullets have been dropped.
const TRIM_MARKER = '- … (older notes trimmed)';

// The human's personal note is rendered in full on collapsed cards, so bound it
// server-side: an accidental paste of a whole transcript would otherwise stretch
// one card down the length of its column. The UI caps input at the same figure.
const MAX_USER_NOTE = 500;

// Limits on what one card can hold, so a long session costs the same as a
// short one. Every card rides in board.json, which is rewritten on every
// change, and in every /api/board response, which each open tab refetches on
// every 'change' event. Fields that only ever grew (history, externalEdits)
// made a session that had run for days the most expensive thing on the board,
// and text fields with no limit let one bad paste do the same at once.
//
// history: the newest entries only. One is logged per status change, note,
// model switch, external edit and so on, so a long-running session reached
// thousands; the card shows them newest first, and nothing reads them by
// position (the "started" time comes from createdAt, not from the 'created'
// entry, which is the first to go). Trimmed on the next logged event, so a
// card from an older, longer board file loads whole and shrinks on its next
// write.
const MAX_HISTORY = 200;
// externalEdits: one entry per distinct file edited outside the project; the
// newest (most recently first-seen) are kept.
const MAX_EXTERNAL_EDITS = 100;
// The headline is one line on a collapsed card. 300 is several times a
// sensible headline, and still one short paragraph if a session writes too
// much.
const MAX_HEADLINE = 300;
// The description, on every write path: `set --body`, `needs-input --body`,
// a PATCH from the UI, and the result of a note append. Note appends keep
// their own, smaller trim (_capBody); this is the hard ceiling behind it.
const MAX_BODY = 20000;
// "Where it left off". The Stop hook already flattens it to 280 characters
// (lib/transcript.js), so this only binds a value posted some other way.
const MAX_LEFT_OFF = 2000;
// A file path from the external-edit hook. Longer than any path a normal
// tool writes; a value past it is not a usable path, so it is dropped rather
// than cut (half a path names a different file).
const MAX_EDIT_PATH = 1024;
// A column label is a header on the board. slugify() already cuts the key
// to 40 characters.
const MAX_COLUMN_LABEL = 60;
// Session metadata from the hooks (setSessionMeta, setModel). The titles are
// display text, so they are cut. A branch name builds a GitHub link and a
// transcript path is a path, so a value past its limit is dropped instead,
// for the same reason as MAX_EDIT_PATH: half of one names something else. A
// model id is dropped too, since a cut id is a model that does not exist.
const MAX_AUTO_TITLE = 300;
const MAX_SLUG = 200;
const MAX_GIT_BRANCH = 255;
const MAX_TRANSCRIPT_PATH = MAX_EDIT_PATH;
const MAX_MODEL = 100;

// Cut `s` to at most `max` characters, ending in '…' when anything was cut.
// Never splits a surrogate pair: half of one would be stored as a lone
// surrogate, which survives JSON but renders as a replacement box.
function clipText(s, max) {
  if (s.length <= max) return s;
  let end = max - 1;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  return s.slice(0, end) + '…';
}

// A column label from a request or from board.json: a string, trimmed and
// cut to MAX_COLUMN_LABEL, or '' for anything else. String(label) used to turn
// an object into "[object Object]" and store it as a header.
function cleanLabel(label) {
  if (typeof label !== 'string') return '';
  return clipText(label.trim(), MAX_COLUMN_LABEL);
}

function slugify(label) {
  return String(label || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40) || 'col';
}

// Folder names that are too generic to identify a project on their own.
const GENERIC_SEGMENTS = new Set([
  'public', 'app', 'src', 'dist', 'build', 'htdocs', 'public_html',
  'www', 'wp-content', 'html', 'out', 'target', 'web', 'site',
]);

// Produce a human-friendly project label: the nearest meaningful path segment.
// e.g. C:\Users\me\Sites\acme-storefront\app\public   -> "acme-storefront"
//      /home/me/code/wp-content/plugins/my-plugin      -> "my-plugin"
function friendlyLabel(project) {
  if (!project) return '(unknown)';
  const segs = String(project).split(/[/\\]+/).filter(Boolean);
  // Drop a Windows drive segment like "C:".
  if (segs.length && /^[a-z]:$/i.test(segs[0])) segs.shift();
  for (let i = segs.length - 1; i >= 0; i--) {
    if (!GENERIC_SEGMENTS.has(segs[i].toLowerCase())) return segs[i];
  }
  return segs[segs.length - 1] || '(unknown)';
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function readJsonSafe(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (err) {
    // Corrupt file: back it up so we don't lose it, then start clean.
    try {
      const bak = file + '.corrupt-' + Date.now();
      fs.renameSync(file, bak);
      // eslint-disable-next-line no-console
      console.error('[store] Corrupt ' + path.basename(file) + ' backed up to ' + bak + ': ' + err.message);
    } catch (_) { /* ignore */ }
    return fallback;
  }
}

function atomicWrite(file, obj) {
  ensureDataDir();
  const json = JSON.stringify(obj, null, 2);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, json, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    // Windows: rename over a file another process has open (editor, indexer,
    // sync client) fails with EPERM. Fall back to an in-place write — not
    // atomic, but losing atomicity once beats losing the save entirely.
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
    fs.writeFileSync(file, json, 'utf8');
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
  }
}

class Store extends EventEmitter {
  // opts.files === false builds a store that touches no file: it starts empty
  // with the default columns, and a save or a flush writes nothing (the
  // 'change' event still fires). Test suites use it. The plain constructor
  // reads data/ first, and readJsonSafe() renames a corrupt file aside, so a
  // suite that only wanted an in-memory board could move a file in the
  // user's data/ folder.
  constructor(opts) {
    super();
    this._files = !(opts && opts.files === false);
    if (this._files) ensureDataDir();
    const loaded = this._files ? readJsonSafe(BOARD_FILE, null) : null;
    this.board = loaded && loaded.cards ? loaded : { version: 1, cards: {} };
    if (!this.board.cards) this.board.cards = {};
    // Migrate boards created before custom columns existed.
    if (!Array.isArray(this.board.columns) || !this.board.columns.length) {
      this.board.columns = DEFAULT_COLUMNS.map((c) => Object.assign({}, c));
    } else {
      // Reconcile the fixed (root/done) columns with the canonical defaults so
      // label/color changes here propagate to existing boards. Custom columns
      // (apart from the label check below) and the user's chosen ORDER are
      // left untouched.
      for (const def of DEFAULT_COLUMNS) {
        const existing = this.board.columns.find((c) => c.key === def.key);
        if (existing) {
          existing.label = def.label;
          existing.color = def.color;
          existing.kind = def.kind;
        } else {
          const doneIdx = this.board.columns.findIndex((c) => c.kind === 'done');
          const at = doneIdx === -1 ? this.board.columns.length : doneIdx;
          this.board.columns.splice(at, 0, Object.assign({}, def));
        }
      }
      this._cleanColumnLabels();
    }
    const arch = this._files ? readJsonSafe(ARCHIVE_FILE, null) : null;
    this.archive = arch && arch.cards ? arch : { version: 1, cards: {} };
    if (!this.archive.cards) this.archive.cards = {};

    // Keyed by normalizePath(), like every other per-project grouping, so an
    // edit made under one drive-letter case applies to the other spelling too.
    const meta = this._files ? readJsonSafe(PROJECTS_FILE, null) : null;
    // A prototype-less map: keys come from a file a person can edit, and a
    // "__proto__" key assigned into a plain object would set its prototype.
    this.projectMeta = { version: 1, projects: Object.create(null) };
    // Each stored entry goes back through the same rules a save uses. Links
    // land in an href on every card and row, so a hand-edited file must not be
    // a way to get a javascript: URL past the checks the API enforces. But a
    // load is field by field (loadEntry), not all-or-nothing: a single value
    // that no longer passes is dropped and logged, and the rest of that
    // project's edits survive. Anything dropped also means the file on disk
    // holds data the next save will not write back, so it is copied aside
    // first — the same "backed up, not lost" rule readJsonSafe follows.
    if (meta && meta.projects && typeof meta.projects === 'object') {
      const dropped = [];
      for (const [key, entry] of Object.entries(meta.projects)) {
        const r = projectMeta.loadEntry(entry);
        r.dropped.forEach((msg) => dropped.push(key + ' — ' + msg));
        if (r.meta) {
          const at = entry && typeof entry.updatedAt === 'string' ? entry.updatedAt : null;
          this.projectMeta.projects[normalizePath(key)] = Object.assign(r.meta, { updatedAt: at });
        }
      }
      if (dropped.length) {
        const bak = PROJECTS_FILE + '.bak-invalid';
        try { fs.copyFileSync(PROJECTS_FILE, bak); } catch (_) { /* best effort */ }
        // eslint-disable-next-line no-console
        dropped.forEach((msg) => console.error('[store] projects.json: dropped ' + msg));
        // eslint-disable-next-line no-console
        console.error('[store] projects.json: original kept at ' + bak);
      }
    }

    this._saveTimer = null;
    // The three of a save that failed (issue #97): is memory ahead of the disk,
    // do the open pages still have to hear of a change, and how many writes
    // failed since the last good one. _retryWaits says that _saveTimer is the
    // wait before another try, and not the short delay after a change.
    this._unsaved = false;
    this._unannounced = false;
    this._failedSaves = 0;
    this._retryWaits = false;
    this._archiveDirty = false;
    this._metaDirty = false;
    // The ids that went into the archive since archive.json was last written.
    // Until it is written again, board.json is the only file that can have
    // those cards: see _writeFiles().
    this._newInArchive = new Set();
  }

  // Column labels are checked on load as well as on write (cleanLabel):
  // board.json is a file a person can edit, and a label is drawn as a column
  // header. A label that is not a usable string falls back to the column's
  // key, so the column stays visible and can be renamed. Runs in the
  // constructor; a method so a test can run it on a fixture board.
  _cleanColumnLabels() {
    for (const col of this.board.columns) {
      if (!col || typeof col !== 'object') continue;
      col.label = cleanLabel(col.label) || String(col.key || 'Column');
    }
  }

  _scheduleSave() {
    this._unsaved = true;
    this._unannounced = true;
    // A change does not wait for the next try of a failed write, which can be a
    // minute away: it gets its own save after the usual delay.
    if (this._saveTimer && !this._retryWaits) return;
    this._setSaveTimer(120, false);
  }

  _setSaveTimer(ms, retry) {
    clearTimeout(this._saveTimer);
    this._retryWaits = retry;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      try {
        this._writeFiles();
        this._saveWorked();
      } catch (err) {
        this._saveFailed(err);
      }
      // One event per debounced save — listeners (SSE) get coalesced bursts.
      // It goes out after a failed write too, because the pages show what is
      // in memory. The tries after that one have nothing new to tell.
      if (this._unannounced) {
        this._unannounced = false;
        this.emit('change');
      }
    }, ms);
    // Do not keep the process alive solely for a pending save.
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  // A debounced save failed: a full disk, or another program that has the file
  // open. It used to be logged and forgotten, so the change was in memory only
  // until something else changed the board, and hasPendingSave() said that all
  // was well (issue #97). Now it is tried again until it succeeds.
  //
  // One log line for all the failures in a row, and one when a save succeeds
  // again: a disk that stays full would otherwise add a line at each try, on
  // the disk that is full.
  _saveFailed(err) {
    this._failedSaves += 1;
    if (this._failedSaves === 1) {
      // eslint-disable-next-line no-console
      console.error('[store] save failed, and is tried again until it succeeds: ' + err.message);
    }
    this._setSaveTimer(retryDelay(this._failedSaves), true);
  }

  _saveWorked() {
    this._unsaved = false;
    if (this._failedSaves) {
      // eslint-disable-next-line no-console
      console.error('[store] saved again, after ' + this._failedSaves + ' failed');
    }
    this._failedSaves = 0;
  }

  // True when memory is ahead of the disk: a debounced save is still to come,
  // or the last one failed. Not a look at the timer, which is what this was:
  // the two fault handlers of server.js ask here whether to write the board
  // before the process ends, and after a failed save they were told no.
  hasPendingSave() {
    return this._unsaved;
  }

  // Flush synchronously (used on shutdown, and by a server that goes on: after
  // an unhandled rejection, issue #77, and to persist drained session ends).
  // Throws when the write fails, with a debounced save scheduled again: that
  // one logs the failure, tells the open pages and goes on trying.
  flushSync() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    try {
      this._writeFiles();
    } catch (err) {
      this._scheduleSave();
      throw err;
    }
    this._saveWorked();
    this._unannounced = false;
    this.emit('change');
  }

  // The board always, the archive and project edits only when they changed.
  // Throws on a failed write; the callers decide what that means. A store
  // built with files: false writes nothing and only clears the dirty flags.
  //
  // Each write is atomic, but the process can stop between two of them, so the
  // order decides what a new start finds (issue #80). The rule: a card that
  // moves is in the file that gains it before it leaves the file that loses
  // it. The board used to go first whatever had moved, which is right for a
  // card that leaves the archive and wrong for one that enters it: for some
  // milliseconds a card the user had just archived was in neither file, and a
  // stop there lost it for good.
  //
  // Neither order of the two files is right for a save that holds both
  // directions, so a save with new archived cards writes the board twice:
  //   1. the board, with those cards still in it, as they will be in the
  //      archive (a board card has an archivedAt in this state only);
  //   2. the archive;
  //   3. the board without them.
  // mergeDoubledCards() finishes the move at the next start when the process
  // stopped after 1 or 2. It is the board that goes twice, because the archive
  // keeps a card until the user restores or deletes it, so archive.json is the
  // file that gets large. A save that puts no card in the archive writes what
  // it always wrote.
  //
  // Not "the archive first, then the board" for a save with only that
  // direction: it saves a write, but an archive.json that cannot be written
  // would then keep every other change of the board off the disk as well.
  //
  // A write that throws leaves the flags of what is not on the disk yet, so the
  // next save does all of it. After a failure of 3 that is the board alone,
  // which every save writes.
  _writeFiles() {
    const write = (file, data) => { if (this._files) atomicWrite(file, data); };
    const moving = {};
    for (const id of this._newInArchive) {
      // Restored or deleted again before this save: not on its way any more.
      const card = ownCard(this.archive.cards, id);
      if (card) moving[id] = card;
    }
    const anyMoving = Object.keys(moving).length > 0;
    write(BOARD_FILE, anyMoving
      ? Object.assign({}, this.board, { cards: Object.assign({}, moving, this.board.cards) })
      : this.board);
    if (this._archiveDirty) {
      write(ARCHIVE_FILE, this.archive);
      this._archiveDirty = false;
      this._newInArchive.clear();
    }
    if (anyMoving) write(BOARD_FILE, this.board);
    if (this._metaDirty) {
      write(PROJECTS_FILE, this.projectMeta);
      this._metaDirty = false;
    }
  }

  // Append a timestamped entry to a card's activity history, keeping the
  // newest MAX_HISTORY (see its comment). The trim drops from the oldest end,
  // so the entry just written is always last: markSessionEnded() relies on
  // that when it sets the line's time.
  // kind: 'created' | 'status' | 'update' | 'external' | 'ended' | 'archived' | 'model'
  _log(card, kind, text, auto) {
    if (!Array.isArray(card.history)) card.history = [];
    card.history.push({ at: nowIso(), kind: kind, text: text, auto: !!auto });
    if (card.history.length > MAX_HISTORY) {
      card.history.splice(0, card.history.length - MAX_HISTORY);
    }
  }

  // ----- reads -----

  // The project filter compares normalized paths, so a folder recorded twice
  // with a different drive-letter case or slash direction is one project here,
  // in projects() and in projectSummary() alike. Without this the topbar filter
  // and the Projects table disagreed about how many distinct folders exist.
  listCards(projectFilter) {
    const cards = Object.values(this.board.cards);
    const wanted = projectFilter ? normalizePath(projectFilter) : '';
    const filtered = wanted
      ? cards.filter((c) => normalizePath(c.project) === wanted)
      : cards;
    // Newest activity first.
    filtered.sort((a, b) => String(b.lastActiveAt).localeCompare(String(a.lastActiveAt)));
    return filtered;
  }

  listArchive() {
    const cards = Object.values(this.archive.cards);
    cards.sort((a, b) => String(b.archivedAt).localeCompare(String(a.archivedAt)));
    return cards;
  }

  // Board-only project roll-up, for the topbar filter. `count` is every card on
  // the board; `activeCount` excludes the Done column, so the dropdown can show
  // the figure that matches what the board is actually displaying (Done is
  // hidden unless "Show done" is ticked). Projects whose cards are all done
  // stay listed at (0) rather than disappearing — the filter must not lose an
  // entry the moment its last card is finished, or ticking "Show done" would
  // leave nothing to select.
  projects() {
    const map = new Map();
    for (const c of Object.values(this.board.cards)) {
      if (!c.project) continue;
      const key = normalizePath(c.project);
      if (!key) continue;
      const entry = map.get(key) ||
        { project: c.project, projectLabel: c.projectLabel, count: 0, activeCount: 0,
          _at: '' };
      entry.count += 1;
      if (c.column !== 'done') entry.activeCount += 1;
      // The most recently active card supplies the spelling of the path (the
      // option's value) and the label, matching projectSummary(). listCards()
      // compares normalized, so a filter selected under the old spelling keeps
      // working if that flips.
      const at = c.lastActiveAt || c.createdAt || '';
      if (String(at) >= entry._at) {
        entry._at = String(at);
        entry.project = c.project;
        entry.projectLabel = c.projectLabel;
      }
      map.set(key, entry);
    }
    for (const [key, entry] of map) {
      delete entry._at;
      // The combobox matches on label AND keywords, and its board-side twin
      // (cardMatchesProjectText in app.js) reads the same two values off each
      // card via withProjectMeta() — so both must carry the override.
      const meta = this.projectMeta.projects[key];
      if (meta && meta.label) entry.projectLabel = meta.label;
      entry.keywords = (meta && meta.keywords) || [];
    }
    return Array.from(map.values()).sort((a, b) =>
      String(a.projectLabel).localeCompare(String(b.projectLabel)));
  }

  // One row per project across BOTH the board and the archive, for the
  // Projects view. Unlike projects() above this is a whole-history read: that
  // view answers "what have I worked on, and when did I last touch it", which
  // a board-only roll-up cannot do once cards have been archived.
  //
  // Rows are keyed by normalized path, so two cards that recorded the same
  // folder with a different drive-letter case or slash direction fold into one
  // row.
  projectSummary() {
    const map = new Map();
    // When each row's repoUrl was recorded, kept beside the row rather than on
    // it so it doesn't ship in the JSON payload.
    const repoAt = new Map();

    const add = (c, archived) => {
      if (!c.project) return;
      const key = normalizePath(c.project);
      if (!key) return;
      let row = map.get(key);
      if (!row) {
        row = {
          project: c.project,
          projectLabel: c.projectLabel || friendlyLabel(c.project),
          repoUrl: null,
          gitBranch: null,
          total: 0, active: 0, done: 0, archived: 0,
          skipCommands: {},
          firstSeenAt: null,
          lastActiveAt: null,
          lastCard: null,
        };
        map.set(key, row);
      }

      row.total += 1;
      if (archived) row.archived += 1;
      else if (c.column === 'done') row.done += 1;
      else row.active += 1;

      for (const name of skipCommandNames(c)) {
        row.skipCommands[name] = (row.skipCommands[name] || 0) + 1;
      }

      const created = c.createdAt || c.lastActiveAt;
      if (created && (!row.firstSeenAt || String(created) < row.firstSeenAt)) {
        row.firstSeenAt = created;
      }

      const at = c.lastActiveAt || c.createdAt || '';
      if (!row.lastActiveAt || String(at) > String(row.lastActiveAt)) {
        row.lastActiveAt = at;
        // The newest card supplies the row's identity too: the spelling of the
        // path whose folder actions the UI offers, the branch, and the headline
        // shown in the "last session" cell. Anything older is stale by
        // definition.
        row.project = c.project;
        row.projectLabel = c.projectLabel || friendlyLabel(c.project);
        row.gitBranch = c.gitBranch || null;
        row.lastCard = {
          id: c.id,
          headline: c.headline || '',
          autoTitle: c.autoTitle || '',
          column: archived ? null : c.column,
          archived: !!archived,
          model: c.model || null,
          lastActiveAt: at,
        };
      }
      // repoUrl comes from the newest card that HAS one, not simply from the
      // newest card: a session opened in a sub-folder may never have resolved a
      // remote, and blanking the row over that would drop a working link.
      //
      // It needs its own high-water mark rather than a first-one-wins check.
      // Object.values() hands cards back in insertion order, so "first with a
      // URL" means the OLDEST card, which is the wrong end: after a repo is
      // renamed or transferred the row would link to the dead URL while
      // gitBranch came from the newest card, producing old-repo/tree/branch.
      if (c.repoUrl && String(at) >= String(repoAt.get(key) || '')) {
        row.repoUrl = c.repoUrl;
        repoAt.set(key, at);
      }
    };

    for (const c of Object.values(this.board.cards)) add(c, false);
    for (const c of Object.values(this.archive.cards)) add(c, true);

    // User edits win over everything worked out above. The detected values ride
    // along beside them so the edit dialog can show what clearing a box falls
    // back to, and `override` is the stored record verbatim so the dialog edits
    // what was saved rather than the merged result.
    for (const [key, row] of map) {
      const meta = this.projectMeta.projects[key] || null;
      row.detectedLabel = row.projectLabel;
      row.detectedRepoUrl = row.repoUrl;
      row.keywords = (meta && meta.keywords) || [];
      // Links and the note have no detected counterpart and are shown only in
      // this view, so they ride on the row and nowhere else (not on cards).
      row.links = (meta && meta.links) || [];
      row.note = (meta && meta.note) || '';
      row.override = meta
        ? {
            label: meta.label || '',
            repoUrl: meta.repoUrl || '',
            links: meta.links || [],
            keywords: meta.keywords || [],
            note: meta.note || '',
          }
        : null;
      if (meta && meta.label) row.projectLabel = meta.label;
      if (meta && meta.repoUrl) row.repoUrl = meta.repoUrl;
    }

    return Array.from(map.values()).sort((a, b) =>
      String(b.lastActiveAt).localeCompare(String(a.lastActiveAt)));
  }

  // Totals for the view tabs. Cheap enough to ride along on every board fetch
  // (one pass over each store), which keeps the Archive and Projects counts
  // live without the board having to fetch either of those views.
  counts() {
    const folders = new Set();
    let done = 0;
    for (const c of Object.values(this.board.cards)) {
      if (c.column === 'done') done += 1;
      const key = normalizePath(c.project);
      if (key) folders.add(key);
    }
    for (const c of Object.values(this.archive.cards)) {
      const key = normalizePath(c.project);
      if (key) folders.add(key);
    }
    return {
      board: Object.keys(this.board.cards).length,
      done: done,
      archive: Object.keys(this.archive.cards).length,
      projects: folders.size,
    };
  }

  // Card copies with their project's edits applied, for the endpoints that
  // render cards (/api/board, /api/archive). The stored cards are left alone:
  // an override is a property of the folder, not of any one session, and
  // writing it into every card would leave stale copies behind when it is
  // cleared. listCards() itself stays raw because the startup repo backfill
  // reads it, and must see which cards genuinely have no detected link.
  withProjectMeta(cards) {
    return cards.map((c) => {
      const meta = this.projectMeta.projects[normalizePath(c.project)];
      if (!meta) return c;
      return Object.assign({}, c, {
        projectLabel: meta.label || c.projectLabel,
        repoUrl: meta.repoUrl || c.repoUrl,
        projectKeywords: meta.keywords || [],
      });
    });
  }

  // Own keys only (ownCard()): the routes that call this test "is there such
  // a card?" with an id straight from a URL or body, and a bare lookup answered
  // yes for "__proto__" — the self-end route reported a card ended that never
  // existed.
  getCard(id) {
    return ownCard(this.board.cards, id);
  }

  // Look a card up on the board or in the archive (read-only helpers like the
  // plan viewer work on both).
  getCardAnywhere(id) {
    return ownCard(this.board.cards, id) || ownCard(this.archive.cards, id);
  }

  // Resolve the most-recently-active, non-done card for a given project path.
  // Used by the CLI when Claude does not pass an explicit --session.
  resolveByProject(projectPath) {
    const norm = normalizePath(projectPath);
    const candidates = Object.values(this.board.cards)
      .filter((c) => normalizePath(c.project) === norm && c.column !== 'done')
      .sort((a, b) => String(b.lastActiveAt).localeCompare(String(a.lastActiveAt)));
    return candidates[0] || null;
  }

  // ----- writes -----

  upsertSession(id, project, source, repoUrl, model) {
    if (isReservedId(id)) return null;
    let card = ownCard(this.board.cards, id);
    const now = nowIso();
    // One card for each session id (issue #74). A session whose card is in the
    // archive gets that card back, text and all, and then goes through the
    // resume branch below like any other. This used to look on the board only,
    // so it minted a second, empty card: the Issues tab and `issue notes` read
    // that one, and archiving it replaced the old entry and lost its text.
    if (!card && ownCard(this.archive.cards, id)) card = this._bringBack(id);
    if (!card) {
      card = {
        id: id,
        project: project || '',
        projectLabel: friendlyLabel(project),
        repoUrl: repoUrl || null,
        model: null,
        column: 'working',
        headline: '',
        body: '',
        // Written only from the dashboard UI — deliberately not exposed through
        // bin/status.js, so a session's own status writes can never clobber it.
        userNote: '',
        userNoteAt: null,
        leftOff: null,
        autoTitle: null,
        slug: null,
        gitBranch: null,
        transcriptPath: null,
        autoMoved: false,
        // Set only by noteSkippedBefore, at creation time: this session ran
        // skip-listed bookkeeping commands before its first real prompt.
        skippedBefore: null,
        // { '<command>': { count, firstAt, lastAt } } for skip-listed commands
        // run DURING this session, once its card already existed. Populated by
        // noteSkipCommand; see skipCommandNames() for how it combines with
        // skippedBefore.
        skipCommands: null,
        externalEdits: [],
        source: source || 'startup',
        createdAt: now,
        updatedAt: now,
        lastActiveAt: now,
        sessionEndedAt: null,
        // Who ended it: 'hook' (SessionEnd fired), 'self' (the session ran
        // `status.js end`, issue #33) or 'user' (the board's selection bar,
        // issue #34). Null while the session is not ended.
        endedBy: null,
        archivedAt: null,
        // When the turn now running began: stamped by the user's prompt, cleared
        // by Stop and by any column change. See the resume branch below.
        turnAt: source === 'prompt' ? now : null,
        history: [{ at: now, kind: 'created', text: 'Session started in Working', auto: false }],
      };
      this.board.cards[id] = card;
    } else {
      // Session resumed: reactivate but keep its existing content/column,
      // with one exception: the user's reply (source 'prompt', from the
      // UserPromptSubmit hook) takes a card out of Needs Input, so the board
      // no longer shows as pending something the user has already answered.
      // Ready for Review, Done and custom columns are left alone: replies
      // often ask about finished work, and the last two are the user's own.
      // (A card that was in the archive is in Working already: _bringBack().)
      // The Stop backstop puts the card back in Needs Input if the turn ends
      // without an outcome.
      //
      // Every reply also stamps turnAt (issue #52), whatever the column. A card
      // left in Ready for Review or a custom column would otherwise be invisible
      // to the rest of the turn: the backstop only reads Working, so "where it
      // left off" went stale, and the Hibearnate lease let the laptop sleep
      // while Claude worked. turnAt fixes both without moving the card, which
      // the user may have put there on purpose: applyStopBackstop() captures
      // where it left off for a card that is in a turn, and
      // hibearnate.isBusyCard() counts it under Working's rule. Any column
      // change clears it (updateCard), because a declared outcome or a drag is
      // the session or the user saying where the card belongs.
      card.lastActiveAt = now;
      card.sessionEndedAt = null;
      card.endedBy = null;
      if (source === 'prompt') card.turnAt = now;
      if (source === 'prompt' && card.column === 'needs_input') {
        this._log(card, 'status', this.columnLabel('needs_input') + ' → ' + this.columnLabel('working'), false);
        card.column = 'working';
        card.autoMoved = false;
        card.updatedAt = now;
      }
      if (project && !card.project) {
        card.project = project;
        card.projectLabel = friendlyLabel(project);
      }
      // No repoUrl handling here any more. A resumed card's link is kept
      // current by refreshRepoUrl(), which server.js runs in the background on
      // every upsert of an existing card; it fills an empty link as well as
      // replacing a changed one, so the old fill-if-empty line was redundant.
    }
    // Record/refresh the model (logs first-observation and any switch). Defer
    // its save to the single _scheduleSave() below so a model-bearing upsert
    // only schedules once.
    if (model) this.setModel(id, model, true);
    this._scheduleSave();
    return card;
  }

  // Flag a card whose session ran skip-listed bookkeeping commands (e.g.
  // /git-commit-message — see lib/skip-prompts.js) BEFORE it did any real work.
  // Those turns deliberately create no card, so without this the card's
  // createdAt would quietly understate when the session actually began. Only
  // ever called on the POST that creates the card: a mid-session skip on an
  // established card is normal and gets no flag.
  noteSkippedBefore(id, info) {
    const card = ownCard(this.board.cards, id);
    if (!card || !info) return null;
    const n = Math.floor(Number(info.count));
    const count = n > 0 ? n : 1;
    // Deduplicated before the slice, not after: "git-review" and "/git-review"
    // normalize to the same name, and left as duplicates they both persist,
    // read back as "(/git-review, /git-review)" in the history line, and — the
    // part that actually loses data — fill the five slots so a genuinely
    // different command is dropped off the end.
    const commands = Array.isArray(info.commands)
      ? Array.from(new Set(info.commands.map(normalizeCommandName).filter(Boolean))).slice(0, 5)
      : [];
    card.skippedBefore = {
      count: count,
      commands: commands,
      firstAt: typeof info.firstAt === 'string' ? info.firstAt : null,
    };
    const what = commands.length ? commands.map((c) => '/' + c).join(', ') : 'a skipped command';
    this._log(card, 'skipped',
      'Card created late — ' + count + (count === 1 ? ' earlier turn' : ' earlier turns') +
      ' skipped (' + what + ')');
    this._scheduleSave();
    return card;
  }

  // Record that a skip-listed bookkeeping command (/git-review,
  // /git-commit-message — see lib/skip-prompts.js) ran on an EXISTING card, so
  // the board can tag the sessions those commands were used on.
  //
  // Deliberately never creates a card: those prompts are exactly the ones that
  // must not mint one, and the hook only reports them when a card is already
  // there. A missing card is therefore the normal case, not an error.
  //
  // lastActiveAt is left alone for the same reason setModel() leaves it alone:
  // running a commit-message helper is not the session doing work, and bumping
  // the clock would reorder the board and strip the 💤 badge off a session that
  // really has gone quiet. Only the first run of a given command logs to
  // history — a session that drafts six commit messages should not bury its own
  // activity log.
  noteSkipCommand(id, command) {
    const card = ownCard(this.board.cards, id);
    if (!card) return null;
    // A skip-listed prompt starts a turn of its own, and that turn is
    // bookkeeping: its Stop must not record a commit message as "where it left
    // off". The prompt never stamps turnAt, but a flag can be left over from an
    // earlier turn whose Stop never came (interrupted with Esc, or a crash), so
    // it ends here (issue #52). Before the name check on purpose: the hook only
    // reports prompts that matched the skip list, so a name this rejects was
    // still a bookkeeping prompt. A rejected name still saves when it ended a
    // turn: otherwise the clear lived in memory only, a restart brought the
    // flag back, and no 'change' event told the lease to let go.
    const endedTurn = !!card.turnAt;
    card.turnAt = null;
    // The hook only ever sends a name off the skip list, but the endpoint is
    // reachable by anything on loopback and the name becomes a persisted key,
    // so it is held to the same shape as the pre-card path (see
    // normalizeCommandName). Callers can tell a rejected name from a missing
    // card: this returns null for both, but the endpoint reports which.
    const name = normalizeCommandName(command);
    if (!name) {
      if (endedTurn) this._scheduleSave();
      return null;
    }
    const now = nowIso();
    if (!card.skipCommands) card.skipCommands = {};
    const prev = card.skipCommands[name];
    if (prev) {
      prev.count = (Number(prev.count) || 0) + 1;
      prev.lastAt = now;
    } else {
      card.skipCommands[name] = { count: 1, firstAt: now, lastAt: now };
      this._log(card, 'skipped', 'Ran /' + name);
    }
    this._scheduleSave();
    return card;
  }

  // Record the Claude model in use for a session. No-op unless the model is a
  // non-empty string that differs from what's stored. Logs first observation
  // and every switch to the card's history. Does NOT bump lastActiveAt — a
  // model reading shouldn't reorder the board. Pass deferSave=true when called
  // as part of a larger write that schedules the save itself.
  setModel(id, model, deferSave) {
    const card = ownCard(this.board.cards, id);
    if (!card || typeof model !== 'string' || !model || model.length > MAX_MODEL) return null;
    if (card.model === model) return card;
    const prev = card.model;
    this._log(card, 'model', prev ? 'Model: ' + prev + ' → ' + model : 'Model: ' + model);
    card.model = model;
    if (!deferSave) this._scheduleSave();
    return card;
  }

  // Backfill a card's repoUrl (used by the async startup backfill). Only sets
  // when empty; no history entry and no lastActiveAt bump — a link backfill
  // shouldn't reorder the board.
  setRepoUrl(id, url) {
    const card = ownCard(this.board.cards, id);
    if (!card || !url || card.repoUrl) return null;
    card.repoUrl = url;
    this._scheduleSave();
    return card;
  }

  // Bring a resumed card's repoUrl up to date with its folder's current git
  // remote (issue #29). Unlike setRepoUrl() this REPLACES a different link: a
  // card used to keep the link it saw at creation forever, and because the
  // Projects row takes its link from the newest card that has one, resuming
  // an old card put its out-of-date link back on the row. A null `url` (no
  // remote, or git could not be read) never clears a stored link — a failed
  // read is not evidence the link is wrong. Same quiet write as setRepoUrl:
  // no history entry, no lastActiveAt bump. Returns the card only when the
  // link actually changed.
  refreshRepoUrl(id, url) {
    const card = ownCard(this.board.cards, id);
    if (!card || !url || card.repoUrl === url) return null;
    card.repoUrl = url;
    this._scheduleSave();
    return card;
  }

  // Record session metadata pulled from the transcript (auto title, slug,
  // git branch, transcript path). Empty/absent values never clobber stored
  // ones, but a changed non-empty value (e.g. an updated ai-title) overwrites.
  // Quiet on purpose: no history entry, no lastActiveAt bump. Each value has
  // a limit (MAX_AUTO_TITLE and the rest): the titles are cut to it, and a
  // branch or path past it is ignored like an absent one.
  setSessionMeta(id, meta) {
    const card = ownCard(this.board.cards, id);
    if (!card || !meta) return null;
    const fit = (v, max, cut) => {
      if (typeof v !== 'string' || !v) return '';
      if (v.length <= max) return v;
      return cut ? clipText(v, max) : '';
    };
    const pairs = [
      ['autoTitle', fit(meta.aiTitle, MAX_AUTO_TITLE, true)],
      ['slug', fit(meta.slug, MAX_SLUG, true)],
      ['gitBranch', fit(meta.gitBranch, MAX_GIT_BRANCH, false)],
      ['transcriptPath', fit(meta.transcriptPath, MAX_TRANSCRIPT_PATH, false)],
    ];
    let changed = false;
    for (const [field, value] of pairs) {
      if (value && card[field] !== value) {
        card[field] = value;
        changed = true;
      }
    }
    if (changed) this._scheduleSave();
    return card;
  }

  // Keep note-append growth bounded: drop the oldest lines once the body
  // exceeds the caps, leaving a trim marker. Only applied on appendBullet.
  //
  // An explicitly authored body (set --body) is NOT trimmed this way: it was
  // written as a whole, and dropping its first lines would cut the part a
  // session put first on purpose. It used to be stored as given, with no limit
  // at all, so one oversized `set --body` made the card, board.json and every
  // board fetch that much bigger for the rest of the session. It now has the
  // hard MAX_BODY ceiling instead (updateCard), cut at the end, which is far
  // above anything a status update needs. The same ceiling applies after this
  // trim, because the trim keeps at least the newest line whole and a single
  // pasted bullet can be longer than MAX_CHARS on its own.
  _capBody(card) {
    const MAX_LINES = 60;
    const MAX_CHARS = 4000;
    const lines = String(card.body || '').split('\n');
    const originalCount = lines.length;
    // Drop a previous trim marker before re-trimming so markers don't stack.
    if (lines.length && lines[0] === TRIM_MARKER) lines.shift();
    let trimmed = originalCount > lines.length; // had a marker already
    // Track the joined length as we shift so the loop stays O(n) rather than
    // re-joining the whole body each iteration (matters when the body starts
    // large — e.g. an explicit set --body followed by a note).
    let len = lines.reduce((sum, l) => sum + l.length, 0) + Math.max(0, lines.length - 1);
    while (lines.length > 1 && (lines.length > MAX_LINES || len > MAX_CHARS)) {
      const dropped = lines.shift();
      len -= dropped.length + 1; // the line plus its preceding/trailing newline
      trimmed = true;
    }
    if (trimmed) lines.unshift(TRIM_MARKER);
    card.body = lines.join('\n');
  }

  updateCard(id, fields) {
    const card = ownCard(this.board.cards, id);
    if (!card) return null;
    const now = nowIso();

    // Cut to their limits before the comparison, so sending the same
    // oversized text twice is not logged as a second change.
    let contentChanged = false;
    if (typeof fields.headline === 'string') {
      const headline = clipText(fields.headline, MAX_HEADLINE);
      if (headline !== card.headline) { card.headline = headline; contentChanged = true; }
    }
    if (typeof fields.body === 'string') {
      const body = clipText(fields.body, MAX_BODY);
      if (body !== card.body) { card.body = body; contentChanged = true; }
    }

    // The personal note is the human's own field, so it stays out of the
    // headline/body content flow entirely: it never clears autoMoved, and a
    // note-only edit must not register as session activity (see the end of this
    // method) or jotting a reminder would strip the 💤 badge off a session that
    // has actually been idle for hours.
    // Requires userNote to actually be present, so an empty or unrelated update
    // keeps its existing activity-bumping behaviour untouched.
    const noteOnly = typeof fields.userNote === 'string' &&
      Object.keys(fields).every((k) => k === 'userNote');
    let noteChanged = false;
    if (typeof fields.userNote === 'string') {
      const note = fields.userNote.trim().slice(0, MAX_USER_NOTE);
      if (note !== (card.userNote || '')) {
        card.userNote = note;
        card.userNoteAt = note ? now : null;
        this._log(card, 'note', note ? 'Personal note updated' : 'Personal note cleared');
        noteChanged = true;
      }
    }

    // Opening the editor and pressing Save without typing is a no-op, so return
    // before _scheduleSave(): that would write the board to disk and emit the
    // 'change' event, making every open tab refetch for nothing. Safe to return
    // here because noteOnly means there is no other field left to apply.
    if (noteOnly && !noteChanged) return card;

    let bulletAdded = false;
    if (typeof fields.appendBullet === 'string' && fields.appendBullet.trim()) {
      const bullet = '- ' + fields.appendBullet.trim();
      card.body = card.body && card.body.trim() ? card.body.replace(/\s+$/, '') + '\n' + bullet : bullet;
      this._capBody(card);
      card.body = clipText(card.body, MAX_BODY);
      bulletAdded = true;
    }

    if (fields.column && this.validColumn(fields.column) && fields.column !== card.column) {
      this._log(card, 'status', this.columnLabel(card.column) + ' → ' + this.columnLabel(fields.column), !!fields.auto);
      card.column = fields.column;
    } else if (bulletAdded) {
      this._log(card, 'update', 'Added a note');
    } else if (contentChanged) {
      this._log(card, 'update', 'Updated the headline/description');
    }

    // A column in the update is a decision about where the card belongs:
    // Claude's set / needs-input / done-for-review, or the user's drag. Either
    // way the Stop backstop must not overwrite it, so the turn flag goes
    // (issue #52). This includes a column the card is already in, because
    // done-for-review on a card that was in Ready for Review is still a
    // declared outcome for this turn.
    if (fields.column && this.validColumn(fields.column)) card.turnAt = null;

    // Any explicit Claude/UI action clears the "auto-moved" flag unless this
    // very update is itself the backstop.
    if ('auto' in fields) {
      card.autoMoved = !!fields.auto;
    } else if (fields.column || typeof fields.headline === 'string' ||
               typeof fields.body === 'string' || typeof fields.appendBullet === 'string') {
      card.autoMoved = false;
    }

    // A posted "where it left off" must be text. It is stored in the same
    // { text, auto, at } shape the Stop backstop writes, because that is the
    // shape the card renders: this line used to store any truthy value as
    // given, so an object went into board.json whole and a plain string was
    // stored but never shown. Anything that is not a non-blank string is
    // ignored and the stored value stays.
    if (typeof fields.leftOff === 'string' && fields.leftOff.trim()) {
      card.leftOff = { text: clipText(fields.leftOff.trim(), MAX_LEFT_OFF), auto: false, at: now };
    }

    // A note-only edit leaves the activity clock untouched: staleness tracks the
    // session, not the human annotating it. The note carries its own userNoteAt.
    if (!noteOnly) {
      card.updatedAt = now;
      card.lastActiveAt = now;
    }
    this._scheduleSave();
    return card;
  }

  // Record a file edited outside the card's project. The path must be a
  // non-empty string no longer than MAX_EDIT_PATH; anything else is treated
  // like a missing path (null, nothing stored), which is what an empty one
  // always got. It used to be stored as given, so a non-string went into the
  // list and into a history line as "[object Object]".
  //
  // The list keeps the newest MAX_EXTERNAL_EDITS distinct files. A file
  // already listed keeps its place and logs nothing, as before; once the
  // oldest have been dropped, editing one of them again lists it again.
  addExternalEdit(id, filePath) {
    const card = ownCard(this.board.cards, id);
    if (!card || typeof filePath !== 'string' || !filePath || filePath.length > MAX_EDIT_PATH) return null;
    if (!Array.isArray(card.externalEdits)) card.externalEdits = [];
    if (!card.externalEdits.includes(filePath)) {
      card.externalEdits.push(filePath);
      if (card.externalEdits.length > MAX_EXTERNAL_EDITS) {
        card.externalEdits.splice(0, card.externalEdits.length - MAX_EXTERNAL_EDITS);
      }
      this._log(card, 'external', 'Edited outside project: ' + filePath);
    }
    card.lastActiveAt = nowIso();
    this._scheduleSave();
    return card;
  }

  // Stop-hook backstop. Only acts when Claude left the card in "working" (i.e.
  // it did NOT deliberately declare needs-input or done-for-review this turn):
  // captures where it left off and moves it to Needs Input, flagged auto. If
  // Claude already set an outcome, we leave its content untouched.
  //
  // An ENDED card in "working" keeps its column. A session that ran
  // `status.js end` (or was marked ended from the board) without declaring an
  // outcome first is not waiting on anyone, and Needs Input plus the ⚙
  // auto-captured flag would say it was. Where it left off is still captured,
  // since that is the one thing the card would otherwise lack.
  //
  // A card that is in a turn (turnAt, issue #52) but sits in Ready for Review
  // or a custom column gets the same capture and keeps its column. The user
  // replied and nothing declared an outcome since (a column change would have
  // cleared turnAt), so the last answer is new and the card should say so; but
  // a question about finished work must not push the card to Needs Input, and
  // a custom column is a placement the user chose. Done is the user's alone
  // and is never written here. Needs Input cannot be in a turn: the reply
  // moved it to Working. A Stop with no turn leaves those columns as they
  // were. A skip-listed prompt such as /git-commit-message never stamps one,
  // and noteSkipCommand() clears a flag left by an interrupted earlier turn.
  // What is left: an interrupted turn followed by no prompt at all, where the
  // flag stays until the next reply or Stop. The lease bounds that by
  // Working's window, and the board's badge by the idle clock.
  //
  // opts.skipped says the turn that just ended was a skip-listed prompt, read
  // by server.js from the durable marker (lib/skip-prompts.js). It covers the
  // one case noteSkipCommand() cannot: the skip-listed prompt's hook never
  // starts the server, so when the server was down its report was lost, and
  // the Stop hook (which does start it) would find the interrupted turn's
  // flag reloaded from disk. A real prompt deletes the marker before its own
  // POST, so a marker at Stop means the last prompt was bookkeeping.
  //
  // leftOffText comes from the hook's body as given (server.js passes
  // body.leftOff || ''), so it is checked here: only a string is captured,
  // cut to MAX_LEFT_OFF, and anything else counts as no text.
  applyStopBackstop(id, leftOffText, opts) {
    const card = ownCard(this.board.cards, id);
    if (!card) return null;
    const now = nowIso();
    leftOffText = typeof leftOffText === 'string' ? clipText(leftOffText, MAX_LEFT_OFF) : '';
    const inTurn = !!card.turnAt && !(opts && opts.skipped);
    card.turnAt = null;
    if (card.column === 'working') {
      if (leftOffText) card.leftOff = { text: leftOffText, auto: true, at: now };
      if (!card.sessionEndedAt) {
        this._log(card, 'status', 'Working → Needs Input', true);
        card.column = 'needs_input';
        card.autoMoved = true;
      }
    } else if (inTurn && leftOffText && card.column !== 'done' && card.column !== 'needs_input') {
      card.leftOff = { text: leftOffText, auto: true, at: now };
    }
    card.lastActiveAt = now;
    this._scheduleSave();
    return card;
  }

  // Mark a card's session ended. Returns the card when it changed, null when
  // it did not (no such card, already ended, or a stale end — see below).
  //
  // opts.at is the time the end actually happened, for ends that arrive late:
  // a SessionEnd hook that could not reach the server leaves a marker in
  // data/pending-ends/ (lib/pending-ends.js, issue #32), drained some time
  // after the fact. Two rules follow from that:
  //   * the recorded time is the hook's, not the drain's, so "ended 3h ago"
  //     stays true and the "Session ended" sort is not reshuffled by a reboot;
  //   * an end OLDER than the card's last activity is ignored. The session was
  //     resumed after that marker was written (the resume's upsert already
  //     cleared sessionEndedAt), and applying it now would end a live session.
  //
  // Already-ended cards are left alone rather than re-stamped. A second end
  // without a resume between them has nothing new to say, and it makes a
  // drained marker that duplicates a POST which did land (a timeout that fired
  // after the server had answered) a harmless no-op.
  //
  // opts.by records who ended it — see ENDED_BY. It is a label, not a
  // permission: whether a session MAY end itself is a setting, checked by the
  // route (server.js), not here. Unknown values fall back to 'hook', the only
  // source there was before the field existed, so old cards read the same.
  //
  // Only sessionEndedAt changes. Ended is not Done: a session that ends itself
  // stays in whatever column it was in, so "Claude never marks a card Done"
  // holds on this path too.
  //
  // The lookup goes through ownCard() (see its comment): the id arrives from a
  // hook body or a drained marker file, whose name filter lets "__proto__"
  // through.
  markSessionEnded(id, opts) {
    const card = ownCard(this.board.cards, id);
    if (!card || card.sessionEndedAt) return null;
    const o = opts || {};
    let at = nowIso();
    if (typeof o.at === 'string' && isFinite(Date.parse(o.at))) {
      const last = Date.parse(card.lastActiveAt);
      if (isFinite(last) && Date.parse(o.at) < last) return null;
      at = new Date(Date.parse(o.at)).toISOString();
    }
    const by = Object.prototype.hasOwnProperty.call(ENDED_BY, o.by) ? o.by : 'hook';
    this._log(card, 'ended', ENDED_BY[by]);
    // The history line carries the same time as the field, or a late end would
    // read as having happened at the drain.
    card.history[card.history.length - 1].at = at;
    card.sessionEndedAt = at;
    card.endedBy = by;
    this._scheduleSave();
    return card;
  }

  moveCard(id, column, auto) {
    if (!this.validColumn(column)) return null;
    return this.updateCard(id, { column: column, auto: !!auto });
  }

  // ----- columns -----

  listColumns() {
    return this.board.columns;
  }

  validColumn(key) {
    return this.board.columns.some((c) => c.key === key);
  }

  getColumn(key) {
    return this.board.columns.find((c) => c.key === key) || null;
  }

  // Label for a column key, falling back to the raw key when the column no
  // longer exists (hand-edited board, card left in a deleted column) so
  // history logging never throws.
  columnLabel(key) {
    const col = this.getColumn(key);
    return col ? col.label : String(key || '(unknown)');
  }

  _nextCustomColor() {
    const used = new Set(this.board.columns.map((c) => c.color));
    return CUSTOM_PALETTE.find((c) => !used.has(c)) ||
      CUSTOM_PALETTE[this.board.columns.length % CUSTOM_PALETTE.length];
  }

  // Labels go through cleanLabel(): a string, trimmed, at most
  // MAX_COLUMN_LABEL characters. A non-string counts as empty, so addColumn()
  // refuses it and renameColumn() keeps the old label.
  addColumn(label) {
    const clean = cleanLabel(label);
    if (!clean) return null;
    let key = slugify(clean);
    let n = 2;
    while (this.validColumn(key)) key = slugify(clean) + '_' + (n++);
    const col = { key: key, label: clean, kind: 'custom', color: this._nextCustomColor() };
    // Insert before the special "done" column so it stays last.
    const doneIdx = this.board.columns.findIndex((c) => c.kind === 'done');
    const at = doneIdx === -1 ? this.board.columns.length : doneIdx;
    this.board.columns.splice(at, 0, col);
    this._scheduleSave();
    return col;
  }

  renameColumn(key, label) {
    const col = this.getColumn(key);
    if (!col || col.kind !== 'custom') return null;
    const clean = cleanLabel(label);
    if (clean) col.label = clean;
    this._scheduleSave();
    return col;
  }

  // Reorder a column one slot left/right. "done" stays pinned last and cannot
  // be moved, and nothing can be moved past it.
  moveColumn(key, dir) {
    const cols = this.board.columns;
    const i = cols.findIndex((c) => c.key === key);
    if (i === -1 || cols[i].kind === 'done') return null;
    const j = dir === 'left' ? i - 1 : i + 1;
    if (j < 0 || j >= cols.length || cols[j].kind === 'done') return null;
    const tmp = cols[i]; cols[i] = cols[j]; cols[j] = tmp;
    this._scheduleSave();
    return cols;
  }

  // Delete a custom column. If it still holds cards, either reassign them to
  // another column (reassignTo) or archive them (archive:true). Returns
  // { ok, needsChoice, count } so the caller/UI can prompt when needed.
  removeColumn(key, opts) {
    const col = this.getColumn(key);
    if (!col || col.kind !== 'custom') return { ok: false, error: 'not a custom column' };
    const options = opts || {};
    const cards = Object.values(this.board.cards).filter((c) => c.column === key);

    if (cards.length && !options.archive && !options.reassignTo) {
      return { ok: false, needsChoice: true, count: cards.length };
    }
    if (cards.length) {
      if (options.archive) {
        cards.forEach((c) => this.archiveCard(c.id));
      } else {
        if (!this.validColumn(options.reassignTo) || options.reassignTo === key) {
          return { ok: false, error: 'invalid reassign target' };
        }
        cards.forEach((c) => this.updateCard(c.id, { column: options.reassignTo }));
      }
    }
    this.board.columns = this.board.columns.filter((c) => c.key !== key);
    this._scheduleSave();
    return { ok: true, count: cards.length };
  }

  archiveCard(id) {
    const card = ownCard(this.board.cards, id);
    if (!card) return null;
    card.archivedAt = nowIso();
    // An archived card is not in a turn, and a restore must not bring back a
    // stale flag that would make it busy for the lease (issue #52).
    card.turnAt = null;
    // Remember where the card lived so a restore can put it back.
    card.archivedFrom = card.column;
    if (card.column !== 'done') {
      this._log(card, 'status', this.columnLabel(card.column) + ' → Done', false);
      card.column = 'done';
    }
    this._log(card, 'archived', 'Archived');
    this._putInArchive(id, card);
    this._scheduleSave();
    return card;
  }

  // Move a board card to the archive as it is. The one way from the board to
  // the archive, because the save has to know which cards are new there
  // (_writeFiles()).
  _putInArchive(id, card) {
    this.archive.cards[id] = card;
    delete this.board.cards[id];
    this._newInArchive.add(id);
    this._archiveDirty = true;
  }

  restoreCard(id) {
    // Restore from archive back onto the board, or un-done an active card.
    if (ownCard(this.archive.cards, id)) {
      const card = this._takeFromArchive(id);
      // Restore to the column it was archived from when that column still
      // exists; otherwise (old cards, deleted columns) fall back to review.
      const from = card.archivedFrom;
      card.column = (from && from !== 'done' && this.validColumn(from)) ? from : 'task_completed';
      card.archivedFrom = null;
      this._scheduleSave();
      return card;
    }
    const card = ownCard(this.board.cards, id);
    if (card) {
      return this.updateCard(id, { column: 'task_completed' });
    }
    return null;
  }

  // Take an archived card back to the board because its session is at work
  // again (upsertSession). Not restoreCard(): that is the user's button, and
  // it puts the card back where it was archived from, or in Ready for Review.
  // Here the session has just been prompted, so the card goes to Working
  // whatever column it left (the user's decision on issue #74). Most archived
  // cards were archived from Done, and Ready for Review would be wrong for a
  // session that is running.
  _bringBack(id) {
    const card = this._takeFromArchive(id);
    card.archivedFrom = null;
    card.column = 'working';
    // The auto-captured flag was about the end of an earlier turn.
    card.autoMoved = false;
    card.updatedAt = nowIso();
    this._log(card, 'status', 'Archive → ' + this.columnLabel('working'), false);
    return card;
  }

  // Move a card from the archive to the board, for the two ways back above.
  // The caller sets its column.
  //
  // takenFromArchive names the entry that archive.json can still have under
  // this id when the process stops before that file is written
  // (mergeDoubledCards()). An entry that no save has written yet was never in
  // the file. So a card that was archived and restored between two writes of
  // the archive keeps the name it has: that is the entry in the file, if there
  // is one.
  _takeFromArchive(id) {
    const card = this.archive.cards[id];
    if (!this._newInArchive.has(id)) card.takenFromArchive = card.archivedAt;
    card.archivedAt = null;
    this.board.cards[id] = card;
    delete this.archive.cards[id];
    this._archiveDirty = true;
    return card;
  }

  // Repair ids that are on the board AND in the archive (issue #74), and finish
  // a move to the archive that a stop cut off (issue #80). A version before the
  // first fix made such pairs out of two different cards. A process that stops
  // between two writes of _writeFiles() can leave the same card in both files,
  // or a card in board.json that was on its way to the archive. Returns how
  // many cards it put right.
  //
  // In a pair of two different cards, the board card is the newer one, so it
  // keeps its column and its state. Its empty fields are filled from the
  // archived card. Where both have text, the archived text goes into the body
  // under a dated line, because nothing here can tell which of the two the user
  // still needs. It goes ABOVE the board card's own text: the next
  // `note --bullet` trims a long body from the top (_capBody), and what it
  // drops must be the archived text, which the copy of the archive file still
  // has, and not the newer text, which is nowhere else. The archive file is
  // copied first; with no copy there is no merge.
  //
  // takenFromArchive on a board card is the archivedAt of the archive entry
  // whose text the card already holds. When board.json was written and
  // archive.json was not, that entry is still in the archive at the next start.
  // It is a leftover and only goes away: filling empty fields from it a second
  // time would bring back a note the user has cleared since.
  //
  // A board card that is on its way to the archive (movingToArchive()) goes
  // there, whichever write the process stopped after. The user archived it, so
  // the archive is where they look for it. Without this rule, the pair that a
  // stop after the archive write leaves would be merged like two different
  // cards: the card would be back on the board, with a line about a merge in
  // its history.
  //
  // Both of those cases are one card, whose text is all on the board card, so
  // they make no copy of the archive file. That copy is the size of the whole
  // archive, and the user has to delete it by hand.
  //
  // One kind of pair is not one session. The CLI's id for a folder was the
  // same for many folders (see folderSessionId()), so such an id can hold the
  // cards of two projects. Those are not merged: the archived card stays in
  // the archive under an id of its own.
  //
  // server.js calls this once it is listening, never the constructor: an
  // instance that loses the port race also builds a Store, and it must not
  // change files that belong to the owner.
  mergeDoubledCards() {
    const pairs = Object.keys(this.archive.cards).filter((id) => ownCard(this.board.cards, id));
    // The archive entry is the board card itself, at this moment or earlier.
    const sameCard = (id) => {
      const at = this.archive.cards[id] && this.archive.cards[id].archivedAt;
      const card = this.board.cards[id];
      return !!at && (at === card.takenFromArchive || at === card.archivedAt);
    };
    const toMerge = new Set(pairs.filter((id) => !sameCard(id)));
    const canMerge = !toMerge.size || this._backupArchive();
    if (!canMerge) {
      // eslint-disable-next-line no-console
      console.error('[store] ' + toMerge.size + ' card(s) are on the board and in the archive; not merged, because archive.json could not be copied first.');
    }
    const leave = (id) => !canMerge && toMerge.has(id);
    const fixed = new Set();
    for (const id of pairs) {
      if (leave(id)) continue;
      const old = this.archive.cards[id];
      const card = this.board.cards[id];
      if (old && typeof old === 'object' && toMerge.has(id)) {
        if (id.startsWith('cwd-') && normalizePath(old.project) !== normalizePath(card.project)) {
          this._giveOwnId(old);
        } else {
          this._mergeArchived(card, old);
          card.takenFromArchive = old.archivedAt;
        }
      }
      delete this.archive.cards[id];
      fixed.add(id);
    }
    // After the pairs, so that an older entry under the same id has gone, or
    // its text is on the card, before the card takes its place.
    for (const id of Object.keys(this.board.cards)) {
      if (leave(id) || !movingToArchive(this.board.cards[id])) continue;
      this._putInArchive(id, this.board.cards[id]);
      fixed.add(id);
    }
    if (!fixed.size) return 0;
    this._archiveDirty = true;
    this._scheduleSave();
    return fixed.size;
  }

  // Put an archived card under the id that the CLI now makes for its folder,
  // or under that id and a number when another card has it.
  _giveOwnId(card) {
    const base = folderSessionId(card.project);
    let id = base;
    for (let n = 2; this.getCardAnywhere(id); n++) id = base + '-' + n;
    card.id = id;
    this.archive.cards[id] = card;
  }

  // Copy archive.json to a dated file beside it. True when the copy is there,
  // or when the store touches no file. A file that is not there is a copy that
  // failed: the caller has archived cards in memory, so there was a file when
  // the store read it.
  _backupArchive(file) {
    const from = file || (this._files ? ARCHIVE_FILE : null);
    if (!from) return true;
    try {
      fs.copyFileSync(from, from + '.bak-doubled-' + Date.now(), fs.constants.COPYFILE_EXCL);
      return true;
    } catch (_) {
      return false;
    }
  }

  // Fold the archived card `old` into the board card `card` of the same
  // session. Both come from files a person can edit, so every value is checked
  // before it is used. Text that the card already holds is not added again:
  // a pair left by a stop between two writes holds the same text twice, and a
  // merge whose own save was lost runs a second time. The two descriptions are
  // compared without the spaces at their ends and stored with them: an indented
  // first line is a code block.
  _mergeArchived(card, old) {
    const text = (v) => (typeof v === 'string' ? v.trim() : '');
    const raw = (v) => (typeof v === 'string' ? v : '');
    const endOf = (c) => (c.leftOff && typeof c.leftOff === 'object' ? text(c.leftOff.text) : '');
    const body = text(card.body);
    const when = text(old.archivedAt).slice(0, 10);
    // Lines for archived text whose place on the card is taken.
    const kept = [];
    const keep = (label, mine, theirs) => {
      if (theirs && theirs !== mine && !body.includes(theirs)) kept.push(label + theirs);
    };

    if (!text(card.headline)) card.headline = text(old.headline);
    else keep('Headline: ', text(card.headline), text(old.headline));
    if (!endOf(card)) card.leftOff = endOf(old) ? old.leftOff : null;
    else keep('Where it left off: ', endOf(card), endOf(old));
    if (!text(card.userNote)) {
      card.userNote = text(old.userNote);
      card.userNoteAt = card.userNote ? old.userNoteAt || null : null;
    } else keep('Your note: ', text(card.userNote), text(old.userNote));

    const oldBody = text(old.body);
    if (!body && !kept.length) {
      card.body = raw(old.body);
    } else {
      const more = oldBody && !body.includes(oldBody) ? [raw(old.body)] : [];
      const head = kept.length ? [kept.join('\n')] : [];
      if (head.length || more.length) {
        card.body = 'From the archived card' + (when ? ' (archived ' + when + ')' : '') + ':\n' + head.concat(more).join('\n\n') +
          (body ? '\n\nAfter the session was resumed:\n' + raw(card.body) : '');
      } else {
        card.body = raw(card.body);
      }
    }

    if (!card.project && text(old.project)) {
      card.project = old.project;
      card.projectLabel = friendlyLabel(old.project);
    }
    for (const key of ['repoUrl', 'model', 'autoTitle', 'slug', 'gitBranch', 'transcriptPath', 'skippedBefore', 'skipCommands']) {
      if (!card[key] && old[key]) card[key] = old[key];
    }
    // The session is as old as its first card.
    if (text(old.createdAt) && (!text(card.createdAt) || old.createdAt < card.createdAt)) card.createdAt = old.createdAt;

    const edits = (c) => (Array.isArray(c.externalEdits) ? c.externalEdits.filter((p) => typeof p === 'string') : []);
    card.externalEdits = Array.from(new Set(edits(old).concat(edits(card)))).slice(-MAX_EXTERNAL_EDITS);
    // Both histories in time order, each line once, the newest MAX_HISTORY.
    const seen = new Set();
    const lines = (c) => (Array.isArray(c.history) ? c.history.filter((h) => h && typeof h.at === 'string') : []);
    card.history = lines(old).concat(lines(card))
      .filter((h) => {
        const key = [h.at, h.kind, h.text].join('\n');
        return seen.has(key) ? false : !!seen.add(key);
      })
      .sort((a, b) => a.at.localeCompare(b.at))
      .slice(-MAX_HISTORY);
    this._log(card, 'update', 'Merged with its archived card' + (when ? ' (archived ' + when + ')' : ''));
  }

  deleteCard(id) {
    let removed = false;
    if (ownCard(this.board.cards, id)) { delete this.board.cards[id]; removed = true; }
    if (ownCard(this.archive.cards, id)) { delete this.archive.cards[id]; this._archiveDirty = true; removed = true; }
    if (removed) this._scheduleSave();
    return removed;
  }

  // Save the user's edits for one project. Returns { meta } (null once every
  // edit is cleared) or { error, status }. Only a folder some card on the
  // board or in the archive actually recorded can be edited, so the file holds
  // nothing the Projects view could not show.
  setProjectMeta(project, patch) {
    const key = normalizePath(project);
    if (!key) return { error: 'project required', status: 400 };
    const known = (cards) => Object.values(cards).some((c) => normalizePath(c.project) === key);
    if (!known(this.board.cards) && !known(this.archive.cards)) {
      return { error: 'unknown project', status: 404 };
    }
    const r = projectMeta.applyPatch(this.projectMeta.projects[key] || null, patch);
    if (r.error) return { error: r.error, status: 400 };
    if (r.meta) this.projectMeta.projects[key] = Object.assign(r.meta, { updatedAt: nowIso() });
    else delete this.projectMeta.projects[key];
    this._metaDirty = true;
    this._scheduleSave();
    return { meta: r.meta };
  }

  // Apply one action to several board cards at once (issue #34): the board's
  // selection bar. Returns { action, changed, unchanged, missing } — three
  // lists of ids, so the UI can say "archived 3, 1 was no longer on the board"
  // rather than claim a clean sweep — or { error, status }.
  //
  //   end      markSessionEnded() as the user. An already-ended card is
  //            "unchanged", not an error.
  //   archive  archiveCard(), exactly as the per-card button does.
  //   move     moveCard() to `column`, exactly as a drag does. A card already
  //            in that column is "unchanged". Moving to Done is allowed: this
  //            is the user acting, and Done is the user's column.
  //
  // Ids are checked as own keys of board.cards, through ownCard() (see its
  // comment for why a bare lookup is unsafe). Archived cards count as
  // missing: none of these actions applies to a card that is not on the board.
  //
  // Every write inside goes through _scheduleSave(), which debounces, so the
  // whole batch lands as one save and one SSE 'change'.
  bulk(ids, action, column) {
    if (!Array.isArray(ids)) return { error: 'ids must be an array', status: 400 };
    const list = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id)));
    if (!list.length) return { error: 'ids required', status: 400 };
    if (list.length > MAX_BULK) return { error: 'too many ids (max ' + MAX_BULK + ')', status: 400 };
    if (!BULK_ACTIONS.includes(action)) return { error: 'unknown action', status: 400 };
    if (action === 'move' && !this.validColumn(column)) return { error: 'unknown column', status: 400 };

    const changed = [];
    const unchanged = [];
    const missing = [];
    for (const id of list) {
      const card = ownCard(this.board.cards, id);
      if (!card) { missing.push(id); continue; }
      let did = false;
      if (action === 'end') did = !!this.markSessionEnded(id, { by: 'user' });
      else if (action === 'archive') did = !!this.archiveCard(id);
      else if (card.column !== column) did = !!this.moveCard(id, column, false);
      (did ? changed : unchanged).push(id);
    }
    return { action: action, column: action === 'move' ? column : null, changed, unchanged, missing };
  }

  archiveAllDone() {
    const doneIds = Object.values(this.board.cards)
      .filter((c) => c.column === 'done')
      .map((c) => c.id);
    for (const id of doneIds) this.archiveCard(id);
    return doneIds.length;
  }
}

function normalizePath(p) {
  if (!p) return '';
  // Windows: case-insensitive, normalize separators, strip trailing slash.
  // Mirrored (minus the trailing strip) by foldProjectText() in public/app.js,
  // which the Project filter's "All matching …" test depends on — change both.
  return String(p).replace(/[/\\]+/g, '\\').replace(/\\+$/, '').toLowerCase();
}

// The id of the card for a folder, which bin/status.js uses when it has no
// session id. The whole path goes into it. This was the first eight bytes of
// the path, so every folder under C:\Users had one id between them, and a
// command in one project wrote over the card of another: at first only a card
// on the board, and since an archived card comes back to its session (issue
// #74), one in the archive too.
function folderSessionId(folder) {
  return 'cwd-' + crypto.createHash('sha256').update(normalizePath(folder)).digest('hex').slice(0, 16);
}

// The per-card limits, for tests and for anything that has to state them.
const LIMITS = Object.freeze({
  history: MAX_HISTORY,
  externalEdits: MAX_EXTERNAL_EDITS,
  headline: MAX_HEADLINE,
  body: MAX_BODY,
  leftOff: MAX_LEFT_OFF,
  editPath: MAX_EDIT_PATH,
  columnLabel: MAX_COLUMN_LABEL,
  autoTitle: MAX_AUTO_TITLE,
  slug: MAX_SLUG,
  gitBranch: MAX_GIT_BRANCH,
  transcriptPath: MAX_TRANSCRIPT_PATH,
  model: MAX_MODEL,
});

module.exports = { Store, DEFAULT_COLUMNS, DATA_DIR, MAX_BULK, LIMITS, isReservedId, normalizePath, folderSessionId, nowIso, atomicWrite, readJsonSafe };
