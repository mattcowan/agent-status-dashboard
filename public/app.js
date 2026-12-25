'use strict';

const state = {
  cards: [],
  columns: [],   // [{key,label,kind,color}] from the server
  // [{key, freshMinutes}] for the columns whose cards keep the laptop awake
  // through Hibearnate (issue #42). Empty when no lease can reach Hibearnate,
  // so the header mark only appears where it is true.
  keepAwake: [],
  project: '',
  // The "All matching …" choice in the Project filter: a substring, not a
  // path, stored as typed (for display) and folded at every comparison by
  // foldProjectText(). Mutually exclusive with `project` — setting one clears
  // the other.
  // Applied client-side (see render()), and not persisted, like `project`.
  projectMatch: '',
  projectList: [],  // last /api/projects payload, re-rendered when "Show done" flips
  life: '',      // '' | 'live' | 'idle' | 'ended' — client-side session-state filter (persisted)
  cmd: '',       // '' | 'any' | '<command>' — client-side skip-command filter (persisted)
  // The date every column is ordered by, and which end it leads with. One
  // sort for the whole board rather than one per column: a card's position
  // then means the same thing wherever it sits, and one control on screen
  // answers "what order am I looking at". Both persisted.
  boardSort: 'active',   // 'active' | 'started' | 'updated' | 'ended'
  boardSortDir: 'desc',  // 'asc' | 'desc'
  showDone: false,
  view: 'board',            // 'board' | 'projects' | 'archive' (persisted)
  counts: null,             // whole-store totals from /api/board, for the tab labels
  projectRows: [],          // last /api/projects/summary payload
  projectSort: 'recent',    // 'recent' | 'name' | 'sessions'
  projectSortDir: 'desc',   // 'asc' | 'desc' — flipped by clicking the active header
  // Free-text filter over the Projects table. Deliberately NOT persisted: it is
  // a search box, not a setting, and a remembered query would hide rows on the
  // next page load for a reason nothing on screen explains until you notice the
  // box. The board's filters can persist because each one is a labelled control
  // showing its own value; a restored search reads as a shorter table.
  projectQuery: '',
  openHistory: new Set(),  // card ids whose History section is expanded (kept across refreshes)
  fillWidth: true,         // columns grow to fill wide screens (persisted)
  expanded: new Set(),     // card ids explicitly expanded (default is collapsed; persisted)
  machine: null,           // last /api/machine payload: the laptop, as Hibearnate reports it
  // Laptop warnings the user hid, as "id since". A warning that ends and comes
  // back has a new time, so it shows again (persisted).
  hiddenAlerts: new Set(),
  notify: false,           // desktop notifications on Needs Input / review (persisted)
  usage: null,             // last usage-limits snapshot from /api/usage
  noteEditing: null,       // card id whose personal-note editor is open (one at a time)
  noteDraft: '',           // in-progress note text, kept across board re-renders
  noteCaret: null,         // caret offset within that draft, restored after a re-render
  noteFocus: null,         // {id,target:'input'|'button'} focus move queued for after render
  // Selection mode (issue #34). Neither is persisted: a selection is about the
  // cards on screen right now, and one restored on the next visit would act on
  // cards nobody remembers ticking.
  selecting: false,        // the ☐ Select toggle: checkboxes on cards + the bulk bar
  selected: new Set(),     // card ids ticked — always a subset of what render() drew
  // The Issues tab (issue #48). The filters and the sort persist, like the
  // board's; the search box does not, for the reason projectQuery gives.
  issues: [],              // last /api/issues payload
  // The status, severity and bounty tables the server sends with it.
  issueMeta: { statuses: {}, columns: [], done: [], severities: [], bounty: [] },
  issuesLoaded: false,
  issueLayout: 'list',     // 'list' | 'board' — how the tab draws the items (issue #75, persisted)
  issueKind: '',           // '' | 'bug' | 'upstream' | 'security' (persisted)
  issueStatus: 'open',     // 'open' | '' | a status key (persisted)
  issueProject: '',        // '' | a repo or slug the items carry (persisted)
  issueBounty: '',         // '' | 'eligible' | 'maybe' | 'ineligible' | 'none' (persisted)
  issueCve: '',            // '' | 'eligible' | 'hunt' | 'unmarked' (persisted)
  issueSort: 'updated',    // 'updated' | 'severity' | 'bounty' (persisted)
  issueQuery: '',
  // Issue #54: { id, label } while the Issues tab shows only the items linked
  // to one card (its "Issues: N" button). Deliberately NOT persisted: it is a
  // jump from one card, and coming back to a tab filtered to a session from
  // yesterday, with the other filters ignored, would look like lost items.
  issueSession: null,
  // The card "Show card" jumped to, kept for a few seconds so the board's
  // rebuild on the next poll keeps its highlight and its focus.
  flashCard: null,         // { id, until }
  openIssues: new Set(),   // ids whose <details> is open, kept across rebuilds
};

// Column state from the previous refresh, for notification diffing. null until
// the first refresh completes so a page load never fires a backlog of toasts.
let prevColumns = null;
let sseHealthy = false;
// Ids of the cards the last render() drew, in board order (issue #34). "Select
// all shown" selects exactly these, and the selection is pruned to them on
// every render. Declared up here, not beside the selection code, so no early
// render() can reach it before its `let` has run.
let shownCardIds = [];

// Extensions (issue #68): what the page files of the turned-on extensions
// have registered. Declared up here because cardNode(), issueNode(), refresh()
// and setView() all read it, and the first render() runs long before any
// extension script has loaded. The code that fills it, and the api an
// extension gets, are in the "extensions" section near the end of this file.
const ext = {
  allowed: new Set(),   // names GET /api/extensions said are on, with page files
  started: new Set(),   // names whose Dashboard.extend() ran, so it runs once
  titles: {},           // name -> the title its extension.json gives
  // Each hook is { name, fn }. cardBadge, issueBadge and issueSection return a
  // DOM node (or nothing) and run INSIDE the core's render, which is the only
  // way a node an extension adds can survive it: render() rebuilds the board
  // on every poll, and a node added from outside would be gone at the next one.
  hooks: { cardBadge: [], issueBadge: [], issueSection: [], refresh: [] },
  settings: [],         // { name, title, render(box), save() } sections for ⚙ Settings
  panels: [],           // side panels: { key, button, aside, onOpen, onClose }
  openPanel: '',        // key of the panel that is open, '' for none (persisted)
  wantedPanel: '',      // a persisted key waiting for its extension to register
  wantedView: '',       // the same for a persisted extension tab
};

// Run every hook of one kind and collect the nodes. A hook that throws is
// removed and logged to the console, and the render carries on: one bad
// extension must not leave the board half drawn, and since render() runs on
// every poll it would otherwise fail again every few seconds.
function extNodes(kind, arg) {
  const list = ext.hooks[kind];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const hook = list[i];
    try {
      const node = hook.fn(arg);
      if (node instanceof Node) out.push(node);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[extension ' + hook.name + '] its ' + kind + ' hook failed and was removed.', err);
      list.splice(i, 1);
      i -= 1;
    }
  }
  return out;
}

// What an extension tab or panel is called in the prefs: "name:id", both
// halves an extension-name shape. Checked on read like every other pref.
const EXT_KEY_RE = /^[a-z][a-z0-9-]{0,39}:[a-z][a-z0-9-]{0,39}$/;

// ---------- preferences (localStorage) ----------

const PREFS_KEY = 'claude-dashboard-prefs';

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    const p = raw ? JSON.parse(raw) : {};
    state.fillWidth = p.fillWidth !== false;   // default ON
    state.showDone = p.showDone === true;      // default OFF
    state.notify = p.notify === true;          // default OFF
    // Only accept a known value: a stale or hand-edited pref must not filter
    // the whole board down to nothing with no obvious way back.
    state.life = ['live', 'idle', 'ended'].includes(p.life) ? p.life : '';
    // The command filter's options are built from whatever the skip list holds,
    // so any string is potentially valid; only its length is bounded. An option
    // that no longer matches any card simply filters to an empty board, which
    // the filter note explains.
    state.cmd = typeof p.cmd === 'string' ? p.cmd.slice(0, 60) : '';
    // Same guard as the filters, for the same reason: an unknown key would
    // order every column by a date no card carries, which reads as a scrambled
    // board with nothing on screen to explain it.
    state.boardSort = ['active', 'started', 'updated', 'ended'].includes(p.boardSort) ? p.boardSort : 'active';
    state.boardSortDir = p.boardSortDir === 'asc' || p.boardSortDir === 'desc' ? p.boardSortDir : 'desc';
    state.projectSort = ['recent', 'name', 'sessions'].includes(p.projectSort) ? p.projectSort : 'recent';
    state.projectSortDir = p.projectSortDir === 'asc' || p.projectSortDir === 'desc'
      ? p.projectSortDir
      : PROJECT_SORT_DEFAULT_DIR[state.projectSort];
    // Same guard as the filters: an unknown stored value must not leave the
    // page with no panel showing and no obvious way back.
    state.view = ['board', 'projects', 'archive', 'issues'].includes(p.view) ? p.view : 'board';
    // An extension's tab ("ext:name:id") cannot be shown yet: its script has
    // not loaded, and may never (the extension was turned off since). The
    // page opens on the board, and addTab() switches to the tab when, and
    // only when, an extension registers exactly this one.
    if (typeof p.view === 'string' && p.view.slice(0, 4) === 'ext:' && EXT_KEY_RE.test(p.view.slice(4))) ext.wantedView = p.view;
    // The same for the side panel that was open.
    if (typeof p.sidePanel === 'string' && EXT_KEY_RE.test(p.sidePanel)) ext.wantedPanel = p.sidePanel;
    state.issueKind = ['bug', 'upstream', 'security'].includes(p.issueKind) ? p.issueKind : '';
    state.issueBounty = ['eligible', 'maybe', 'ineligible', 'none'].includes(p.issueBounty) ? p.issueBounty : '';
    state.issueCve = ['eligible', 'hunt', 'unmarked'].includes(p.issueCve) ? p.issueCve : '';
    state.issueSort = ['updated', 'severity', 'bounty'].includes(p.issueSort) ? p.issueSort : 'updated';
    state.issueLayout = ['list', 'board'].includes(p.issueLayout) ? p.issueLayout : 'list';
    // Built from the items, like the status keys: shape only here, and
    // renderIssueProjectFilter() drops a project no item carries any more.
    state.issueProject = typeof p.issueProject === 'string' && /^[A-Za-z0-9@._\/-]{0,140}$/.test(p.issueProject) ? p.issueProject : '';
    // The status keys come from the server, so only the shape is checked here;
    // renderIssueStatusFilter() falls back to Open when the key is not offered.
    state.issueStatus = typeof p.issueStatus === 'string' && /^[a-z-]{0,40}$/.test(p.issueStatus) ? p.issueStatus : 'open';
    state.expanded = new Set(Array.isArray(p.expanded) ? p.expanded : []);
    state.hiddenAlerts = new Set((Array.isArray(p.hiddenAlerts) ? p.hiddenAlerts : [])
      .filter((k) => typeof k === 'string' && k.length <= 120).slice(-30));
  } catch (_) { /* storage unavailable — keep defaults */ }
}

function savePrefs() {
  try {
    // Prune expanded ids to cards currently on the board so it can't grow
    // unbounded — but only once a board has actually been loaded. Before the
    // first fetch state.cards is empty, and pruning against it would throw away
    // every id the last session saved. setView() persists at boot, so this is
    // reachable.
    const onBoard = new Set(state.cards.map((c) => c.id));
    const expanded = state.cards.length
      ? Array.from(state.expanded).filter((id) => onBoard.has(id))
      : Array.from(state.expanded);
    localStorage.setItem(PREFS_KEY, JSON.stringify({ fillWidth: state.fillWidth, showDone: state.showDone, notify: state.notify, life: state.life, cmd: state.cmd, boardSort: state.boardSort, boardSortDir: state.boardSortDir, projectSort: state.projectSort, projectSortDir: state.projectSortDir, view: ext.wantedView || state.view, issueKind: state.issueKind, issueStatus: state.issueStatus, issueProject: state.issueProject, issueBounty: state.issueBounty, issueCve: state.issueCve, issueSort: state.issueSort, issueLayout: state.issueLayout, expanded,
      // The open side panel (issue #68). While a remembered panel is still
      // waiting for its extension to load, keep remembering it: setView()
      // saves at boot, before any extension script has run.
      sidePanel: ext.openPanel || ext.wantedPanel,
      hiddenAlerts: Array.from(state.hiddenAlerts).slice(-30),
    }));
  } catch (_) { /* best effort */ }
}

// ---------- helpers ----------

// "claude-opus-4-8" -> "Opus 4.8"; "claude-haiku-4-5-20251001" -> "Haiku 4.5".
// Falls back to the raw id when it doesn't match the expected shape.
function prettyModel(id) {
  if (!id) return '';
  let s = String(id).replace(/\[1m\]$/i, '').replace(/-\d{8}$/, '');
  const m = s.match(/(opus|sonnet|haiku|fable)-?(.*)$/i);
  if (!m) return String(id);
  const family = m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
  const version = m[2].replace(/[-_]/g, '.').replace(/\.+$/, '');
  const oneMillion = /\[1m\]$/i.test(String(id)) ? ' (1M)' : '';
  return (version ? family + ' ' + version : family) + oneMillion;
}

function el(tag, attrs, children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const k in attrs) {
      if (k === 'class') node.className = attrs[k];
      else if (k === 'html') node.innerHTML = attrs[k];
      else if (k === 'text') node.textContent = attrs[k];
      else if (k === 'style') node.setAttribute('style', attrs[k]);
      else if (k.slice(0, 2) === 'on' && typeof attrs[k] === 'function') node.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] != null) node.setAttribute(k, attrs[k]);
    }
  }
  (children || []).forEach((c) => { if (c != null) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
  return node;
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// "https://github.com/owner/repo" -> "owner/repo" for a compact link label.
function repoShortLabel(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    return parts.slice(-2).join('/') || url;
  } catch (_) { return url; }
}

// Presentation for the skip-listed bookkeeping commands a card can be tagged
// with. Anything not listed here still gets a tag, with the generic glyph — the
// skip list is user-configurable (data/skip-prompts.json), so this map is a
// nicety for the shipped built-ins rather than the source of truth for what
// exists. Keep it in step with DEFAULT_COMMANDS in lib/skip-prompts.js: a
// command added there without an entry here still tags, just with the generic
// glyph.
const CMD_TAGS = {
  'git-review': { glyph: '🔍', title: 'Ran the pre-commit review skill in this session' },
  'git-commit-message': { glyph: '✎', title: 'Drafted a commit message in this session' },
  'pr-description': { glyph: '🔀', title: 'Drafted a pull request description in this session' },
};
const CMD_GLYPH_FALLBACK = '⌘';

// Every skip-listed command recorded against a card, deduplicated and sorted.
// Mirrors skipCommandNames() in lib/store.js and unions the same two sources:
// skippedBefore.commands (runs from before the card existed) and skipCommands
// (runs reported live once it did).
function skipCommandNames(card) {
  const names = new Set();
  if (card.skippedBefore && Array.isArray(card.skippedBefore.commands)) {
    card.skippedBefore.commands.forEach((n) => { if (n) names.add(n); });
  }
  if (card.skipCommands) {
    Object.keys(card.skipCommands).forEach((n) => { if (n) names.add(n); });
  }
  return Array.from(names).sort();
}

// How many times a command ran on this card, as far as the record goes. The
// pre-card runs in skippedBefore are only counted in aggregate (the marker
// keeps one total across all skipped commands, not a per-command tally), so a
// name that appears only there reports "1+" rather than inventing a figure.
function skipCommandDetail(card, name) {
  const live = (card.skipCommands && card.skipCommands[name]) || null;
  const before = !!(card.skippedBefore &&
    Array.isArray(card.skippedBefore.commands) &&
    card.skippedBefore.commands.includes(name));
  return {
    count: live ? (Number(live.count) || 1) : 0,
    approx: before,
    // Two different facts, so they are two different fields. A live record
    // knows when the command last ran; skippedBefore only knows when the
    // session's first skipped turn was, which is not the same thing and must
    // not be labelled "last".
    lastAt: live ? live.lastAt : null,
    sessionBeganAt: (card.skippedBefore && card.skippedBefore.firstAt) || null,
  };
}

// A session with no activity for this long gets the 💤 badge (never dimmed).
const STALE_MS = 10 * 60 * 1000;
function isStale(card) {
  if (card.sessionEndedAt || !card.lastActiveAt) return false;
  const t = new Date(card.lastActiveAt).getTime();
  return !isNaN(t) && Date.now() - t > STALE_MS;
}

// Liveness is INFERRED, never known. `sessionEndedAt` is written by the
// SessionEnd hook, which is reliable but not guaranteed: a session killed by a
// crash, a reboot, or a force-quit never fires it. Treating "no end signal" as
// "live" therefore left cards claiming live indefinitely — the board had eight
// of those, quiet from an hour to over a week, sitting next to four real ones.
//
// So the absence of an end signal only means we don't know. A card counts as
// live while it is still bumping lastActiveAt, and past IDLE_MS without an end
// signal it reads "idle", which is the honest answer: possibly open and quiet,
// possibly long gone. Only `ended` is a fact.
//
// Deliberately a LONGER threshold than the 💤 badge's STALE_MS, because the two
// badges answer different questions. 💤 asks "is this waiting on someone?" —
// ten minutes of quiet is the useful answer there. live/idle asks "is this
// session still alive at all?", and ten minutes of thinking is nowhere near
// enough to conclude a session is gone. Four hours is.
//
// So a card can legitimately read "💤 20m" and "live" at once. That is not a
// contradiction: it is awake, and it is waiting for you.
const IDLE_MS = 4 * 60 * 60 * 1000;

function sessionState(card) {
  if (card.sessionEndedAt) return 'ended';
  // Computed here rather than via isStale(): isStale treats an unparseable
  // date as "not stale", which would quietly resolve to "live" — the exact
  // claim we can't support without a usable clock.
  const t = card.lastActiveAt ? new Date(card.lastActiveAt).getTime() : NaN;
  if (!isFinite(t)) return 'idle';
  // A timestamp from the future means the clock is wrong (skew between the
  // hook that wrote it and this browser, or a hand-edited file). Left alone it
  // would pin the card to "live" permanently, so treat it as unusable. The
  // minute of tolerance absorbs ordinary skew without hiding a real problem.
  if (t - Date.now() > 60 * 1000) return 'idle';
  return Date.now() - t > IDLE_MS ? 'idle' : 'live';
}

const SESSION_STATE_TITLE = {
  live: 'Active within the last 4 hours',
  idle: 'No activity for over 4 hours and no end signal — this session may still be open and quiet, or may have exited without firing its SessionEnd hook',
  ended: 'Session ended — its SessionEnd hook fired',
};

// The ended badge says who ended the session, because "its SessionEnd hook
// fired" stopped being the only way once a session could end itself (#33).
// Keys mirror ENDED_BY in lib/store.js — change both. A card with no endedBy
// predates the field, when the hook was the only source.
const ENDED_BY_TITLE = {
  hook: SESSION_STATE_TITLE.ended,
  self: 'Session ended — it marked itself ended',
  user: 'Marked ended from the dashboard',
};
function endedTitle(card) {
  return ENDED_BY_TITLE[card.endedBy] || ENDED_BY_TITLE.hook;
}

// Branch link only for github.com repos — other hosts use different tree paths.
function githubBranchUrl(repoUrl, branch) {
  if (!repoUrl || !branch) return null;
  try {
    if (new URL(repoUrl).hostname !== 'github.com') return null;
    return repoUrl.replace(/\/$/, '') + '/tree/' + encodeURIComponent(branch);
  } catch (_) { return null; }
}

// "C:\Users\me\.claude\projects\foo\abc.jsonl" -> "foo\abc.jsonl"
function shortPath(p) {
  const parts = String(p).split(/[/\\]+/).filter(Boolean);
  return parts.slice(-2).join('\\') || String(p);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (_) {
    // Fallback for contexts where the async clipboard is unavailable.
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (_) { return false; }
  }
}

function colOf(key) { return state.columns.find((c) => c.key === key) || null; }
function colorOf(key) { const c = colOf(key); return c ? c.color : 'var(--muted)'; }
function labelOf(key) { const c = colOf(key); return c ? c.label : key; }

function renderBody(text) {
  if (!text) return el('div', { class: 'body' }, []);
  const lines = String(text).split(/\n/);
  const frag = document.createDocumentFragment();
  let ul = null;
  for (const line of lines) {
    const t = line.trim();
    if (/^[-*]\s+/.test(t)) {
      if (!ul) { ul = document.createElement('ul'); frag.appendChild(ul); }
      const li = document.createElement('li');
      li.textContent = t.replace(/^[-*]\s+/, '');
      ul.appendChild(li);
    } else if (t) {
      ul = null;
      const p = document.createElement('p');
      p.textContent = t;
      frag.appendChild(p);
    }
  }
  const wrap = el('div', { class: 'body' }, []);
  wrap.appendChild(frag);
  return wrap;
}

function relTime(iso) {
  if (!iso) return '';
  const then = new Date(iso).getTime();
  if (isNaN(then)) return '';
  const s = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return m + 'm ago';
  const h = Math.round(m / 60);
  if (h < 24) return h + 'h ago';
  return Math.round(h / 24) + 'd ago';
}

// The two formatters below, made once. toLocaleTimeString() with options makes
// a new one on every call, and the Issues tab prints a time for each history
// line of each item: with 230 items that was a third of the time of a draw.
// A formatter keeps the time zone it was made in, so a page that is open while
// the computer moves to another zone needs new ones. The offsets of January and
// July are how that shows: today's alone is the same in Phoenix and in Denver in
// winter. Not the name of the zone, because reading it makes a formatter each
// time, which is the cost this is here to avoid.
let clockFormats = null;
function clockFormat(which) {
  const year = new Date().getFullYear();
  const zone = new Date(year, 0, 1).getTimezoneOffset() + ',' + new Date(year, 6, 1).getTimezoneOffset();
  if (!clockFormats || clockFormats.zone !== zone) {
    clockFormats = {
      zone: zone,
      time: new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' }),
      day: new Intl.DateTimeFormat([], { month: 'short', day: 'numeric' }),
    };
  }
  return clockFormats[which];
}

// Local wall-clock time, e.g. "8:59 PM".
function clockTime(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return clockFormat('time').format(d);
}
// Clock time, prefixed with the date when it isn't today, e.g. "Jul 10, 8:59 PM".
function dateClock(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? clockTime(iso) : clockFormat('day').format(d) + ', ' + clockTime(iso);
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* ignore */ }
  return { status: res.status, ok: res.ok, json };
}

// ---------- data ----------

async function refresh() {
  // light=1: the cards without the two lists that only an open card shows
  // (loadCardDetails()). An older server ignores it and sends whole cards.
  const q = '?light=1' + (state.project ? '&project=' + encodeURIComponent(state.project) : '');
  const data = (await api('GET', '/api/board' + q)).json;
  if (data && !holdExtensionReload && extensionWentAway(data.extensions)) { location.reload(); return; }
  state.cards = (data && data.cards) || [];
  state.columns = (data && data.columns) || [];
  state.keepAwake = (data && Array.isArray(data.keepAwake)) ? data.keepAwake : [];
  // Whole-store totals for the tab labels. Kept on a failed fetch rather than
  // zeroed, so a hiccup doesn't blink the counts to nothing.
  if (data && data.counts) state.counts = data.counts;
  // The server answers again, so the lists that could not be loaded get their
  // next try in the render() below.
  if (data) detailsFailed.clear();
  notifyColumnChanges();
  render();
  // Tell the extensions the board data is new (issue #68), after the render
  // so a hook that looks at the page sees the cards it is about.
  extNodes('refresh', null);
  refreshUsage(); // fire-and-forget; strip renders when it lands
  refreshMachine(); // the same
  await refreshProjects();
  document.getElementById('refreshNote').textContent = 'updated ' + new Date().toLocaleTimeString();
  if (state.view === 'archive') refreshArchive();
  if (state.view === 'projects') refreshProjectRows();
  if (state.view === 'issues') refreshIssues();
}

async function refreshProjects() {
  const data = (await api('GET', '/api/projects')).json;
  state.projectList = (data && data.projects) || [];
  renderProjectFilter();
}

// ---------- the project filter (a typeahead combobox) ----------
//
// This was a native <select>. One row per project folder any session has ever
// opened outgrows what a <select> can be navigated with: its only keyboard
// search is first-letter cycling, and half these labels start with the same
// word. So it is an ARIA 1.2 combobox — a text input that filters a listbox —
// with the whole keyboard contract implemented here, because that is the price
// of leaving the native control behind.
//
// The count in parentheses is a project's cards on the board, tracking the
// "Show done" toggle and nothing else: with Done hidden, a project's finished
// cards are not on screen and counting them made the dropdown overstate the
// work in flight.
//
// It deliberately does NOT account for the Session or Command filters. Those
// are applied client-side to the cards currently fetched, which — once a
// project is selected — is only that one project's cards, so there is nothing
// to compute the other projects' filtered counts from. The Board tab's own
// count is the post-filter figure; this one answers "how much is on the board
// for this project", which is what you need when choosing what to switch to.

const combo = {
  open: false,
  // What the user has typed. Only consulted while `typing` is true, so an
  // untouched box lists every project rather than filtering against the label
  // sitting in it from the current selection.
  query: '',
  typing: false,
  active: -1,     // index into combo.items, or -1 for "nothing highlighted"
  items: [],      // the options currently listed, post-filter
  // Set by the keyboard only. A mouse moving over an option moves `active` too,
  // and scrolling the list under the pointer on hover would fight the user for
  // the scrollbar.
  scrollToActive: false,
};

function comboInput() { return document.getElementById('projectFilter'); }
function comboList() { return document.getElementById('projectFilterList'); }

// Every option the filter can offer, in list order. "All projects" is an option
// like any other rather than a pinned row: it is reachable by typing "all", and
// pinning it would put a row that cannot match above rows that did.
function comboOptions() {
  const opts = [{ value: '', label: 'All projects', path: '', count: null }];
  state.projectList.forEach((p) => {
    opts.push({
      value: p.project,
      label: p.projectLabel,
      path: p.project,
      keywords: p.keywords || [],
      count: state.showDone ? p.count : (p.activeCount != null ? p.activeCount : p.count),
    });
  });
  return opts;
}

// Fold text for a project substring test: lowercase, and every run of / or \
// becomes one \. This mirrors the separator and case folding of normalizePath()
// in lib/store.js, minus its trailing-slash strip (a query ending in \ is a
// meaningful substring, not a path to canonicalize).
//
// It matters because the list and the board see DIFFERENT spellings of the same
// folder: store.projects() groups cards by normalizePath() and gives each group
// the raw path of its most recent card, while every card keeps its own raw
// path. A folder recorded as both C:\x\y and c:/x/y is one row in the list, and
// without this fold a query like "x\y" would count that row and then show only
// half its cards. Folding the query too means "x/y" finds a folder stored with
// backslashes, which is what anyone typing a path on Windows expects.
function foldProjectText(s) {
  return String(s || '').replace(/[/\\]+/g, '\\').toLowerCase();
}

// The one string both project matchers below search, so they cannot drift
// apart: the label, the full path, and the keywords set in the Projects view's
// edit dialog. Keywords are joined with a newline, which no query can contain
// (the box is a single-line input), so a query cannot match across the end of
// one keyword and the start of the next and find a word nobody typed.
function projectSearchText(label, path, keywords) {
  return foldProjectText(String(label || '') + ' ' + String(path || '') + '\n' +
    (keywords || []).join('\n'));
}

// Substring match over the label, the full path and the keywords, so "wamp"
// finds a project by where it lives when you can't remember what it is called.
// `q` must already be folded.
function comboMatches(opt, q) {
  if (!q) return true;
  return projectSearchText(opt.label, opt.path, opt.keywords).includes(q);
}

// The board-side twin of comboMatches(), for the "All matching …" filter. It
// must stay the same test over the same folded strings: the option promises the
// cards of the projects listed under it, and a looser or stricter test here
// would show a board that disagrees with the list the user just chose from.
// The server copies each project's label override and keywords onto its cards
// (store.withProjectMeta), which is what lets this test read them off the card.
// `text` is the raw stored filter; it is folded here.
function cardMatchesProjectText(card, text) {
  const q = foldProjectText(text);
  if (!q) return true;
  return projectSearchText(card.projectLabel, card.project, card.projectKeywords).includes(q);
}

// The options to list for query `q` (already trimmed and folded), with the
// "All matching …" option on top when it earns a place:
//
// - While typing, only when TWO or more projects match. With one match the
//   option would be a duplicate of that project's own row, and putting it first
//   would change what Enter-after-typing picks for the common case of typing
//   until one project is left.
// - While not typing, whenever the match filter is the one in force, so that
//   opening the list highlights it and Enter straight after ↓ is a no-op — the
//   same promise openCombo() makes for a single project.
//
// `raw` is the query as typed. That is what gets stored and shown back in the
// box, so "ClientA" stays "ClientA"; every comparison folds it first.
function comboItems(q, raw) {
  const items = comboOptions().filter((o) => comboMatches(o, q));
  const projects = items.filter((o) => o.value);
  let matchQuery = '';
  let matchLabel = '';
  if (q && projects.length >= 2) {
    matchQuery = q;
    matchLabel = raw;
  } else if (!q && state.projectMatch) {
    matchQuery = foldProjectText(state.projectMatch);
    matchLabel = state.projectMatch;
  }
  if (!matchQuery) return items;
  const counted = q ? projects : comboOptions().filter((o) => o.value && comboMatches(o, matchQuery));
  items.unshift({
    kind: 'match',
    value: '',
    query: matchQuery,
    raw: matchLabel,
    label: 'All matching “' + matchLabel + '”',
    path: 'Every project whose name, path or keywords contain “' + matchLabel + '”',
    count: counted.reduce((n, o) => n + (o.count || 0), 0),
  });
  return items;
}

// Whether `opt` is the filter currently in force, for the list's "current"
// marker. "All projects" and the match option both carry value '', so the
// value alone cannot tell them apart.
function comboIsCurrent(opt) {
  if (opt.kind === 'match') return foldProjectText(state.projectMatch) === opt.query;
  return !state.projectMatch && opt.value === state.project;
}

function comboLabelFor(value) {
  if (!value) return '';
  const found = state.projectList.find((p) => p.project === value);
  // A selected project that has since dropped off the list (its last card was
  // deleted) still has to show as something, or the box would read "All
  // projects" while the board stayed filtered to it.
  return found ? found.projectLabel : value;
}

// Put the current selection back in the box. Called on close, on blur, and on
// every board refresh — anywhere the typed text must stop standing in for a
// filter that is not actually in force.
function syncComboInput() {
  const input = comboInput();
  if (!input) return;
  combo.typing = false;
  combo.query = '';
  // The match filter shows its own text: the box then reads as the search it
  // is, and clicking back in to refine it starts from what was typed.
  const label = state.projectMatch || comboLabelFor(state.project);
  if (input.value !== label) input.value = label;
}

function renderComboList() {
  const list = comboList();
  const input = comboInput();
  if (!list || !input) return;

  const q = combo.typing ? foldProjectText(combo.query.trim()) : '';
  combo.items = comboItems(q, combo.query.trim());
  if (combo.active >= combo.items.length) combo.active = combo.items.length - 1;

  // Read-and-clear before the guard below, so a skipped rebuild does not leave
  // a scroll request armed to fire on some later, unrelated repaint.
  const wantScroll = combo.scrollToActive;
  combo.scrollToActive = false;

  // The same guard setOptions() puts on the command <select>, and for the same
  // reason — a combobox is not a <select>, so it escapes that helper but not the
  // rule. render() runs on every poll and every SSE event, and refresh() reaches
  // here twice per cycle (once via render, once via refreshProjects). Rebuilding
  // an OPEN list on that cadence would reset the scroll box the user is reading
  // and destroy the element aria-activedescendant points at, which several
  // screen readers announce again each time.
  // The current-filter pair is in the signature because the "current" marker
  // is drawn from it: switching between the match option and "All projects"
  // changes no value or label, and would otherwise leave the old marker up.
  const sig = JSON.stringify([q, combo.active, state.project, state.projectMatch,
    combo.items.map((o) => [o.kind || '', o.value, o.label, o.count])]);
  if (list.dataset.sig === sig) return;
  list.dataset.sig = sig;

  list.innerHTML = '';
  if (!combo.items.length) {
    // role=option on the empty message would make it selectable; a plain <li>
    // with role=presentation keeps the listbox's child list honest.
    list.appendChild(el('li', { class: 'combo-empty', role: 'presentation', text: 'No project matches “' + combo.query.trim() + '”' }, []));
    input.removeAttribute('aria-activedescendant');
    return;
  }

  combo.items.forEach((opt, i) => {
    const on = i === combo.active;
    const node = el('li', {
      class: 'combo-opt' + (opt.kind === 'match' ? ' combo-opt-match' : '') + (on ? ' active' : '') + (comboIsCurrent(opt) ? ' current' : ''),
      id: 'pf-opt-' + i,
      role: 'option',
      'aria-selected': on ? 'true' : 'false',
      title: opt.path || 'Every project',
    }, [
      el('span', { class: 'combo-opt-label', text: opt.label }, []),
      opt.count == null ? null : el('span', { class: 'combo-opt-count', text: String(opt.count) }, []),
    ].filter(Boolean));
    // mousedown, not click: the input's blur handler closes the list, and by
    // the time a click lands the row it was aimed at is gone.
    node.addEventListener('mousedown', (e) => { e.preventDefault(); comboChoose(i); });
    node.addEventListener('mousemove', () => {
      if (combo.active === i) return;
      combo.active = i;
      renderComboList();
    });
    list.appendChild(node);
  });

  // aria-activedescendant is what tells a screen reader which option the arrow
  // keys have landed on, since real focus never leaves the input. It has to be
  // removed rather than emptied when nothing is highlighted: an empty value is
  // a dangling idref, not an absence.
  if (combo.active < 0) {
    input.removeAttribute('aria-activedescendant');
    return;
  }
  input.setAttribute('aria-activedescendant', 'pf-opt-' + combo.active);
  const activeNode = list.children[combo.active];
  if (wantScroll && activeNode) activeNode.scrollIntoView({ block: 'nearest' });
}

function openCombo(fromTyping) {
  const input = comboInput();
  const list = comboList();
  if (!input || !list) return;
  combo.open = true;
  // Opening without typing highlights the project already in force, so Enter
  // straight after ArrowDown is a no-op rather than a surprise.
  if (!fromTyping) {
    combo.typing = false;
    combo.query = '';
    const all = comboItems('', '');
    combo.active = Math.max(0, all.findIndex(comboIsCurrent));
    // Opening on a project far down a 30-row list must bring it into view.
    combo.scrollToActive = true;
  }
  list.classList.remove('hidden');
  input.setAttribute('aria-expanded', 'true');
  renderComboList();
}

