'use strict';

// Search over what the dashboard already holds (issue #69): the cards on the
// board and in the archive, the Issues tab's items, and the projects. A new
// session uses it to find the earlier session that worked on the same thing.
//
// Pure functions over plain data. server.js hands in what the two stores hold
// (the join happens there, as it does for linkedSessions()), so nothing here
// can write, and every rule below is tested without a port. The two requires
// are for pure helpers only. lib/issues.js still does not know the board store
// and lib/store.js still does not know lib/issues.js; do not turn this file
// into a way for either to reach the other.
//
// PRIVACY. The default is one project, because the board holds the work of
// every project on the machine and a session in one must not pull in another's
// notes unless it asks. That is why a missing folder is an error in
// parseQuery() and matches nothing in search(), and never means "everywhere".
// Security items are included: a session can already list and show them. The
// caller that must not see them is an extension without the user's
// readSecurity grant, so nothing in lib/extensions.js may offer this search
// without applying that filter to the items AND to the cards of the sessions
// linked to them (hiddenSessions() there).

const { normalizePath } = require('./store');
const { FIELD_KEYS, sessionLinks, historyNote } = require('./issues');

const KINDS = ['card', 'issue', 'project'];
// A result is a line a session reads into its context, so the default is a
// short list and `total` says what was cut.
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 500;
// Each different word is one more pass over all the text, on the one thread
// that also answers the hooks.
const MAX_QUERY = 300;

// Stored values come from files a person can edit, so nothing here is
// converted: String() on a hand-edited { "toString": null } throws, and one
// such value would then fail every search.
function str(v) { return typeof v === 'string' ? v : ''; }

// The URL's parameters as search() options, or { error } for a 400. Every
// parameter that would silently change the answer is refused instead of
// guessed at: an unknown kind, a limit that is not a number, both scopes at
// once, and a parameter given twice (which arrives as a list).
function parseQuery(query) {
  for (const key of ['q', 'project', 'all', 'kind', 'limit']) {
    if (query[key] !== undefined && typeof query[key] !== 'string') return { error: key + ' must be given once.' };
  }
  const q = str(query.q).trim();
  if (!q) return { error: 'q is required: the words to search for.' };
  if (q.length > MAX_QUERY) return { error: 'q is longer than ' + MAX_QUERY + ' characters.' };
  const all = query.all === '1' || query.all === 'true';
  const project = str(query.project).trim();
  if (all && project) return { error: 'Send project or all=1, not both.' };
  // normalizePath(), not a test for an empty string: "/" folds to '', which is
  // also what a card with no folder folds to.
  if (!all && !normalizePath(project)) return { error: 'project is required: the folder to search. Send all=1 to search every project.' };
  if (query.kind !== undefined && !KINDS.includes(query.kind)) return { error: 'kind must be one of: ' + KINDS.join(', ') + '.' };
  let limit = DEFAULT_LIMIT;
  if (query.limit !== undefined) {
    limit = /^\d+$/.test(query.limit) ? Number(query.limit) : 0;
    if (limit < 1 || limit > MAX_LIMIT) return { error: 'limit must be a whole number from 1 to ' + MAX_LIMIT + '.' };
  }
  const words = Array.from(new Set(q.toLowerCase().split(/\s+/)));
  return { q: q, words: words, project: project, all: all, kind: query.kind || '', limit: limit };
}

// True when every word is somewhere in the parts. Joined with a line break,
// which no word can hold, so a word is never found across two fields.
function hasAll(words, parts) {
  const text = parts.map(str).join('\n').toLowerCase();
  return words.every((w) => text.includes(w));
}

// What the board shows as the card's headline.
function cardTitle(c) { return str(c.headline) || str(c.autoTitle); }

function cardText(c) {
  return [cardTitle(c), c.body, c.leftOff && c.leftOff.text, c.userNote, c.gitBranch];
}

// Every field in the FIELDS table, so a field added there is searched from
// that day; the two drafts are objects, and their own fields are read. Plus
// the text sessions leave outside the fields: the note on a session link and
// the note on a history line. The rest of a history line is words the store
// writes itself ("Found → Verified", "changed summary"), which would make
// almost every item match "found" or "summary"; historyNote() leaves them out.
//
// The pull request links are named here, because they are written together and
// so are not fields of the table (issue #49). Named twice does no harm: a word
// is in the text or it is not.
function itemText(i) {
  const out = [i.id, i.prUrl].concat(Array.isArray(i.prUrls) ? i.prUrls : []);
  for (const key of FIELD_KEYS) {
    if (i[key] && typeof i[key] === 'object') out.push(...Object.values(i[key]));
    else out.push(i[key]);
  }
  for (const l of Array.isArray(i.sessions) ? i.sessions : []) out.push(l && l.note);
  for (const h of Array.isArray(i.history) ? i.history : []) out.push(h && historyNote(h.text));
  return out;
}