function closeCombo(revert) {
  const input = comboInput();
  const list = comboList();
  if (!input || !list) return;
  combo.open = false;
  combo.active = -1;
  combo.scrollToActive = false;
  list.classList.add('hidden');
  list.innerHTML = '';
  // The emptied list must not keep the signature of what it used to hold, or
  // reopening on an unchanged board would match it and render nothing.
  delete list.dataset.sig;
  input.setAttribute('aria-expanded', 'false');
  input.removeAttribute('aria-activedescendant');
  if (revert !== false) syncComboInput();
}

// Apply the option at `i`. A single project is the one filter the server
// applies (it is a query parameter on /api/board), so moving to or from one
// needs a round trip. The match option is client-side — it needs the unscoped
// board, which is exactly what `project: ''` fetches — so switching between it
// and "All projects" is only a re-render.
function comboChoose(i) {
  const opt = combo.items[i];
  if (!opt) return;
  const changed = opt.value !== state.project;
  state.project = opt.value;
  state.projectMatch = opt.kind === 'match' ? opt.raw : '';
  closeCombo(false);
  syncComboInput();
  if (changed) refresh();
  else render();   // still repaint: the reset button's state may not have moved
}

// Called from render(). The list is only rebuilt while it is open, and the
// input text is only rewritten when the user is not mid-type — a background
// refresh must not reach into a box someone is typing in.
function renderProjectFilter() {
  const input = comboInput();
  if (!input) return;
  if (!combo.typing && document.activeElement !== input) syncComboInput();
  if (combo.open) renderComboList();
}

// Replace a <select>'s options only when they actually changed. render() runs
// on every board refresh, and rewriting innerHTML underneath an open or focused
// dropdown closes it and loses the keyboard position.
function setOptions(sel, html) {
  if (sel.dataset.sig === html) return;
  sel.dataset.sig = html;
  sel.innerHTML = html;
}

// ---------- reset filters ----------

// One-shot message for the #lifeNote live region. render() prefers it over the
// "n hidden by filter" text for exactly one paint, which is what makes an
// action whose only visible result is "the board got bigger" audible.
let filterNotice = '';

// The three filters the reset button clears. Show done, Fill width, the board
// sort (key and direction) and the expanded set are display preferences rather
// than filters, and are all left alone: resetting them would undo choices the
// user did not ask about. README.md documents that promise for the sort, so
// adding one of them to the count below would make the manual wrong.
function activeFilterCount() {
  // The match filter is the Project filter in another form, so it counts once
  // under that name rather than as a fourth filter the tooltip cannot name.
  return (state.project || state.projectMatch ? 1 : 0) + (state.life ? 1 : 0) + (state.cmd ? 1 : 0);
}

function syncResetButton() {
  const btn = document.getElementById('resetFilters');
  if (!btn) return;
  const n = activeFilterCount();
  btn.setAttribute('aria-disabled', n ? 'false' : 'true');
  btn.classList.toggle('is-off', !n);
  btn.title = n
    ? 'Clear the ' + n + ' active filter' + (n === 1 ? '' : 's') + ' (Project, Session, Command)'
    : 'No filters are active';
}

function resetFilters() {
  if (!activeFilterCount()) {
    filterNotice = 'No filters are active.';
    render();
    return;
  }
  const hadProject = !!state.project;
  state.project = '';
  state.projectMatch = '';
  state.life = '';
  state.cmd = '';
  const lifeEl = document.getElementById('lifeFilter');
  const cmdEl = document.getElementById('cmdFilter');
  if (lifeEl) lifeEl.value = '';
  if (cmdEl) cmdEl.value = '';
  closeCombo(false);
  syncComboInput();
  savePrefs();
  filterNotice = 'Filters cleared.';
  // Only the project filter is server-side, so only it needs the round trip.
  if (hadProject) refresh(); else render();
}

// ---------- projects view ----------

// Whole-history roll-up: every project any session has ever run in, board and
// archive alike. The board can only answer "what is in flight"; this answers
// "what have I worked on", which is why it has its own endpoint rather than
// being derived from state.cards.
async function refreshProjectRows() {
  const data = (await api('GET', '/api/projects/summary')).json;
  state.projectRows = (data && data.projects) || [];
  renderProjects();
}

// Comparators are all written ASCENDING and the direction is applied once, in
// renderProjects. Writing each one twice is how a "descending" that quietly
// disagrees with its own ascending counterpart on the tiebreak gets in.
const PROJECT_SORTS = {
  recent: (a, b) => String(a.lastActiveAt).localeCompare(String(b.lastActiveAt)),
  name: (a, b) => String(a.projectLabel).localeCompare(String(b.projectLabel)) ||
    String(a.project).localeCompare(String(b.project)),
  sessions: (a, b) => (a.total - b.total) ||
    String(a.lastActiveAt).localeCompare(String(b.lastActiveAt)),
};

// The direction a column sorts in when you first click it — the useful end of
// each one. Names read A→Z; counts and dates lead with the biggest and newest,
// because "which project have I worked in most / last" is the question the
// column exists to answer. Clicking the active column flips it.
const PROJECT_SORT_DEFAULT_DIR = { recent: 'desc', name: 'asc', sessions: 'desc' };

// Free-text match over the label, the full path and the keywords, so a project
// is findable by what it is called, by where it lives on disk, or by a word the
// user attached to it in the edit dialog. Keywords join with a newline for the
// reason given at projectSearchText().
function projectMatches(row, q) {
  if (!q) return true;
  return (String(row.projectLabel || '') + ' ' + String(row.project || '') + '\n' +
    (row.keywords || []).join('\n')).toLowerCase().includes(q);
}

function renderProjects() {
  const body = document.getElementById('projectsBody');
  if (!body) return;
  // The rebuild below runs on every refresh and every SSE event, and would drop
  // keyboard focus to <body> whenever it sat on a row's Edit button — which is
  // exactly where it is put back after a save, one refresh before the next.
  // Remember which project's button had it and focus the replacement.
  const focusedEdit = body.contains(document.activeElement) &&
    document.activeElement.classList.contains('p-edit')
    ? document.activeElement.dataset.editKey : null;
  body.innerHTML = '';

  const q = state.projectQuery.trim().toLowerCase();
  const cmp = PROJECT_SORTS[state.projectSort] || PROJECT_SORTS.recent;
  const sign = state.projectSortDir === 'asc' ? 1 : -1;
  const rows = state.projectRows
    .filter((r) => projectMatches(r, q))
    .sort((a, b) => sign * cmp(a, b));

  const sub = document.getElementById('projectsSub');
  if (sub) {
    const sessions = rows.reduce((n, r) => n + r.total, 0);
    const total = state.projectRows.length;
    const noun = (n) => n + (n === 1 ? ' project' : ' projects');
    let text = '';
    if (q) {
      // Say the denominator: "3 projects" while a search is running reads as
      // though three is all there has ever been.
      text = rows.length + ' of ' + noun(total) + ' match “' + state.projectQuery.trim() + '”' +
        (rows.length ? ', ' + sessions + (sessions === 1 ? ' session' : ' sessions') : '');
    } else if (total) {
      text = noun(total) + ', ' + sessions + (sessions === 1 ? ' session' : ' sessions') +
        ' on the board and in the archive';
    }
    // Only write on a real change: this is a live region, and a background
    // refresh that re-sets the same sentence would re-announce it.
    if (sub.textContent !== text) sub.textContent = text;
  }

  // Reflect the active sort on the header buttons for both sighted and
  // assistive-tech users: aria-sort on the cell, a caret in the label, and a
  // tooltip saying what the next click will do.
  document.querySelectorAll('.projects-table th').forEach((th) => {
    const btn = th.querySelector('.th-sort');
    if (!btn) return;
    const active = btn.dataset.sort === state.projectSort;
    const dir = active ? state.projectSortDir : PROJECT_SORT_DEFAULT_DIR[btn.dataset.sort];
    th.setAttribute('aria-sort', active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none');
    btn.classList.toggle('active', active);
    btn.classList.toggle('asc', active && dir === 'asc');
    btn.classList.toggle('desc', active && dir === 'desc');
    const next = active ? (dir === 'asc' ? 'descending' : 'ascending') : (dir === 'asc' ? 'ascending' : 'descending');
    btn.title = 'Sort by ' + btn.textContent.trim().toLowerCase() + ', ' + next;
  });

  if (!rows.length) {
    body.appendChild(el('tr', {}, [
      el('td', {
        class: 'col-empty',
        colspan: '5',
        text: q ? 'No project matches “' + state.projectQuery.trim() + '”.' : 'No projects recorded yet.',
      }, []),
    ]));
    return;
  }

  rows.forEach((row) => body.appendChild(projectRowNode(row)));
  if (focusedEdit) {
    const again = Array.from(body.querySelectorAll('.p-edit'))
      .find((b) => b.dataset.editKey === focusedEdit);
    if (again) again.focus();
  }

  // The table is rebuilt on every refresh, so an open folder menu belonging to
  // one of these rows has just lost its anchor node — same problem the board
  // has, same fix (projectFolderButton re-points it at the fresh button).
  if (activePathMenu) {
    if (activePathMenu.anchor.isConnected) placePathMenu();
    else closePathMenu();
  }
}

// The 📁 button in a project row: the same folder menu the cards use, keyed by
// project path instead of card id, and pointed at the project's most recent
// card so "Open in Explorer" still reads its path from a stored record.
function projectFolderButton(row) {
  const target = {
    key: 'proj:' + row.project,
    project: row.project,
    cardId: row.lastCard ? row.lastCard.id : null,
  };
  const btn = el('button', {
    class: 'badge project path-btn',
    type: 'button',
    title: row.project + '\n(click for folder actions)',
    'aria-haspopup': 'true',
    'aria-expanded': 'false',
  }, ['📁 ' + (row.projectLabel || '(unknown)'), el('span', { class: 'pm-caret', text: '▾' }, [])]);
  btn.addEventListener('click', (e) => { e.stopPropagation(); showPathMenu(target, btn); });
  if (activePathMenu && activePathMenu.key === target.key) {
    btn.setAttribute('aria-expanded', 'true');
    activePathMenu.anchor = btn;
  }
  return btn;
}

function projectRowNode(row) {
  // Sessions cell: the total, then the split that says where they are now.
  // Zeroes are dropped so a project with five archived sessions reads
  // "5 · 5 archived" rather than "5 · 0 active, 0 done, 5 archived".
  const parts = [];
  if (row.active) parts.push(row.active + ' on board');
  if (row.done) parts.push(row.done + ' done');
  if (row.archived) parts.push(row.archived + ' archived');

  const last = row.lastCard;
  const lastLabel = last ? (last.headline || last.autoTitle || '') : '';
  const lastCell = el('td', { class: 'p-last' }, [
    lastLabel
      ? el('span', { class: 'p-last-text' + (last.headline ? '' : ' auto-title'), text: lastLabel }, [])
      : el('span', { class: 'placeholder', text: '(no headline)' }, []),
    last
      ? el('span', {
          class: 'p-where',
          text: last.archived ? 'archived' : labelOf(last.column),
        }, [])
      : null,
  ].filter(Boolean));

  const links = el('td', { class: 'p-links' }, []);
  if (row.repoUrl) {
    links.appendChild(el('a', {
      class: 'badge repo',
      href: row.repoUrl,
      target: '_blank',
      rel: 'noopener noreferrer',
      title: row.repoUrl,
    }, ['↗ ' + repoShortLabel(row.repoUrl)]));
  }
  if (row.gitBranch) {
    const branchUrl = githubBranchUrl(row.repoUrl, row.gitBranch);
    links.appendChild(branchUrl
      ? el('a', { class: 'badge branch', href: branchUrl, target: '_blank', rel: 'noopener noreferrer', title: 'Open branch on GitHub' }, ['⎇ ' + row.gitBranch])
      : el('span', { class: 'badge branch', title: 'Git branch of the most recent session' }, ['⎇ ' + row.gitBranch]));
  }
  // The user's other links (edit dialog) follow the git ones, which stay first
  // because they are the default every project gets. The server only stores
  // http(s) URLs, and checks again when it loads the file, so these hrefs
  // cannot carry a javascript: link.
  (row.links || []).forEach((l) => {
    links.appendChild(el('a', {
      class: 'badge link',
      href: l.url,
      target: '_blank',
      rel: 'noopener noreferrer',
      title: l.url,
    }, ['↗ ' + (l.label || linkHost(l.url))]));
  });
  if (!row.repoUrl && !row.gitBranch && !(row.links || []).length) {
    links.appendChild(el('span', { class: 'placeholder', text: '—' }, []));
  }

  // No Commands column here. The per-project command tags were five rows of
  // badges answering a question the Board tab's Command filter already answers
  // per session, and they cost the table the width that the project path and
  // the last headline actually need. /api/projects/summary still returns
  // skipCommands (the cards use it, and store-projects.test.js pins it) — this
  // view just does not spend a column on it.

  // Keywords are shown, not just searched: a row that matched on a word found
  // nowhere else on it would otherwise look like a false hit.
  const keywords = (row.keywords || []).length
    ? el('ul', { class: 'p-keywords', 'aria-label': 'Keywords' },
      row.keywords.map((k) => el('li', { class: 'p-keyword', text: k }, [])))
    : null;

  return el('tr', {}, [
    el('td', { class: 'p-name' }, [
      el('div', { class: 'p-name-head' }, [
        projectFolderButton(row),
        projectEditButton(row),
      ]),
      el('div', { class: 'p-path', title: row.project, text: shortPath(row.project) }, []),
      keywords,
      // Clamped to a few lines by CSS so one long note cannot make its row
      // tower over the table. The clamp is visual only: the full text is still
      // in the DOM for a screen reader, and in the tooltip for a mouse.
      row.note ? el('p', { class: 'p-note', title: row.note, text: row.note }, []) : null,
    ].filter(Boolean)),
    el('td', { class: 'p-count' }, [
      el('span', { class: 'p-total', text: String(row.total) }, []),
      parts.length ? el('span', { class: 'p-split', text: parts.join(' · ') }, []) : null,
    ].filter(Boolean)),
    lastCell,
    el('td', {
      class: 'p-when',
      // firstSeenAt earns its place here: the span between the first and last
      // session is what says whether a project is a long-running thread or a
      // single afternoon, and the cell has room for it in a tooltip.
      title: [
        row.lastActiveAt ? 'Last active ' + new Date(row.lastActiveAt).toLocaleString() : '',
        row.firstSeenAt ? 'First session ' + new Date(row.firstSeenAt).toLocaleString() : '',
      ].filter(Boolean).join('\n'),
    }, [
      relTime(row.lastActiveAt),
      row.lastActiveAt ? el('span', { class: 'p-when-abs', text: dateClock(row.lastActiveAt) }, []) : null,
    ].filter(Boolean)),
    links,
  ]);
}

// ---------- project edit dialog ----------

// A stable identity for a project row across table rebuilds. The row's path
// spelling can flip to whichever card was most recent, so the key is folded the
// way the server groups rows (normalizePath), not the raw path.
function projectKey(path) {
  return foldProjectText(path).replace(/\\+$/, '');
}

// The project whose edits the dialog holds, or null while it is closed. Set at
// open time and never re-read from state.projectRows: the table refreshes under
// an open dialog, and the form must keep what the user is typing.
let editingProject = null;

function projectEditButton(row) {
  const label = row.projectLabel || '(unknown)';
  const btn = el('button', {
    type: 'button',
    class: 'small ghost p-edit',
    'data-edit-key': projectKey(row.project),
    // The visible text is the same "Edit" on every row, so the accessible name
    // carries the project — a screen reader's button list would otherwise read
    // "Edit, Edit, Edit".
    'aria-label': 'Edit project ' + label,
    title: 'Edit name, links, keywords and note',
  }, ['✎ Edit']);
  btn.addEventListener('click', () => openProjectEdit(row));
  return btn;
}

function openProjectEdit(row) {
  const dlg = document.getElementById('projectEditDialog');
  if (!dlg || dlg.open) return;
  const o = row.override || {};
  editingProject = row.project;

  document.getElementById('projectEditTitle').textContent = 'Edit ' + (row.projectLabel || 'project');
  document.getElementById('projectEditPath').textContent = row.project;
  document.getElementById('projectEditLabel').value = o.label || '';
  document.getElementById('projectEditRepo').value = o.repoUrl || '';
  document.getElementById('projectEditKeywords').value = (o.keywords || []).join(', ');
  document.getElementById('projectEditNote').value = o.note || '';
  const list = document.getElementById('projectEditLinks');
  list.innerHTML = '';
  (o.links || []).forEach((l) => list.appendChild(linkRowNode(l)));
  renumberLinkRows();

  // The detected value goes in the placeholder AND the hint. The placeholder
  // shows what an empty box means at a glance; the hint is what a screen reader
  // hears (placeholders are not reliably announced, and vanish on typing).
  const detectedLabel = row.detectedLabel || row.projectLabel || '';
  const detectedRepo = row.detectedRepoUrl || '';
  document.getElementById('projectEditLabel').placeholder = detectedLabel;
  document.getElementById('projectEditRepo').placeholder = detectedRepo || 'https://github.com/owner/repo';
  document.getElementById('projectEditLabelHint').textContent =
    'Leave empty to use the folder name: ' + detectedLabel + '.';
  document.getElementById('projectEditRepoHint').textContent = detectedRepo
    ? 'Leave empty to use the link from git: ' + detectedRepo + '.'
    : 'No link was found in git. Leave empty for no link.';
  showEditError(document.getElementById('projectEditError'), '');

  dlg.showModal();
  document.getElementById('projectEditLabel').focus();
}

async function saveProjectEdit(e) {
  e.preventDefault(); // method=dialog would close the dialog before the save is known to have worked
  const dlg = document.getElementById('projectEditDialog');
  const errEl = document.getElementById('projectEditError');
  const saveBtn = document.getElementById('projectEditSave');
  if (!editingProject) { dlg.close(); return; }
  showEditError(errEl, '');
  saveBtn.disabled = true;
  let r;
  try {
    r = await api('PUT', '/api/projects/meta', {
      project: editingProject,
      label: document.getElementById('projectEditLabel').value,
      repoUrl: document.getElementById('projectEditRepo').value,
      keywords: document.getElementById('projectEditKeywords').value,
      links: collectLinkRows(),
      note: document.getElementById('projectEditNote').value,
    });
  } catch (_) {
    r = { ok: false, json: null };
  }
  saveBtn.disabled = false;
  if (!r.ok) {
    const message = (r.json && r.json.error) || 'The project could not be saved.';
    showEditError(errEl, message, projectErrorField(message));
    return;
  }
  // Wait for the fresh rows before closing, so the close handler can hand focus
  // to this project's rebuilt Edit button rather than to a detached node.
  await refreshProjectRows();
  refresh();
  dlg.close();
}

// Say why the save of an edit dialog failed, and put focus on the field that
// the message is about, when there is one. '' takes the message away.
//
// Both must be in view after that (issue #82). The message is, because it is in
// the bar with Save, which stays at the bottom of the dialog. But the bar gets
// taller with it, so the space it covers is measured here, after the text is in
// and before the focus moves: the browser scrolls a field that gets focus clear
// of the dialog's scroll-padding (styles.css has the value for a bar with no
// message).
//
// scrollIntoView() is for a field that has focus already, because Enter in a
// text box saves the form: focus() does nothing then, and the taller bar can
// have covered that field.
function showEditError(errEl, message, field) {
  errEl.textContent = message;
  errEl.closest('dialog').style.scrollPaddingBottom = message ? errEl.parentElement.offsetHeight + 8 + 'px' : '';
  if (!field) return;
  field.focus();
  field.scrollIntoView({ block: 'nearest' });
}

// For a text box that gets focus, the browser scrolls to the text cursor and
// not to the box, so the bar could still cover the lower lines of a note. After
// Tab, bring the whole box into view. Not on every 'focusin': a click gives
// focus too, and a scroll between the press and the release of the mouse button
// would select text.
document.querySelectorAll('dialog.project-edit').forEach((dlg) => {
  dlg.addEventListener('keyup', (e) => {
    if (e.key === 'Tab' && e.target !== dlg) e.target.scrollIntoView({ block: 'nearest' });
  });
});

// The box a server message is about, or null when it is not clear which one.
// lib/project-meta.js words its messages for this: other-link errors name the
// row ("Link 2 needs a URL."), repository-link errors say "repository link".
// Checked in that order, because both kinds mention a link.
function projectErrorField(message) {
  const msg = String(message).toLowerCase();
  const row = msg.match(/\blink (\d+)\b/);
  let target = null;
  if (row) {
    const li = document.querySelectorAll('#projectEditLinks .pe-link')[Number(row[1]) - 1];
    if (li) target = li.querySelector(/label/.test(msg) ? '.pe-link-label' : '.pe-link-url');
  } else if (/repository|remote/.test(msg)) {
    target = document.getElementById('projectEditRepo');
  } else if (/keyword/.test(msg)) {
    target = document.getElementById('projectEditKeywords');
  } else if (/note/.test(msg)) {
    target = document.getElementById('projectEditNote');
  } else if (/name/.test(msg)) {
    target = document.getElementById('projectEditLabel');
  }
  return target;
}

// "https://staging.example.com/x" -> "staging.example.com", the visible text of
// an other link saved with no label.
function linkHost(url) {
  try { return new URL(url).host || url; } catch (_) { return url; }
}

// Mirrors MAX_LINKS in lib/project-meta.js. The server is the one that
// enforces it; this only stops the Add button from offering an 11th row the
// save would refuse.
const MAX_PROJECT_LINKS = 10;

// One row of the repeating "Other links" field. The inputs have no visible
// <label> each (two column-like boxes repeated per row would be a wall of
// "Label / URL" text), so each one's accessible name carries the row number,
// which renumberLinkRows() keeps right after an add or a removal.
function linkRowNode(link) {
  const labelInput = el('input', {
    type: 'text', class: 'pe-link-label', maxlength: '40', autocomplete: 'off', placeholder: 'Label',
  }, []);
  const urlInput = el('input', {
    type: 'text', class: 'pe-link-url', inputmode: 'url', maxlength: '500',
    autocomplete: 'off', spellcheck: 'false', placeholder: 'https://…',
  }, []);
  labelInput.value = (link && link.label) || '';
  urlInput.value = (link && link.url) || '';
  const remove = el('button', { type: 'button', class: 'small ghost pe-link-remove' }, ['Remove']);
  const li = el('li', { class: 'pe-link' }, [labelInput, urlInput, remove]);
  remove.addEventListener('click', () => {
    // Focus goes to the row that slides into this one's place, else the row
    // above, else the Add button — never to <body>, which is where it would
    // land if the focused button were simply removed.
    const next = li.nextElementSibling || li.previousElementSibling;
    li.remove();
    renumberLinkRows();
    if (next) next.querySelector('.pe-link-label').focus();
    else document.getElementById('projectEditAddLink').focus();
  });
  return li;
}

function renumberLinkRows() {
  const rows = document.querySelectorAll('#projectEditLinks .pe-link');
  rows.forEach((li, i) => {
    const n = i + 1;
    li.querySelector('.pe-link-label').setAttribute('aria-label', 'Label for link ' + n);
    li.querySelector('.pe-link-url').setAttribute('aria-label', 'URL for link ' + n);
    li.querySelector('.pe-link-remove').setAttribute('aria-label', 'Remove link ' + n);
  });
  const add = document.getElementById('projectEditAddLink');
  if (add) add.disabled = rows.length >= MAX_PROJECT_LINKS;
}

// Every row as sent, empty ones included: the server drops a row with both
// boxes empty, and its "Link N" messages count the rows exactly as they appear
// here, so filtering on this side would make those numbers point at the wrong
// row.
function collectLinkRows() {
  return Array.from(document.querySelectorAll('#projectEditLinks .pe-link')).map((li) => ({
    label: li.querySelector('.pe-link-label').value,
    url: li.querySelector('.pe-link-url').value,
  }));
}

(function wireProjectEdit() {
  const dlg = document.getElementById('projectEditDialog');
  if (!dlg) return;
  document.getElementById('projectEditForm').addEventListener('submit', saveProjectEdit);
  document.getElementById('projectEditAddLink').addEventListener('click', () => {
    const list = document.getElementById('projectEditLinks');
    if (list.children.length >= MAX_PROJECT_LINKS) return;
    const li = linkRowNode(null);
    list.appendChild(li);
    renumberLinkRows();
    li.querySelector('.pe-link-label').focus();
  });
  document.getElementById('projectEditCancel').addEventListener('click', () => dlg.close());
  document.getElementById('projectEditClose').addEventListener('click', () => dlg.close());
  // No close on backdrop click, deliberately: a text selection started in an
  // input and released outside the form dispatches its click on the <dialog>
  // itself, which would throw away whatever was typed. Escape, × and Cancel
  // close.
  dlg.addEventListener('close', () => {
    const key = editingProject ? projectKey(editingProject) : '';
    editingProject = null;
    // The browser returns focus to the element that opened the dialog, but the
    // table is rebuilt on every refresh, so that button is usually gone by now.
    // Focus its replacement instead; failing that, the table's scroll box.
    const btn = key && Array.from(document.querySelectorAll('.p-edit'))
      .find((b) => b.dataset.editKey === key);
    if (btn) btn.focus();
    else if (document.activeElement === document.body) {
      const box = document.querySelector('#projectsSection .table-scroll');
      if (box) box.focus();
    }
  });
})();

// The archive load in progress, so a caller that needs the list drawn (an
// issue item's "Show card", issue #54) awaits the load setView('archive')
// already started instead of starting a second one. Two loads raced: the one
// that finished last rebuilt the list and removed the card that had just been
// focused (PR #73 review). Each load gets a number, and only the newest one
// draws.
let archiveLoad = Promise.resolve();
let archiveSeq = 0;
function refreshArchive() {
  const seq = ++archiveSeq;
  archiveLoad = (async () => {
    // A failed request leaves the list as it is. Drawing from no data showed
    // "Nothing archived yet" and dropped focus until the next good load (PR
    // #73 review, round 2); only a good answer with no cards is "nothing".
    let r;
    try { r = await api('GET', '/api/archive'); } catch (_) { return; }
    if (!r || !r.ok) return;
    const data = r.json;
    if (seq !== archiveSeq) return;
    const list = document.getElementById('archiveList');
    // A rebuild must not drop focus from a card (a "Show card" jump focuses
    // one): note it first, and put it back on the new node afterwards, as
    // render() does for the board.
    const active = document.activeElement;
    const keep = active && active.classList && active.classList.contains('card') && list.contains(active)
      ? active.dataset.id : null;
    list.innerHTML = '';
    const cards = (data && data.cards) || [];
    if (!cards.length) { list.appendChild(el('div', { class: 'col-empty', text: 'Nothing archived yet.' }, [])); return; }
    cards.forEach((c) => list.appendChild(cardNode(c, true)));
    if (keep) focusCardIn(list, keep);
  })();
  return archiveLoad;
}

// Focus the card with this id in `container`, making it focusable first: a
// card is not in the Tab order, and the highlight that gives a jumped-to card
// its tabindex lasts only a few seconds, while keyboard focus must stay where
// it is for as long as the user leaves it there.
function focusCardIn(container, id) {
  const n = Array.from(container.querySelectorAll('.card')).find((c) => c.dataset.id === id);
  if (!n) return false;
  n.setAttribute('tabindex', '-1');
  n.focus();
  return true;
}

// ---------- issues tab (issue #48) ----------
//
// Bugs, upstream bugs and security reports that sessions add through
// `status.js issue add`. This view only READS what they add, changes the
// status and a few hand-kept fields, and builds links for the user to open.
// It never posts anywhere: a new-issue link opens GitHub's own form, prefilled,
// for the user to check and submit.
//
// Two rules hold for every link built here:
//   * every href is http(s) — server-validated URLs, or GitHub URLs assembled
//     from a server-validated owner/repo with every other part encoded;
//   * a SECURITY item gets no link that would put its text in public (no
//     new-issue page, no compare page). Its actions are the reporting channel,
//     GitHub's private advisory form, and a copy button.
//
// The copy texts leave out where the item was found (foundIn), local paths and
// local mitigations: those name client sites and private repos, and the copy
// is meant to be pasted into an upstream form.

// GitHub refuses URLs past roughly 8 KB; stay under it with room to spare, as
// the pr-description skill's link script does.
const GH_MAX_URL = 7000;
const GH_REPO_SHAPE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

// Shown in the item's detail list, in this order. 'text' keeps line breaks and
// links URLs; 'path' adds a copy button; 'draft' is an { title, body } object.
const ISSUE_FIELDS = [
  ['id', 'Id', 'path'],
  ['repo', 'Repository'],
  ['repoUrl', 'Home page', 'text'],
  ['product', 'Product'],
  ['slug', 'Slug'],
  ['foundIn', 'Found in'],
  ['versions', 'Versions', 'text'],
  ['severityLevel', 'Severity level', 'severities'],
  ['severity', 'Severity'],
  ['cvssEstimate', 'CVSS estimate', 'cvss'],
  ['bounty', 'Bug bounty', 'bounty'],
  ['bountyProgram', 'Bounty program'],
  ['bountyUrl', 'Bounty program link', 'text'],
  ['bountyNotes', 'Bounty notes', 'text'],
  ['class', 'Class'],
  ['auth', 'Access needed'],
  ['cveEligible', 'CVE eligible', 'bool'],
  ['cve', 'CVE'],
  ['trackingId', 'Tracking id'],
  ['reportedAt', 'Reported on'],
  ['deadline', 'Deadline'],
  ['fixedIn', 'Fixed in'],
  ['summary', 'Summary', 'text'],
  ['impact', 'Impact', 'text'],
  ['steps', 'Steps to reproduce', 'text'],
  ['expected', 'Expected', 'text'],
  ['actual', 'Actual', 'text'],
  ['evidence', 'Evidence', 'text'],
  ['verification', 'Verification', 'text'],
  ['search', 'Searched upstream', 'text'],
  ['fix', 'Proposed fix', 'text'],
  ['workaround', 'Local workaround', 'text'],
  ['localMitigation', 'Local mitigation', 'text'],
  ['channel', 'Reporting channel', 'text'],
  // Shown for every kind: a security item also has an "Open reporting channel"
  // button, but a bug or upstream item has no other place that shows it.
  ['channelUrl', 'Reporting channel link', 'text'],
  ['poc', 'Proof of concept files', 'text'],
  ['draftPath', 'Draft file', 'file'],
  ['localRepo', 'Local checkout', 'folder'],
  ['issueDraft', 'Issue draft', 'draft'],
  ['prDraft', 'Pull request draft', 'draft'],
  ['notes', 'Notes', 'text'],
  ['archivedAt', 'Archived on', 'day'],
];

let issuesSig = '';
let issuesPending = false;
let issuesSubText = '';
let editingIssue = null;
// The form's values when the edit dialog opened (readIssueForm). A save sends
// only what differs from these, plus every field an earlier save attempt in
// the same dialog sent (issueEditTouched, reset each time the dialog opens).
let issueEditOpenValues = {};
let issueEditTouched = new Set();
// Raised each time the edit dialog opens, so a save that finishes late closes
// the dialog only if it is still the same edit.
let issueEditSession = 0;
// A status picked in an item's select but not saved yet, by item id. A
// rebuild draws the select from this, so a refresh while focus is on Save
// status does not reset the choice.
const issueStatusDrafts = new Map();
// Status saves in flight, per item id (a count, so a second click on Save
// status does not end the first one's guard). refreshIssues() keeps these
// items' drafts even when a draft equals the server status: the server still
// has the old status, and the save that lands next would replace the choice.
const issueStatusSaving = new Map();
// Each GET of the issues gets a number. issuesAppliedSeq is the newest one
// drawn, so a response that arrives after a newer one is dropped (only a
// newer response, not a newer request: with a slow server every request
// overlaps the next poll, and the list would never update).
// issueStatusSaveEnds holds, per item id, the newest request number at the
// moment a status save for it ended. A response to a request made before
// then may predate the save, so it must not drop that item's draft.
let issuesRequestSeq = 0;
// Which half of the items state.issues holds: the archived ones, or the others.
let issuesArchivedShown = false;
let issuesAppliedSeq = 0;
const issueStatusSaveEnds = new Map();
// The board (issue #75). A column picked in a card's Move control but not
// moved to yet, by item id: the same reason as issueStatusDrafts. Leaving the
// select runs a rebuild that waited for it, and without this the choice was
// back on the current column by the time focus reached the Move button.
const issueMoveDrafts = new Map();
// The card being dragged ({ item, node }), and the time until which a pointer
// press inside the list counts as going on. renderIssues() waits for both.
let issueDrag = null;
let issuePressUntil = 0;
// The item a Move or a Save status just changed, while the rebuild that shows
// it is awaited: focusOnIssueBoard() scrolls to it, and to nothing else.
let issueFollow = '';

function issueStatusLabel(kind, key) {
  const list = (state.issueMeta.statuses && state.issueMeta.statuses[kind]) || [];
  const s = list.find((x) => x.key === key);
  return s ? s.label : key;
}

function issueIsDone(i) {
  return (state.issueMeta.done || []).includes(i.status);
}

const ISSUE_KIND_LABELS = { bug: 'Bug', upstream: 'Upstream', security: 'Security' };

// A label from one of the { key, label } tables the server sends: 'severities'
// or 'bounty'. The key itself when the table has no such entry.
function issueMetaLabel(table, key) {
  const s = (state.issueMeta[table] || []).find((x) => x.key === key);
  return s ? s.label : key;
}

// The item's group for the Project filter: its repo, else its slug.
function issueProjectKey(i) {
  return i.repo || i.slug || '';
}

// Sort ranks. Unknown or unset values rank after every known one, so an item
// nobody has assessed never sorts above one that was.
function issueRank(keys, k) {
  const n = keys.indexOf(k);
  return n < 0 ? keys.length : n;
}
const BOUNTY_ORDER = ['eligible', 'maybe', undefined, 'ineligible'];

function issueCompare(a, b) {
  const sev = (state.issueMeta.severities || []).map((s) => s.key);
  const bySeverity = issueRank(sev, a.severityKey) - issueRank(sev, b.severityKey);
  // The server sends newest change first; Array.prototype.sort is stable, so
  // ties keep that order.
  // Inside one level, the higher CVSS estimate first; none sorts last.
  const score = (i) => (i.cvssEstimate ? i.cvssEstimate.score : -1);
  if (state.issueSort === 'severity') return bySeverity || score(b) - score(a);
  if (state.issueSort === 'bounty') return issueRank(BOUNTY_ORDER, a.bounty) - issueRank(BOUNTY_ORDER, b.bounty) || bySeverity;
  return 0;
}

function issueSay(text) {
  const n = document.getElementById('issueNote');
  if (!n) return;
  // Emptied first so the same sentence twice is announced twice.
  n.textContent = '';
  setTimeout(() => { n.textContent = text; }, 30);
  if (state.issueLayout === 'board') issueToast(n, text);
}

// The board is taller than the list, and a card is dropped wherever its column
// is on the screen, so the note at the top of the tab is often scrolled away
// when a move is refused: the reason was then given to a screen reader only.
// This shows the same words at the bottom of the window for a few seconds, and
// only when the note itself is not on the screen. It is a second copy for the
// eye (aria-hidden in index.html); the note is the one that is announced, and
// it keeps the words after this is gone.
let issueToastTimer = 0;
function issueToast(note, text) {
  const box = document.getElementById('issueToast');
  if (!box) return;
  clearTimeout(issueToastTimer);
  // The note is the last thing in the head, and it is empty right now, so the
  // end of the head says where it will be. The header covers what is behind it
  // where it stays at the top. In a small window it scrolls away with the page
  // (issue #85), and its bottom is then above the window.
  const end = note.parentElement.getBoundingClientRect().bottom;
  const top = Math.max(0, document.querySelector('header.topbar').getBoundingClientRect().bottom);
  const seen = end > top + 20 && end <= window.innerHeight;
  box.textContent = seen ? '' : text;
  box.classList.toggle('hidden', seen);
  if (!seen) issueToastTimer = setTimeout(() => box.classList.add('hidden'), 8000);
}

// The archive is a list of its own, which the server sends only when it is
// asked for (it only grows, and this is read again on every change of the
// board). It shows while the Status filter is on Archived; a jump from a card
// switches the filters off, and its items are never archived ones.
function issueWantsArchive() {
  return state.issueStatus === 'archived' && !state.issueSession;
}

// After a change of what issueWantsArchive() reads: draw what is here, or get
// the other half first. Drawing first would say "no item matches" for a moment.
function showIssueHalf(force) {
  if (issuesArchivedShown === issueWantsArchive()) renderIssues(force); else refreshIssues();
}

// Drop the unsaved choices that now match the server: a status that is the
// item's status, a column that is the item's column. A choice equal to the
// server's stays while a save for that item is in flight, and when this answer
// was requested before the item's last save ended.
//
// A choice for an item that is not in the answer stays too. The answer is one
// half of the items, so the item can be in the other half, and a look at the
// archive must not lose a choice (PR #95 review). When the item was deleted, the
// entry stays behind and nothing draws it.
function settleIssueDrafts(drafts, byId, valueOf, seq) {
  for (const [id, v] of drafts) {
    const it = byId.get(id);
    const stale = seq <= (issueStatusSaveEnds.get(id) || 0);
    if (it && valueOf(it) === v && !issueStatusSaving.has(id) && !stale) drafts.delete(id);
  }
}

async function refreshIssues() {
  const seq = ++issuesRequestSeq;
  const archived = issueWantsArchive();
  let r;
  try { r = await api('GET', '/api/issues' + (archived ? '?archived=1' : '')); } catch (_) { r = { ok: false }; }
  if (!r.ok || !r.json) {
    if (!state.issuesLoaded) setIssuesSub('The issues could not be loaded. The page tries again on the next refresh.');
    return;
  }
  if (seq <= issuesAppliedSeq) return;
  // The filter changed while this was on its way, and the other half was
  // asked for then.
  if (archived !== issueWantsArchive()) return;
  issuesAppliedSeq = seq;
  issuesArchivedShown = archived;
  state.issues = Array.isArray(r.json.issues) ? r.json.issues : [];
  state.issueMeta = {
    statuses: r.json.statuses || {}, done: r.json.done || [],
    columns: Array.isArray(r.json.columns) ? r.json.columns : [],
    // Absent from a server older than the archive, and then the page offers none.
    archivable: Array.isArray(r.json.archivable) ? r.json.archivable : null,
    archivedCount: r.json.archivedCount || 0,
    severities: Array.isArray(r.json.severities) ? r.json.severities : [],
    bounty: Array.isArray(r.json.bounty) ? r.json.bounty : [],
  };
  const byId = new Map(state.issues.map((x) => [x.id, x]));
  settleIssueDrafts(issueStatusDrafts, byId, (it) => it.status, seq);
  settleIssueDrafts(issueMoveDrafts, byId, (it) => (issueColumnOf(it) || {}).key, seq);
  state.issuesLoaded = true;
  renderIssueStatusFilter();
  renderIssueProjectFilter();
  renderIssues();
}

// One option per repo or slug the items carry, with its item count. Rebuilt
// through setOptions(), which leaves the select alone while it is in use.
function renderIssueProjectFilter() {
  const sel = document.getElementById('issueProject');
  if (!sel) return;
  const counts = new Map();
  state.issues.forEach((i) => {
    const k = issueProjectKey(i);
    if (k) counts.set(k, (counts.get(k) || 0) + 1);
  });
  // The archive has its own items, and the chosen project may have none there.
  // It stays chosen, or a look at the archive would reset the filter.
  if (issuesArchivedShown && state.issueProject && !counts.has(state.issueProject)) counts.set(state.issueProject, 0);
  const keys = Array.from(counts.keys()).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  let html = '<option value="">All projects</option>';
  keys.forEach((k) => {
    html += '<option value="' + escapeHtml(k) + '">' + escapeHtml(k + ' (' + counts.get(k) + ')') + '</option>';
  });
  setOptions(sel, html);
  sel.value = state.issueProject;
  // A remembered project that no item carries any more falls back to all.
  if (sel.value !== state.issueProject) { state.issueProject = ''; sel.value = ''; savePrefs(); }
}

// Status keys repeat across kinds (found, verified, closed), so the filter
// lists each key once, with both labels when the kinds word it differently.
function renderIssueStatusFilter() {
  const sel = document.getElementById('issueStatus');
  if (!sel) return;
  const labels = new Map();
  for (const kind of Object.keys(state.issueMeta.statuses || {})) {
    for (const s of state.issueMeta.statuses[kind]) {
      const have = labels.get(s.key) || [];
      if (!have.includes(s.label)) have.push(s.label);
      labels.set(s.key, have);
    }
  }
  // "triage" is not a status key of any kind: it lists the items with a
  // triage flag, whatever their status. It sits here, not in a select of its
  // own, because "what needs me" is the question this filter answers.
  let html = '<option value="open">Open</option><option value="">Any status</option>' +
    '<option value="triage">Needs triage</option>';
  labels.forEach((l, key) => {
    html += '<option value="' + escapeHtml(key) + '">' + escapeHtml(l.join(' / ')) + '</option>';
  });
  // Not a status either: the items the user put away.
  if (state.issueMeta.archivable) html += '<option value="archived">Archived (' + Number(state.issueMeta.archivedCount) + ')</option>';
  setOptions(sel, html);
  sel.value = state.issueStatus;
  // A remembered status that no longer exists falls back to Open rather than
  // leaving an empty list with no visible reason.
  if (sel.value !== state.issueStatus) { state.issueStatus = 'open'; sel.value = 'open'; savePrefs(); }
}

function issueLinkedTo(i, sessionId) {
  return (i.linkedSessions || []).some((r) => r.session === sessionId);
}

function issueMatches(i) {
  // A jump from a card's "Issues: N" button shows exactly that card's items,
  // whatever the other filters say: the button promised N items, and a Status
  // filter left on "Open" would hide the merged ones without a word. The bar
  // above the list says the filter is on and has the way out.
  if (state.issueSession) return issueLinkedTo(i, state.issueSession.id);
  return issueMatchesStatus(i) && issueMatchesRest(i);
}

function issueMatchesStatus(i) {
  const want = state.issueStatus;
  if (!!i.archivedAt !== (want === 'archived')) return false;
  if (!want || want === 'archived') return true;
  if (want === 'open') return !issueIsDone(i);
  if (want === 'triage') return !!i.triage;
  return i.status === want;
}

// Every filter except Status. "Archive finished" goes by these: the Status
// filter is usually on Open, which hides most of what it is there to archive.
function issueMatchesRest(i) {
  if (state.issueKind && i.kind !== state.issueKind) return false;
  if (state.issueProject && issueProjectKey(i) !== state.issueProject) return false;
  if (state.issueBounty === 'none' ? !!i.bounty : state.issueBounty && i.bounty !== state.issueBounty) return false;
  if (state.issueCve === 'eligible' && !i.cveEligible) return false;
  if (state.issueCve === 'hunt' && (!i.cveEligible || i.cve)) return false;
  if (state.issueCve === 'unmarked' && i.cveEligible) return false;
  const q = state.issueQuery.trim().toLowerCase();
  if (q) {
    const hay = [i.id, i.title, i.repo, i.slug, i.product, i.foundIn, i.class, i.cve, i.severity, i.bountyProgram, i.triage].join(' ').toLowerCase();
    if (!q.split(/\s+/).every((w) => hay.includes(w))) return false;
  }
  return true;
}

// May the user archive this item? The same rule as canArchive() in
// lib/issues.js, on the table the server sends; the server checks it again.
function issueCanArchive(i) {
  return !i.archivedAt && !i.triage && (state.issueMeta.archivable || []).includes(i.status);
}

// What "Archive finished" would take now.
function issuesToArchive() {
  if (issuesArchivedShown || state.issueSession) return [];
  return state.issues.filter((i) => issueCanArchive(i) && issueMatchesRest(i));
}

function syncIssueArchiveButton() {
  const btn = document.getElementById('issueArchiveFinished');
  const n = issuesToArchive().length;
  const text = 'Archive finished (' + n + ')';
  if (btn.textContent !== text) btn.textContent = text;
  // Hiding the button that has the focus would drop it to the top of the page.
  if (!n && document.activeElement === btn) document.getElementById('issuesSection').focus();
  btn.classList.toggle('hidden', !n);
}

// "5 Fixed, 3 Closed": the statuses in the question, because Fixed is among
// them and a fixed report can still have its disclosure to do.
function issueStatusCounts(items) {
  const counts = new Map();
  items.forEach((i) => {
    const label = issueStatusLabel(i.kind, i.status);
    counts.set(label, (counts.get(label) || 0) + 1);
  });
  return Array.from(counts, ([label, n]) => n + ' ' + label).join(', ');
}

// Send the change for exactly these items, and say what came of it.
async function setIssuesArchived(items, archived) {
  let r;
  // Which version of each item the user saw. The server leaves an item that
  // changed since then as it is.
  const seen = {};
  items.forEach((i) => { seen[i.id] = i.updatedAt || ''; });
  try {
    r = await api('POST', '/api/issues-archive', { ids: items.map((i) => i.id), seen: seen, archived: archived, by: 'dashboard' });
  } catch (_) { r = null; }
  if (!r) {
    issueSay('The dashboard server did not answer. The archive may not have changed. Refresh the page to see it.');
    return;
  }
  const done = r.ok && r.json && Array.isArray(r.json.changed) ? r.json.changed.length : 0;
  const what = items.length === 1 ? '"' + items[0].title + '"' : plural(done, 'item');
  await refreshIssues();
  // After the rebuild, as in moveIssue(): focus moves then.
  if (!r.ok) issueSay('Nothing changed: ' + ((r.json && r.json.error) || 'the items could not be archived.'));
  else if (!done) issueSay('Nothing changed: ' + (items.length === 1 ? what + ' was' : 'the items were') + ' changed in the meantime.');
  else {
    const left = items.length - done;
    issueSay((archived ? 'Archived ' + what + '. To see archived items, set Status to Archived.' : 'Restored ' + what + '.') +
      (left ? ' ' + plural(left, 'item') + ' changed in the meantime and ' + (left === 1 ? 'was' : 'were') + ' left as ' + (left === 1 ? 'it is.' : 'they are.') : ''));
  }
  refresh();
}

function archiveFinishedIssues() {
  // Read once: the question and the request are about the same items.
  const items = issuesToArchive();
  if (!items.length) return;
  const narrowed = [[state.issueKind, 'Kind'], [state.issueProject, 'Project'], [state.issueBounty, 'Bug bounty'], [state.issueCve, 'CVE'], [state.issueQuery.trim(), 'Search']]
    .filter((x) => x[0]).map((x) => x[1]);
  if (!window.confirm('Archive ' + plural(items.length, 'finished item') + '?\n\n' + issueStatusCounts(items) + '.\n\n' +
    (narrowed.length ? 'Only items that match your filters (' + narrowed.join(', ') + ').\n\n' : '') +
    'You can restore them: set Status to Archived.')) return;
  setIssuesArchived(items, true);
}

// Written only when the words change, so a background refresh does not
// announce the same count again.
function setIssuesSub(text) {
  if (text === issuesSubText) return;
  issuesSubText = text;
  document.getElementById('issuesSub').textContent = text;
}

// Rebuild the list only when what it would draw changed, and never under a
// control in use: a status <select> rebuilt while open closes in the user's
// hand. A skipped rebuild runs when focus leaves that control (the focusout
// listener in wireIssues). Focus is put back by data-focus-key afterwards,
// because every node is new.
//
// The list and the board (issue #75) are two ways to draw the same items into
// the same element, through this one function, so every guard here holds for
// both. Do not give the board a render of its own.
function renderIssues(force) {
  const listEl = document.getElementById('issueList');
  if (!listEl) return;
  const shown = state.issues.filter(issueMatches).sort(issueCompare);
  const total = state.issues.length;
  const noun = issuesArchivedShown ? 'archived item' : 'item';
  setIssuesSub(total ? (shown.length === total ? plural(total, noun) : shown.length + ' of ' + plural(total, noun) + ' shown') : '');
  syncIssueArchiveButton();
  syncIssueSessionBar(shown.length);
  // The minute is in the signature so "updated 5m ago" does not freeze while
  // nothing else changes. A once-a-minute rebuild keeps open items open and
  // focus where it was, and is still skipped under a control in use. The
  // layout and the columns are in it because they can change while the items
  // shown do not (Any status to Open, with nothing done).
  const board = state.issueLayout === 'board';
  const columns = board ? issueShownColumns() : [];
  const sig = Math.floor(Date.now() / 60000) + state.issueLayout + columns.map((c) => c.key).join() + JSON.stringify(shown);
  if (!force && sig === issuesSig) return;
  // Not while a card is dragged (the source node would go, and the columns
  // would shift under the pointer), and not between the press and the release
  // of a click: leaving a select starts the rebuild that waited for it, and
  // when it was the press on Move or Save status that left the select, the
  // button was replaced before the release and the browser sent no click. A
  // forced draw waits too, and is remembered by an empty signature.
  if ((issueDrag && issueDrag.node.isConnected) || Date.now() < issuePressUntil) {
    issuesPending = true;
    if (force) issuesSig = '';
    return;
  }
  const active = document.activeElement;
  const inList = active && listEl.contains(active);
  if (!force && inList && /^(SELECT|INPUT|TEXTAREA)$/.test(active.tagName)) { issuesPending = true; return; }
  issuesSig = sig;
  issuesPending = false;
  const focusKey = inList && active.dataset ? active.dataset.focusKey : null;
  const fromColumn = focusKey ? active.closest('.issue-column') : null;
  // The open item is kept by state.openIssues; the sections inside it (starter
  // prompt, draft text, history) are kept here, by their summary's focus key.
  const openParts = new Set(Array.from(listEl.querySelectorAll('details.issue details[open] > summary[data-focus-key]'))
    .map((s) => s.dataset.focusKey));
  listEl.innerHTML = '';
  dressIssueList(listEl);
  if (!shown.length) {
    listEl.appendChild(el('p', { class: 'col-empty', text: total
      ? 'No item matches these filters.'
      : issuesArchivedShown ? 'No item is archived.'
      : 'Nothing is tracked yet. A session adds an item with status.js issue add.' }, []));
  } else if (board) {
    drawIssueBoard(listEl, shown, columns);
  } else {
    shown.forEach((i) => listEl.appendChild(issueNode(i)));
  }
  if (openParts.size) {
    listEl.querySelectorAll('details.issue details > summary[data-focus-key]').forEach((s) => {
      if (openParts.has(s.dataset.focusKey)) s.parentElement.open = true;
    });
  }
  if (focusKey) {
    const n = Array.from(listEl.querySelectorAll('[data-focus-key]')).find((x) => x.dataset.focusKey === focusKey);
    if (board) focusOnIssueBoard(listEl, n, focusKey, fromColumn && fromColumn.dataset.col);
    else if (n) n.focus();
    else document.getElementById('issuesSection').focus();
  }
  // The columns were rebuilt, and their number may have changed.
  syncBoardScroll();
}

// Text with its line breaks kept and its http(s) URLs made into links. Built
// node by node, never through innerHTML: this is text a session wrote.
function richText(text) {
  const box = el('div', { class: 'issue-text' }, []);
  String(text).split(/(https?:\/\/[^\s<>"'`)\]]+)/).forEach((part, n) => {
    if (n % 2 === 1) {
      let ok = false;
      try { ok = /^https?:$/.test(new URL(part).protocol); } catch (_) { /* text */ }
      if (ok) { box.appendChild(el('a', { href: part, target: '_blank', rel: 'noopener noreferrer' }, [part])); return; }
    }
    box.appendChild(document.createTextNode(part));
  });
  return box;
}

function copyButton(label, text, focusKey, what) {
  return el('button', {
    type: 'button', class: 'small ghost', 'data-focus-key': focusKey,
    onclick: async () => {
      const ok = await copyText(text);
      issueSay(ok ? what + ' copied.' : 'Copy failed. Select the text and copy it by hand.');
    },
  }, [label]);
}

function linkButton(label, href, focusKey, title) {
  return el('a', { class: 'btn-link small', href: href, target: '_blank', rel: 'noopener noreferrer', 'data-focus-key': focusKey, title: title || null }, [label]);
}

// The upstream issue text: the session's draft if it wrote one, otherwise one
// assembled from the fields. Headings follow the shape of Gutenberg's bug form,
// which reads well in most repositories. foundIn, workaround and paths are left
// out on purpose (see the header of this section).
function upstreamIssueText(i) {
  if (i.issueDraft && i.issueDraft.body) return i.issueDraft.body;
  const parts = [];
  const add = (h, v) => { if (v) parts.push('### ' + h + '\n\n' + v); };
  add('Description', i.summary);
  add('Step-by-step reproduction instructions', i.steps);
  add('Expected behavior', i.expected);
  add('Actual behavior', i.actual);
  add('Evidence', i.evidence);
  add('Environment info', i.versions);
  return parts.join('\n\n');
}

function securityReportText(i) {
  if (i.issueDraft && i.issueDraft.body) return i.issueDraft.body;
  const lines = [];
  const add = (h, v) => { if (v) lines.push('**' + h + ':** ' + v); };
  add('Title', i.title);
  add('Product', i.product);
  add('Vulnerability class', i.class);
  add('Severity', i.severity);
  add('Access needed', i.auth);
  add('Versions', i.versions);
  const blocks = [lines.join('\n')];
  const block = (h, v) => { if (v) blocks.push('### ' + h + '\n\n' + v); };
  block('Impact', i.impact);
  block('Summary', i.summary);
  block('Steps to reproduce', i.steps);
  block('Evidence', i.evidence);
  if (i.poc) blocks.push('### Proof of concept\n\nAttached separately.');
  return blocks.join('\n\n');
}

// GitHub's prefilled new-issue page. The body goes in only while the URL stays
// under GH_MAX_URL; `fits` tells the caller to offer the copy button instead.
function newIssueUrl(i) {
  if (!GH_REPO_SHAPE.test(i.repo || '')) return null;
  const d = i.issueDraft || {};
  let url = 'https://github.com/' + i.repo + '/issues/new?title=' + encodeURIComponent(d.title || i.title);
  // An issue FORM (a .yml template) ignores `body`: its fields prefill only by
  // their own ids, and Gutenberg's bug form gives its textareas none. So with a
  // template the link carries the title and the form, and the text is copied.
  if (d.template) return { url: url + '&template=' + encodeURIComponent(d.template), fits: false };
  const withBody = url + '&body=' + encodeURIComponent(upstreamIssueText(i));
  return withBody.length <= GH_MAX_URL ? { url: withBody, fits: true } : { url: url, fits: false };
}

// The compare page for the fix branch. base...branch on the same repository,
// base...owner:branch when the branch is on a fork (prDraft.head).
function compareUrl(i) {
  const p = i.prDraft || {};
  if (!GH_REPO_SHAPE.test(i.repo || '') || !p.branch || !p.base) return null;
  const head = (p.head ? encodeURIComponent(p.head) + ':' : '') + encodeURIComponent(p.branch);
  let url = 'https://github.com/' + i.repo + '/compare/' + encodeURIComponent(p.base) + '...' + head + '?expand=1';
  if (p.title) url += '&title=' + encodeURIComponent(p.title);
  const withBody = p.body ? url + '&body=' + encodeURIComponent(p.body) : url;
  return withBody.length <= GH_MAX_URL ? { url: withBody, fits: true } : { url: url, fits: !p.body };
}

// The pull request links of an item (issue #49). The server sends the list on
// every item that has a link; an older server, still running under this page,
// sends prUrl alone.
function issuePrUrls(i) {
  return Array.isArray(i.prUrls) ? i.prUrls : i.prUrl ? [i.prUrl] : [];
}

// What the button for link `n` of `total` says. With more than one, each needs
// a name of its own, or a screen reader's list of links holds the same words
// several times (WCAG 2.4.4). The number is what a person knows a pull request
// by; the repository goes with it when it is not the item's own, because #12
// there is not #12 here.
function prLinkLabel(i, url, n, total) {
  if (total === 1) return 'Open pull request ↗';
  const m = String(url).match(/^https?:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/i);
  if (!m) return 'Open pull request ' + (n + 1) + ' of ' + total + ' ↗';
  const own = String(i.repo || '').toLowerCase() === m[1].toLowerCase();
  return 'Open pull request ' + (own ? '' : m[1]) + '#' + m[2] + ' ↗';
}

function issueActions(i) {
  const k = (s) => s + ':' + i.id;
  const out = [];
  if (i.kind === 'security') {
    if (i.channelUrl) out.push(linkButton('Open reporting channel ↗', i.channelUrl, k('chan')));
    if (i.advisoryUrl) out.push(linkButton('Open report ↗', i.advisoryUrl, k('adv')));
    if (GH_REPO_SHAPE.test(i.repo || '')) {
      out.push(linkButton('Private advisory form ↗', 'https://github.com/' + i.repo + '/security/advisories/new', k('ghsa'),
        'Works only when the repository has private vulnerability reporting turned on. Nothing is filled in.'));
    }
    out.push(copyButton('Copy report text', securityReportText(i), k('copyrep'), 'Report text'));
  } else {
    if (i.issueUrl) out.push(linkButton('Open issue ↗', i.issueUrl, k('iss')));
    else {
      const n = newIssueUrl(i);
      if (n) out.push(linkButton(n.fits ? 'New issue on GitHub ↗' : 'New issue on GitHub (title only) ↗', n.url, k('newiss'),
        n.fits ? 'Opens GitHub with the title and text filled in. Check it, then submit.'
          : 'Opens GitHub with the title filled in. Copy the issue text, then paste it into the form.'));
    }
    const text = upstreamIssueText(i);
    if (text) out.push(copyButton('Copy issue text', text, k('copyiss'), 'Issue text'));
    const prs = issuePrUrls(i);
    prs.forEach((url, n) => out.push(linkButton(prLinkLabel(i, url, n, prs.length), url, k('pr' + (n || '')))));
    if (!prs.length) {
      const c = compareUrl(i);
      if (c) out.push(linkButton(c.fits ? 'Open pull request page ↗' : 'Open pull request page (no description) ↗', c.url, k('cmp'),
        'Opens GitHub\'s compare page for the fix branch. The branch must be pushed first.'));
    }
    if (i.prDraft && i.prDraft.body) out.push(copyButton('Copy PR description', i.prDraft.body, k('copypr'), 'Pull request description'));
  }
  if (isAbsolutePath(i.draftPath)) {
    // No target=_blank (linkButton sets one): with a vscode: link it leaves an
    // empty browser tab behind. The board's "Open in VS Code" has none either.
    out.push(el('a', { class: 'btn-link small', href: vscodeFileUri(linkablePath(i.draftPath)), 'data-focus-key': k('draft'), title: 'Opens ' + i.draftPath + ' in VS Code' }, ['Open draft in VS Code']));
  }
  if (i.starterPrompt) out.push(copyButton('Copy starter prompt', i.starterPrompt, k('copyprompt'), 'Starter prompt'));
  out.push(el('button', { type: 'button', class: 'small ghost', 'data-focus-key': k('edit'), 'aria-label': 'Edit ' + i.title, onclick: () => openIssueEdit(i) }, ['✎ Edit']));
  if (i.archivedAt || issueCanArchive(i)) {
    const word = i.archivedAt ? 'Restore' : 'Archive';
    out.push(el('button', { type: 'button', class: 'small ghost', 'data-focus-key': k('arch'), 'aria-label': word + ' ' + i.title,
      onclick: () => setIssuesArchived([i], !i.archivedAt) }, [word]));
  }
  out.push(el('button', { type: 'button', class: 'small ghost danger-ghost', 'data-focus-key': k('del'), 'aria-label': 'Delete ' + i.title, onclick: () => deleteIssue(i) }, ['Delete']));
  return el('div', { class: 'issue-actions' }, out);
}

// Send one status, with the counts that protect an unsaved choice while the
// request runs (see issueStatusSaving). The Save status button and a move on
// the board both send through here, so a refresh that lands during either one
// is told the same thing. Answers what api() answers, or null when no answer
// came: the status may or may not have changed.
async function postIssueStatus(id, value) {
  issueStatusSaving.set(id, (issueStatusSaving.get(id) || 0) + 1);
  try {
    return await api('POST', '/api/issues/' + encodeURIComponent(id), { status: value, by: 'dashboard' });
  } catch (_) {
    return null;
  } finally {
    const left = (issueStatusSaving.get(id) || 1) - 1;
    if (left > 0) issueStatusSaving.set(id, left); else issueStatusSaving.delete(id);
    issueStatusSaveEnds.set(id, issuesRequestSeq);
  }
}

function issueStatusForm(i) {
  const id = 'st-' + i.id;
  const sel = el('select', { id: id, 'data-focus-key': 'st:' + i.id }, []);
  const statuses = (state.issueMeta.statuses || {})[i.kind] || [];
  const draft = issueStatusDrafts.get(i.id);
  const picked = draft && statuses.some((s) => s.key === draft) ? draft : i.status;
  statuses.forEach((s) => {
    const o = el('option', { value: s.key }, [s.label]);
    if (s.key === picked) o.selected = true;
    sel.appendChild(o);
  });
  // Always record the choice, even one equal to i.status: while a save is
  // pending, i.status is the old status, and a choice back to it must survive
  // the rebuild that follows the save. refreshIssues() drops drafts that equal
  // the server status.
  sel.addEventListener('change', () => { issueStatusDrafts.set(i.id, sel.value); });
  // A Save button rather than saving on change: on Windows, arrowing through a
  // closed <select> fires change on every step, which would write a status
  // (and a history line) for each option passed on the way.
  const save = el('button', { type: 'button', class: 'small', 'data-focus-key': 'stsave:' + i.id, onclick: async () => {
    // No "already" check against i.status here: after a save, i.status is
    // stale until the refresh lands, so a choice back to it would be skipped
    // while the server holds the other status. The server answers
    // { unchanged: true } and writes no history line for a same-status save.
    const value = sel.value;
    const r = await postIssueStatus(i.id, value);
    if (!r) {
      issueSay('The dashboard server did not answer. The status may not be saved. Refresh the page to see the current status.');
      return;
    }
    if (!r.ok) { issueSay((r.json && r.json.error) || 'The status could not be saved.'); return; }
    // Clear the draft only if it is still the value saved: a choice made
    // while the request was pending stays for the rebuild to show.
    if (issueStatusDrafts.get(i.id) === value) issueStatusDrafts.delete(i.id);
    issueSay(r.json && r.json.unchanged
      ? 'The status is already ' + issueStatusLabel(i.kind, value) + '.'
      : 'Status saved: ' + issueStatusLabel(i.kind, value) + '.' +
        (i.archivedAt && r.json && r.json.issue && !r.json.issue.archivedAt ? ' The item is not archived any more.' : ''));
    // On the board a new status can be a new column: go there with the card.
    issueFollow = i.id;
    await refreshIssues();
    issueFollow = '';
    refresh();
  } }, ['Save status']);
  return el('div', { class: 'issue-status-form' }, [el('label', { for: id }, ['Status']), sel, save]);
}

// The CVSS estimate in the field list: the score, its level, and what it was
// worked out from. The calculator gets the vector in the part of the address
// after "#", which a browser does not send, and nothing in it names the item.
function cvssWords(c, id) {
  const level = c.score >= 9 ? 'critical' : c.score >= 7 ? 'high' : c.score >= 4 ? 'medium' : c.score > 0 ? 'low' : 'none';
  const out = [el('strong', {}, [c.score.toFixed(1)]), ' (' + level + '), '];
  if (!c.vector) return out.concat(['the score in the severity text.']);
  return out.concat([
    c.from === 'vector' ? 'from the vector ' : 'from the vector in the severity text, ', el('code', {}, [c.vector]), '. ',
    el('a', {
      href: 'https://www.first.org/cvss/calculator/' + (c.vector.startsWith('CVSS:3.0/') ? '3-0' : '3-1') + '#' + c.vector,
      target: '_blank', rel: 'noopener noreferrer', 'data-focus-key': 'cvss:' + id,
    }, ['Open in the CVSS calculator ↗']),
  ]);
}

function issueFieldList(i) {
  const dl = el('dl', { class: 'issue-fields' }, []);
  for (const [key, label, type] of ISSUE_FIELDS) {
    const v = i[key];
    if (!v) continue;
    let dd;
    if (type === 'draft') {
      const parts = [];
      if (v.title) parts.push(el('div', {}, [el('strong', {}, ['Title: ']), v.title]));
      if (v.base || v.branch) parts.push(el('div', {}, [el('strong', {}, ['Branch: ']), (v.head ? v.head + ':' : '') + (v.branch || '?') + ' → ' + (v.base || '?')]));
      if (v.template) parts.push(el('div', {}, [el('strong', {}, ['Form: ']), v.template]));
      if (v.body) {
        parts.push(el('details', { class: 'issue-draft' }, [
          el('summary', { 'data-focus-key': 'draft-' + key + ':' + i.id }, ['Show the text']),
          richText(v.body),
        ]));
      }
      dd = el('dd', {}, parts);
    } else if (type === 'path' || type === 'file' || type === 'folder') {
      // A file or folder path is a vscode:// link (see vscodeFileUri for why
      // not file://). The link text is the path itself, so the name a screen
      // reader reads is the place it opens.
      const linked = type !== 'path' && isAbsolutePath(v);
      const shown = linked
        ? el('a', {
          href: type === 'file' ? vscodeFileUri(linkablePath(v)) : vscodeFolderUri(linkablePath(v)),
          'data-focus-key': 'open-' + key + ':' + i.id,
          title: type === 'file' ? 'Opens the file in VS Code' : 'Opens the folder in a new VS Code window',
        }, [el('code', {}, [v])])
        : el('code', {}, [v]);
      dd = el('dd', { class: 'issue-path' }, [shown, ' ', copyButton('Copy', v, 'copy-' + key + ':' + i.id, label)]);
    } else if (type === 'text') {
      dd = el('dd', {}, [richText(v)]);
    } else if (type === 'severities' || type === 'bounty') {
      dd = el('dd', {}, [issueMetaLabel(type, v)]);
    } else if (type === 'bool') {
      // Only `true` is ever stored (lib/issues.js cleanBool), and the loop
      // skips a falsy value, so this branch only ever says yes.
      dd = el('dd', {}, ['Yes']);
    } else if (type === 'cvss') {
      dd = el('dd', {}, cvssWords(v, i.id));
    } else if (type === 'day') {
      dd = el('dd', {}, [new Date(v).toLocaleDateString()]);
    } else {
      dd = el('dd', {}, [v]);
    }
    dl.appendChild(el('dt', {}, [label]));
    dl.appendChild(dd);
  }
  return dl;
}

function issueHistory(i) {
  const list = (i.history || []).slice().reverse();
  if (!list.length) return null;
  return el('details', { class: 'issue-history' }, [
    el('summary', { 'data-focus-key': 'hist:' + i.id }, ['History (' + list.length + ')']),
    el('ol', {}, list.map((h) => el('li', {}, [
      el('span', { class: 'issue-when' }, [dateClock(h.at)]), ' ',
      h.by ? el('span', { class: 'issue-by' }, [h.by + ': ']) : null,
      h.text || '',
    ]))),
  ]);
}

// ----- sessions on an item (issue #54) -----

const LINK_ROLE_LABELS = {
  discovered: 'Found it', verified: 'Verified', fixing: 'Fixing', reviewed: 'Reviewed',
  reported: 'Reported', mentioned: 'Mentioned', updated: 'Changed the item',
};

// The bar above the list while a card's jump filter is on. Static markup in
// index.html, synced in place (never rebuilt), so its button keeps focus
// across the list's rebuilds.
function syncIssueSessionBar(count) {
  const bar = document.getElementById('issueSessionBar');
  if (!bar) return;
  const on = !!state.issueSession;
  bar.classList.toggle('hidden', !on);
  if (on) {
    document.getElementById('issueSessionText').textContent =
      'Showing the ' + plural(count, 'item') + ' linked to "' + state.issueSession.label + '". Other filters are off.';
  }
}

// A card's "Issues: N" button lands here.
function showIssuesForCard(card) {
  state.issueSession = { id: card.id, label: card.headline || card.autoTitle || card.projectLabel || 'this session' };
  setView('issues');
  showIssueHalf(true);
  const bar = document.getElementById('issueSessionBar');
  if (bar) document.getElementById('issueSessionClear').focus();
}

// The command that reopens a session. Claude Code keeps sessions per folder,
// so the command starts in the card's folder. Quotes around the folder for a
// path with spaces; `&&` works in Git Bash, cmd and PowerShell 7.
//
// The folder goes in double quotes, and every shell this is pasted into still
// expands something inside them: bash $(…), backticks and !; PowerShell $var
// and backtick escapes; cmd %VAR%. A folder name can hold any of those (only
// the quote itself is impossible on Windows), and pasting the command would
// run what the name says. So a folder with one of those characters is left
// out, and the person cds there by hand (Copy notes prints the folder). A
// backslash inside the name is harmless once " $ and ` are excluded; one at
// the end is not (below). The session id is safe as it is: the server only
// stores [A-Za-z0-9-].
//
// A folder that ends in a backslash ("C:\") is left out too: in bash, \"
// escapes the closing quote, and the command does not parse (PR #73 review).
const UNSAFE_IN_QUOTES = /["$`!%\r\n]|\\$/;
function resumeCommand(row) {
  const folder = row.card && row.card.project;
  const cd = folder && !UNSAFE_IN_QUOTES.test(folder) ? 'cd "' + folder + '" && ' : '';
  return cd + 'claude --resume ' + row.session;
}

async function copySessionNotes(i, row) {
  let r;
  try { r = await api('GET', '/api/issues/' + encodeURIComponent(i.id) + '/notes'); } catch (_) { r = { ok: false }; }
  const found = r.ok && r.json && Array.isArray(r.json.sessions) && r.json.sessions.find((s) => s.session === row.session);
  if (!found) { issueSay('The notes could not be loaded. Try again, or run status.js issue notes ' + i.id + '.'); return; }
  const ok = await copyText(found.text);
  issueSay(ok ? 'Session notes copied.' : 'Copy failed. Run status.js issue notes ' + i.id + ' instead.');
}

// Jump to the card on the Board, or in the Archive. A card the board does not
// show (a filter hides it, or the project filter left it out) is reported,
// not searched for: changing the user's filters behind their back would be
// worse than saying so.
// Go to the Board or the Archive and put focus on one card. Answers 'shown',
// 'gone' (the list was drawn and the card is not in it: archived or deleted
// since, or hidden by a filter or by Show done), or 'left' (the user moved to
// another tab during the wait, and that tab is left alone). The caller says
// what 'gone' means to its own user: the Issues tab and an extension's panel
// each have their own place to say it.
async function jumpToCard(id, target) {
  setView(target);
  // setView('archive') starts the archive load; wait for that one rather than
  // start another (see refreshArchive). The board is drawn from state.
  if (target === 'archive') {
    // A background refresh can start a newer load while this one is awaited;
    // the older load then ends without drawing (only the newest draws), and a
    // lookup at that moment reported a card that is there as gone (PR #73
    // review, round 2). So wait until the load that ended is the newest one.
    let p;
    do { p = archiveLoad; await p; } while (p !== archiveLoad);
  } else {
    render();
  }
  // The user may have moved to another tab during the wait. Then there is
  // nothing to jump to, and the tab they chose is left alone.
  if (state.view !== target) return 'left';
  const panel = document.getElementById(target === 'archive' ? 'archiveList' : 'boardView');
  const node = Array.from(panel.querySelectorAll('.card')).find((n) => n.dataset.id === id);
  if (!node) return 'gone';
  state.flashCard = { id: id, until: Date.now() + 8000 };
  node.classList.add('card-flash');
  node.scrollIntoView({ block: 'center' });
  focusCardIn(panel, id);
  return 'shown';
}

async function showLinkedCard(row) {
  const target = row.card.archived ? 'archive' : 'board';
  if (await jumpToCard(row.session, target) !== 'gone') return;
  setView('issues');
  issueSay(target === 'archive'
    ? 'That card is no longer in the Archive.'
    : 'That card is on the Board tab, but a filter hides it.');
  // setView('board') hid the panel that held the Show card button, so focus
  // fell to the page. Put it on the Issues panel, where the message is.
  document.getElementById('issuesSection').focus();
}

// The same jump for an extension (its api's showCard). An extension names a
// card by id alone, so this works out where the card is: on the board if the
// page holds it, else the archive. It resolves { shown, where, why } and
// never sends the user to the Issues tab, which is showLinkedCard()'s own
// fallback: when the card cannot be shown, the view the user was on comes
// back, and the extension says why in its own words.
//
//   why: 'hidden'   the card is on the board but not drawn (a filter, or it
//                   is in Done and Show done is off)
//        'missing'  the page has no such card on the board, and the archive
//                   has none either. With a project filter on, the page holds
//                   only that project's cards, so the card may be on the
//                   board in another project.
//
// At 900px and under, an open side panel covers the page and the page behind
// it is inert (syncSidePanels()). A "Show card" button is usually IN that
// panel, so the jump found the card, flashed it and tried to focus it, all
// under the panel: the answer said shown, the user saw nothing move, and
// focus stayed where it was, because an inert element cannot take it (PR #78
// review). So when the card was found and a panel covers it, the panel
// closes, and the card gets its scroll and its focus again now that it can
// have them. The panel closes only then: when the card cannot be shown, the
// extension says why in its own panel, and that panel has to still be there.
async function showCardForExtension(id) {
  const key = String(id);
  const from = state.view;
  const onBoard = state.cards.some((c) => c.id === key);
  const result = await jumpToCard(key, onBoard ? 'board' : 'archive');
  if (result === 'shown') {
    if (ext.openPanel && SIDE_COVERS.matches) {
      // false: focus is not sent back to the panel's button. It goes to the
      // card, two lines down.
      setSidePanel('', false);
      const panel = document.getElementById(onBoard ? 'boardView' : 'archiveList');
      const node = Array.from(panel.querySelectorAll('.card')).find((n) => n.dataset.id === key);
      if (node) node.scrollIntoView({ block: 'center' });
      focusCardIn(panel, key);
    }
    return { shown: true, where: onBoard ? 'board' : 'archive' };
  }
  if (result === 'left') return { shown: false, why: 'left' };
  if (state.view !== from) setView(from);
  return { shown: false, why: onBoard ? 'hidden' : 'missing', projectFilter: !!(state.project || state.projectMatch) };
}

function issueSessions(i) {
  const rows = i.linkedSessions || [];
  if (!rows.length) return null;
  const k = (s, row) => s + ':' + i.id + ':' + row.session;
  return el('details', { class: 'issue-history issue-sessions' }, [
    el('summary', { 'data-focus-key': 'sess:' + i.id }, ['Sessions (' + rows.length + ')']),
    el('ul', {}, rows.map((row) => {
      const c = row.card;
      const roles = row.roles.map((x) => LINK_ROLE_LABELS[x] || x).join(', ');
      const what = c
        ? [el('strong', {}, [c.headline || 'Untitled session']), ' · ', c.projectLabel || c.project,
          c.gitBranch ? ' · ⎇ ' + c.gitBranch : '',
          c.lastActiveAt ? ' · active ' + relTime(c.lastActiveAt) : '',
          c.archived ? ' · archived' : c.ended ? ' · ended' : '']
        : [el('strong', {}, ['Session ' + row.session.slice(0, 8)]), ' · no card on the board or in the archive'];
      const actions = [];
      if (c) {
        actions.push(el('button', { type: 'button', class: 'small ghost', 'data-focus-key': k('showcard', row),
          'aria-label': 'Show card: ' + (c.headline || 'untitled session'), onclick: () => showLinkedCard(row) }, ['Show card']));
        actions.push(copyButton('Copy resume command', resumeCommand(row), k('resume', row), 'Resume command'));
      }
      actions.push(el('button', { type: 'button', class: 'small ghost', 'data-focus-key': k('notes', row),
        onclick: () => copySessionNotes(i, row) }, ['Copy notes']));
      return el('li', {}, [
        el('div', {}, [el('span', { class: 'issue-by' }, [roles + ': ']), ...what]),
        row.notes.length ? el('div', { class: 'pe-hint' }, [row.notes.join('; ')]) : null,
        el('div', { class: 'issue-session-actions' }, actions),
      ]);
    })),
  ]);
}

function issueNode(i) {
  const details = el('details', { class: 'issue issue-' + i.kind + (issueIsDone(i) ? ' is-done' : '') }, []);
  if (state.openIssues.has(i.id)) details.open = true;
  details.addEventListener('toggle', () => {
    if (details.open) state.openIssues.add(i.id); else state.openIssues.delete(i.id);
  });
  // The badge names the level, not the whole severity text (which can run to
  // 200 characters); the text is in the field list. Text with no level word in
  // it still shows, as it is.
  const sev = i.severityKey
    ? badge('sev sev-' + i.severityKey, ['Severity: ' + issueMetaLabel('severities', i.severityKey)])
    : i.severity ? badge('sev', ['Severity: ' + i.severity]) : null;
  const bounty = i.bounty ? badge('bounty bounty-' + i.bounty, ['Bounty: ' + issueMetaLabel('bounty', i.bounty)]) : null;
  const where = i.repo || i.slug || i.product;
  // "CVE eligible" only while no CVE id is recorded: once one is, the find has
  // its CVE and the badge would point at work that is done.
  const cve = i.cve ? badge('', [i.cve.length > 24 ? 'CVE recorded' : i.cve])
    : i.cveEligible ? badge('cve-eligible', ['CVE eligible']) : null;
  details.appendChild(el('summary', { 'data-focus-key': 'sum:' + i.id }, [
    el('span', { class: 'issue-kind' }, [ISSUE_KIND_LABELS[i.kind] || i.kind]),
    el('span', { class: 'issue-title' }, [i.title]),
    el('span', { class: 'issue-meta' }, [
      // First, so a flagged item stands out in a long list. The reason is in
      // the open item; the badge says only that there is one.
      i.triage ? badge('triage', ['⚑ Needs triage']) : null,
      badge('issue-status st-' + i.status, [issueStatusLabel(i.kind, i.status)]),
      sev,
      // "est." is in the badge, not only in its title: the number is a
      // session's or the user's own, not a published score.
      i.cvssEstimate ? badge('cvss', ['CVSS est. ' + i.cvssEstimate.score.toFixed(1)]) : null,
      bounty,
      cve,
      where ? badge('', [where]) : null,
      i.issueUrl ? badge('', ['issue filed']) : null,
      // How many, not "PR open": the core does not know the state of a pull
      // request, and the words stayed on an item whose fix was merged.
      issuePrUrls(i).length ? badge('', [plural(issuePrUrls(i).length, 'PR')]) : null,
      ...extNodes('issueBadge', { issue: i }),
      el('span', { class: 'issue-age' }, ['updated ' + relTime(i.updatedAt)]),
    ]),
  ]));
  const body = el('div', { class: 'issue-body' }, [
    i.triage ? el('p', { class: 'issue-triage' }, [el('strong', {}, ['⚑ Needs triage: ']), i.triage]) : null,
    issueActions(i),
    issueStatusForm(i),
    i.starterPrompt ? el('details', { class: 'issue-draft' }, [
      el('summary', { 'data-focus-key': 'prompt:' + i.id }, ['Starter prompt']),
      el('pre', { class: 'issue-prompt' }, [i.starterPrompt]),
    ]) : null,
    issueFieldList(i),
    issueSessions(i),
    issueHistory(i),
  ]);
  // Sections from extensions (issue #68), after the core's own. The list is
  // rebuilt only when an item changes (the signature check in renderIssues),
  // so a section that shows an extension's own data asks for a redraw with
  // its api's redraw() when that data changes.
  extNodes('issueSection', { issue: i }).forEach((n) => body.appendChild(n));
  details.appendChild(body);
  return details;
}

// ----- the items as a board (issue #75) -----
//
// One column per stage. The columns come from the server (COLUMNS in
// lib/issues.js, sent with the items), so there is no copy here to keep in
// step. A card is issueNode() as the list draws it, inside a wrapper that adds
// the Move control: the actions, the rule that a security item gets no public
// link, and the sections of extensions are therefore the same in both layouts.

// The column that holds the item's status, or null when the server sent no
// column table (an older server under a newer page).
function issueColumnOf(i) {
  return (state.issueMeta.columns || []).find((c) => ((c.statuses && c.statuses[i.kind]) || []).includes(i.status)) || null;
}

// Every column, except that Done goes while the Status filter is on Open: that
// filter leaves out exactly the items Done holds, and an always empty column
// would read as "nothing is done". A jump from a card ("Issues: N") switches
// the filters off and promises N items, so Done shows then, whatever the
// Status filter still says.
function issueShownColumns() {
  const hideDone = state.issueStatus === 'open' && !state.issueSession;
  return (state.issueMeta.columns || []).filter((c) => !(c.done && hideDone));
}

// What moving the item to the column means. `same`: it is there already and
// keeps its status, because a column can hold two ("Fix ready" is in Ready to
// send, and a drop on that column must not turn it into "Issue drafted").
// `refused`: the kind has no status there (a bug is never Fixed). Otherwise
// the first status of the column for the kind.
function issueMovePlan(i, col) {
  const keys = (col.statuses && col.statuses[i.kind]) || [];
  if (!keys.length) return { refused: true };
  if (keys.includes(i.status)) return { status: i.status, same: true };
  return { status: keys[0] };
}

const ISSUE_KIND_WORDS = { bug: 'a bug', upstream: 'an upstream bug', security: 'a security report' };

// Move one item, for a drop and for the Move control. `follow` is true for the
// control: focus is on it, so the page goes to the card's new place. After a
// drop the page stays where the user is, which is usually at the next card to
// drag. Every way this can end says so in the note.
async function moveIssue(id, colKey, follow) {
  // From state, not from the card that was drawn: the draw can be older than
  // the data (a rebuild waits for a control in use), and "already there" has
  // to be about the item as it is.
  const i = state.issues.find((x) => x.id === id);
  const col = (state.issueMeta.columns || []).find((c) => c.key === colKey);
  if (!i || !col) { issueSay('Nothing changed: that item is no longer here.'); return; }
  const name = '"' + i.title + '"';
  const plan = issueMovePlan(i, col);
  if (plan.refused) {
    const here = issueColumnOf(i);
    issueSay('Nothing changed: ' + (ISSUE_KIND_WORDS[i.kind] || 'this item') + ' has no status in the ' + col.label + ' column. ' +
      name + ' stays in ' + (here ? 'the ' + here.label : 'its') + ' column.');
    return;
  }
  // Not while a save for the item is in flight: its status here is then the
  // old one, and a move back would be dropped as "already there". The server
  // writes no history line for a status that does not change.
  if (plan.same && !issueStatusSaving.has(id)) {
    issueSay(name + ' is already in ' + col.label + '. Nothing changed.');
    return;
  }
  // Choices not saved yet, in the open card's Status select and in the Move
  // control. The move is the newer decision about the same thing, so a choice
  // made before it goes: a Status select that still read "Issue filed" on a
  // card just dropped on Verified would be one press from undoing the drop. A
  // choice made while the request runs is newer still, and stays.
  const drafts = [issueStatusDrafts, issueMoveDrafts].map((m) => [m, m.get(id)]);
  const r = await postIssueStatus(id, plan.status);
  if (!r) {
    issueSay('The dashboard server did not answer. The item may not be moved. Refresh the page to see where it is.');
    return;
  }
  if (!r.ok) {
    issueSay('Nothing changed: ' + ((r.json && r.json.error) || 'the item could not be moved.'));
    if (r.status === 404) { await refreshIssues(); refresh(); }
    return;
  }
  drafts.forEach(([m, before]) => { if (m.get(id) === before) m.delete(id); });
  const now = Object.assign({}, i, r.json && r.json.issue);
  // Not in the answer when the move took the item out of the archive.
  const restored = !!i.archivedAt && !(r.json && r.json.issue && r.json.issue.archivedAt);
  if (restored) delete now.archivedAt;
  // Into state before the refresh lands, so a second move in between starts
  // from the new status, and a redraw does not show a restored item as archived.
  state.issues = state.issues.map((x) => {
    if (x.id !== id) return x;
    const moved = Object.assign({}, x, { status: now.status });
    if (restored) delete moved.archivedAt;
    return moved;
  });
  if (follow) issueFollow = id;
  await refreshIssues();
  issueFollow = '';
  // Said after the rebuild: it moves focus, and a screen reader stops what it
  // is saying when focus moves.
  issueSay(r.json && r.json.unchanged ? name + ' is already in ' + col.label + '. Nothing changed.'
    : 'Moved ' + name + ' to ' + col.label + '. Status: ' + issueStatusLabel(now.kind, now.status) + '.' +
      (restored ? ' It is not archived any more.'
        : issueMatches(now) ? ''
        : state.issueStatus === 'open' && issueIsDone(now) ? ' It is not shown while the Status filter is on Open.'
          : ' Your filters hide it now.'));
  refresh();
}

// The way to move a card without a drag (WCAG 2.5.7). Select, then a button,
// like the Move of the session board's selection bar and like Save status, and
// for the reason given there: on Windows the arrow keys fire change on every
// option they pass, and each one would be a status and a history line.
//
// A column the item's kind has no status in is left out, so there is no choice
// here that is refused. Done is offered while it is hidden: moving a card out
// of the open ones is the last step of the usual road.
function issueMoveControl(i) {
  const id = 'mv-' + i.id;
  const here = issueColumnOf(i);
  const cols = (state.issueMeta.columns || []).filter((c) => !issueMovePlan(i, c).refused);
  const draft = issueMoveDrafts.get(i.id);
  const picked = cols.some((c) => c.key === draft) ? draft : here && here.key;
  const sel = el('select', { id: id, 'data-focus-key': 'mv:' + i.id }, cols.map((c) => {
    const o = el('option', { value: c.key }, [c.label]);
    if (c.key === picked) o.selected = true;
    return o;
  }));
  sel.addEventListener('change', () => { issueMoveDrafts.set(i.id, sel.value); });
  // The title is in both names: "Move to" repeated down a column says nothing
  // about which card a control belongs to.
  return el('div', { class: 'issue-move' }, [
    el('label', { for: id }, ['Move to', el('span', { class: 'visually-hidden' }, [' column: ' + i.title])]),
    sel,
    el('button', { type: 'button', class: 'small', 'data-focus-key': 'mvgo:' + i.id, 'aria-label': 'Move ' + i.title,
      onclick: () => moveIssue(i.id, sel.value, true) }, ['Move']),
  ]);
}

// What a dragged card carries. A type of its own, not text/plain as on the
// session board: an open card holds text and links that can be dragged too,
// and only a drag that has this type is a card.
const ISSUE_DRAG_TYPE = 'application/x-dashboard-issue';

function issueCardNode(i) {
  const item = issueNode(i);
  const summary = item.firstElementChild;
  // The sessions are a section of the open item; the closed card says how many.
  const sessions = (i.linkedSessions || []).length;
  const age = summary.querySelector('.issue-age');
  if (sessions && age) age.before(badge('', ['Sessions: ' + sessions]));
  const card = el('div', { class: 'issue-card issue-' + i.kind }, [item, issueMoveControl(i)]);
  // The summary is the handle, not the card. Inside a draggable element the
  // mouse cannot select text (the drag wins), and the open part is full of
  // text to copy; and the Move control must not start a drag either.
  summary.draggable = true;
  summary.addEventListener('dragstart', (e) => {
    // Selected text and links start drags of their own, which bubble up here.
    if (e.target !== summary) return;
    e.dataTransfer.setData(ISSUE_DRAG_TYPE, i.id);
    e.dataTransfer.effectAllowed = 'move';
    // Show the whole card under the pointer, except when it is open: that is
    // often taller than the window.
    if (!item.open) {
      const r = card.getBoundingClientRect();
      e.dataTransfer.setDragImage(card, e.clientX - r.left, e.clientY - r.top);
    }
    issueDrag = { item: i, node: summary };
  });
  summary.addEventListener('dragend', () => {
    issueDrag = null;
    if (issuesPending) renderIssues();
  });
  return card;
}

function issueColumnNode(col, items) {
  // tabindex -1 and a focus key: focus lands on the column when the card that
  // had it leaves the board (focusOnIssueBoard), and stays through a rebuild.
  const node = el('div', {
    class: 'column issue-column', 'data-col': col.key, 'data-focus-key': 'icol:' + col.key,
    role: 'group', 'aria-label': col.label + ', ' + plural(items.length, 'item'), tabindex: '-1',
  }, [
    el('div', { class: 'col-head' }, [
      el('h3', { class: 'col-label', text: col.label }, []),
      el('span', { class: 'count', text: String(items.length) }, []),
    ]),
    el('div', { class: 'col-body' }, items.length ? items.map(issueCardNode)
      : [el('div', { class: 'col-empty', text: '—' }, [])]),
  ]);
  const clear = () => node.classList.remove('dragover', 'dragrefuse');
  node.addEventListener('dragover', (e) => {
    if (!Array.from(e.dataTransfer.types).includes(ISSUE_DRAG_TYPE)) return;
    // A column that will refuse the card takes the drop all the same: without
    // preventDefault() the browser sends no drop event, and the card would
    // jump back with no word about why.
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    node.classList.add(issueDrag && issueMovePlan(issueDrag.item, col).refused ? 'dragrefuse' : 'dragover');
  });
  node.addEventListener('dragleave', (e) => { if (!node.contains(e.relatedTarget)) clear(); });
  node.addEventListener('drop', (e) => {
    clear();
    const id = e.dataTransfer.getData(ISSUE_DRAG_TYPE);
    if (!id) return;
    e.preventDefault();
    moveIssue(id, col.key, false);
  });
  return node;
}

function drawIssueBoard(listEl, shown, columns) {
  if (!columns.length) {
    listEl.appendChild(el('p', { class: 'col-empty', text: 'The dashboard server is older than this page and sends no columns. Restart the server, or select List.' }, []));
    return;
  }
  columns.forEach((col) => {
    // `shown` is sorted, so each column is in the order of the Sort select.
    listEl.appendChild(issueColumnNode(col, shown.filter((i) => issueColumnOf(i) === col)));
  });
}

// The element both layouts draw into, dressed for the one in force. The board
// scrolls sideways inside it, so there it is a tab stop with a name, as
// #boardView is; the list does not scroll and is neither.
function dressIssueList(listEl) {
  const board = state.issueLayout === 'board';
  if (listEl.classList.contains('issue-board') === board) return;
  listEl.className = board ? 'board fill issue-board' : 'issue-list';
  const attrs = { role: 'group', 'aria-label': 'Items by stage', tabindex: '0' };
  Object.keys(attrs).forEach((k) => (board ? listEl.setAttribute(k, attrs[k]) : listEl.removeAttribute(k)));
}

function syncIssueLayoutButtons() {
  document.getElementById('issueLayoutList').setAttribute('aria-pressed', String(state.issueLayout === 'list'));
  document.getElementById('issueLayoutBoard').setAttribute('aria-pressed', String(state.issueLayout === 'board'));
}

// Focus after a rebuild of the board. The same control in the card's new
// column when the card moved, and the page goes there only when the user asked
// for the move (issueFollow): a rebuild runs every minute, and focus() with
// its default scroll would pull the board back to the last card used while the
// user looks at another column.
//
// When the card is gone (moved to Done while Done is hidden, or filtered out),
// focus goes to the column it was in, so the next Tab is the next card there
// and not the top of the tab.
function focusOnIssueBoard(listEl, node, focusKey, fromColumn) {
  if (node) {
    node.focus({ preventScroll: true });
    if (issueFollow && focusKey.endsWith(':' + issueFollow)) node.scrollIntoView({ block: 'center', inline: 'center' });
    return;
  }
  const col = Array.from(listEl.querySelectorAll('.issue-column')).find((c) => c.dataset.col === fromColumn);
  if (col) col.focus({ preventScroll: true });
  else document.getElementById('issuesSection').focus();
}

async function deleteIssue(i) {
  // confirm() is modal and keyboard-safe, and a delete here cannot be undone:
  // the CLI has no delete, so this is the only way an item goes away.
  if (!window.confirm('Delete "' + i.title + '"? This cannot be undone.')) return;
  let r;
  try {
    r = await api('DELETE', '/api/issues/' + encodeURIComponent(i.id));
  } catch (_) {
    // No answer: keep the item shown until a refresh says otherwise.
    issueSay('The dashboard server did not answer. The item may not be deleted. Refresh the page to see the current list.');
    return;
  }
  if (!r.ok) {
    issueSay(r.status === 404 ? 'The item is already deleted.' : ((r.json && r.json.error) || 'The item could not be deleted.'));
    if (r.status === 404) { await refreshIssues(); refresh(); }
    return;
  }
  state.openIssues.delete(i.id);
  issueStatusDrafts.delete(i.id);
  issueMoveDrafts.delete(i.id);
  issueSay('Deleted "' + i.title + '".');
  await refreshIssues();
  document.getElementById('issuesSection').focus();
  refresh();
}

function openIssueEdit(i) {
  const dlg = document.getElementById('issueEditDialog');
  if (!dlg || dlg.open) return;
  editingIssue = i;
  issueEditSession += 1;
  const set = (id, v) => { document.getElementById(id).value = v || ''; };
  document.getElementById('issueEditTitle').textContent = 'Edit ' + ({ bug: 'bug', upstream: 'upstream bug', security: 'security report' }[i.kind] || 'item');
  document.getElementById('issueEditId').textContent = i.id;
  set('issueEditName', i.title);
  set('issueEditRepo', i.repo);
  set('issueEditSlug', i.slug);
  // The empty choice follows the severity text, and says what that gives now.
  const sevSel = document.getElementById('issueEditSeverityLevel');
  const fromText = i.severityLevel ? null : i.severityKey;
  sevSel.innerHTML = '';
  sevSel.appendChild(el('option', { value: '' }, [fromText ? 'From the severity text (' + issueMetaLabel('severities', fromText) + ')' : 'Not set']));
  (state.issueMeta.severities || []).forEach((s) => sevSel.appendChild(el('option', { value: s.key }, [s.label])));
  sevSel.value = i.severityLevel || '';
  document.getElementById('issueEditSeverityHint').textContent = i.severity ? 'Severity text: ' + i.severity : '';
  set('issueEditCvss', i.cvss);
  const est = i.cvssEstimate;
  document.getElementById('issueEditCvssHint').textContent = !est
    ? 'Such as CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N. The dashboard works out the score from it.'
    : est.from === 'vector' ? 'The score of this vector is ' + est.score.toFixed(1) + '.'
      : 'Empty: the estimate of ' + est.score.toFixed(1) + ' comes from the severity text' + (est.vector ? ' (' + est.vector + ')' : '') + '.';
  set('issueEditTriage', i.triage);
  set('issueEditChannel', i.channel);
  set('issueEditChannelUrl', i.channelUrl);
  set('issueEditBounty', i.bounty);
  set('issueEditBountyProgram', i.bountyProgram);
  set('issueEditBountyUrl', i.bountyUrl);
  document.getElementById('issueEditCveEligible').checked = !!i.cveEligible;
  set('issueEditCve', i.cve);
  set('issueEditFixedIn', i.fixedIn);
  set('issueEditIssueUrl', i.issueUrl);
  set('issueEditPrUrls', issuePrUrls(i).join('\n'));
  set('issueEditAdvisoryUrl', i.advisoryUrl);
  set('issueEditNotes', i.notes);
  set('issueEditPrompt', i.starterPrompt);
  set('issueEditNote', '');
  const sel = document.getElementById('issueEditStatus');
  sel.innerHTML = '';
  ((state.issueMeta.statuses || {})[i.kind] || []).forEach((s) => sel.appendChild(el('option', { value: s.key }, [s.label])));
  sel.value = i.status;
  showEditError(document.getElementById('issueEditError'), '');
  // What the form showed at open, read back from the controls (not from `i`),
  // so the save compares like with like: a textarea folds CRLF to LF and a
  // select shows '' for an unset value.
  issueEditOpenValues = readIssueForm();
  issueEditTouched = new Set();
  dlg.showModal();
  document.getElementById('issueEditName').focus();
}

// The edit form's values, keyed by the item field each control edits. The
// history note is not here: it is not a field, and it is sent whenever it is
// filled in.
function readIssueForm() {
  const v = (id) => document.getElementById(id).value;
  return {
    title: v('issueEditName'), status: v('issueEditStatus'), repo: v('issueEditRepo'), slug: v('issueEditSlug'),
    severityLevel: v('issueEditSeverityLevel'), cvss: v('issueEditCvss'), triage: v('issueEditTriage'),
    channel: v('issueEditChannel'), channelUrl: v('issueEditChannelUrl'), bounty: v('issueEditBounty'),
    bountyProgram: v('issueEditBountyProgram'), bountyUrl: v('issueEditBountyUrl'),
    cveEligible: document.getElementById('issueEditCveEligible').checked,
    cve: v('issueEditCve'), fixedIn: v('issueEditFixedIn'),
    issueUrl: v('issueEditIssueUrl'), prUrls: v('issueEditPrUrls'), advisoryUrl: v('issueEditAdvisoryUrl'),
    notes: v('issueEditNotes'), starterPrompt: v('issueEditPrompt'),
  };
}

async function saveIssueEdit(e) {
  e.preventDefault();
  const dlg = document.getElementById('issueEditDialog');
  const errEl = document.getElementById('issueEditError');
  if (!editingIssue) { dlg.close(); return; }
  const session = issueEditSession;
  showEditError(errEl, '');
  // Only the fields changed since the dialog opened. Sending every field put
  // back the values read at open time, so a dialog left open while a session
  // ran `issue set --triage …` (or changed the status) undid that change on
  // an unrelated save (PR #70 review). An unchanged field is now left out,
  // and the server keeps what it has.
  //
  // A field sent by an earlier attempt in this same dialog stays in the patch
  // (issueEditTouched), even when its value is now back to the open-time one.
  // A save can commit and still lose its response; the dialog then stays
  // open, and a change back to the old value would otherwise be left out,
  // so the server would keep the first attempt's value and answer
  // "unchanged" (PR #70 review, round 2).
  const now = readIssueForm();
  for (const [k, val] of Object.entries(now)) if (val !== issueEditOpenValues[k]) issueEditTouched.add(k);
  const patch = {};
  for (const k of issueEditTouched) patch[k] = now[k];
  const note = document.getElementById('issueEditNote').value;
  if (note) patch.note = note;
  patch.by = 'dashboard';
  let r;
  try {
    r = await api('POST', '/api/issues/' + encodeURIComponent(editingIssue.id), patch);
  } catch (_) { r = { ok: false, json: null }; }
  // Another edit owns the dialog now: its fields are not this save's to mark.
  if (session !== issueEditSession) { if (r.ok) { await refreshIssues(); refresh(); } return; }
  if (!r.ok) {
    const msg = (r.json && r.json.error) || 'The item could not be saved.';
    // Put focus on the box the message names, when it names one.
    // channelUrl before channel, and bountyUrl before bountyProgram: each
    // test must not match the longer field's message first.
    const target = /^title/.test(msg) ? 'issueEditName' : /^repo/.test(msg) ? 'issueEditRepo'
      : /^slug/.test(msg) ? 'issueEditSlug' : /bountyUrl/.test(msg) ? 'issueEditBountyUrl'
      : /^bountyProgram/.test(msg) ? 'issueEditBountyProgram'
      : /^triage/.test(msg) ? 'issueEditTriage' : /^cvss/.test(msg) ? 'issueEditCvss'
      : /channelUrl/.test(msg) ? 'issueEditChannelUrl' : /^channel/.test(msg) ? 'issueEditChannel'
      : /^cveEligible/.test(msg) ? 'issueEditCveEligible' : /^cve/.test(msg) ? 'issueEditCve'
      : /^fixedIn/.test(msg) ? 'issueEditFixedIn'
      : /issueUrl/.test(msg) ? 'issueEditIssueUrl' : /prUrl|pull request link/i.test(msg) ? 'issueEditPrUrls'
      : /advisoryUrl/.test(msg) ? 'issueEditAdvisoryUrl' : /^status/.test(msg) ? 'issueEditStatus' : null;
    showEditError(errEl, msg, target && document.getElementById(target));
    return;
  }
  await refreshIssues();
  refresh();
  // The user can cancel while the save runs and open another item's edit; a
  // late finish must not close that one.
  if (session === issueEditSession) dlg.close();
}

(function wireIssues() {
  const kindSel = document.getElementById('issueKind');
  const statusSel = document.getElementById('issueStatus');
  const search = document.getElementById('issueSearch');
  const listEl = document.getElementById('issueList');
  if (!kindSel || !listEl) return;
  // The controls' starting values are synced in setView(), not here: this runs
  // before loadPrefs() has read the remembered filters.
  kindSel.addEventListener('change', () => { state.issueKind = kindSel.value; savePrefs(); renderIssues(); });
  statusSel.addEventListener('change', () => { state.issueStatus = statusSel.value; savePrefs(); showIssueHalf(); });
  document.getElementById('issueArchiveFinished').addEventListener('click', archiveFinishedIssues);
  const projectSel = document.getElementById('issueProject');
  const bountySel = document.getElementById('issueBounty');
  const sortSel = document.getElementById('issueSort');
  projectSel.addEventListener('change', () => { state.issueProject = projectSel.value; savePrefs(); renderIssues(); });
  bountySel.addEventListener('change', () => { state.issueBounty = bountySel.value; savePrefs(); renderIssues(); });
  const cveSel = document.getElementById('issueCve');
  cveSel.addEventListener('change', () => { state.issueCve = cveSel.value; savePrefs(); renderIssues(); });
  document.getElementById('issueSessionClear').addEventListener('click', () => {
    state.issueSession = null;
    showIssueHalf(true);
    issueSay('Showing all items with your filters.');
    document.getElementById('issuesSection').focus();
  });
  sortSel.addEventListener('change', () => { state.issueSort = sortSel.value; savePrefs(); renderIssues(); });
  [['issueLayoutList', 'list'], ['issueLayoutBoard', 'board']].forEach(([id, layout]) => {
    document.getElementById(id).addEventListener('click', () => {
      state.issueLayout = layout;
      savePrefs();
      syncIssueLayoutButtons();
      renderIssues();
    });
  });
  search.addEventListener('input', () => { state.issueQuery = search.value; renderIssues(); });
  search.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !search.value) return;
    e.preventDefault();
    search.value = '';
    state.issueQuery = '';
    renderIssues();
  });
  // A rebuild skipped under a control in use runs once focus has left it. The
  // timeout lets focus land first, so a move to a control INSIDE the list is
  // then restored by its data-focus-key.
  listEl.addEventListener('focusout', () => {
    setTimeout(() => { if (issuesPending) renderIssues(); }, 0);
  });
  // A press inside the list holds rebuilds back until its click has been sent
  // (renderIssues says why). The release is a timeout after pointerup, because
  // the browser sends the click after it in the same task. Two seconds at the
  // most: the release of a press that opened a native <select> can go to the
  // popup and never reach the page.
  listEl.addEventListener('pointerdown', () => { issuePressUntil = Date.now() + 2000; });
  ['pointerup', 'pointercancel'].forEach((type) => window.addEventListener(type, () => {
    if (!issuePressUntil) return;
    setTimeout(() => {
      issuePressUntil = 0;
      if (issuesPending) renderIssues();
    }, 0);
  }));

  const dlg = document.getElementById('issueEditDialog');
  document.getElementById('issueEditForm').addEventListener('submit', saveIssueEdit);
  document.getElementById('issueEditCancel').addEventListener('click', () => dlg.close());
  document.getElementById('issueEditClose').addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => {
    const id = editingIssue ? editingIssue.id : '';
    editingIssue = null;
    // The list was rebuilt while the dialog was open, so the Edit button that
    // opened it is gone; focus its replacement.
    const btn = id && Array.from(document.querySelectorAll('#issueList [data-focus-key]'))
      .find((b) => b.dataset.focusKey === 'edit:' + id);
    if (btn) btn.focus();
    else if (document.activeElement === document.body) document.getElementById('issuesSection').focus();
  });
})();