// "owner/repo" in lower case from a github.com link, or ''. Anchored at the
// start, so a link on another host is never read as one on GitHub. The same
// two spellings of the host as cleanRepo() in lib/issues.js.
function githubRepo(link) {
  const m = str(link).match(/^https?:\/\/(?:www\.)?github\.com\/([^/?#]+\/[^/?#]+)/i);
  return m ? foldRepo(m[1]) : '';
}
function foldRepo(repo) { return str(repo).toLowerCase().replace(/\.git$/, ''); }

// data: { cards, archive, projects, issues }: the board's cards, the archived
// ones, the Projects view's rows (Store.projectSummary(), so with the user's
// edits applied) and the items. o: what parseQuery() returned. Returns
// { query, project, all, kind, limit, total, results }, newest first.
function search(data, o) {
  const scope = o.all ? '' : normalizePath(o.project);
  // A folder is compared whole, through normalizePath(), like every other
  // per-project grouping: a sub-folder or a git worktree is another project.
  const inScope = (folder) => o.all || (scope !== '' && normalizePath(str(folder)) === scope);
  const wants = (kind) => !o.kind || o.kind === kind;
  const hits = [];
  // One date per kind (README, "search"), compared as instants: a stored time
  // can have an offset. No usable date sorts last.
  const add = (at, result) => {
    const t = Date.parse(str(at)) || 0;
    hits.push({ t: t, result: Object.assign(result, { at: t ? new Date(t).toISOString() : null }) });
  };

  // A session can be on the board and in the archive at once (an archived one
  // that was resumed). The board's card is the current one: it says which
  // folder the session is in, and it is the result when both match.
  const folderOf = new Map();
  const found = new Set();
  for (const [list, archived] of [[data.cards, false], [data.archive, true]]) {
    for (const c of list) {
      if (!folderOf.has(c.id)) folderOf.set(c.id, str(c.project));
      if (!wants('card') || found.has(c.id) || !inScope(c.project) || !hasAll(o.words, cardText(c))) continue;
      found.add(c.id);
      add(c.lastActiveAt || c.createdAt, {
        kind: 'card', id: c.id, title: cardTitle(c), project: str(c.project),
        column: str(c.column), archived: archived, gitBranch: str(c.gitBranch),
      });
    }
  }

  if (wants('issue')) {
    const row = o.all ? null : data.projects.find((p) => inScope(p.project));
    const repo = row ? githubRepo(row.repoUrl) : '';
    for (const i of data.issues) {
      if (!hasAll(o.words, itemText(i))) continue;
      // An item holds no project of its own. It belongs to a folder in any of
      // three ways (the user's decision): a session linked to it has its card
      // there, its localRepo is that folder, or its repo is that folder's
      // GitHub repository. The repository comes from the project's row, which
      // is a link git gave earlier or one the user set; nothing runs git here.
      const folders = sessionLinks(i).map((l) => folderOf.get(l.session)).filter(Boolean);
      if (!o.all && !folders.some(inScope) && !inScope(i.localRepo) && !(repo && foldRepo(i.repo) === repo)) continue;
      add(i.updatedAt || i.createdAt, {
        // The searched folder, or with `all` the folder of the newest linked
        // session that has one.
        kind: 'issue', id: i.id, title: str(i.title), project: o.all ? folders[0] || str(i.localRepo) : (row ? row.project : o.project),
        issueKind: str(i.kind), status: str(i.status), archived: !!i.archivedAt, repo: str(i.repo) || str(i.slug),
      });
    }
  }

  if (wants('project')) {
    for (const p of data.projects) {
      const names = [p.projectLabel, p.detectedLabel, p.note].concat(p.keywords || []);
      if (!inScope(p.project) || !hasAll(o.words, names)) continue;
      // The folder is the only id a project has.
      add(p.lastActiveAt, { kind: 'project', id: p.project, title: str(p.projectLabel), project: p.project, sessions: p.total });
    }
  }

  hits.sort((a, b) => b.t - a.t);
  return {
    query: o.q, project: o.all ? null : o.project, all: o.all, kind: o.kind || null, limit: o.limit,
    total: hits.length, results: hits.slice(0, o.limit).map((h) => h.result),
  };
}

module.exports = { parseQuery, search, githubRepo, KINDS, DEFAULT_LIMIT, MAX_LIMIT, MAX_QUERY };