// ---------- card ----------

function badge(cls, children) { return el('span', { class: 'badge ' + cls }, children); }

// ---------- working-directory menu (the 📁 badge) ----------

// A local path as a vscode:// URI, e.g. "vscode://file/C:/Sites/my-project".
// Custom schemes are one of the few ways a page can reach the desktop: browsers
// block file:// navigation from an http:// origin, but hand a registered scheme
// straight to the OS. encodeURI keeps the drive colon and slashes and escapes
// spaces; '#' and '?' would still read as URI syntax, so they go by hand.
//
// windowId=_blank forces a NEW window: without it VS Code's protocol handler
// reuses the last active window, so opening one session's folder would replace
// whatever you were looking at. VS Code strips the parameter before opening.
function vscodeFolderUri(p) {
  return vscodeFileUri(p) + '?windowId=_blank';
}

// The same URI without windowId: a FILE (an issue draft) opens as a tab in the
// VS Code window last used, which is where a person reading it wants it.
function vscodeFileUri(p) {
  const posix = String(p).replace(/\\/g, '/');
  const encoded = encodeURI(posix).replace(/#/g, '%23').replace(/\?/g, '%3F');
  return 'vscode://file/' + encoded;
}

// Only an absolute path gets a link: "C:\…", "C:/…" or "/…". A relative path
// has no base the editor would agree on, so it stays text to copy.
function isAbsolutePath(p) {
  return /^(?:[A-Za-z]:[\\/]|\/)/.test(String(p || ''));
}

// The path to put in the link. Sessions sometimes add a pointer after a file
// name ("…\drafts.md (section C)"); the link drops that trailing note, the
// text on screen keeps it. Only a note right after a file extension is
// dropped: "project (copy)" and "report (final)" are real names and stay
// whole. Known cost: a folder named like "proj.v2 (copy)" loses " (copy)".
function linkablePath(p) {
  const s = String(p || '').trim();
  const m = s.match(/^(.*\.[A-Za-z0-9]{1,8})\s+\([^()]*\)$/);
  return m ? m[1] : s;
}

// Only one menu at a time, on document.body so the 3s board re-render (which
// rebuilds every card node) can't yank it out from under the pointer.
let activePathMenu = null;

function closePathMenu() {
  if (!activePathMenu) return;
  const m = activePathMenu;
  activePathMenu = null;
  document.removeEventListener('mousedown', m.onDocDown, true);
  document.removeEventListener('keydown', m.onKey, true);
  window.removeEventListener('resize', placePathMenu);
  window.removeEventListener('scroll', placePathMenu, true);
  if (m.node.parentNode) m.node.parentNode.removeChild(m.node);
  if (m.anchor) m.anchor.setAttribute('aria-expanded', 'false');
}

// Park the menu under its badge (above it when that would run off the bottom),
// clamped to the viewport. Called on open and again on any scroll or resize, so
// the menu tracks the badge instead of being dismissed by every scroll — the
// board scrolls horizontally, and columns scroll vertically.
function placePathMenu() {
  if (!activePathMenu) return;
  const node = activePathMenu.node;
  const r = activePathMenu.anchor.getBoundingClientRect();
  // clientWidth/Height, not innerWidth/Height: the latter counts the scrollbars,
  // and clamping to them lets the menu tuck under one.
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  // Anchor scrolled out of the viewport: the menu has nothing left to point at.
  if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) {
    closePathMenu();
    return;
  }
  const box = node.getBoundingClientRect();
  const gap = 6;
  const below = r.bottom + gap;
  const top = below + box.height > vh - 8 ? Math.max(8, r.top - gap - box.height) : below;
  node.style.left = Math.max(8, Math.min(r.left, vw - box.width - 8)) + 'px';
  node.style.top = top + 'px';
}

// The menu is opened from two places now — a card's 📁 badge and a row of the
// Projects table — so it takes a plain target rather than a card:
//   { key, project, cardId }
// `key` identifies the menu for reclick-to-close and for re-anchoring after a
// re-render; `cardId` is the card whose stored path the open-folder endpoint
// will use. That endpoint deliberately never takes a path from the request
// body, so a target with no card behind it can copy and open in VS Code but
// cannot reveal the folder in the file manager.
function showPathMenu(target, anchor) {
  // Second click on the same badge closes rather than reopens.
  const reclick = activePathMenu && activePathMenu.key === target.key;
  closePathMenu();
  if (reclick) return;
  const dir = target.project;

  const status = el('div', { class: 'pm-status' }, []);
  const flash = (msg, bad) => {
    status.textContent = msg;
    status.className = 'pm-status' + (bad ? ' bad' : '');
  };

  const openBtn = target.cardId
    ? el('button', { class: 'pm-item', type: 'button', role: 'menuitem', tabindex: '-1' }, ['📂 Open in Explorer'])
    : null;
  if (openBtn) {
    openBtn.addEventListener('click', async () => {
      flash('Opening…');
      const r = await api('POST', '/api/cards/' + encodeURIComponent(target.cardId) + '/open-folder');
      if (r.ok && r.json && r.json.ok) { closePathMenu(); return; }
      flash((r.json && r.json.error) || 'Could not open the folder', true);
    });
  }

  const codeLink = el('a', {
    class: 'pm-item',
    href: vscodeFolderUri(dir),
    role: 'menuitem',
    tabindex: '-1',
    title: 'Opens the folder in a new VS Code window (the browser may ask to allow the vscode: link)',
  }, ['🧩 Open in VS Code']);
  codeLink.addEventListener('click', () => closePathMenu());

  const copyBtn = el('button', { class: 'pm-item', type: 'button', role: 'menuitem', tabindex: '-1' }, ['📋 Copy path']);
  copyBtn.addEventListener('click', async () => {
    const ok = await copyText(dir);
    if (ok) { closePathMenu(); return; }
    flash('Copy failed', true);
  });

  const menu = el('div', { class: 'path-menu', role: 'menu', 'aria-label': 'Folder actions for ' + dir }, [
    el('div', { class: 'pm-path', text: dir }, []),
    openBtn,
    codeLink,
    copyBtn,
    status,
  ].filter(Boolean));
  // Off-screen first so the height is measurable before placing it.
  menu.style.left = '-9999px';
  menu.style.top = '0px';
  document.body.appendChild(menu);

  // Capture-phase so the card's own drag/click handlers never see these.
  const onDocDown = (e) => {
    if (menu.contains(e.target)) return;
    // contains(), not ===: the badge holds a caret span, and a press on that
    // glyph must still count as pressing the badge or the click that follows
    // would reopen the menu this mousedown just closed.
    if (activePathMenu && activePathMenu.anchor.contains(e.target)) return;
    closePathMenu();
  };
  // role="menu" promises arrow-key navigation, so provide it: the items are
  // tabindex="-1" and focus roves between them. Tab leaves the menu entirely,
  // which for a popup this small is the least surprising thing.
  const items = [openBtn, codeLink, copyBtn].filter(Boolean);
  const onKey = (e) => {
    if (e.key === 'Escape') {
      // Read the anchor through activePathMenu: a board re-render swaps in a
      // fresh badge node while the menu is open, and projectBadge() re-points
      // it there.
      const live = activePathMenu && activePathMenu.anchor;
      closePathMenu();
      if (live && live.isConnected) live.focus();
      return;
    }
    if (e.key === 'Tab') { closePathMenu(); return; }
    const nav = { ArrowDown: 1, ArrowUp: -1, Home: 'first', End: 'last' }[e.key];
    if (!nav) return;
    e.preventDefault();
    const at = items.indexOf(document.activeElement);
    const next = nav === 'first' ? 0
      : nav === 'last' ? items.length - 1
      : (at + nav + items.length) % items.length;
    items[next].focus();
  };
  document.addEventListener('mousedown', onDocDown, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', placePathMenu);
  window.addEventListener('scroll', placePathMenu, true);

  activePathMenu = { key: target.key, node: menu, anchor, onDocDown, onKey };
  anchor.setAttribute('aria-expanded', 'true');
  placePathMenu();
  // preventScroll matters: a badge near a column edge would otherwise be
  // scrolled into view by the focus, moving the menu off its anchor.
  items[0].focus({ preventScroll: true });
}

// The 📁 badge: the friendly label collapsed, the full working directory in the
// tooltip, and a click-through to the folder actions.
function projectBadge(card) {
  const label = '📁 ' + (card.projectLabel || '(unknown)');
  if (!card.project) {
    return badge('project', [label]);
  }
  const btn = el('button', {
    class: 'badge project path-btn',
    type: 'button',
    draggable: 'false',
    title: card.project + '\n(click for folder actions)',
    'aria-haspopup': 'true',
    'aria-expanded': 'false',
  }, [label, el('span', { class: 'pm-caret', text: '▾' }, [])]);
  // Don't let a press on the badge start a card drag.
  btn.addEventListener('mousedown', (e) => e.stopPropagation());
  const target = { key: 'card:' + card.id, project: card.project, cardId: card.id };
  btn.addEventListener('click', (e) => { e.stopPropagation(); showPathMenu(target, btn); });
  // The board re-renders every few seconds, replacing this node. If this card's
  // menu is open, adopt the fresh badge as its anchor so the open highlight and
  // the Escape focus target follow the live element rather than a detached one.
  if (activePathMenu && activePathMenu.key === target.key) {
    btn.setAttribute('aria-expanded', 'true');
    activePathMenu.anchor = btn;
  }
  return btn;
}

// Format one history entry, tolerating the old {from,to,auto} shape as well as
// the current {kind,text,auto} shape.
function historyText(h) {
  if (h.text) return h.text;
  if ('to' in h) return (h.from ? labelOf(h.from) : 'Created') + ' → ' + labelOf(h.to);
  return '(change)';
}

// ----- the two lists of an open card -----
//
// The board answer leaves out each card's history and its files edited outside
// the project (refresh() asks for `light=1`; lightCard() in server.js says
// why). A card carries their sizes and a key that names their version, and the
// lists themselves are loaded here, for the cards that are open.
//
// render() calls loadCardDetails() when it is done, so every way to open a card
// (its caret, Expand all, a card that was open when the page loaded) loads its
// lists, with no call of its own to forget. The answer is put into the cards
// that are on the page, and does NOT render() again: a rebuild would take focus
// off the control that opened the card, and a list that could not be loaded
// would ask, render and ask again without an end.

const LISTS_WAIT = 'Loading…';
const LISTS_FAILED = 'Could not load this list. The page tries again at the next refresh.';
const LISTS_OLD = 'Could not load the newest entries. The page tries again at the next refresh.';
const cardDetails = new Map();    // card id -> { key, history, externalEdits }
const detailsAsked = new Map();   // card id -> the listsKey its request in flight is for
const detailsFailed = new Set();  // card ids whose last request failed; refresh() empties it

// What an open card shows: the two sizes, each list, or null for a list that
// is still on its way, and what to say about them, if anything. A list that is
// out of date is shown until the new one lands, rather than blinking to
// "Loading…" on every line a session adds. When the new one does not land, the
// old rows stay and the card says that they are not the newest.
//
// A card with no historyCount is a whole card: from the archive, or from a
// server that is older than this page and does not know light=1.
function cardLists(card) {
  if (typeof card.historyCount !== 'number') {
    const history = Array.isArray(card.history) ? card.history : [];
    const edits = Array.isArray(card.externalEdits) ? card.externalEdits : [];
    return { historyCount: history.length, editCount: edits.length, history: history, edits: edits, say: '' };
  }
  const got = cardDetails.get(card.id);
  const failed = detailsFailed.has(card.id);
  return {
    historyCount: card.historyCount,
    editCount: card.externalEditCount,
    history: got ? got.history : null,
    edits: got ? got.externalEdits : null,
    say: got ? (failed ? LISTS_OLD : '') : (failed ? LISTS_FAILED : LISTS_WAIT),
  };
}

// The cards whose lists have to be loaded now: open, drawn, not empty, and
// neither here nor already asked for. 'shown' is the set of ids on the board.
// A card whose request failed waits for the next refresh, as the card says:
// render() also runs on every filter change and every click on a caret, and
// with the server away each of those would send one more request.
function detailsToLoad(shown) {
  return state.cards.filter((c) => {
    if (typeof c.historyCount !== 'number' || !state.expanded.has(c.id) || !shown.has(c.id)) return false;
    if (!c.historyCount && !c.externalEditCount) return false;
    if (detailsFailed.has(c.id)) return false;
    const got = cardDetails.get(c.id);
    return !(got && got.key === c.listsKey) && detailsAsked.get(c.id) !== c.listsKey;
  });
}

async function loadCardDetails(shown) {
  // A card that left the board takes its lists with it.
  const onBoard = new Set(state.cards.map((c) => c.id));
  for (const id of cardDetails.keys()) if (!onBoard.has(id)) cardDetails.delete(id);

  const keys = new Map(detailsToLoad(shown).map((c) => [c.id, c.listsKey]));
  if (!keys.size) return;
  keys.forEach((key, id) => detailsAsked.set(id, key));
  const rows = new Map();
  try {
    const r = await api('POST', '/api/card-details', { ids: Array.from(keys.keys()) });
    if (r.ok && r.json && Array.isArray(r.json.cards)) r.json.cards.forEach((row) => rows.set(row.id, row));
  } catch (_) { /* the server is away; the cards say so below */ }
  for (const [id, key] of keys) {
    // A list that changed while this request ran was asked for again, and that
    // answer may have come first. Only the newest request for a card counts.
    if (detailsAsked.get(id) !== key) { keys.delete(id); continue; }
    detailsAsked.delete(id);
    const row = rows.get(id);
    if (!row) { detailsFailed.add(id); continue; }
    // Kept under the key the lists came with, not the one that was asked for:
    // they can be newer than the board the page holds, and a server that was
    // stopped before it saved comes back with the older ones.
    cardDetails.set(id, { key: row.listsKey, history: row.history, externalEdits: row.externalEdits });
  }
  const cards = new Map(state.cards.map((c) => [c.id, c]));
  document.querySelectorAll('#boardView .card').forEach((node) => {
    const id = node.dataset.id;
    if (keys.has(id) && cards.has(id)) fillCardLists(node, cardLists(cards.get(id)));
  });
}

// Put the lists in a card that is on the page. Only the rows are replaced: the
// <details> and its summary stay, with their open state and focus.
function fillCardLists(node, lists) {
  const history = node.querySelector('.history-list');
  const edits = node.querySelector('.external ul');
  if (history) history.replaceChildren(...historyRows(lists));
  if (edits) edits.replaceChildren(...editRows(lists));
}

// The rows of each list, under what there is to say about it.
function editRows(lists) {
  return (lists.say ? [lists.say] : []).concat(lists.edits || []).map((f) => el('li', { text: f }, []));
}

function historyRows(lists) {
  const say = lists.say ? [el('li', { class: 'history-item' }, [el('span', { class: 'h-text', text: lists.say }, [])])] : [];
  return say.concat((lists.history || []).slice().reverse().map((h) => el('li', { class: 'history-item' }, [
    el('span', { class: 'h-time', text: dateClock(h.at) }, []),
    el('span', { class: 'h-text', text: historyText(h) }, []),
    h.auto ? el('span', { class: 'h-auto', text: 'auto' }, []) : null,
  ])));
}

function historyNode(lists, cardId) {
  const details = el('details', { class: 'history' }, [
    el('summary', {}, ['History (' + lists.historyCount + ')']),
    el('ul', { class: 'history-list' }, historyRows(lists)),
  ]);
  // Keep the expanded state across the 3s auto-refresh re-renders.
  if (state.openHistory.has(cardId)) details.open = true;
  details.addEventListener('toggle', () => {
    if (details.open) state.openHistory.add(cardId);
    else state.openHistory.delete(cardId);
  });
  return details;
}

// ---------- personal note ----------
// The human's own field. Written only from here — bin/status.js deliberately has
// no note subcommand — so a session's own status writes can never overwrite it.
// Editing is reachable straight from the collapsed card: it's a "where I left
// off" scratchpad, and making you expand a card first would defeat the purpose.

// Keep in step with MAX_USER_NOTE in lib/store.js, which clamps server-side.
const MAX_USER_NOTE = 500;

// Names the card in the buttons' accessible labels, so a screen reader hears
// "Edit note on Fix SSE connection cap" rather than a column of bare "Edit"s.
function noteCardTitle(card) {
  return card.headline || card.autoTitle || card.projectLabel || 'this session';
}

function noteButton(card, cls, label, children) {
  const btn = el('button', {
    class: cls,
    'data-note-btn': card.id,
    'aria-label': label,
    onclick: (e) => { e.stopPropagation(); openNoteEditor(card); },
  }, children);
  // Match the caret: a press on a control must never start a card drag.
  btn.addEventListener('mousedown', (e) => e.stopPropagation());
  return btn;
}

function noteNode(card, inArchive, editing) {
  if (editing) return noteEditor(card);

  const text = (card.userNote || '').trim();

  if (!text) {
    // The archive is a read-only record — no note affordance there.
    if (inArchive) return null;
    return el('div', { class: 'usernote empty' }, [
      noteButton(card, 'un-add', 'Add note to ' + noteCardTitle(card), [
        el('span', { 'aria-hidden': 'true', text: '✎ ' }, []),
        'Add note',
      ]),
    ]);
  }

  const label = el('span', { class: 'un-label' }, [
    el('span', { 'aria-hidden': 'true', text: '📌 ' }, []),
    'My note',
    card.userNoteAt ? el('span', { class: 'un-when', text: ' · ' + relTime(card.userNoteAt) }, []) : null,
  ]);

  const wrap = el('div', { class: 'usernote' }, [
    label,
    el('div', { class: 'un-text', text: text }, []),
  ]);
  if (!inArchive) {
    wrap.appendChild(noteButton(card, 'un-edit', 'Edit note on ' + noteCardTitle(card), [
      el('span', { 'aria-hidden': 'true', text: '✎' }, []),
    ]));
  }
  return wrap;
}

function noteEditor(card) {
  const fieldId = 'un-' + card.id;

  const ta = el('textarea', {
    id: fieldId,
    class: 'un-input',
    rows: '3',
    maxlength: String(MAX_USER_NOTE),
    placeholder: 'e.g. pick this up Monday — check issue #7 first',
  }, []);
  ta.value = state.noteDraft;

  const count = el('span', { class: 'un-count' }, []);
  const paintCount = () => { count.textContent = state.noteDraft.length + ' / ' + MAX_USER_NOTE; };
  paintCount();

  // The caret is tracked on every interaction so a background refresh that
  // rebuilds the board mid-sentence can put it back where it was.
  const trackCaret = () => { state.noteCaret = ta.selectionStart; };
  ta.addEventListener('input', () => {
    state.noteDraft = ta.value;
    trackCaret();
    paintCount();
  });
  ta.addEventListener('keyup', trackCaret);
  ta.addEventListener('click', trackCaret);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeNoteEditor(card.id); }
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveNote(card.id); }
  });
  ta.addEventListener('mousedown', (e) => e.stopPropagation());

  return el('div', { class: 'usernote editing' }, [
    el('label', { class: 'un-label', for: fieldId }, [
      el('span', { 'aria-hidden': 'true', text: '📌 ' }, []),
      'My note',
    ]),
    ta,
    el('div', { class: 'un-actions' }, [
      el('button', { class: 'small primary', onclick: () => saveNote(card.id) }, ['Save']),
      el('button', { class: 'small ghost', onclick: () => closeNoteEditor(card.id) }, ['Cancel']),
      count,
      el('span', { class: 'un-hint', 'aria-hidden': 'true', text: 'Esc to cancel · Ctrl+Enter to save' }, []),
    ]),
  ]);
}

function openNoteEditor(card) {
  state.noteEditing = card.id;
  state.noteDraft = card.userNote || '';
  state.noteCaret = state.noteDraft.length;
  state.noteFocus = { id: card.id, target: 'input' };
  render();
}

function closeNoteEditor(id) {
  state.noteEditing = null;
  state.noteDraft = '';
  state.noteCaret = null;
  state.noteFocus = { id: id, target: 'button' }; // focus back to the pencil
  render();
}

async function saveNote(id) {
  const r = await api('POST', '/api/cards/' + encodeURIComponent(id), { userNote: state.noteDraft });
  if (!r.ok) {
    // Leave the editor open and the draft intact rather than losing what was typed.
    alert('Could not save the note — it has been left open so nothing is lost.');
    return;
  }
  state.noteEditing = null;
  state.noteDraft = '';
  state.noteCaret = null;
  state.noteFocus = { id: id, target: 'button' };
  await refresh();
}

// Which note control currently holds focus, if any. render() rebuilds the board
// wholesale, so without this a background refresh — one fires ~300ms after every
// save, over SSE — would drop a keyboard user's focus to the document body.
function focusedNoteControl() {
  const a = document.activeElement;
  if (!a || a === document.body) return null;
  const btnId = a.getAttribute && a.getAttribute('data-note-btn');
  if (btnId) return { id: btnId, target: 'button' };
  // Anywhere inside the open editor (textarea, Save, Cancel) returns to the
  // field, which beats losing focus entirely on a mid-edit rebuild.
  if (state.noteEditing && a.closest && a.closest('.usernote.editing')) {
    return { id: state.noteEditing, target: 'input' };
  }
  return null;
}

// Re-places focus after a rebuild: an explicitly queued move (opening the editor,
// or returning to the pencil on save/cancel) wins, otherwise whatever note
// control held focus beforehand is restored.
function restoreNoteFocus(keep) {
  const want = state.noteFocus || keep;
  state.noteFocus = null;
  if (!want) return;

  if (want.target === 'input') {
    const ta = document.getElementById('un-' + want.id);
    if (!ta) return;
    ta.focus();
    const pos = state.noteCaret == null ? ta.value.length : Math.min(state.noteCaret, ta.value.length);
    try { ta.setSelectionRange(pos, pos); } catch (_) { /* older browsers */ }
    return;
  }
  // Card ids aren't guaranteed to be selector-safe, so match by value.
  const buttons = document.querySelectorAll('[data-note-btn]');
  for (let i = 0; i < buttons.length; i++) {
    if (buttons[i].getAttribute('data-note-btn') === want.id) { buttons[i].focus(); return; }
  }
}

function cardNode(card, inArchive) {
  // Drag is suspended while the note editor is open: a textarea inside a
  // draggable ancestor can't be selected with the mouse, because the drag wins
  // over the text selection.
  const editingNote = state.noteEditing === card.id;
  const draggable = !inArchive && !editingNote;

  const selectable = !inArchive && state.selecting;
  // A card that an issue item's "Show card" just jumped to (issue #54) keeps
  // its highlight, and stays focusable, across the rebuilds of the next few
  // seconds; render() puts focus back on it.
  const flashing = state.flashCard && state.flashCard.id === card.id && Date.now() < state.flashCard.until;
  const node = el('div', {
    class: 'card' + (selectable && state.selected.has(card.id) ? ' selected' : '') + (flashing ? ' card-flash' : ''),
    style: 'border-left-color:' + colorOf(card.column),
    draggable: draggable ? 'true' : null,
    tabindex: flashing ? '-1' : null,
    'data-id': card.id,
  }, []);

  if (draggable) {
    node.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', card.id);
      e.dataTransfer.effectAllowed = 'move';
    });
  }

  // Collapsed is the default; only ids explicitly expanded show full detail.
  // Archived cards are always shown expanded (no collapse affordance there).
  const isExpanded = inArchive || state.expanded.has(card.id);

  // Headline fallback chain: explicit headline → the auto-generated session
  // title from the transcript (the VS Code tab title) → placeholder.
  const headlineEl = card.headline
    ? el('div', { class: 'headline', text: card.headline }, [])
    : (card.autoTitle
      ? el('div', { class: 'headline auto-title', title: 'Auto-generated session title', text: card.autoTitle }, [])
      : el('div', { class: 'headline' }, [el('span', { class: 'placeholder', text: '(no headline yet)' }, [])]));

  const head = el('div', { class: 'card-head' }, [headlineEl]);
  // Selection checkbox (issue #34), first in the header so it is the first
  // stop on the card for keyboard users. Named after the card, because "Select"
  // alone, repeated forty times down a column, tells a screen reader user
  // nothing about which card a given box belongs to. data-select-id is how
  // render() puts focus back on it after the rebuild.
  if (selectable) {
    const box = el('input', {
      type: 'checkbox',
      class: 'card-select',
      'data-select-id': card.id,
      'aria-label': 'Select: ' + (card.headline || card.autoTitle || card.projectLabel || card.id),
    }, []);
    box.checked = state.selected.has(card.id);
    box.addEventListener('change', () => {
      if (box.checked) state.selected.add(card.id);
      else state.selected.delete(card.id);
      render();
    });
    // A press on the box must not start a card drag.
    box.addEventListener('mousedown', (e) => e.stopPropagation());
    head.insertBefore(box, headlineEl);
  }
  if (!inArchive) {
    const caret = el('button', {
      class: 'card-caret' + (isExpanded ? ' open' : ''),
      title: isExpanded ? 'Collapse' : 'Expand',
      'aria-expanded': isExpanded ? 'true' : 'false',
      'aria-label': isExpanded ? 'Collapse card' : 'Expand card',
      onclick: (e) => {
        e.stopPropagation();
        if (state.expanded.has(card.id)) state.expanded.delete(card.id);
        else state.expanded.add(card.id);
        savePrefs();
        render();
      },
    }, ['▸']);
    // Don't let a press on the caret start a card drag.
    caret.addEventListener('mousedown', (e) => e.stopPropagation());
    head.appendChild(caret);
  }
  node.appendChild(head);

  const badges = el('div', { class: 'badges' }, []);
  badges.appendChild(projectBadge(card));
  if (card.repoUrl) {
    badges.appendChild(el('a', {
      class: 'badge repo',
      href: card.repoUrl,
      target: '_blank',
      rel: 'noopener noreferrer',
      title: card.repoUrl,
    }, ['↗ ' + repoShortLabel(card.repoUrl)]));
  }
  if (card.gitBranch) {
    const branchUrl = githubBranchUrl(card.repoUrl, card.gitBranch);
    badges.appendChild(branchUrl
      ? el('a', { class: 'badge branch', href: branchUrl, target: '_blank', rel: 'noopener noreferrer', title: 'Open branch on GitHub' }, ['⎇ ' + card.gitBranch])
      : el('span', { class: 'badge branch', title: 'Git branch' }, ['⎇ ' + card.gitBranch]));
  }
  if (card.model) badges.appendChild(badge('model', [prettyModel(card.model)]));
  if (card.autoMoved || (card.leftOff && card.leftOff.auto)) badges.appendChild(badge('auto', ['⚙ auto-captured']));
  // The user replied to a card outside Working and Claude is on it (issue
  // #52). The card stays where it is on purpose (a Ready for Review card that
  // only got a question must not move, and a custom column is the user's
  // placement), so without this the board shows a finished card while work
  // runs. The server clears turnAt at Stop and on any column change. A turn
  // whose Stop never came (a crash) is hidden once the session goes idle,
  // the same clock the live badge uses, so it cannot claim work forever.
  // Done is left out: the server still stamps the flag there, but Done is the
  // user's column, the lease never counts it busy, and the backstop never
  // writes it, so a badge would be the only thing on the card saying "working".
  if (!inArchive && card.turnAt && card.column !== 'working' && card.column !== 'done' &&
      sessionState(card) === 'live') {
    const b = badge('turn', ['⟳ working on a reply']);
    b.setAttribute('title', 'Claude is working on your reply in this session. The card stays in this column. If the turn ends with no status change, the card records where it left off, when the transcript has the text.');
    badges.appendChild(b);
  }
  // This session ran bookkeeping commands (/git-commit-message) before its
  // first real prompt, so it was deliberately kept off the board until now —
  // say so, otherwise "started 2m ago" quietly misstates the session's age.
  if (card.skippedBefore) {
    const n = card.skippedBefore.count || 1;
    const cmds = (card.skippedBefore.commands || []).map((c) => '/' + c).join(', ');
    const b = badge('skipped', ['⤴ started late']);
    b.setAttribute('title',
      n + (n === 1 ? ' earlier turn' : ' earlier turns') + ' in this session ' +
      (n === 1 ? 'was' : 'were') + ' skipped' + (cmds ? ' (' + cmds + ')' : '') +
      ' — the card was created on the first real prompt' +
      (card.skippedBefore.firstAt ? ', session began ' + relTime(card.skippedBefore.firstAt) : ''));
    badges.appendChild(b);
  }
  // One tag per bookkeeping command this session ran, so /git-review and
  // /git-commit-message sessions are identifiable at a glance on the board.
  skipCommandNames(card).forEach((name) => {
    const meta = CMD_TAGS[name] || {};
    const detail = skipCommandDetail(card, name);
    // A pre-card run is a floor, not a total: the marker file keeps one count
    // across every skipped command in the session, so it can only prove that
    // this one ran at least once. Say "3+" rather than claim an exact 3.
    const least = detail.count + (detail.approx ? 1 : 0);
    const times = detail.approx ? least + '+' : String(least);
    const b = badge('cmd', [
      (meta.glyph || CMD_GLYPH_FALLBACK) + ' /' + name,
      least > 1 || detail.approx ? el('span', { class: 'cmd-n', text: '×' + times }, []) : null,
    ].filter(Boolean));
    b.setAttribute('title',
      (meta.title || 'Ran /' + name + ' in this session') + ' — ran ' +
      (detail.approx ? 'at least ' : '') + least + (least === 1 ? ' time' : ' times') +
      (detail.lastAt ? ', last ' + relTime(detail.lastAt)
        : detail.sessionBeganAt ? ', before the card existed (session began ' + relTime(detail.sessionBeganAt) + ')'
        : ''));
    badges.appendChild(b);
  });
  // Issue #54: the tracked items this session found or worked on. A button,
  // not a link: it changes the view inside the page. The accessible name says
  // what it does; the title lists the items for a pointer user.
  const links = Array.isArray(card.issueLinks) ? card.issueLinks : [];
  if (!inArchive && links.length) {
    badges.appendChild(el('button', {
      type: 'button',
      class: 'badge issue-links',
      'data-issues-id': card.id,
      'aria-label': 'Show the ' + plural(links.length, 'tracked item') + ' linked to this session',
      title: links.map((x) => '• ' + x.title).join('\n'),
      onclick: () => showIssuesForCard(card),
    }, ['Issues: ' + links.length]));
  }
  // Badges from extensions (issue #68). Built here, inside the render, so the
  // rebuild on the next poll draws them again; a hook gets the card and
  // whether this is the Archive list.
  extNodes('cardBadge', { card: card, archived: !!inArchive }).forEach((n) => badges.appendChild(n));
  const stale = !inArchive && isStale(card);
  if (stale) {
    const b = badge('stale', ['💤 ' + relTime(card.lastActiveAt)]);
    b.setAttribute('title', 'No activity for over 10 minutes');
    badges.appendChild(b);
  }
  if (!inArchive) {
    const life = sessionState(card);
    const b = badge(life, [el('span', { class: 'live-dot' }, []), life]);
    b.setAttribute('title', life === 'ended' && card.sessionEndedAt
      ? endedTitle(card) + ' ' + relTime(card.sessionEndedAt)
      : SESSION_STATE_TITLE[life]);
    badges.appendChild(b);
  }
  node.appendChild(badges);

  // Personal note and the activity line both show collapsed as well as
  // expanded — they're the two things worth seeing without opening a card.
  const note = noteNode(card, inArchive, editingNote);
  if (note) node.appendChild(note);

  const lists = isExpanded ? cardLists(card) : null;
  if (isExpanded) {
    if (card.body) node.appendChild(renderBody(card.body));

    if (card.leftOff && card.leftOff.text) {
      node.appendChild(el('div', { class: 'leftoff' }, [
        el('span', { class: 'lo-label', text: 'Where it left off' }, []),
        document.createTextNode(card.leftOff.text),
      ]));
    }

    if (lists.editCount) {
      node.appendChild(el('div', { class: 'external' }, [
        el('span', { class: 'ex-label', text: '⚠ Edits outside this project' }, []),
        el('ul', {}, editRows(lists)),
      ]));
    }

    if (card.slug || card.transcriptPath) {
      const links = el('div', { class: 'card-links' }, []);
      if (card.slug) {
        links.appendChild(el('button', { class: 'small ghost', onclick: () => openPlanModal(card) }, ['📄 Plan']));
      }
      if (card.transcriptPath) {
        const code = el('code', { title: card.transcriptPath, text: shortPath(card.transcriptPath) }, []);
        const copyBtn = el('button', { class: 'small ghost', title: 'Copy transcript path' }, ['📋']);
        copyBtn.addEventListener('click', async () => {
          const ok = await copyText(card.transcriptPath);
          copyBtn.textContent = ok ? 'copied' : 'copy failed';
          setTimeout(() => { copyBtn.textContent = '📋'; }, 1500);
        });
        links.appendChild(code);
        links.appendChild(copyBtn);
      }
      node.appendChild(links);
    }

  }

  node.appendChild(el('div', { class: 'meta' + (stale ? ' stale' : '') }, [
    'active ' + relTime(card.lastActiveAt) + ' (' + clockTime(card.lastActiveAt) + ')',
    // "started" is detail for a card you've deliberately opened; collapsed
    // cards stay to the one line that answers "is this still moving?".
    isExpanded && card.createdAt
      ? el('span', { text: ' · started ' + relTime(card.createdAt) + ' (' + clockTime(card.createdAt) + ')' }, [])
      : null,
  ]));

  if (isExpanded) {
    if (lists.historyCount) node.appendChild(historyNode(lists, card.id));
  }

  const actions = el('div', { class: 'actions' }, []);
  if (inArchive) {
    actions.appendChild(el('button', { class: 'small', onclick: () => act(card.id, 'restore') }, ['Restore']));
    actions.appendChild(el('button', { class: 'small ghost', onclick: () => del(card.id) }, ['Delete']));
  } else {
    if (card.column !== 'done') {
      actions.appendChild(el('button', { class: 'small primary', onclick: () => act(card.id, 'done') }, ['✓ Mark done']));
    } else {
      actions.appendChild(el('button', { class: 'small', onclick: () => act(card.id, 'restore') }, ['Restore']));
    }
    actions.appendChild(el('button', { class: 'small ghost', onclick: () => act(card.id, 'archive') }, ['Archive']));
  }
  node.appendChild(actions);

  return node;
}

// ---------- board render ----------

function columnHead(col, count, index, visibleKeys) {
  const controls = el('div', { class: 'col-controls' }, []);

  // Reorder arrows (not for the pinned "done" column).
  if (col.kind !== 'done') {
    const leftKey = visibleKeys[index - 1];
    const rightKey = visibleKeys[index + 1];
    const canLeft = leftKey && colOf(leftKey).kind !== 'done';
    const canRight = rightKey && colOf(rightKey).kind !== 'done';
    controls.appendChild(el('button', {
      class: 'col-btn', title: 'Move left', disabled: canLeft ? null : 'true',
      onclick: () => reorderColumn(col.key, 'left'),
    }, ['‹']));
    controls.appendChild(el('button', {
      class: 'col-btn', title: 'Move right', disabled: canRight ? null : 'true',
      onclick: () => reorderColumn(col.key, 'right'),
    }, ['›']));
  }
  // Rename + delete (custom columns only).
  if (col.kind === 'custom') {
    controls.appendChild(el('button', { class: 'col-btn', title: 'Rename', onclick: () => renameColumn(col) }, ['✎']));
    controls.appendChild(el('button', { class: 'col-btn danger', title: 'Delete column', onclick: () => deleteColumn(col) }, ['×']));
  }

  // The Done column gets an always-visible "Dump → archive" button (mirrors the
  // topbar action), but only when it actually holds cards to move.
  const doneArchive = (col.kind === 'done' && count > 0)
    ? el('button', {
        class: 'small ghost col-head-action',
        title: 'Move all done cards to the archive',
        onclick: archiveDone,
      }, ['Dump → archive'])
    : null;

  // The keep-awake mark (issue #42): this column's recent cards keep the
  // laptop awake through Hibearnate. The glyph is decoration; the words are in
  // a visually hidden span next to the label, so a screen reader hears them
  // as part of the column name, and in the title for a mouse user. A header
  // is not focusable, so a title alone would reach nobody else.
  const awake = state.keepAwake.find((k) => k.key === col.key);
  const awakeText = awake
    ? 'Keeps the laptop awake: a card with activity in the last ' + formatWindow(awake.freshMinutes)
    : '';
  const awakeMark = awake
    ? el('span', { class: 'col-awake', title: awakeText }, [
        el('span', { 'aria-hidden': 'true', text: '☕' }),
        el('span', { class: 'visually-hidden', text: ' (' + awakeText + ')' }),
      ])
    : null;

  return el('div', { class: 'col-head' }, [
    el('span', { class: 'swatch', style: 'background:' + col.color }, []),
    el('span', { class: 'col-label', text: col.label }, []),
    awakeMark,
    el('span', { class: 'count', text: String(count) }, []),
    doneArchive,
    controls,
  ]);
}

// Options for the command filter, built from the commands actually recorded on
// the board rather than from a fixed list: the skip list is user-configurable
// (data/skip-prompts.json), so hard-coding /git-review and /git-commit-message
// here would go stale the moment someone adds a third. "Any of these" is the
// catch-all for "show me every session that ran bookkeeping commands".
//
// A selected value that no longer matches any card is kept as an option so the
// select never silently reports a different filter than the one in force.
//
// Options come only from cards the Project filter lets through. A single
// project is already applied by the fetch; the "All matching …" form is not,
// so it is applied here. Without that, a command run only in a non-matching
// project was offered, and choosing it emptied the board.
function renderCommandFilter() {
  const sel = document.getElementById('cmdFilter');
  if (!sel) return;
  const names = new Set();
  state.cards.forEach((c) => {
    if (!cardMatchesProjectText(c, state.projectMatch)) return;
    skipCommandNames(c).forEach((n) => names.add(n));
  });
  if (state.cmd && state.cmd !== 'any') names.add(state.cmd);
  const sorted = Array.from(names).sort();

  const opts = ['<option value="">Any command</option>'];
  // "Ran any of these" survives an empty board while it is the ACTIVE filter:
  // dropping it there would leave the select showing "Any command" while the
  // board was still filtered down to nothing, with no option left to change
  // back to.
  if (sorted.length || state.cmd === 'any') {
    opts.push('<option value="any"' + (state.cmd === 'any' ? ' selected' : '') + '>Ran any of these</option>');
  }
  sorted.forEach((n) => {
    opts.push('<option value="' + escapeHtml(n) + '"' + (n === state.cmd ? ' selected' : '') + '>/' + escapeHtml(n) + '</option>');
  });
  setOptions(sel, opts.join(''));
  // With nothing recorded yet the filter can only ever match everything, so
  // disable it rather than offer a control that does nothing — but never while
  // a filter is actually in force, or there would be no way to clear it.
  sel.disabled = !sorted.length && !state.cmd;
}

// Does this card pass the command filter? '' means no filter, 'any' means the
// session ran at least one skip-listed command, anything else names one.
function matchesCommandFilter(card) {
  if (!state.cmd) return true;
  const names = skipCommandNames(card);
  return state.cmd === 'any' ? names.length > 0 : names.includes(state.cmd);
}

// ---------- board sort ----------

// The date each sort key reads off a card. All four are ISO-8601 strings
// written by the same nowIso(), so they compare lexicographically — which is
// what listCards() already relies on server-side.
//
// "started" is deliberately not just createdAt. A session that ran a
// skip-listed command first (/git-review, /git-commit-message,
// /pr-description) mints no card
// until its first real prompt, so createdAt understates when it began;
// skippedBefore.firstAt holds the real start, and the card already shows it as
// "session began". Sorting on createdAt alone would file exactly those
// sessions late, by however long the bookkeeping took.
const BOARD_SORT_KEYS = {
  active: (c) => c.lastActiveAt,
  started: (c) => (c.skippedBefore && c.skippedBefore.firstAt) || c.createdAt,
  updated: (c) => c.updatedAt,
  ended: (c) => c.sessionEndedAt,
};

// What each key is called out loud. Kept beside the comparators rather than
// read back off the <select>, so the sentence the live region speaks cannot
// drift from the option that produced it.
const BOARD_SORT_LABELS = {
  active: 'Last active',
  started: 'Started',
  updated: 'Last updated',
  ended: 'Session ended',
};

// Say what just happened, for the same reason resetFilters() does (see
// filterNotice): the board is reordered wholesale and a screen reader is told
// nothing by that on its own.
//
// The direction button is the case that needs it. Its own accessible name does
// change on a press, but an in-place name swap on the already-focused element
// is announced inconsistently — NVDA and JAWS vary, VoiceOver does not repeat
// it — so relying on that alone leaves the press silent on some setups. The
// <select> is self-announcing, and still gets a notice: it speaks only the
// option name, while the order actually in force is the KEY AND the direction
// together, which neither control states by itself.
function announceSort() {
  const label = BOARD_SORT_LABELS[state.boardSort] || BOARD_SORT_LABELS.active;
  filterNotice = 'Sorted by ' + label.toLowerCase() + ', ' +
    (state.boardSortDir === 'asc' ? 'oldest first.' : 'newest first.');
}

// Order one column's cards. Written once and given a direction, rather than an
// ascending and a descending comparator that can quietly disagree — same
// reasoning as PROJECT_SORTS.
//
// Cards with no date for the chosen key go last in BOTH directions instead of
// sorting as an empty string. "Session ended" is the key that makes this
// common: it is null for every session still running, and flipping to
// oldest-first would otherwise bury every live card under a stack of finished
// ones — the exact opposite of what the board is for.
//
// No explicit tiebreak: Array.sort is stable and the server hands cards back
// newest-active first, so equal timestamps keep that order rather than
// shuffling on every three-second re-render.
function sortColumnCards(cards, key, dir) {
  const at = BOARD_SORT_KEYS[key] || BOARD_SORT_KEYS.active;
  const sign = dir === 'asc' ? 1 : -1;
  const dated = [];
  const undated = [];
  cards.forEach((c) => { (at(c) ? dated : undated).push(c); });
  dated.sort((a, b) => sign * String(at(a)).localeCompare(String(at(b))));
  return dated.concat(undated);
}

// Label and tooltip for the direction button. Every key is a date, so it says
// "newest/oldest", which answers the question directly — "ascending" leaves
// you working out which end of a date that is.
function syncBoardSortDir() {
  const btn = document.getElementById('boardSortDir');
  if (!btn) return;
  // render() runs on every poll, and rewriting the label of a button somebody
  // is parked on re-announces it. Only touch it when the direction changed.
  if (btn.dataset.dir === state.boardSortDir) return;
  btn.dataset.dir = state.boardSortDir;
  const asc = state.boardSortDir === 'asc';
  btn.title = asc
    ? 'Oldest first. Press to put the newest first.'
    : 'Newest first. Press to put the oldest first.';
  // The caret is aria-hidden and the words carry the state, unlike the
  // Projects table's ::after carets: there the header cell's aria-sort says
  // which way it goes, and here there is no such cell — the button's own name
  // has to say it, and a triangle read out after it is only noise.
  btn.replaceChildren(
    document.createTextNode(asc ? 'Oldest first' : 'Newest first'),
    el('span', { class: 'sort-caret', 'aria-hidden': 'true', text: asc ? '▴' : '▾' }, []),
  );
}

function render() {
  const board = document.getElementById('boardView');
  // The board is rebuilt wholesale below, so note who holds focus first —
  // otherwise a refresh landing mid-edit would silently drop it.
  const keepNoteFocus = focusedNoteControl();
  // Same for a selection checkbox: ticking one re-renders the board, and the
  // box that was just pressed would otherwise be destroyed under the keyboard.
  const active = document.activeElement;
  const keepSelectFocus = active && active.dataset && active.dataset.selectId
    ? active.dataset.selectId : null;
  // Issue #54: the "Issues: N" button, and a card that "Show card" focused.
  const keepIssuesFocus = active && active.dataset && active.dataset.issuesId ? active.dataset.issuesId : null;
  const keepCardFocus = active && active.classList && active.classList.contains('card') && board.contains(active)
    ? active.dataset.id : null;
  board.innerHTML = '';
  board.classList.toggle('fill', state.fillWidth);

  renderProjectFilter();
  renderCommandFilter();

  const visible = state.columns.filter((c) => c.kind !== 'done' || state.showDone);
  const visibleKeys = visible.map((c) => c.key);

  // The session-state filter is applied client-side rather than server-side
  // (unlike the project filter) because liveness is a function of the clock:
  // a card can age from live into idle with no server round-trip, and the
  // 3s re-render then reflects it for free.
  const byCol = {};
  visible.forEach((c) => { byCol[c.key] = []; });
  let hidden = 0;
  state.cards.forEach((card) => {
    if (!byCol[card.column]) return;
    // The "All matching …" project filter. Not counted in `hidden`: it is the
    // Project filter in another form, and a single-project filter never shows
    // up there either (the server drops those cards before they arrive). The
    // box itself shows what is in force.
    if (!cardMatchesProjectText(card, state.projectMatch)) return;
    if (state.life && sessionState(card) !== state.life) { hidden++; return; }
    if (!matchesCommandFilter(card)) { hidden++; return; }
    byCol[card.column].push(card);
  });

  // Every column takes the same order. Sorting client-side keeps it a display
  // choice like the session filter: state.cards already carries every date, so
  // a change of key or direction costs no round trip.
  visible.forEach((c) => {
    byCol[c.key] = sortColumnCards(byCol[c.key], state.boardSort, state.boardSortDir);
  });
  syncBoardSortDir();

  // An active filter plus an empty board looks identical to a broken board —
  // say which is which.
  const lifeNote = document.getElementById('lifeNote');
  if (lifeNote) {
    // A one-shot notice (from the reset button) wins for this paint: clearing
    // the filters leaves nothing hidden, so the count below would say nothing
    // at all about an action that just changed the whole board.
    const noteText = filterNotice || ((state.life || state.cmd) && hidden
      ? hidden + ' hidden by filter'
      : '');
    // Same guard as #projectsSub, for the same reason: this is a live region
    // and render() runs on every poll, so re-setting an unchanged sentence made
    // "3 hidden by filter" re-announce every few seconds for as long as a filter
    // was in force. A one-shot notice is written even when it repeats — it is
    // the answer to a deliberate press, and a silent second press reads as a
    // dead button.
    if (filterNotice || lifeNote.textContent !== noteText) lifeNote.textContent = noteText;
  }
  filterNotice = '';
  syncResetButton();

  // The Board tab's count is this figure — cards actually rendered, after Show
  // done and both filters. That is also why the project dropdown's own count
  // makes the narrower claim it does: it tracks Show done only.
  renderTabCounts(visible.reduce((n, c) => n + byCol[c.key].length, 0));

  visible.forEach((col, index) => {
    const colEl = el('div', { class: 'column' + (col.kind === 'custom' ? ' custom' : ''), 'data-col': col.key }, []);

    colEl.addEventListener('dragover', (e) => { e.preventDefault(); colEl.classList.add('dragover'); });
    colEl.addEventListener('dragleave', () => colEl.classList.remove('dragover'));
    colEl.addEventListener('drop', (e) => {
      e.preventDefault();
      colEl.classList.remove('dragover');
      const id = e.dataTransfer.getData('text/plain');
      if (id) move(id, col.key);
    });

    colEl.appendChild(columnHead(col, byCol[col.key].length, index, visibleKeys));

    const bodyEl = el('div', { class: 'col-body' }, []);
    if (!byCol[col.key].length) bodyEl.appendChild(el('div', { class: 'col-empty', text: '—' }, []));
    else byCol[col.key].forEach((card) => bodyEl.appendChild(cardNode(card, false)));
    colEl.appendChild(bodyEl);

    board.appendChild(colEl);
  });

  // Trailing "add column" affordance.
  board.appendChild(el('div', { class: 'add-col-tile', onclick: addColumn, title: 'Add a column' }, ['＋ Add column']));

  // The selection only ever holds cards that are on screen. A card hidden by a
  // filter, collapsed into a hidden Done column, archived from another tab or
  // deleted drops out here, so a bulk action can never reach a card the person
  // cannot see — the blind spot archiveDone() had to be fixed for.
  shownCardIds = visible.reduce((ids, c) => ids.concat(byCol[c.key].map((card) => card.id)), []);
  const shown = new Set(shownCardIds);
  let pruned = 0;
  for (const id of state.selected) {
    if (!shown.has(id)) { state.selected.delete(id); pruned += 1; }
  }
  // Said out loud, because the count beside it is not a live region: without
  // this, a filter change shrank the selection in silence and the bar's last
  // message ("5 cards selected.") went on claiming the old number. A stale
  // count message is replaced; an action's result is kept and added to, since
  // a Move into a hidden Done column prunes on the refresh that follows it,
  // and "Moved 2 cards to Done." must not be overwritten.
  if (pruned) {
    const prev = document.getElementById('bulkNote').textContent;
    const msg = plural(pruned, 'card') + ' left the selection because the board no longer shows ' +
      (pruned === 1 ? 'it' : 'them') + '. ' + state.selected.size + ' selected.';
    bulkSay(prev && !/selected\.$/.test(prev) ? prev + ' ' + msg : msg);
  }
  syncBulkBar();

  restoreNoteFocus(keepNoteFocus);
  if (keepSelectFocus) {
    // Compared through dataset rather than a selector, so a card id never has
    // to be CSS-escaped.
    const box = Array.from(board.querySelectorAll('.card-select'))
      .find((b) => b.dataset.selectId === keepSelectFocus);
    if (box) box.focus();
  }
  if (keepIssuesFocus) {
    const n = Array.from(board.querySelectorAll('.issue-links')).find((b) => b.dataset.issuesId === keepIssuesFocus);
    if (n) n.focus();
  }
  // Any focused card, not only one that still has the highlight's tabindex:
  // the highlight ends after a few seconds, focus does not (PR #73 review).
  if (keepCardFocus) focusCardIn(board, keepCardFocus);

  // An open folder menu outlives the rebuild (it hangs off document.body), but
  // its card may have moved column or row — re-park it on the fresh badge.
  if (activePathMenu) {
    if (activePathMenu.anchor.isConnected) placePathMenu();
    else closePathMenu(); // the card left the board entirely
  }

  // The columns were rebuilt, and their number may have changed.
  syncBoardScroll();

  // Never awaited: the board is complete without the lists of its open cards.
  loadCardDetails(shown);
}

// ----- the board's sideways scrollbar -----

// #boardScroll is a one-line scroll box that sticks to the bottom of the
// window (styles.css says why: the board's own scrollbar is at the bottom of
// the board, which can be screens away). It holds one empty child as wide as
// the board's content, so its scrollbar has the board's range, and the two
// scroll positions are copied to each other.
//
// Both elements are outside what render() rebuilds: #boardView's children are
// replaced, the element is not, so its scrollLeft and these listeners live
// through every poll.
//
// When this runs: at the end of render() (the columns changed), and from a
// ResizeObserver on the board, which covers everything else that changes how
// much of the board fits: the window, a side panel that opens or closes
// (body.side-open narrows the page), the Fill width toggle, another tab
// (the board is hidden, its width is 0, and the bar goes with it).
//
// The Issues tab's board (issue #75) has the same bar for the same reason.
// Its element is also the list, which must never get one, so a pair counts
// only while its first element has the class .board.
const BOARD_SCROLLS = [['boardView', 'boardScroll'], ['issueList', 'issueScroll']];
function syncBoardScroll() {
  BOARD_SCROLLS.forEach((pair) => syncScrollPair(document.getElementById(pair[0]), document.getElementById(pair[1])));
}

function syncScrollPair(board, bar) {
  if (!board || !bar) return;
  // One pixel of slack: scrollWidth and clientWidth are rounded separately,
  // and a board that fits exactly must not grow a scrollbar that scrolls
  // nothing. Under 720px the columns stack and nothing overflows sideways.
  const need = board.classList.contains('board') && board.scrollWidth > board.clientWidth + 1;
  bar.classList.toggle('hidden', !need);
  // The board's own scrollbar goes while this one stands in for it.
  board.classList.toggle('proxied', need);
  if (!need) return;
  const width = board.scrollWidth + 'px';
  const spacer = bar.firstElementChild;
  if (spacer.style.width !== width) spacer.style.width = width;
  copyScrollLeft(board, bar);
}

// Copy one box's sideways position to the other, unless they already agree
// to within a pixel. The slack is what stops an echo: at a zoom that is not a
// whole number the browser rounds a written scrollLeft, the two boxes can
// round differently, and "write when not equal" would then have each one
// correct the other for ever.
function copyScrollLeft(from, to) {
  if (Math.abs(to.scrollLeft - from.scrollLeft) > 1) to.scrollLeft = from.scrollLeft;
}

BOARD_SCROLLS.forEach((pair) => {
  const board = document.getElementById(pair[0]);
  const bar = document.getElementById(pair[1]);
  if (!board || !bar) return;
  board.addEventListener('scroll', () => copyScrollLeft(board, bar), { passive: true });
  bar.addEventListener('scroll', () => copyScrollLeft(bar, board), { passive: true });
  // Without ResizeObserver the bar still follows every render(), which runs
  // on each poll: a resize is then picked up a few seconds late, not never.
  if (typeof ResizeObserver === 'function') new ResizeObserver(syncBoardScroll).observe(board);
});

// ----- the header that stays at the top -----

// The height that the header takes from the top of the window, as --topbar-h,
// for the page's scroll-padding (styles.css). Without it, Shift+Tab up a long
// page puts focus on a control behind the header, where nobody sees it (WCAG
// 2.4.11). 0 while the header scrolls away with the page: whether it stays is
// decided in styles.css only, and read from there, so the conditions are
// written once.
//
// The height is measured, not a constant: the header wraps with the width of
// the window, loses its second row on the other tabs, and gets a third one
// while cards are selected. The observer covers all of those. It does not see
// a window that only gets lower or a panel that opens, so 'resize' and
// syncSidePanels() call this too.
function syncHeaderHeight() {
  const header = document.querySelector('header.topbar');
  const height = getComputedStyle(header).position === 'sticky' ? Math.ceil(header.getBoundingClientRect().height) + 8 : 0;
  document.documentElement.style.setProperty('--topbar-h', height + 'px');
}
if (typeof ResizeObserver === 'function') new ResizeObserver(syncHeaderHeight).observe(document.querySelector('header.topbar'));
window.addEventListener('resize', syncHeaderHeight, { passive: true });
syncHeaderHeight();

// ---------- card actions ----------

// ----- selection mode (issue #34) -----

function bulkSay(text) {
  document.getElementById('bulkNote').textContent = text;
}

// The bar lives outside #boardView, so render() updates it in place instead of
// rebuilding it. The Move dropdown goes through setOptions(), whose signature
// check leaves an open list alone (CLAUDE.md: a re-render must not rebuild a
// control that is open).
function syncBulkBar() {
  const bar = document.getElementById('bulkBar');
  const toggle = document.getElementById('selectToggle');
  bar.classList.toggle('hidden', !state.selecting);
  toggle.setAttribute('aria-pressed', state.selecting ? 'true' : 'false');
  toggle.textContent = state.selecting ? '☑ Selecting' : '☐ Select';
  if (!state.selecting) return;

  // "3 of 12 selected" (issue #38): the second number is what Select all
  // shown would take, so the filters can be checked before the press rather
  // than after it. shownCardIds is the same list the prune in render() keeps
  // the selection inside, so n can never exceed it.
  const n = state.selected.size;
  const count = document.getElementById('bulkCount');
  const text = n + ' of ' + shownCardIds.length + ' selected';
  if (count.textContent !== text) count.textContent = text;
  // aria-disabled, not disabled, for the reason #resetFilters gives: a button
  // that goes disabled under the press that emptied the selection drops focus.
  ['bulkDone', 'bulkEnd', 'bulkArchive', 'bulkMove', 'bulkClear'].forEach((id) => {
    const b = document.getElementById(id);
    b.setAttribute('aria-disabled', n ? 'false' : 'true');
    b.classList.toggle('is-off', !n);
  });

  const sel = document.getElementById('bulkColumn');
  const prev = sel.value;
  setOptions(sel, state.columns.map((c) =>
    '<option value="' + escapeHtml(c.key) + '">' + escapeHtml(c.label) + '</option>').join(''));
  if (prev && state.columns.some((c) => c.key === prev)) sel.value = prev;
}

function setSelecting(on) {
  state.selecting = on;
  state.selected.clear();
  bulkSay('');
  render();
}

function plural(n, one) { return n + ' ' + one + (n === 1 ? '' : 's'); }

// Run one bulk action on the selection and say what happened, including the
// parts that did not: a card already ended, or one that left the board between
// the click and the request (another tab archived it).
//
// `column` is for a move that names its own target — Mark done (issue #38) —
// so it never depends on whatever the Move to list happens to hold. Without
// it, a move reads the list, which is what the Move button means.
async function bulkAct(action, column) {
  const ids = Array.from(state.selected);
  if (!ids.length) { bulkSay('Select one or more cards first.'); return; }
  const body = { ids: ids, action: action };
  if (action === 'move') body.column = column || document.getElementById('bulkColumn').value;
  const r = await api('POST', '/api/bulk', body);
  if (!r.ok || !r.json) {
    bulkSay('Nothing changed: ' + ((r.json && r.json.error) || 'the request failed') + '.');
    return;
  }
  const res = r.json;
  const n = res.changed.length;
  let msg = action === 'end' ? 'Marked ' + plural(n, 'card') + ' ended'
    : action === 'archive' ? 'Archived ' + plural(n, 'card')
    : 'Moved ' + plural(n, 'card') + ' to ' + labelOf(res.column);
  const extra = [];
  if (res.unchanged.length) {
    extra.push(res.unchanged.length + (action === 'end' ? ' already ended' : ' already there'));
  }
  if (res.missing.length) extra.push(res.missing.length + ' no longer on the board');
  if (extra.length) msg += ' (' + extra.join(', ') + ')';
  bulkSay(msg + '.');
  // Archived cards leave the board; the prune in render() would drop them
  // anyway, but clearing them now keeps the count honest before the refetch.
  if (action === 'archive') res.changed.forEach((id) => state.selected.delete(id));
  refresh();
}

async function move(id, column) { await api('POST', '/api/cards/' + encodeURIComponent(id) + '/move', { column }); refresh(); }
async function act(id, action) { await api('POST', '/api/cards/' + encodeURIComponent(id) + '/' + action); refresh(); }
async function del(id) {
  if (!confirm('Delete this archived session permanently?')) return;
  await api('DELETE', '/api/cards/' + encodeURIComponent(id));
  refresh();
}

// ---------- column actions ----------

async function addColumn() {
  const label = prompt('New column name:', '');
  if (!label || !label.trim()) return;
  await api('POST', '/api/columns', { label: label.trim() });
  refresh();
}
async function renameColumn(col) {
  const label = prompt('Rename column:', col.label);
  if (label == null) return;
  await api('POST', '/api/columns/' + encodeURIComponent(col.key), { label: label.trim() });
  refresh();
}
async function reorderColumn(key, dir) {
  await api('POST', '/api/columns/' + encodeURIComponent(key) + '/reorder', { dir });
  refresh();
}
async function deleteColumn(col) {
  const count = state.cards.filter((c) => c.column === col.key).length;
  if (count === 0) {
    if (!confirm('Delete the “' + col.label + '” column?')) return;
    await api('DELETE', '/api/columns/' + encodeURIComponent(col.key));
    refresh();
    return;
  }
  openDeleteModal(col, count);
}

// Modal for deleting a column that still holds cards.
function openDeleteModal(col, count) {
  const others = state.columns.filter((c) => c.key !== col.key);
  const select = el('select', { id: 'reassignSelect' },
    others.map((c) => el('option', { value: c.key, text: c.label + (c.kind === 'done' ? ' (hidden)' : '') }, [])));

  const overlay = el('div', { class: 'modal-overlay' }, []);
  const close = () => document.body.removeChild(overlay);

  const modal = el('div', { class: 'modal' }, [
    el('h3', { text: 'Delete “' + col.label + '”' }, []),
    el('p', { class: 'modal-note', text: 'This column still holds ' + count + ' card' + (count === 1 ? '' : 's') + '. What should happen to them?' }, []),
    el('div', { class: 'modal-row' }, [
      el('span', { text: 'Move them to:' }, []),
      select,
      el('button', { class: 'small primary', onclick: async () => {
        await api('DELETE', '/api/columns/' + encodeURIComponent(col.key) + '?reassign=' + encodeURIComponent(select.value));
        close(); refresh();
      } }, ['Move & delete']),
    ]),
    el('div', { class: 'modal-row' }, [
      el('button', { class: 'small', onclick: async () => {
        await api('DELETE', '/api/columns/' + encodeURIComponent(col.key) + '?archive=1');
        close(); refresh();
      } }, ['Archive all ' + count + ' & delete']),
      el('button', { class: 'small ghost', onclick: close }, ['Cancel']),
    ]),
  ]);
  overlay.appendChild(modal);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  document.body.appendChild(overlay);
}

// ---------- plan viewer ----------

// Show the plan file(s) Claude Code wrote for a session (~/.claude/plans).
// Appended to document.body so the 3s board re-render can't destroy it.
async function openPlanModal(card) {
  const overlay = el('div', { class: 'modal-overlay' }, []);
  const close = () => document.body.removeChild(overlay);

  const title = el('h3', { text: 'Plan — ' + (card.headline || card.autoTitle || card.slug) }, []);
  const content = el('div', {}, [el('p', { class: 'modal-note', text: 'Loading…' }, [])]);
  const modal = el('div', { class: 'modal wide' }, [
    title,
    content,
    el('div', { class: 'modal-row' }, [el('button', { class: 'small ghost', onclick: close }, ['Close'])]),
  ]);
  overlay.appendChild(modal);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  document.body.appendChild(overlay);

  async function load(file) {
    const q = file ? '?file=' + encodeURIComponent(file) : '';
    const r = await api('GET', '/api/cards/' + encodeURIComponent(card.id) + '/plan' + q);
    content.innerHTML = '';
    if (!r.ok || !r.json || !r.json.ok) {
      content.appendChild(el('p', { class: 'modal-note', text: (r.json && r.json.error) || 'Could not load the plan.' }, []));
      return;
    }
    if (r.json.files && r.json.files.length > 1) {
      const select = el('select', {},
        r.json.files.map((f) => el('option', { value: f, text: f, selected: f === r.json.file ? 'selected' : null }, [])));
      select.addEventListener('change', () => load(select.value));
      content.appendChild(el('div', { class: 'modal-row' }, [el('span', { text: 'File:' }, []), select]));
    } else {
      content.appendChild(el('p', { class: 'modal-note', text: r.json.file }, []));
    }
    const pre = el('pre', { class: 'plan-pre' }, []);
    pre.textContent = r.json.markdown; // textContent keeps it XSS-safe, zero-dep
    content.appendChild(pre);
  }
  load(null);
}

// ---------- usage limits strip ----------

// Reset time, compact: today -> "resets 3:00 PM"; within a week -> "resets Wed";
// beyond -> "resets Jul 24, 3:00 PM".
function formatReset(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const diff = d.getTime() - Date.now();
  if (diff < 24 * 3600 * 1000) return 'resets ' + clockTime(iso);
  if (diff < 7 * 24 * 3600 * 1000) return 'resets ' + d.toLocaleDateString([], { weekday: 'short' }) + ' ' + clockTime(iso);
  return 'resets ' + dateClock(iso);
}

// A meter counts as "over pace" only past this margin, so one sitting a hair
// above the tick doesn't flicker between states on every refresh.
const PACE_DEADBAND = 2;
// Usage counts as "near the cap" at or above this percentage — i.e. once it is
// within 10 points of 100%.
const NEAR_CAP_PCT = 90;

// Where usage "should" be if it were spread evenly across the window: the
// fraction of the window already elapsed. window start = resetsAt - windowMs.
// Returns 0-100, or null when we don't know the window length.
function pacePercent(b) {
  if (!b || !b.windowMs || !b.resetsAt) return null;
  const reset = new Date(b.resetsAt).getTime();
  if (isNaN(reset)) return null;
  const remaining = reset - Date.now();
  const elapsed = b.windowMs - remaining;
  return Math.max(0, Math.min(100, (elapsed / b.windowMs) * 100));
}

// The single verdict on how usage compares to the even-pace projection:
// 'over', 'under', or 'on' pace. The fill color, the pace tick, and the tooltip
// wording all read this one function, so they cannot drift apart — an earlier
// version compared a rounded delta here and an unrounded one there, which let a
// bar go amber while the tooltip still read "on pace". Unknown inputs report
// 'on', the non-alarming direction.
function pacePosition(pct, pace) {
  if (pct == null || pace == null) return 'on';
  const delta = pct - pace;
  if (delta > PACE_DEADBAND) return 'over';
  if (delta < -PACE_DEADBAND) return 'under';
  return 'on';
}

// Human explanation of the pace marker (hover tooltip).
function paceTooltip(b, pace) {
  if (pace == null) return null;
  const paceR = Math.round(pace);
  if (b.pct == null) return 'Even pace ≈ ' + paceR + '% used by now';
  // pacePosition owns the comparison; round only for display.
  const diff = Math.round(Math.abs(b.pct - pace));
  const pos = pacePosition(b.pct, pace);
  const rel = pos === 'over' ? diff + '% ahead of pace — on track to exceed'
    : pos === 'under' ? diff + '% under pace'
    : 'on pace';
  return 'Even pace ≈ ' + paceR + '% by now · you’re at ' + Math.round(b.pct) + '% (' + rel + ')';
}

// Meter color. Usage on its own says little — 70% used is fine 80% into the
// window and alarming 20% in — so color compares actual usage against the
// even-pace projection: amber only when ahead of pace, red only when ahead of
// pace AND within 10 points of the cap. Buckets with no known window length
// have no pace to compare against and fall back to absolute thresholds.
function usageClass(pct, pace) {
  if (pct == null) return 'ok';
  if (pace == null) return pct >= 85 ? 'crit' : (pct >= 60 ? 'warn' : 'ok');
  if (pacePosition(pct, pace) !== 'over') return 'ok';
  return pct >= NEAR_CAP_PCT ? 'crit' : 'warn';
}

// Full reset date for the hover tooltip, e.g. "Tue, Jul 21, 2026, 10:00 PM".
function fullReset(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return 'Resets ' + d.toLocaleString([], {
    weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit',
  });
}

// True while a ↻ refresh is in flight. It lives here, not on the button,
// because a poll or SSE event can rebuild the strip mid-refresh: a guard kept
// on the old button vanished with it, and the fresh ↻ started a second one.
let usageRefreshing = false;

async function refreshUsage() {
  const r = await api('GET', '/api/usage');
  if (r.json) { state.usage = r.json; renderUsage(); }
}

function renderUsage() {
  const strip = document.getElementById('usageStrip');
  const u = state.usage;
  if (!u) { strip.classList.add('hidden'); return; }
  strip.classList.remove('hidden');
  // The strip is rebuilt on every refresh (each poll and SSE event), which
  // destroys whatever control a keyboard user is on and drops focus to
  // <body>. Each focusable control carries a data-focus-key, so the same
  // control can take focus back once the new strip is in place.
  const active = document.activeElement;
  const focusKey = active && strip.contains(active) ? active.dataset.focusKey : null;
  strip.innerHTML = '';

  if (u.status === 'never') {
    strip.appendChild(el('span', { class: 'u-note', text: 'No usage data yet' }, []));
  } else if (u.status === 'auth' && !(u.buckets && u.buckets.length)) {
    strip.appendChild(el('span', { class: 'u-error', text: '⚠ Usage unavailable: ' + (u.error || 'auth needed') }, []));
  } else {
    (u.buckets || []).forEach((b) => {
      const pct = b.pct == null ? null : b.pct;
      const pace = pacePercent(b);
      const cls = usageClass(pct, pace);
      const tip = paceTooltip(b, pace);
      strip.appendChild(el('span', { class: 'u-meter' }, [
        el('span', { class: 'u-label', text: b.label }, []),
        el('span', { class: 'u-bar', title: tip }, [
          el('span', { class: 'u-fill ' + cls, style: 'display:block;width:' + (pct == null ? 0 : pct) + '%' }, []),
          pace == null ? null : el('span', {
            class: 'u-pace' + (pacePosition(pct, pace) === 'over' ? ' over' : ''),
            style: 'left:' + pace + '%',
            title: tip,
          }, []),
        ]),
        el('span', { class: 'u-pct', text: pct == null ? '—' : pct + '%' }, []),
        b.resetsAt ? el('span', { class: 'u-reset', title: fullReset(b.resetsAt), text: formatReset(b.resetsAt) }, []) : null,
      ]));
    });
    if (u.status !== 'ok' && u.error) {
      strip.appendChild(el('span', { class: 'u-error', text: '⚠ ' + u.error }, []));
    }
  }

  const controls = el('span', { class: 'u-controls' }, []);
  if (u.fetchedAt) {
    controls.appendChild(el('span', { class: 'u-note' + (u.stale ? ' stale' : ''), text: 'usage as of ' + relTime(u.fetchedAt) }, []));
  }
  // The authoritative pages, a click away. The meters above are a copy read
  // from an undocumented endpoint, so when they look wrong (or show an error)
  // the real figures should not need a hunt. API usage is the Console's, for
  // calls made with an API key, which these meters do not cover at all.
  controls.appendChild(sourceLink(PLAN_USAGE_URL, 'Plan usage', 'Plan usage limits on claude.ai (opens in a new tab)', 'plan-usage'));
  controls.appendChild(sourceLink(CONSOLE_USAGE_URL, 'API usage', 'API usage in the Claude Console (opens in a new tab)', 'api-usage'));
  controls.appendChild(sourceLink(STATUS_URL, 'Status', 'Claude status page (opens in a new tab)', 'status'));
  const refreshBtn = el('button', { class: 'small ghost', title: 'Refresh usage now', 'data-focus-key': 'refresh' }, ['↻']);
  // aria-disabled, not disabled: disabling the focused button drops focus to
  // <body> in Chromium before the rebuild runs, so the focus restore above
  // would find nothing to put back. usageRefreshing is the real guard; the
  // attribute only shows it, and is set again on a button rebuilt mid-refresh.
  // finally: fetch rejects when the dashboard server is down, and without it
  // the flag stayed set and ↻ ignored every click until a reload.
  if (usageRefreshing) refreshBtn.setAttribute('aria-disabled', 'true');
  refreshBtn.addEventListener('click', async () => {
    if (usageRefreshing) return;
    usageRefreshing = true;
    refreshBtn.setAttribute('aria-disabled', 'true');
    try {
      const r = await api('POST', '/api/usage/refresh');
      if (r.json) state.usage = r.json;
    } catch (_) {
      /* ignore: the server is down, so the strip keeps its last snapshot */
    } finally {
      usageRefreshing = false;
      renderUsage();
    }
  });
  controls.appendChild(refreshBtn);
  controls.appendChild(el('span', {
    class: 'u-info',
    text: 'ⓘ',
    title: "Read from Anthropic's undocumented OAuth usage endpoint — buckets and labels may change or break without notice.",
  }, []));
  const settingsBtn = el('button', { class: 'small ghost', title: 'Settings', 'aria-label': 'Settings', 'aria-haspopup': 'dialog', 'data-focus-key': 'settings' }, ['⚙']);
  settingsBtn.addEventListener('click', openSettings);
  controls.appendChild(settingsBtn);
  strip.appendChild(controls);
  if (focusKey) {
    const again = strip.querySelector('[data-focus-key="' + focusKey + '"]');
    if (again) again.focus();
  }
}

// ---------- the laptop (Hibearnate's report) ----------

async function refreshMachine() {
  let r;
  try { r = await api('GET', '/api/machine'); } catch (_) { return; /* the server is down; the next poll asks again */ }
  // An older server has no such route: a 404, and no strip.
  state.machine = r.ok && r.json ? r.json : null;
  renderMachine();
}

function alertKey(a) { return a.id + ' ' + (a.since || ''); }

// One line that answers "will this laptop stay awake, and why". Pure, with the
// clock text passed in, so test/machine.test.js can run it.
function machineHeadline(m, clock) {
  if (m.state === 'stopped') return 'Hibearnate is not running';
  if (m.state === 'silent') return 'Hibearnate has not answered since ' + clock(m.writtenAt);
  const awake = m.effective === 'KeepWorking';
  if (m.effective === 'None') return 'Hibearnate has not changed a setting yet';
  if (m.mode === 'KeepWorking') return 'Keep Working: the laptop stays awake ' + (m.keepUntil ? 'until ' + clock(m.keepUntil) : 'until you switch it back');
  if (m.mode === 'Auto' && awake) {
    return 'Auto: awake ' + (m.busy ? 'for ' + m.busy : 'a little longer, nothing is busy now') +
      (m.capAt ? ', until ' + clock(m.capAt) + ' at the latest' : '');
  }
  if (m.mode === 'Auto') return m.capped ? 'Auto: the time limit is reached, so the laptop can sleep' : 'Auto: nothing is busy, so the laptop can sleep';
  return 'Away: closing the lid hibernates the laptop';
}

// The rows of the details, as [term, text]. Only what is known.
function machineFacts(m, clock) {
  const rows = [];
  if (m.memory && m.memory.usedPercent !== null) {
    rows.push(['Memory', m.memory.usedPercent + '% in use' + (m.memory.totalMb ? ' of ' + Math.round(m.memory.totalMb / 1024) + ' GB' : '') +
      (m.memory.commitPercent !== null ? ', ' + m.memory.commitPercent + '% committed' : '')]);
  }
  if (m.disk && m.disk.freeGb !== null) {
    rows.push(['Disk ' + m.disk.drive, m.disk.freeGb + ' GB free' + (m.disk.totalGb ? ' of ' + Math.round(m.disk.totalGb) + ' GB' : '')]);
  }
  if (m.batteryPercent !== null) rows.push(['Battery', m.batteryPercent + '%' + (m.onAC ? ', plugged in' : m.onAC === false ? ', not plugged in' : '')]);
  if (m.screenOn) rows.push(['Screen', 'kept on']);
  if (m.lastWakeAt) rows.push(['Last wake', clock(m.lastWakeAt)]);
  if (m.lastSleep) rows.push(['Last sleep', (m.lastSleep.kind || 'sleep') + ' at ' + clock(m.lastSleep.at) + ', asked for by ' + m.lastSleep.text]);
  if (m.thermalCount !== null && m.thermalDays) rows.push(['Heat', m.thermalCount + (m.thermalCount === 1 ? ' hibernate' : ' hibernates') + ' because of heat in ' + m.thermalDays + ' days']);
  rows.push(['Reported', clock(m.writtenAt)]);
  return rows;
}

// "14:10", or with the date when it is not today.
function machineClock(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '?';
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? time
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ' + time;
}

// Alert keys this page has seen, so each is announced once. null before the
// first answer: what is already wrong at page load is on the page to read, and
// is not news.
let machineSeen = null;

function renderMachine() {
  const strip = document.getElementById('machineStrip');
  const m = state.machine;
  const show = !!m && ['running', 'stopped', 'silent'].includes(m.state);
  strip.classList.toggle('hidden', !show);
  if (!show) return;

  // Text in place, never a rebuild of the <details>: it can be open, and its
  // summary can have the focus.
  const summary = document.getElementById('machineSummary');
  const line = '🐻 ' + machineHeadline(m, machineClock);
  if (summary.textContent !== line) summary.textContent = line;
  const rows = machineFacts(m, machineClock);
  const facts = document.getElementById('machineFacts');
  const sig = JSON.stringify(rows);
  if (facts.dataset.sig !== sig) {
    facts.dataset.sig = sig;
    facts.replaceChildren(...rows.map(([term, text]) => el('div', {}, [el('dt', { text: term }, []), el('dd', { text: text }, [])])));
  }

  const alerts = m.alerts || [];
  renderMachineAlerts(alerts.filter((a) => !state.hiddenAlerts.has(alertKey(a))));

  const fresh = machineSeen === null ? [] : alerts.filter((a) => !machineSeen.has(alertKey(a)));
  if (fresh.length) {
    document.getElementById('machineAnnounce').textContent = 'Laptop warning: ' + fresh.map((a) => a.text).join(' ');
    // Hibearnate shows its own notifications. That it is gone is the one thing
    // it cannot say, so this is the only one the page shows for it.
    const gone = fresh.find((a) => a.id === 'hibearnate-gone');
    if (gone) notifyMachine(gone);
  }
  machineSeen = new Set(alerts.map(alertKey));
}

function renderMachineAlerts(alerts) {
  const list = document.getElementById('machineAlerts');
  // The same guard as the project list: a rebuild takes the focus off a Hide
  // button, so there is none unless something changed.
  const sig = JSON.stringify(alerts);
  if (list.dataset.sig === sig) return;
  const active = document.activeElement;
  const focused = active && list.contains(active) ? active.dataset.alertKey : null;
  list.dataset.sig = sig;
  list.classList.toggle('hidden', !alerts.length);
  list.replaceChildren(...alerts.map((a) => {
    const hide = el('button', { type: 'button', class: 'small ghost', 'data-alert-key': alertKey(a), 'aria-label': 'Hide this warning: ' + a.text, text: 'Hide' }, []);
    hide.addEventListener('click', () => {
      state.hiddenAlerts.add(alertKey(a));
      savePrefs();
      renderMachine();
      // The button is gone. The next warning, or the line under the list.
      (document.querySelector('#machineAlerts button') || document.getElementById('machineSummary')).focus();
    });
    return el('li', { class: 'm-alert ' + (a.level === 'critical' ? 'critical' : 'warning') }, [
      el('span', { 'aria-hidden': 'true', text: a.level === 'critical' ? '⛔' : '⚠' }, []),
      el('span', { class: 'visually-hidden', text: a.level === 'critical' ? 'Problem:' : 'Warning:' }, []),
      el('span', { class: 'm-text', text: a.text }, []),
      hide,
    ]);
  }));
  if (focused) {
    const again = Array.from(list.querySelectorAll('button')).find((b) => b.dataset.alertKey === focused);
    (again || document.getElementById('machineSummary')).focus();
  }
}

function notifyMachine(alert) {
  if (!state.notify || typeof Notification === 'undefined' || Notification.permission !== 'granted' || document.hasFocus()) return;
  try {
    // The tag makes one notification of the ones from several open tabs.
    const n = new Notification('Hibearnate stopped', { body: alert.text, tag: 'machine-' + alert.id });
    n.onclick = () => window.focus();
  } catch (_) { /* notifications unavailable */ }
}

// The pages the strip links to, checked against Anthropic's docs and help
// center (2026-10-26); status.anthropic.com now 301s to status.claude.com.
// Constants rather than settings: they are the same for every account.
const PLAN_USAGE_URL = 'https://claude.ai/settings/usage';
const CONSOLE_USAGE_URL = 'https://platform.claude.com/usage';
const STATUS_URL = 'https://status.claude.com';

// An external link that says it opens a new tab in its accessible name, not
// only in a glyph a screen reader may skip. focusKey is what renderUsage()
// uses to put focus back on this link after the strip is rebuilt.
function sourceLink(href, text, label, focusKey) {
  return el('a', {
    class: 'u-source', href: href, target: '_blank', rel: 'noopener noreferrer',
    title: label, 'aria-label': label, 'data-focus-key': focusKey,
  }, [text + ' ↗']);
}

// ---------- settings dialog ----------

// Server-side settings (lib/settings.js): the usage poll, whether a session
// may mark itself ended (#33), the keep-awake columns (#42), and the frame
// rule (which pages may show the dashboard in a frame). One native <dialog> in index.html,
// reached from the topbar's ⚙ Settings and from the usage strip's ⚙ — the
// strip is hidden until usage data exists, so it cannot be the only door.
//
// The form is filled from a fresh GET on every open rather than from a cached
// copy, so a change saved from another tab (or, for the watched columns, from
// Hibearnate's tray menu) is what this one shows. The columns are read fresh
// too, not taken from state.columns, so the list and the ticks come from the
// same moment.
async function openSettings() {
  const dlg = document.getElementById('settingsDialog');
  if (dlg.open) return;
  const [r, rc, re] = await Promise.all([api('GET', '/api/settings'), api('GET', '/api/columns'), api('GET', '/api/extensions')]);
  const cur = (r.ok && r.json) || {};
  renderExtensionSettings(re.ok && re.json && Array.isArray(re.json.extensions) ? re.json : null);
  const columns = (rc.ok && rc.json && rc.json.columns) || state.columns;
  // The same fallback as the poll settings below: with no stored answer, show
  // the server's default (Working only), not an empty list that a Save would
  // then write as "never keep the laptop awake".
  const hb = cur.hibearnate && Array.isArray(cur.hibearnate.columns) ? cur.hibearnate.columns : ['working'];
  renderWatchedColumns(columns, hb, cur.hibearnate && cur.hibearnate.freshMinutes);
  const poll = cur.usagePoll || { enabled: false, intervalMs: 600000 };
  const selfEnd = cur.selfEnd || { enabled: false };
  document.getElementById('settingSelfEnd').checked = !!selfEnd.enabled;
  document.getElementById('settingUsagePoll').checked = !!poll.enabled;
  const interval = document.getElementById('settingUsageInterval');
  interval.value = String(poll.intervalMs);
  // A stored interval that is not one of the options (hand-edited file) would
  // leave the select blank; show the default instead of nothing.
  if (!interval.value) interval.value = '600000';
  // The frame rule. The server always answers with its merged settings, so
  // `sources` is the stored list or the default one; an empty list is a real
  // answer ("only the dashboard itself") and shows as an empty box. Only an
  // allow of exactly true reads as on, the same test the server makes.
  const framing = cur.framing || {};
  const frameOn = document.getElementById('settingFraming');
  const frameList = document.getElementById('settingFramingSources');
  frameOn.checked = framing.allow === true;
  frameList.value = (Array.isArray(framing.sources) ? framing.sources : [])
    .filter((s) => typeof s === 'string').join('\n');
  frameList.disabled = !frameOn.checked;
  frameList.removeAttribute('aria-invalid');
  document.getElementById('settingsError').textContent = '';
  dlg.showModal();
}

// The allowlist as the server wants it: one entry per non-blank line, with
// the line's outer spaces trimmed. Spaces inside an entry are left for the
// server to refuse, with the entry named, rather than silently joined.
function framingSources() {
  return document.getElementById('settingFramingSources').value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

// The freshness windows the dialog offers, in minutes, and the default for a
// column with none stored. MIRRORED from lib/settings.js FRESH_CHOICES and
// lib/hibearnate.js FRESH_MS: the server drops any other value, so an option
// added only here would be saved as "default" without a word.
const FRESH_CHOICES = [30, 60, 120, 180, 360, 720, 1440];
const FRESH_DEFAULT = 360;

function formatWindow(minutes) {
  if (minutes < 60) return minutes + ' minutes';
  const h = minutes / 60;
  return h === 1 ? '1 hour' : h + ' hours';
}

// The watched-column rows (issue #42): every column but Done, in board order,
// each with a checkbox (ticked when its key is in the stored list) and the
// window a card's last activity must fall in. Built only when the dialog
// opens, never by render(), so a board refresh cannot rebuild the list under
// a user who is ticking it. The column key rides on the inputs' data, and
// the label is text only (el() sets it with textContent).
//
// The select is disabled while its column is unticked: its value is kept and
// saved, but it does nothing then, and an enabled control that does nothing
// is a question nobody can answer by looking.
function renderWatchedColumns(columns, watched, freshMinutes) {
  const box = document.getElementById('settingHibearnateColumns');
  const keys = new Set(watched);
  const fresh = freshMinutes || {};
  box.replaceChildren(...columns
    .filter((c) => c.kind !== 'done')
    .map((c) => {
      const on = keys.has(c.key);
      const stored = FRESH_CHOICES.includes(fresh[c.key]) ? fresh[c.key] : FRESH_DEFAULT;
      const sel = el('select', {
        class: 'st-window',
        'data-key': c.key,
        'aria-label': 'Activity window for ' + c.label,
        disabled: on ? null : '',
      }, FRESH_CHOICES.map((m) => el('option', { value: String(m), selected: m === stored ? '' : null, text: 'Last ' + formatWindow(m) })));
      const tick = el('input', {
        type: 'checkbox', name: 'hibearnateColumn', value: c.key, checked: on ? '' : null,
        onchange: (e) => { sel.disabled = !e.target.checked; },
      });
      return el('div', { class: 'st-col-row' }, [
        el('label', { class: 'st-check' }, [tick, el('span', { text: c.label })]),
        sel,
      ]);
    }));
}

function checkedWatchedColumns() {
  return Array.from(document.querySelectorAll('#settingHibearnateColumns input[name="hibearnateColumn"]'))
    .filter((i) => i.checked)
    .map((i) => i.value);
}

// Only windows that differ from the default are stored, so data/settings.json
// names the columns the user actually changed.
function watchedWindows() {
  const out = {};
  for (const sel of document.querySelectorAll('#settingHibearnateColumns select.st-window')) {
    const m = parseInt(sel.value, 10);
    if (m !== FRESH_DEFAULT) out[sel.dataset.key] = m;
  }
  return out;
}

// ----- extensions in the settings dialog (issue #68) -----

// The names that were turned on when the dialog opened, sorted and joined.
// The save compares its own list with this to know whether to reload.
let settingsExtensionsOn = '';
// Whether the dialog got the list of extensions when it opened. When it did
// not, the rows are not drawn, and a Save must leave the extension settings
// alone: three empty lists read from an empty dialog would turn every
// extension off and clear what the user allowed each one.
let settingsExtensionsRead = false;
// The three lists as the dialog drew them when it opened, as one string (see
// extensionListsKey()). A Save sends the lists only when the user changed a
// box, so only when they differ from this. The lists say which code may run
// and what it may read and change; a dialog that was opened before another
// tab turned an extension off used to send its old lists back with ANY save,
// a changed poll interval included, and turn the extension on again with
// nobody having chosen that (PR #78 review, round 2).
let settingsExtensionsAsOpened = '';
// While true, refresh() does not reload the page for an extension that went
// away. The settings dialog reloads for that itself, and it can have something
// to say first (issue #79). Two times need this: while the save is on its way,
// because the server sends the 'changed' event before its answer, and the
// refresh that follows could reload before the message is kept for the next
// load; and while the dialog stays open with a message that no
// sessionStorage could carry over.
let holdExtensionReload = false;

// One row per folder the server found: a box to turn it on, what it says it
// is, what it reads from the server's environment, why it stopped (if it
// did), and the two things the user can allow it. Built when the dialog
// opens, like the watched-column rows above. Every string here comes from an
// extension's own manifest, so all of it goes in as text (el() sets
// textContent), never as markup.
function renderExtensionSettings(data) {
  settingsExtensionsRead = !!data;
  if (!data) {
    settingsExtensionsOn = '';
    settingsExtensionsAsOpened = '';
    document.getElementById('settingExtensionList').replaceChildren();
    document.getElementById('settingExtensionSections').replaceChildren();
    document.getElementById('settingExtensionsHint').textContent = 'The list of extensions could not be read. Save changes the other settings and leaves the extensions as they are.';
    return;
  }
  const rows = data.extensions.filter((x) => x && typeof x.name === 'string');
  settingsExtensionsOn = rows.filter((x) => x.enabled).map((x) => x.name).sort().join(',');
  const dir = typeof data.dir === 'string' ? data.dir : '';
  document.getElementById('settingExtensionsHint').textContent = rows.length
    // What the hint must not let anyone assume: the two "Let …" boxes are a
    // limit on what the extension's SERVER code gets through its api. They
    // are not a limit on its page script, and cannot be: client.js is a
    // same-origin script, so it can fetch /api/issues, or post a move to
    // Done, exactly as this file does. Turning an extension on is the one
    // decision that covers its page code, and the hint says so.
    ? 'An extension is a folder in ' + (dir || 'the extensions folder') + '. It does not run until you turn it on. Turn on only code that you trust: its server code runs with the same rights as the dashboard, and its page code can read all that this page shows and make each change that your buttons can make. The two "Let" boxes limit the server code only. The page reloads when you turn one on or off.'
    : 'No extension is installed. An extension is a folder in ' + (dir || 'the extensions folder') + '.';
  document.getElementById('settingExtensionList').replaceChildren(...rows.map((x) => {
    const descId = 'extDesc-' + x.name;
    const on = el('input', { type: 'checkbox', name: 'extensionOn', value: x.name, checked: x.enabled ? '' : null, 'aria-describedby': descId });
    const grants = [];
    if (x.hasServer) {
      const security = el('input', { type: 'checkbox', name: 'extensionSecurity', value: x.name, checked: x.readSecurity ? '' : null, disabled: x.enabled ? null : '' });
      const write = el('input', { type: 'checkbox', name: 'extensionWrite', value: x.name, checked: x.write ? '' : null, disabled: x.enabled ? null : '' });
      // Disabled while the extension is off, like the activity windows: the
      // ticks are kept and saved, but they do nothing then.
      on.addEventListener('change', () => { security.disabled = !on.checked; write.disabled = !on.checked; });
      grants.push(
        el('label', { class: 'st-check' }, [security, el('span', { text: 'Let ' + (x.title || x.name) + ' read security items' })]),
        el('label', { class: 'st-check' }, [write, el('span', { text: 'Let ' + (x.title || x.name) + ' change cards and items by itself (never to Done)' })]),
      );
    }
    const secrets = Array.isArray(x.secrets) ? x.secrets.filter((s) => s && typeof s.name === 'string') : [];
    const about = [x.description || 'No description.'];
    if (secrets.length) {
      about.push(' Reads from the server\'s environment: ' +
        secrets.map((s) => s.name + (s.set ? ' (set)' : ' (not set)')).join(', ') + '.');
    }
    return el('div', { class: 'st-ext' }, [
      el('label', { class: 'st-check' }, [on, el('span', { class: 'st-ext-title', text: (x.title || x.name) + (x.version ? ' ' + x.version : '') })]),
      el('p', { class: 'pe-hint', id: descId, text: about.join('') }),
      x.error ? el('p', { class: 'st-ext-error', text: (x.enabled ? 'Stopped after an error: ' : 'Cannot run: ') + x.error + (x.enabled ? ' Turn it off, save, and turn it on again to retry.' : '') }) : null,
      grants.length ? el('div', { class: 'st-ext-grants' }, grants) : null,
    ]);
  }));

  // The groups the running extensions draw for their own settings. A draw
  // that throws leaves a line saying so in place of the group: the dialog,
  // and every other setting in it, must still open.
  document.getElementById('settingExtensionSections').replaceChildren(...ext.settings.map((s) => {
    const box = el('div', { class: 'st-ext-box' }, []);
    try { s.render(box); } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[extension ' + s.name + '] its settings failed to draw.', err);
      box.replaceChildren(el('p', { class: 'st-ext-error', text: 'These settings could not be shown.' }));
    }
    return el('fieldset', { class: 'st-group st-ext-section' }, [el('legend', { text: s.title }), box]);
  }));
  // Read back from the boxes just drawn, with the function Save uses, so the
  // two can only differ by what the user changed.
  settingsExtensionsAsOpened = extensionListsKey(extensionSettingsValue());
}

function extensionSettingsValue() {
  const ticked = (name) => Array.from(document.querySelectorAll('#settingExtensionList input[name="' + name + '"]'))
    .filter((i) => i.checked).map((i) => i.value);
  return { enabled: ticked('extensionOn'), readSecurity: ticked('extensionSecurity'), write: ticked('extensionWrite') };
}

// The three lists as one string, whatever order the rows are in.
function extensionListsKey(lists) {
  return ['enabled', 'readSecurity', 'write'].map((key) => lists[key].slice().sort().join(',')).join('|');
}

// Ask each extension to save its own group. '' when all of them did, else the
// first error as a sentence for the dialog's alert. save() answers nothing
// (saved) or a string (why not); a throw or a rejection counts as a failure.
//
// `staysOn` is the set of extension names that are still ticked. The group of
// an extension the user is turning off is not saved, and so cannot fail: its
// error used to stop the whole save, which meant an extension whose save
// always failed could not be turned off from this dialog at all, and held up
// every other setting with it (PR #78 review). An extension that stays on is
// still asked, and its error still stops the save, so the user sees it.
async function saveExtensionSections(staysOn) {
  for (const s of ext.settings) {
    if (typeof s.save !== 'function') continue;
    if (staysOn && !staysOn.has(s.name)) continue;
    try {
      const problem = await s.save();
      if (typeof problem === 'string' && problem) return s.title + ': ' + problem;
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[extension ' + s.name + '] its settings failed to save.', err);
      return 'Could not save the ' + s.title + ' settings.';
    }
  }
  return '';
}

// ----- a save that did not reach the file (issue #79) -----

// The server took the settings and could not write data/settings.json. The
// sentence says both halves: what is true now, and what will happen at the
// next start, when a permission or an extension the user has just turned off
// comes back. The code (EPERM, ENOSPC, …) is what to search for.
function settingsNotSavedText(code) {
  return 'The settings are in effect now, but the server could not write the file data/settings.json' +
    (typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? ' (' + code + ')' : '') +
    '. The old settings come back when the server restarts. Correct the problem with the file, then save the settings again.';
}

// A notice in the page's header, for a message the settings dialog cannot
// show: after a save that turned an extension on or off, the page loads again
// and the dialog is gone. The dialog is not opened again for it, because the
// extensions draw their groups in it when it opens, and right after a load
// their scripts have not run yet; a Save would then ask groups that were never
// drawn.
const NOTICE_KEY = 'claude-board-notice';

function showPageNotice(text) {
  document.getElementById('pageNotice').classList.toggle('hidden', !text);
  document.getElementById('pageNoticeText').textContent = text;
}

// Keep a notice for the next load of this tab. False when the browser has no
// sessionStorage for this page.
function keepPageNotice(text) {
  try { sessionStorage.setItem(NOTICE_KEY, text); return true; } catch (_) { return false; }
}

(function wirePageNotice() {
  document.getElementById('pageNoticeClose').addEventListener('click', () => {
    showPageNotice('');
    // The button that had focus is hidden now.
    document.getElementById('settingsOpen').focus();
  });
  let kept = '';
  try {
    kept = sessionStorage.getItem(NOTICE_KEY) || '';
    sessionStorage.removeItem(NOTICE_KEY);
  } catch (_) { /* no storage: nothing was kept */ }
  // A moment after the load, so that a screen reader sees the text arrive in
  // the alert and says it. Text that is there from the start is not announced.
  if (kept) setTimeout(() => showPageNotice(kept), 300);
})();

(function wireSettingsDialog() {
  const dlg = document.getElementById('settingsDialog');
  document.getElementById('settingsOpen').addEventListener('click', openSettings);
  document.getElementById('settingsCancel').addEventListener('click', () => dlg.close());
  document.getElementById('settingsClose').addEventListener('click', () => dlg.close());
  const frameOn = document.getElementById('settingFraming');
  const frameList = document.getElementById('settingFramingSources');
  frameOn.addEventListener('change', () => { frameList.disabled = !frameOn.checked; });
  document.getElementById('settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault(); // method=dialog would close before the save is known to have worked
    const err = document.getElementById('settingsError');
    err.textContent = '';
    frameList.removeAttribute('aria-invalid');
    // null when the list could not be read: the key is then left out of the
    // POST (JSON.stringify drops an undefined value), and the server's
    // one-level merge keeps the stored lists.
    const extensionLists = settingsExtensionsRead ? extensionSettingsValue() : null;
    // Each extension that stays on saves its own group first, through its
    // own route. One that is being turned off is not asked (see
    // saveExtensionSections()).
    const extError = extensionLists ? await saveExtensionSections(new Set(extensionLists.enabled)) : '';
    if (extError) { err.textContent = extError; return; }
    // Sent only when the user changed a box of the list in this dialog (see
    // settingsExtensionsAsOpened). Left out, the server keeps what it has,
    // which can be newer than what this dialog shows.
    const extensionsChanged = !!extensionLists && extensionListsKey(extensionLists) !== settingsExtensionsAsOpened;
    const patch = {
      extensions: extensionsChanged ? extensionLists : undefined,
      usagePoll: {
        enabled: document.getElementById('settingUsagePoll').checked,
        intervalMs: parseInt(document.getElementById('settingUsageInterval').value, 10),
      },
      selfEnd: { enabled: document.getElementById('settingSelfEnd').checked },
      hibearnate: { columns: checkedWatchedColumns(), freshMinutes: watchedWindows() },
      // The list only while the box is ticked. Unticked, the list is disabled,
      // and a refused entry there would be an error the user cannot fix
      // without ticking the box again; the server's one-level merge keeps the
      // stored list when `sources` is absent.
      framing: frameOn.checked ? { allow: true, sources: framingSources() } : { allow: false },
    };
    let r;
    // Nothing between the end of this wait and the decision below waits again,
    // so no refresh can run in between. Put back, not cleared: an earlier Save
    // can have left the dialog open with a message, and this one can be refused.
    const held = holdExtensionReload;
    holdExtensionReload = true;
    try { r = await api('POST', '/api/settings', patch); } finally { holdExtensionReload = held; }
    if (!r.ok) {
      err.textContent = 'Could not save the settings' + (r.json && r.json.error ? ': ' + r.json.error : '.');
      // A refused frame entry: mark the list, so a screen reader names the
      // field that needs the change when focus goes back to it. The alert
      // above has already said which entry, and focus stays on Save, as for
      // every other failed save in this dialog.
      if (r.json && r.json.field === 'framing') frameList.setAttribute('aria-invalid', 'true');
      return;
    }
    // '' when the file was written, which also ends an earlier notice: the
    // whole settings object is written each time, so that change is saved too.
    const notSaved = r.json && r.json.saveError ? settingsNotSavedText(r.json.saveError) : '';
    showPageNotice('');
    const reloads = !!extensionLists && extensionLists.enabled.slice().sort().join(',') !== settingsExtensionsOn;
    if (notSaved && !(reloads && keepPageNotice(notSaved))) {
      // The dialog stays open with the message. What it shows is in effect, so
      // a second Save compares with this one (see settingsExtensionsAsOpened).
      err.textContent = notSaved;
      if (extensionsChanged) settingsExtensionsAsOpened = extensionListsKey(extensionLists);
      // Only with no sessionStorage: the reload waits until the message is
      // read, also the one a refresh would do for an extension that is off now.
      if (reloads) {
        holdExtensionReload = true;
        dlg.addEventListener('close', () => location.reload(), { once: true });
      }
      refresh();
      return;
    }
    dlg.close();
    // An extension was turned on or off: its page files are loaded by a
    // <script> element, and a script that has run cannot be taken back out.
    // Reloading is the only way to drop the code of one that was turned off
    // (the issue's "removes all of its code from the page"), and the simplest
    // way to load one that was turned on.
    if (reloads) {
      location.reload();
      return;
    }
    // The keep-awake marks in the column headers follow the saved setting.
    // The server also pushes an SSE event, but this tab need not wait for it.
    refresh();
  });
  // The ⚙ in the usage strip is rebuilt on every usage render, so the
  // browser's own focus return lands on a detached node; fall back to the
  // topbar button, which is permanent.
  dlg.addEventListener('close', () => {
    if (document.activeElement === document.body || !document.activeElement) {
      document.getElementById('settingsOpen').focus();
    }
  });
})();

// ---------- desktop notifications ----------

// Toast when an EXISTING card moves into Needs Input / Ready for Review.
// prevColumns is null on the first refresh, so a page load never notifies.
function notifyColumnChanges() {
  const cards = state.cards;
  if (prevColumns !== null && state.notify &&
      typeof Notification !== 'undefined' && Notification.permission === 'granted' &&
      !document.hasFocus()) {
    for (const card of cards) {
      const before = prevColumns.get(card.id);
      if (!before || before === card.column) continue;
      if (card.column !== 'needs_input' && card.column !== 'task_completed') continue;
      try {
        const n = new Notification(labelOf(card.column) + ': ' + (card.projectLabel || ''), {
          body: card.headline || card.autoTitle || card.id,
          tag: card.id, // collapses repeat toasts for the same card
        });
        n.onclick = () => window.focus();
      } catch (_) { /* notifications unavailable */ }
    }
  }
  // Rebuild unconditionally so toggling notify on later has a clean baseline.
  prevColumns = new Map(cards.map((c) => [c.id, c.column]));
}

// ---------- view controls ----------

// Move every card in the Done column into the archive.
//
// "Dump done → archive" is store-wide: store.archiveAllDone() takes every card
// in the Done column, in every project, whatever the board is filtered to.
// Nothing about the button says so, and since it moved up into the top row it
// can be pressed from Projects and Archive, where #boardToolbar is hidden and
// the active filters are off screen entirely.
//
// This check used to look only at the Session filter, and counted against
// state.cards. Both were wrong in the same direction — they understate the
// sweep:
//   * state.cards is the PROJECT-FILTERED payload (refresh() sends ?project=,
//     the server answers through store.listCards()). Filtered to one project it
//     cannot even see the other projects' done cards, so the figure it produced
//     was a fraction of what the button archived.
//   * the Command filter narrows the board too and was never consulted.
//   * with Session on "Any state" — the default, and persisted — no prompt
//     appeared at all.
//
// So: confirm whenever any filter is in force, and state the real figure. Each
// filter narrows what the board represents while leaving the action alone. With
// no filter active the button is unambiguous (everything done, everywhere) and
// stays one press, which is the property the old Session-only check existed to
// protect.
//
// The honest total is state.counts.done, which store.counts() computes over the
// whole board and ships on every /api/board response. It is NOT affected by
// ?project=, which is exactly why it is the figure to quote here.
async function archiveDone() {
  const doneCol = state.columns.find((c) => c.kind === 'done');
  const active = [];
  if (state.project || state.projectMatch) active.push('Project');
  if (state.life) active.push('Session');
  if (state.cmd) active.push('Command');

  const total = state.counts && Number.isFinite(state.counts.done) ? state.counts.done : null;

  // How many of those the board can actually account for, under every filter in
  // force. state.cards is already project-scoped by the fetch for a single
  // project; the "All matching …" form, and Session and Command, are applied
  // here the same way render() applies them.
  const scoped = doneCol
    ? state.cards.filter((c) => c.column === doneCol.key &&
        cardMatchesProjectText(c, state.projectMatch) &&
        (!state.life || sessionState(c) === state.life) &&
        matchesCommandFilter(c)).length
    : 0;

  // Prompt only when a filter is actually hiding part of the sweep, which is
  // the property the old Session-only check had and worth keeping: a filter
  // that happens to cover every done card understates nothing, and a prompt
  // reading "it covers only 76" out of 76 is just noise.
  //
  // total === 0 means there is nothing to sweep at all. A null total (no
  // successful board fetch yet) still prompts — it cannot prove the figures
  // agree — and does so without quoting a number it cannot stand behind.
  if (active.length && total !== 0 && scoped !== total) {
    const headline = total == null
      ? 'Archive every done card?'
      : 'Archive ' + total + ' done card' + (total === 1 ? '' : 's') + '?';
    if (!confirm(
      headline + '\n\n' +
      'This sweeps the whole store — every card in “' +
      (doneCol ? doneCol.label : 'Done') + '”, in every project.\n\n' +
      'Your active ' + (active.length === 1 ? 'filter' : 'filters') +
      ' (' + active.join(', ') + ') ' +
      (active.length === 1 ? 'does' : 'do') + ' not limit it: ' +
      (active.length === 1 ? 'it covers' : 'they cover') + ' only ' + scoped + '.'
    )) return;
  }
  await api('POST', '/api/archive-done');
  refresh();
}

// Expand every visible card, or collapse them all.
function setAllExpanded(expand) {
  if (expand) {
    const visibleDone = state.showDone;
    state.cards.forEach((c) => {
      if (c.column === 'done' && !visibleDone) return;
      state.expanded.add(c.id);
    });
  } else {
    state.expanded.clear();
  }
  savePrefs();
  render();
}

// ---------- wiring ----------

loadPrefs();

// The project combobox. The keyboard contract is the ARIA 1.2 pattern: arrows
// move a virtual cursor (aria-activedescendant) while real focus stays in the
// input, Enter commits, Escape backs out without committing, Tab leaves.
const projectComboEl = document.getElementById('projectCombo');
const projectInputEl = document.getElementById('projectFilter');

projectInputEl.addEventListener('input', () => {
  combo.typing = true;
  combo.query = projectInputEl.value;
  // First match highlighted, so Enter after typing does the obvious thing.
  combo.active = 0;
  if (!combo.open) openCombo(true); else renderComboList();
});

projectInputEl.addEventListener('mousedown', () => {
  // Toggle on click, like the native <select> this replaced.
  if (combo.open) closeCombo(); else openCombo(false);
});

projectInputEl.addEventListener('keydown', (e) => {
  // Arrows only. The folder menu's handler (showPathMenu) also binds Home and
  // End to its first and last item, which is right for a menu of buttons —
  // here the same keys belong to the TEXT, and swallowing them would leave no
  // way to get the caret to the start of a typed path. The APG says the same:
  // in an editable combobox Home/End act on the field, not on the listbox.
  // Nothing is lost, because the arrow keys wrap.
  const nav = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (nav) {
    e.preventDefault();
    if (!combo.open) { openCombo(false); return; }
    if (!combo.items.length) return;
    combo.active = (combo.active + nav + combo.items.length) % combo.items.length;
    combo.scrollToActive = true;
    renderComboList();
    return;
  }
  if (e.key === 'Enter') {
    if (!combo.open || combo.active < 0) return;
    e.preventDefault();
    comboChoose(combo.active);
    return;
  }
  if (e.key === 'Escape') {
    // Only swallow the key when there was a popup to dismiss; otherwise leave
    // it for anything else on the page that listens for it.
    if (!combo.open) return;
    e.preventDefault();
    closeCombo();
    return;
  }
  if (e.key === 'Tab' && combo.open) closeCombo();
});

document.getElementById('projectFilterToggle').addEventListener('mousedown', (e) => {
  e.preventDefault();   // keep focus in the input rather than moving it here
  if (combo.open) closeCombo(); else openCombo(false);
  projectInputEl.focus();
});

// focusout on the wrapper, not blur on the input: focus moving to the ▾ button
// is still inside the control. relatedTarget is null when the window itself
// loses focus, which should also close it.
projectComboEl.addEventListener('focusout', (e) => {
  if (e.relatedTarget && projectComboEl.contains(e.relatedTarget)) return;
  if (combo.open) closeCombo();
  else syncComboInput();   // typed text that never opened a list must not linger
});

document.addEventListener('mousedown', (e) => {
  if (!combo.open || projectComboEl.contains(e.target)) return;
  closeCombo();
}, true);

document.getElementById('resetFilters').addEventListener('click', resetFilters);

const lifeFilterEl = document.getElementById('lifeFilter');
lifeFilterEl.value = state.life;
// render(), not refresh(): the filter is purely client-side, so there is
// nothing to re-fetch and the board updates instantly.
lifeFilterEl.addEventListener('change', (e) => { state.life = e.target.value; savePrefs(); render(); });
const cmdFilterEl = document.getElementById('cmdFilter');
cmdFilterEl.value = state.cmd;
cmdFilterEl.addEventListener('change', (e) => { state.cmd = e.target.value; savePrefs(); render(); });
const showDoneEl = document.getElementById('showDone');
showDoneEl.checked = state.showDone;
// render() re-renders the project dropdown too, so its counts follow the toggle
// without a refetch.
showDoneEl.addEventListener('change', (e) => { state.showDone = e.target.checked; savePrefs(); render(); });
const fillWidthEl = document.getElementById('fillWidth');
fillWidthEl.checked = state.fillWidth;
fillWidthEl.addEventListener('change', (e) => { state.fillWidth = e.target.checked; savePrefs(); render(); });
const boardSortEl = document.getElementById('boardSort');
boardSortEl.value = state.boardSort;
// render(), not refresh(): every date the sort reads is already on the cards
// this tab holds, so there is nothing to re-fetch.
boardSortEl.addEventListener('change', (e) => {
  state.boardSort = e.target.value;
  savePrefs();
  announceSort();
  render();
});
const boardSortDirEl = document.getElementById('boardSortDir');
// Painted here as well as in render(): the board's first fetch can fail (the
// server still starting), and until one lands this button would otherwise be
// an empty, focusable control with no accessible name.
syncBoardSortDir();
boardSortDirEl.addEventListener('click', () => {
  state.boardSortDir = state.boardSortDir === 'asc' ? 'desc' : 'asc';
  savePrefs();
  announceSort();
  render();
});
document.getElementById('expandAll').addEventListener('click', () => setAllExpanded(true));
document.getElementById('collapseAll').addEventListener('click', () => setAllExpanded(false));
document.getElementById('addColumn').addEventListener('click', addColumn);
// ---------- view tabs ----------
//
// Board, Projects and Archive are three panels in one slot. This is a real
// tablist rather than three buttons that toggle a class, which buys three
// things a plain button row does not give you:
//
//   * a screen reader announces "Projects, tab, 2 of 3" and knows the panel
//     below belongs to it (aria-controls / aria-labelledby),
//   * arrow keys move between tabs and Tab leaves the group entirely, because
//     only the selected tab is in the page's tab order (roving tabindex),
//   * aria-selected states which view you are looking at, so the answer does
//     not depend on noticing a colour.
//
// Activation follows focus (the APG default): arrowing to a tab selects it.
// The cost of a wrong guess is one local fetch, which is not the "significant
// cost" that would call for manual activation.
const TABS = [
  { view: 'board', tab: 'tabBoard', panel: 'boardView' },
  { view: 'projects', tab: 'tabProjects', panel: 'projectsSection' },
  { view: 'archive', tab: 'tabArchive', panel: 'archiveSection' },
  { view: 'issues', tab: 'tabIssues', panel: 'issuesSection' },
];

function setView(which) {
  const next = TABS.some((t) => t.view === which) ? which : 'board';
  state.view = next;

  TABS.forEach((t) => {
    const tab = document.getElementById(t.tab);
    const on = t.view === next;
    tab.setAttribute('aria-selected', on ? 'true' : 'false');
    // Roving tabindex: exactly one tab is reachable with Tab, so the tablist
    // is one stop on the way through the page rather than three.
    tab.tabIndex = on ? 0 : -1;
    document.getElementById(t.panel).classList.toggle('hidden', !on);
  });

  // The board filters act on the board and nothing else, so they go away with
  // it rather than sitting above a view they cannot filter.
  document.getElementById('boardToolbar').classList.toggle('hidden', next !== 'board');
  // Selection mode goes with it: the bar acts on board cards, and a selection
  // left behind on another tab would come back acting on cards from before.
  if (next !== 'board' && state.selecting) {
    state.selecting = false;
    state.selected.clear();
    bulkSay('');
    syncBulkBar();
  }

  // The folder menu hangs off document.body, so switching view would otherwise
  // leave it floating over a panel its anchor no longer belongs to.
  closePathMenu();
  // The board's scrollbar goes and comes with the board, now and not at the
  // browser's next frame (when the ResizeObserver would say so).
  syncBoardScroll();
  savePrefs();

  if (next === 'projects') refreshProjectRows();
  if (next === 'archive') refreshArchive();
  if (next === 'issues') {
    // Sync the filter controls to the remembered values here, because the
    // wiring ran before loadPrefs(). The status select is synced when its
    // options arrive (renderIssueStatusFilter).
    document.getElementById('issueKind').value = state.issueKind;
    document.getElementById('issueBounty').value = state.issueBounty;
    document.getElementById('issueCve').value = state.issueCve;
    document.getElementById('issueSort').value = state.issueSort;
    syncIssueLayoutButtons();
    refreshIssues();
  }
  // An extension's tab (issue #68): the core shows and hides its panel like
  // any other, and tells the extension the tab is now in front.
  const shown = TABS.find((t) => t.view === next);
  if (shown && typeof shown.onShow === 'function') {
    try { shown.onShow(); } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[extension] a tab failed to draw.', err);
    }
  }
}

// The count beside each tab label. Board is the number of cards actually
// rendered — after Show done and both filters — because that is what the tab
// leads to; Projects and Archive are whole-store totals from /api/board, so
// they stay live without either view being fetched.
function renderTabCounts(boardVisible) {
  const put = (id, n) => {
    const node = document.getElementById(id);
    if (node) node.textContent = (n == null) ? '' : String(n);
  };
  put('tabCountBoard', boardVisible);
  put('tabCountProjects', state.counts ? state.counts.projects : null);
  put('tabCountArchive', state.counts ? state.counts.archive : null);
  put('tabCountIssues', state.counts && state.counts.issues != null ? state.counts.issues : null);
}

// A tab the user picks, by pointer or by key. It also ends the wait for a
// remembered extension tab (issue #68): once the user has chosen a view, a
// late-loading extension must not pull them to another one.
function chooseView(view) {
  ext.wantedView = '';
  setView(view);
}

TABS.forEach((t) => {
  document.getElementById(t.tab).addEventListener('click', () => chooseView(t.view));
});

document.querySelector('.tabs').addEventListener('keydown', (e) => {
  const move = { ArrowRight: 1, ArrowLeft: -1, Home: 'first', End: 'last' }[e.key];
  if (!move) return;
  e.preventDefault();
  ext.wantedView = '';
  // Derive the starting point from focus, not from state: they agree under
  // activation-follows-focus, but focus is the thing the key is acting on.
  const at = TABS.findIndex((t) => document.getElementById(t.tab) === document.activeElement);
  const from = at === -1 ? TABS.findIndex((t) => t.view === state.view) : at;
  const to = move === 'first' ? 0
    : move === 'last' ? TABS.length - 1
    : (from + move + TABS.length) % TABS.length;
  setView(TABS[to].view);
  document.getElementById(TABS[to].tab).focus();
});

setView(state.view);

// Sorting and searching the projects table are both client-side over the rows
// already fetched — there is one row per project ever opened, which is a list
// small enough that a round trip would only add latency.
document.querySelectorAll('.projects-table .th-sort').forEach((btn) => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.sort;
    if (state.projectSort === key) {
      // Same column again: flip it. This is what makes "sortable" mean sortable
      // rather than "sorted one way I don't get to choose".
      state.projectSortDir = state.projectSortDir === 'asc' ? 'desc' : 'asc';
    } else {
      state.projectSort = key;
      state.projectSortDir = PROJECT_SORT_DEFAULT_DIR[key];
    }
    savePrefs();
    renderProjects();
  });
});

const projectSearchEl = document.getElementById('projectSearch');
projectSearchEl.value = state.projectQuery;
projectSearchEl.addEventListener('input', (e) => {
  state.projectQuery = e.target.value;
  renderProjects();
});
projectSearchEl.addEventListener('keydown', (e) => {
  // Escape clears the box. type=search gives this natively in some browsers and
  // not others; doing it here makes it the same everywhere.
  if (e.key !== 'Escape' || !projectSearchEl.value) return;
  e.preventDefault();
  projectSearchEl.value = '';
  state.projectQuery = '';
  renderProjects();
});
document.getElementById('archiveDone').addEventListener('click', archiveDone);

// Selection mode (issue #34). The aria-disabled buttons no-op through
// bulkAct()'s empty-selection check, which also says why in the live region.
document.getElementById('selectToggle').addEventListener('click', () => setSelecting(!state.selecting));
// Mark done is a bulk move to the Done column, found by kind as archiveDone()
// finds it rather than by its 'done' key. No server route of its own: the
// per-card button's /done is moveCard(id, 'done', false), which is exactly what
// Store.bulk() does for each id, and /api/bulk already passes the write gate.
// The result line is the Move one ("Moved 5 cards to Done (2 already there)."),
// and with Show done off the prune in render() keeps it when the moved cards
// drop out of the selection.
document.getElementById('bulkDone').addEventListener('click', () => {
  if (!state.selected.size) { bulkSay('Select one or more cards first.'); return; }
  const doneCol = state.columns.find((c) => c.kind === 'done');
  if (!doneCol) { bulkSay('Nothing changed: this board has no Done column.'); return; }
  bulkAct('move', doneCol.key);
});
document.getElementById('bulkEnd').addEventListener('click', () => bulkAct('end'));
document.getElementById('bulkArchive').addEventListener('click', () => bulkAct('archive'));
document.getElementById('bulkMove').addEventListener('click', () => bulkAct('move'));
document.getElementById('bulkAll').addEventListener('click', () => {
  shownCardIds.forEach((id) => state.selected.add(id));
  bulkSay(plural(state.selected.size, 'card') + ' selected.');
  render();
});
document.getElementById('bulkClear').addEventListener('click', () => {
  if (!state.selected.size) { bulkSay('Nothing is selected.'); return; }
  state.selected.clear();
  bulkSay('Selection cleared.');
  render();
});
// Escape anywhere in the bar, or on a card's checkbox, leaves selection mode —
// the way out a keyboard user would try first. Not while the Move list is
// open: there Escape belongs to the <select>.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !state.selecting) return;
  const t = e.target;
  const inBar = t && t.closest && t.closest('#bulkBar');
  const onBox = t && t.classList && t.classList.contains('card-select');
  if (!inBar && !onBox) return;
  if (t.tagName === 'SELECT') return;
  e.preventDefault();
  setSelecting(false);
  document.getElementById('selectToggle').focus();
});

// Notifications opt-in: permission is requested only from this explicit
// gesture, never on page load.
const notifyEl = document.getElementById('notifyToggle');
notifyEl.checked = state.notify && typeof Notification !== 'undefined' && Notification.permission === 'granted';
state.notify = notifyEl.checked;
notifyEl.addEventListener('change', async (e) => {
  if (!e.target.checked) { state.notify = false; savePrefs(); return; }
  if (typeof Notification === 'undefined') { e.target.checked = false; return; }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') { e.target.checked = false; state.notify = false; savePrefs(); return; }
  state.notify = true;
  savePrefs();
});

// ---------- extensions (issue #68) ----------
//
// An extension's page file is /ext/<name>/client.js, a same-origin script
// that loadExtensions() adds after this file has run. It starts with
//
//   Dashboard.extend('<name>', (api) => { … });
//
// and does everything through `api`. The hooks that put something INSIDE the
// board or an issue item (cardBadge, issueBadge on the closed row,
// issueSection in the open item) return nodes that the core places while it
// renders; the hooks that add something BESIDE them (a tab, a
// side panel, a group in ⚙ Settings) get an element of their own that the
// core never rebuilds. That split is what the re-render rule in CLAUDE.md
// comes to for an extension: it never has to fight render() for a node.
//
// The registry itself (`ext`) is declared near the top of the file.

// Read a POST's server-sent events with fetch(). Not an EventSource: the page
// keeps exactly one of those for the whole origin (see "live updates" below),
// and an EventSource cannot POST. The connection lasts only as long as the
// extension's route keeps the stream open. Resolves { ok, status, json }: ok
// is true when the stream was read to its end, and json is the body of an
// answer that was not a stream (a 403, a 400 with an error).
async function readEventStream(path, body, onEvent, signal) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
    signal: signal,
  });
  if (!res.ok || (res.headers.get('content-type') || '').indexOf('text/event-stream') !== 0 || !res.body) {
    let json = null;
    try { json = await res.json(); } catch (_) { /* no JSON body */ }
    return { ok: false, status: res.status, json: json };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    pending += decoder.decode(part.value, { stream: true });
    let at = pending.indexOf('\n\n');
    while (at !== -1) {
      const block = pending.slice(0, at);
      pending = pending.slice(at + 2);
      at = pending.indexOf('\n\n');
      let event = 'message';
      let data = '';
      block.split('\n').forEach((line) => {
        if (line.slice(0, 7) === 'event: ') event = line.slice(7);
        else if (line.slice(0, 6) === 'data: ') data += line.slice(6);
      });
      let parsed;
      try { parsed = JSON.parse(data); } catch (_) { continue; }
      // A handler that throws must not end the read: the rest of the stream
      // still has to be drained, or the connection stays open.
      try { onEvent(event, parsed); } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[extension] a stream handler failed.', err);
      }
    }
  }
  return { ok: true, status: res.status, json: null };
}

// ----- side panels -----
//
// A panel sits at the right edge, beside whichever view is showing, and stays
// open while the board under it refreshes (it lives in #sidePanels, outside
// <main>). One at a time. It is a complementary landmark (<aside>) named by
// its heading, opened by a toggle button in the top bar that says whether it
// is open (aria-expanded). It is not a dialog: the board stays usable, so
// focus is not trapped, and Escape inside the panel closes it and returns
// focus to the button.

// The width at which the panel stops sitting beside the page and covers it
// (the same number as the media query in styles.css; change both together).
const SIDE_COVERS = window.matchMedia('(max-width: 900px)');
// What the panel covers at that width: everything on the page but the panel
// itself and the dialogs (which open in the top layer, above it).
const SIDE_BEHIND = ['.skip-link', 'header.topbar', '#usageStrip', '#machineStrip', '#viewPanels'];

function syncSidePanels() {
  ext.panels.forEach((p) => {
    const open = p.key === ext.openPanel;
    p.aside.classList.toggle('hidden', !open);
    p.button.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  document.body.classList.toggle('side-open', !!ext.openPanel);
  // While the panel covers the page, the page behind it is inert: out of the
  // tab order and out of the accessibility tree. Without this, Tab from the
  // panel's last control went to a button that was on screen nowhere, and
  // focus sat there unseen (WCAG 2.4.11, Focus Not Obscured). The panel's
  // own close button and Esc are the way back, and closing it lifts this
  // before focus returns to the toggle. Beside the page (wider windows)
  // nothing is covered and nothing is inert.
  const covered = !!ext.openPanel && SIDE_COVERS.matches;
  SIDE_BEHIND.forEach((sel) => {
    const node = document.querySelector(sel);
    if (node) node.toggleAttribute('inert', covered);
  });
  // A panel beside the page takes 420px from the board. Columns that fitted
  // may not fit now, and the scrollbar that reaches them has to be there at
  // once: this is the case it was made for. The header can stop staying at the
  // top for the same reason.
  syncBoardScroll();
  syncHeaderHeight();
}
// A window that is resized across the width (or zoomed) changes which case
// applies while the panel is open.
SIDE_COVERS.addEventListener('change', syncSidePanels);

function setSidePanel(key, moveFocus) {
  const was = ext.panels.find((p) => p.key === ext.openPanel) || null;
  const next = ext.panels.find((p) => p.key === key) || null;
  ext.openPanel = next ? next.key : '';
  // A deliberate open or close is the user's answer; stop waiting to restore
  // the remembered one.
  ext.wantedPanel = '';
  syncSidePanels();
  savePrefs();
  // onOpen and onClose get { byUser }: true for a press of the button, false
  // when the page restores the panel that was open last time. An extension
  // that puts focus in its panel on open must do so only for the first, or
  // every page load would start with focus inside the panel.
  const call = (p, fn) => {
    if (!p || typeof p[fn] !== 'function') return;
    try { p[fn]({ byUser: !!moveFocus }); } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[extension] a side panel failed.', err);
    }
  };
  if (was && was !== next) call(was, 'onClose');
  if (next && next !== was) {
    call(next, 'onOpen');
    // onOpen may have put focus where the extension wants it (its text box).
    // If it did not, the heading takes it, so a keyboard or screen reader
    // user lands in the panel that just appeared and hears its name.
    if (moveFocus && !next.aside.contains(document.activeElement)) next.heading.focus();
  }
  if (!next && was && moveFocus) was.button.focus();
}

function addSidePanel(name, opts) {
  const o = opts || {};
  const id = String(o.id || 'panel');
  const key = name + ':' + id;
  if (!EXT_KEY_RE.test(key)) throw new Error('addPanel(): id must be lower-case letters, digits and hyphens');
  if (ext.panels.some((p) => p.key === key)) throw new Error('addPanel(): "' + id + '" is already added');
  const title = String(o.title || ext.titles[name] || name);
  // "_" between the parts, which neither a name nor an id can hold. With "-"
  // (which both can), the extension "a-b" with the id "c" and the extension
  // "a" with the id "b-c" got the same element id (PR #78 review).
  const domId = 'sidePanel_' + name + '_' + id;
  const heading = el('h2', { id: domId + '-title', tabindex: '-1', text: title }, []);
  const body = el('div', { class: 'side-body' }, []);
  const aside = el('aside', { id: domId, class: 'side-panel hidden', 'aria-labelledby': domId + '-title' }, [
    el('div', { class: 'side-head' }, [
      heading,
      el('button', { type: 'button', class: 'dialog-close', 'aria-label': 'Close ' + title, title: 'Close (Esc)', onclick: () => setSidePanel('', true) }, ['×']),
    ]),
    body,
  ]);
  aside.addEventListener('keydown', (e) => {
    // Escape belongs first to anything inside that handles it (an open list,
    // a control that called preventDefault); only an unclaimed one closes.
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    e.preventDefault();
    setSidePanel('', true);
  });
  const button = el('button', {
    type: 'button', class: 'ghost small side-toggle', 'aria-expanded': 'false', 'aria-controls': domId,
    onclick: () => setSidePanel(ext.openPanel === key ? '' : key, true),
  }, [String(o.label || title)]);
  // A number beside the label, for what waits in the panel (setCount below).
  // Words with it, because a bare number says nothing to a screen reader.
  const count = el('span', { class: 'side-count' }, []);
  button.append(count);
  // Before ⚙ Settings, with the other controls that mean the same on every tab.
  const settingsBtn = document.getElementById('settingsOpen');
  settingsBtn.parentNode.insertBefore(button, settingsBtn);
  document.getElementById('sidePanels').appendChild(aside);
  const panel = { key: key, button: button, aside: aside, heading: heading, onOpen: o.onOpen, onClose: o.onClose };
  ext.panels.push(panel);
  if (typeof o.render === 'function') o.render(body);
  // The panel that was open when the page was last used opens again, without
  // taking focus: the page has only just loaded, and focus belongs to the user.
  if (ext.wantedPanel === key) setSidePanel(key, false);
  else syncSidePanels();
  return {
    body: body,
    open() { setSidePanel(key, true); },
    close() { if (ext.openPanel === key) setSidePanel('', true); },
    isOpen() { return ext.openPanel === key; },
    // setCount(3, 'things need attention'); 0 or nothing takes it away.
    setCount(n, words) {
      const on = Number.isInteger(n) && n > 0;
      const text = on ? String(n) : '';
      if (count.textContent !== text) count.textContent = text;
      // A name of its own: "Assistant, 3 things to look at". The text alone
      // would be read as one word, "Assistant3".
      button.setAttribute('aria-label', String(o.label || title) + (on ? ', ' + n + (words ? ' ' + words : '') : ''));
    },
  };
}

// ----- tabs -----

// A tab in the view switcher with a panel of its own in <main>. It joins the
// same tablist as the four core views, so the roving tabindex, the arrow keys
// and activation-follows-focus all apply to it with no code of its own.
function addExtensionTab(name, opts) {
  const o = opts || {};
  const id = String(o.id || 'tab');
  const key = name + ':' + id;
  if (!EXT_KEY_RE.test(key)) throw new Error('addTab(): id must be lower-case letters, digits and hyphens');
  const view = 'ext:' + key;
  if (TABS.some((t) => t.view === view)) throw new Error('addTab(): "' + id + '" is already added');
  // "_" between the parts, as for a side panel's id, and for the same reason:
  // setView() finds the tab and its panel by these ids, and two that were
  // equal showed the first extension's panel for both tabs.
  const tabId = 'tabExt_' + name + '_' + id;
  const panelId = 'viewExt_' + name + '_' + id;
  const count = el('span', { class: 'tab-count' }, []);
  const tab = el('button', {
    type: 'button', class: 'tab', role: 'tab', id: tabId, 'aria-controls': panelId, 'aria-selected': 'false', tabindex: '-1',
    onclick: () => chooseView(view),
  }, [String(o.label || ext.titles[name] || name) + ' ', count]);
  const panel = el('section', { id: panelId, class: 'ext-view hidden', role: 'tabpanel', 'aria-labelledby': tabId, tabindex: '0' }, []);
  document.querySelector('.tabs').appendChild(tab);
  document.getElementById('viewPanels').appendChild(panel);
  TABS.push({ view: view, tab: tabId, panel: panelId, onShow: typeof o.onShow === 'function' ? o.onShow : null });
  if (typeof o.render === 'function') o.render(panel);
  // The tab the page was on when it was last used, if the user has not picked
  // another view while this extension was loading.
  if (ext.wantedView === view) { ext.wantedView = ''; setView(view); }
  return {
    panel: panel,
    setCount(n) { count.textContent = n == null ? '' : String(n); },
    show() { chooseView(view); },
  };
}

// ----- the api -----

function extensionApi(name) {
  const hook = (kind) => (fn) => {
    if (typeof fn !== 'function') throw new Error(kind + '(): a function is required');
    ext.hooks[kind].push({ name: name, fn: fn });
  };
  const base = '/api/ext/' + name;
  return {
    name: name,
    // The same constructor the core uses: text goes in as text, never as
    // markup, unless the caller asks for `html` (and an extension that shows
    // text a session wrote must not).
    el: el,
    // The extension's own routes, /api/ext/<name>/…: { status, ok, json }.
    request(method, path, body) { return api(method, base + path, body); },
    // POST to one of its routes and read the server-sent events it answers
    // with: onEvent(event, data) for each. `signal` is an AbortSignal.
    stream(path, body, onEvent, signal) { return readEventStream(base + path, body, onEvent, signal); },
    // The dashboard's own API, for a change the USER asked for with a click.
    // It goes through the same routes and the same write gate as the core's
    // own buttons, with the user's rights: any core route, a move to Done
    // and a settings save included. Nothing here narrows it by the
    // extension's grants, and that is deliberate. Those grants bind the
    // extension's SERVER code (buildApi() in lib/extensions.js). A page
    // script is same-origin and can call fetch() itself, so a filter in this
    // function, or on state() below, would look like a boundary and be none.
    // The boundary for page code is the user's choice to turn the extension
    // on; the README and the Settings hint say so.
    dashboard(method, path, body) { return api(method, path, body); },
    // What the page holds now, security items included (state.issues is the
    // unfiltered GET /api/issues). Read it; do not change it.
    state() { return { cards: state.cards, columns: state.columns, issues: state.issues, view: state.view }; },
    // Fetch the board again and redraw it.
    refresh() { return refresh(); },
    // Redraw from what the page already holds: after a badge's or a section's
    // own data changed.
    redraw() { redrawForExtensions(); },
    // Go to a card, on the board or in the archive, and put focus on it.
    // Resolves { shown: true, where } or { shown: false, why }; see
    // showCardForExtension().
    showCard(id) { return showCardForExtension(id); },
    addTab(opts) { return addExtensionTab(name, opts); },
    addPanel(opts) { return addSidePanel(name, opts); },
    cardBadge: hook('cardBadge'),
    issueBadge: hook('issueBadge'),
    issueSection: hook('issueSection'),
    onRefresh: hook('refresh'),
    // A group in ⚙ Settings: render(box) runs each time the dialog opens, and
    // save() when the user presses Save. save() answers nothing when it
    // saved, or a sentence saying why it did not.
    settingsSection(opts) {
      const o = opts || {};
      if (typeof o.render !== 'function') throw new Error('settingsSection(): render is required');
      ext.settings.push({ name: name, title: String(o.title || ext.titles[name] || name), render: o.render, save: o.save });
    },
  };
}

// The one global an extension's script uses. extend() runs the setup once,
// and only for a name the server listed as turned on: a script that got onto
// the page some other way is not handed the api.
window.Dashboard = {
  extend(name, setup) {
    if (!ext.allowed.has(name) || ext.started.has(name) || typeof setup !== 'function') return;
    ext.started.add(name);
    const drawn = () => ext.hooks.cardBadge.length + ext.hooks.issueBadge.length + ext.hooks.issueSection.length;
    const before = drawn();
    try { setup(extensionApi(name)); } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[extension ' + name + '] did not start.', err);
    }
    // The board was drawn before this script loaded. If the extension added a
    // badge or a section, draw again now, or its first badges would wait for
    // the next poll (up to 15 seconds).
    if (drawn() !== before) redrawForExtensions();
  },
};

// Draw the board and the Issues list again because something an extension
// draws has changed (its hook was just added, or it called api.redraw()).
//
// The Issues list keeps a signature of what it drew and skips a draw that
// would be the same, and what an extension's section shows is not part of
// that signature. So the list is forced when it is on screen. When it is not,
// the signature is thrown away instead: the next visit to the tab then draws
// it. Without that, a redraw asked for from another tab changed nothing, and
// the Issues tab came back with the sections of before (PR #78 review).
function redrawForExtensions() {
  render();
  if (state.view === 'issues') renderIssues(true);
  else issuesSig = '';
}

// Ask the server which extensions are on and add their page files. With none
// (the normal case) this is one small request and nothing else. The name goes
// into a URL, so it is checked against the same shape the server holds folder
// names to, and the script is a same-origin file: script-src 'self' allows
// it, and nothing here is ever inline.
// Has an extension whose script this page runs been turned off since? `on` is
// the list in the board answer: the names whose page files the server serves
// now. True means: reload, which is the only way to take a script that has
// run back out of a page.
//
// The tab that saved the change reloads itself (the Settings submit handler).
// This is for every OTHER tab, and for the same page open in another browser
// or in an editor's preview: each kept the extension's script, with all the
// rights of this page, until someone thought to reload it, so "off" was only
// true of one tab (PR #78 review, round 2). The board is polled by every tab,
// so every tab finds out here within one poll.
//
// Three things it is careful about:
//
//   * A server that does not send the list (an older one, still running
//     while this file was updated under it) says nothing, and nothing
//     happens. Only a list is an answer.
//   * Only a name going AWAY reloads. One that was turned on elsewhere does
//     not: this page runs none of its code, there is nothing to drop, and
//     the user's next reload picks it up.
//   * At most one reload a minute, kept in sessionStorage (per tab, and it
//     survives the reload). After a reload the page loads only what the
//     server offers, so a second reload should never be due; if a fault ever
//     made the two answers disagree, the board would otherwise reload on
//     every poll and be unusable. The stored time is checked on read like
//     every other stored value here.
const EXT_RELOAD_KEY = 'claude-board-ext-reload';
const EXT_RELOAD_GAP_MS = 60000;
function extensionWentAway(on) {
  if (!Array.isArray(on) || !ext.allowed.size) return false;
  const serving = new Set(on.filter((name) => typeof name === 'string'));
  let gone = false;
  ext.allowed.forEach((name) => { if (!serving.has(name)) gone = true; });
  if (!gone) return false;
  let last = 0;
  try { last = Number(sessionStorage.getItem(EXT_RELOAD_KEY)) || 0; } catch (_) { /* no storage: reload */ }
  const now = Date.now();
  if (last > 0 && last <= now && now - last < EXT_RELOAD_GAP_MS) return false;
  try { sessionStorage.setItem(EXT_RELOAD_KEY, String(now)); } catch (_) { /* ignore */ }
  return true;
}

async function loadExtensions() {
  const r = await api('GET', '/api/extensions');
  const rows = r.ok && r.json && Array.isArray(r.json.extensions) ? r.json.extensions : [];
  rows.forEach((row) => {
    if (!row || !row.client || typeof row.name !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(row.name)) return;
    if (ext.allowed.has(row.name)) return;
    ext.allowed.add(row.name);
    ext.titles[row.name] = typeof row.title === 'string' && row.title ? row.title : row.name;
    if (row.styles) document.head.appendChild(el('link', { rel: 'stylesheet', href: '/ext/' + row.name + '/client.css' }, []));
    document.body.appendChild(el('script', { src: '/ext/' + row.name + '/client.js' }, []));
  });
}

// ---------- live updates ----------
// SSE is the primary signal; polling stays as a fallback (3s when SSE is down,
// a slow 15s heartbeat when it's healthy, covering missed reconnect windows).

// Exactly one tab opens the stream. A browser allows only 6 concurrent HTTP/1.1
// connections per origin and an EventSource holds one open indefinitely, so a
// stream per tab meant six open dashboards saturated the pool: every later fetch
// (initial board load, card drag) queued forever with no error and no console
// output. The leader tab holds an exclusive Web Lock, owns the only stream, and
// fans 'changed' out over BroadcastChannel; followers open no stream at all.
// The browser releases the lock when the leader closes or crashes, promoting a
// waiting follower automatically — so this needs no heartbeat-based election.
const SSE_LOCK = 'claude-board-sse';
const SSE_CHANNEL = 'claude-board-events';
const LEADER_BEAT_MS = 10000;
// Followers fall back to fast polling once the leader has been quiet this long,
// which covers a leader frozen by tab-discarding (it still holds the lock, so
// no promotion happens) as well as one whose own stream has dropped.
const LEADER_STALE_MS = 30000;

let sseRefreshTimer = null;
let sseChannel = null;
let isLeader = false;
let lastLeaderBeat = 0;

function onBoardChanged() {
  // Small debounce so a burst of change events becomes one fetch.
  if (sseRefreshTimer) return;
  sseRefreshTimer = setTimeout(() => {
    sseRefreshTimer = null;
    // Unconditional now that refresh() drives whichever panel is open: skipping
    // it on the Archive tab used to leave that view frozen while the board it
    // was hiding stayed current.
    refresh().catch(() => {});
  }, 300);
}

// postMessage throws on a closed channel. Live updates are best-effort — the
// poll below is the safety net — so a dead channel must never raise past here.
function channelPost(msg) {
  if (!sseChannel) return;
  try { sseChannel.postMessage(msg); } catch (_) { /* polling still covers us */ }
}

function openStream() {
  const es = new EventSource('/api/events');
  es.addEventListener('changed', () => {
    onBoardChanged();
    // BroadcastChannel never echoes to the sender, so the leader refreshes
    // itself above and notifies everyone else here.
    channelPost({ type: 'changed' });
  });
  es.onopen = () => { sseHealthy = true; };
  es.onerror = () => { sseHealthy = false; }; // EventSource auto-reconnects
  return es;
}

function initSSE() {
  if (typeof EventSource === 'undefined') return;

  // Without both primitives every tab runs its own stream, exactly as before —
  // still correct, just back to competing for the connection pool. Web Locks
  // needs a secure context, which 127.0.0.1 and localhost both satisfy.
  if (typeof BroadcastChannel === 'undefined' || !navigator.locks) {
    openStream();
    return;
  }

  // Constructing the channel can throw even where the class exists — restricted
  // or partitioned storage contexts reject it. Falling back to a private stream
  // keeps this tab live rather than losing updates over an environment quirk.
  try {
    sseChannel = new BroadcastChannel(SSE_CHANNEL);
  } catch (_) {
    sseChannel = null;
    openStream();
    return;
  }

  sseChannel.onmessage = (e) => {
    const msg = e.data || {};
    if (msg.type === 'changed') {
      lastLeaderBeat = Date.now();
      onBoardChanged();
    } else if (msg.type === 'beat') {
      lastLeaderBeat = Date.now();
      sseHealthy = !!msg.healthy;
    }
  };

  // Assume the incumbent is working until proven otherwise, so a newly opened
  // follower doesn't poll hard through the window before the first beat lands.
  lastLeaderBeat = Date.now();
  sseHealthy = true;

  // The callback's promise deliberately never settles: the lock is held for the
  // life of the tab and released only when the tab goes away. The request itself
  // can still reject, though, and an unhandled rejection would leave this tab
  // with no stream while its optimistic sseHealthy hid the gap for a further
  // LEADER_STALE_MS — so fall back to a private stream instead.
  navigator.locks.request(SSE_LOCK, () => new Promise(() => {
    isLeader = true;
    openStream();
    setInterval(() => {
      channelPost({ type: 'beat', healthy: sseHealthy });
    }, LEADER_BEAT_MS);
  })).catch(() => {
    if (isLeader) return; // already promoted; the stream above is running
    sseHealthy = false;   // don't advertise coverage this tab doesn't have
    openStream();
  });
}

// The leader answers for its own stream; a follower is only covered while the
// leader keeps checking in.
function sseCovered() {
  if (isLeader || !sseChannel) return sseHealthy;
  return sseHealthy && (Date.now() - lastLeaderBeat) < LEADER_STALE_MS;
}

function schedulePoll() {
  setTimeout(async () => {
    // A failed refresh (server restarting, network hiccup) must never break
    // the polling chain — that's the whole point of the fallback.
    try { await refresh(); } catch (_) { /* retry next tick */ }
    schedulePoll();
  }, sseCovered() ? 15000 : 3000);
}

// Live updates are an optimisation; the poll is the guarantee. Boot has to reach
// schedulePoll() no matter what the first two lines hit, or the board would sit
// there stale forever with no fallback.
refresh().catch(() => { /* the poll below retries */ });
try { initSSE(); } catch (_) { /* no live stream in this environment; poll on */ }
schedulePoll();
// Last, and never awaited: the board must draw and keep polling whether or
// not the extension list can be read, and whatever an extension's script does.
loadExtensions().catch(() => { /* no extensions this time; the board is unaffected */ });
