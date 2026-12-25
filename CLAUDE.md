# CLAUDE.md

Guidance for Claude Code sessions working in this repository. The
[README](README.md) is the user-facing manual and is deliberately thorough —
read it for *what* a feature does. This file covers what a session needs to
know before changing anything: the architecture, the invariants that are easy
to break silently, and the local conventions.

---

## What this project is

A local Kanban dashboard that tracks **every Claude Code session** across every
project. Cards are created and moved by Claude Code **hooks** plus a small CLI
(`bin/status.js`); a single long-lived Node server owns the data files and
serves the UI at `http://127.0.0.1:4787`.

**You are working on the thing that is watching you.** This repo's own server
is almost certainly running right now, holding the user's live board for all
their other sessions. That has practical consequences, listed under
[Working on a live system](#working-on-a-live-system).

---

## Hard constraints

These are design commitments, not preferences. Breaking one is a bug even if
the feature works.

1. **Zero runtime dependencies.** Node 24+ built-ins only (`node:http`,
   `node:fs`, `node:path`, `node:child_process`, `node:events` and the like).
   There is no `npm install`, no lockfile, no build step, and no bundler. The
   browser code is plain ES in three files served as-is. Do not add a package,
   a framework, a CSS preprocessor, or a transpile step — propose it and let
   the user decide instead.
2. **Loopback only.** The server binds `127.0.0.1`. Never bind `0.0.0.0`, and
   never add a route that would be useful to a remote caller.
3. **Every non-GET request passes the write gate.** See
   [The write gate](#the-write-gate).
4. **`data/` is never committed.** It holds headlines, descriptions, working
   directories and "where it left off" text for every session in every project
   — very likely client-confidential. It is gitignored; keep it that way, and
   never paste its contents into a commit message, an issue, or a README
   example.
5. **Only the user's own click marks a card Done.** The `done` column is the
   user's alone. The CLI has no `done` subcommand and must not grow one.
   `status.js end` (issue #33) is not an exception: it sets `sessionEndedAt`
   only, never the column, and only when the user has turned the `selfEnd`
   setting on. The extension api (issue #68) holds the same line on the
   server: `api.write.moveCard()` refuses a column of kind `done` as the
   target, and a card that is in one as the source (Done is the user's in
   both directions), and there is no archive call, because archiving records
   a card as Done.

   What this does and does not rule out (the user's decision of 2026-12-19,
   for the dashboard assistant, issue #76): a program may **propose** moves to
   Done, as a list on the page, and the user may apply the list with a click.
   The move is then made by the page, through the same route as the user's
   own drag or the selection bar's Mark done, so it is still the user who
   marked the card Done. What stays forbidden is any path where a session, a
   model or an extension's server code puts a card in Done without that click.

---

## Layout

```
server.js            HTTP server: REST API + static UI + SSE. Small enough to
                     read end to end before changing a route. Exports
                     createServer() for the route tests; main() (the pid
                     file, the port, the process handlers) runs only under
                     `node server.js`.
lib/config.js        port/paths resolution (PORT env, data/server.port)
lib/store.js         the whole data model: in-memory board, debounced atomic
                     save, column logic, project roll-ups. The big one.
                     Per-card limits (history 200, externalEdits 100,
                     headline 300, body 20,000, leftOff, edit path, column
                     label) are named constants at the top, exported as
                     LIMITS, and stated in the README's "Size limits". A
                     card loaded from an older file is never trimmed on
                     load, only on its next write to that field.
lib/transcript.js    extractors over Claude Code transcripts (.jsonl):
                     last assistant message, model, ai-title, slug, git
                     branch. summarize() gets all of them from ONE backward,
                     chunked read that stops when every answer is found;
                     test/transcript.test.js keeps the old full-read
                     versions as the reference the results must equal.
lib/log-rotate.js    rotates data/server.log to server.log.1 at 1 MB, run by
                     ensureServer() before it opens the log for the spawn.
                     Never throws: a hook must not fail over a log.
lib/usage.js         usage-limits fetch + tolerant normalizer (undocumented API)
lib/save-retry.js    how long a store waits before it tries a failed save again
                     (issue #97). A function of the number of failures.
lib/settings.js      server-side settings (data/settings.json)
                     A failed write (issue #79) keeps the change in the
                     running server and is reported, never dropped: one log
                     line with the error code (no path, no value), and
                     saveError(), which POST /api/settings adds to its 200
                     answer as `saveError`. The status stays 200 because
                     Hibearnate's tray menu posts to that route and reads
                     the settings back. On the page the dialog stays open
                     with the message; when the save also reloads the page
                     (an extension went on or off), the message goes
                     through sessionStorage to #pageNotice instead.
lib/skip-prompts.js  the skip list — commands that don't earn a card
lib/origin.js        the Origin + Host gate on every write
lib/repo.js          resolves a folder's git remote to the GitHub URL the
                     cards and the Projects "Links" column render. Cached
                     30 s, not for the server's lifetime (issue #29): a
                     resumed card is refreshed in the background against
                     its STORED folder (Store.refreshRepoUrl), and a failed
                     git read never clears a stored link. A NEW card gets
                     its link the same background way: the request path
                     never calls the synchronous webUrl(), because
                     execFileSync would hold the event loop. The cache
                     evicts expired entries on write and caps at
                     MAX_ENTRIES.
lib/project-meta.js  validation for the Projects view's edit dialog (name,
                     repo link, other links, keywords, note). The store
                     keeps the edits in data/projects.json and overlays them
                     at READ time (projectSummary, projects, withProjectMeta)
                     — stored cards are never rewritten, so clearing an edit
                     restores the detected values. Every link lands in an
                     href, so entries are revalidated on load, not only on
                     save.
lib/pending-ends.js  durable SessionEnd markers (issue #32). The SessionEnd
                     hook runs under a 1.5 s budget and must not spawn the
                     server, so when the POST finds nobody home (or gets an
                     error status) it drops a marker here; server.js drains
                     them at boot and every minute, applying the hook's own
                     end time, and deletes a marker only after flushSync()
                     has put that end on disk.
lib/hibearnate.js    the busy lease that tells Hibearnate (a Windows tray
                     app, mattcowan/hibearnate) a session is working (issue
                     #36). One file under %LOCALAPPDATA%\Hibearnate\leases\,
                     renewed every minute while any card is busy and deleted
                     when none is. Built only after listen() succeeds and
                     named after the bound port (agent-dashboard-4787), so an
                     EADDRINUSE loser has no lease and a server on another
                     port has its own: neither can renew or delete the
                     owner's. A fixed name let an idle scratch copy delete
                     the live lease every minute. Off with
                     AGENT_STATUS_HIBEARNATE=0. On
                     EPERM it skips a renewal and never falls back to an
                     in-place write the way atomicWrite does: Hibearnate has
                     the file open with FileShare.Read while it reads it.
                     The busy test is a card in a WATCHED column, not
                     archived, not ended, active within that column's
                     window (issue #42). A card IN A TURN (card.turnAt,
                     issue #52: stamped by the user's prompt; cleared by
                     Stop, by every updateCard() that names a valid
                     column, even the one the card is in, by archiving and
                     by a skip-listed prompt; the Needs Input -> Working
                     move on a reply keeps it) also counts, under
                     Working's rule: only if Working is watched, with
                     Working's window, or its own column's when that
                     column is watched too and its window is longer.
                     That is how a reply to a Ready for
                     Review or custom-column card keeps the laptop awake
                     without moving the card. The watched columns and
                     windows are settings (settings.hibearnate.columns, default
                     ['working'], and .freshMinutes, default 6 h for a
                     column with no entry: together Hibearnate's old board
                     read, so the #36 cut-over changed nothing).
                     hibearnate.busyRules() turns them into a Map of key
                     -> window ms. Hibearnate's tray menu
                     (mattcowan/hibearnate#12) writes the columns only,
                     through POST /api/settings with the whole list; the
                     one-level merge keeps freshMinutes. The window
                     choices are MIRRORED in lib/settings.js and
                     public/app.js (a test reads both). GET /api/board's
                     keepAwake drives the ☕ header mark, and is empty
                     unless Lease.available() says the lease can reach
                     Hibearnate.
                     The stored list is shape-checked in lib/settings.js
                     and filtered against the live columns at EVERY use
                     (watchedColumns()), and server.js prunes it on column
                     delete and at boot: addColumn() slugifies labels, so
                     a deleted "Merging" re-created later would otherwise
                     come back watched (or with its old window). Done never
                     counts, whatever is stored.
lib/machine.js       the other direction: what Hibearnate reports about the
                     laptop, read from %LOCALAPPDATA%\Hibearnate\status.json
                     (the format is in Hibearnate's readme). GET /api/machine,
                     api.read.machine() and the laptop strip. Read only, and
                     no route may ever change a power mode. clean() checks
                     every field, because the values reach the page, an
                     extension and a prompt. The one thing it adds is "it is
                     gone" (state 'silent'): a Hibearnate that is killed in
                     Keep Working leaves a lid that does nothing. That is
                     counted in ticks of this process (SILENT_TICKS), not by
                     the clock alone, because no tick runs while the laptop
                     sleeps: right after a wake the file is hours old and all
                     is well. tick() broadcasts 'changed' for a new state,
                     mode or alert, never for a number that moves.
                     On the page renderMachine() writes text in place and
                     rebuilds only what changed, for the reason in "A
                     re-render must not rebuild a control that is open". The
                     live region is #machineAnnounce, apart from the list,
                     which has buttons.
lib/issues.js        the Issues tab (issue #48): bugs, upstream bugs and
                     security reports sessions find. Its OWN store and file
                     (data/issues.json), deliberately not part of lib/store.js:
                     the board is rewritten on every prompt, this file a few
                     times a day, and a bug here must never cost the board.
                     Same debounced atomic save, same "backed up, not lost"
                     load, field-by-field revalidation on load like
                     project-meta's loadEntry. The status table per kind lives
                     here only and travels to the browser in GET /api/issues.
                     Pull request links (issue #49): `prUrls` is the list and
                     `prUrl` is always prUrls[0]. BOTH are stored, and only
                     setPrUrls() writes them; neither is in FIELDS, so do not
                     add one there. prUrl must stay in every answer: the page,
                     the CLI, extensions and sessions' own scripts read it,
                     and an older server over the same file knows only it.
                     patchPrUrls() holds the write rules: prUrls replaces the
                     list, prUrl alone changes the FIRST link (it moves one
                     that is in the list to the front, and never drops the
                     others), addPrUrl appends and is not stored, and a prUrl
                     that is not in a prUrls sent with it is refused.
                     loadPrUrls() reads an item with only prUrl as a list of
                     one and never loses a link the two keys disagree on.
                     Every link goes through cleanUrl(), in a patch and on
                     load. The page reads the list with issuePrUrls(), which
                     falls back to prUrl under an older server.
                     Two invariants: every href the tab renders is http(s)
                     (validated URLs, or GitHub URLs built from a REPO_SHAPE-
                     checked owner/repo with every other part encoded), and a
                     security item gets NO public link builder (no new-issue,
                     no compare page) — see the security branch of
                     issueActions() in public/app.js. The CLI has no delete;
                     that is the user's,
                     from the tab, the way Done is.
                     COLUMNS (issue #75) is the board layout's table, beside
                     STATUSES and sent with it: which statuses each column
                     holds, per kind. The first status in a list is the one a
                     move sets. Every status of every kind is in exactly one
                     column, and only the `done` column holds DONE_STATUSES;
                     test/issue-board.test.js fails when a new status has no
                     column, because its items would leave the board in
                     silence.
                     Session links (issue #54): `sessions` is written only by
                     link() and a `role` on create/update, never by a patch
                     (cleanPatch does not know the key). sessionLinks() adds
                     the source and history sessions at READ time, so old
                     items need no migration. The join with cards (headline,
                     folder, branch, card text for `issue notes`) is in
                     server.js, so this file still never imports the board
                     store.
                     THE ARCHIVE. `archivedAt` on an item, in the same file.
                     It is not in FIELDS, so no patch can set it: only
                     setArchived() does, for POST /api/issues-archive, and
                     the CLI and the extension api do not offer it (the
                     user's, like Done and like delete). The invariant is
                     canArchive(): a finished status (DONE_STATUSES or
                     'fixed') and no triage flag. setArchived() refuses the
                     rest, update() takes an item out when a change breaks
                     it, and loadIssue() drops the key from a file where it
                     does not hold, because an item that needs work and shows
                     in no list is lost. list() still returns EVERY item;
                     { archived: false } is for what the user looks at (the
                     tab, the "Issues: N" links, api.read.issues()). Two
                     callers must keep the whole list: the search, and
                     securitySessions(), or archiving a security item would
                     show the card of its session to an extension without
                     the readSecurity grant. For the same reason every write
                     of the history goes through capHistory(), which never
                     drops the last line that names a session.
                     The page sends the updatedAt of each item it showed
                     (`seen`), and setArchived() skips an item that changed
                     since: the user said yes to the items in the question.
                     The page holds one half at a time (issuesArchivedShown);
                     a change of filter that needs the other half goes
                     through showIssueHalf(), not renderIssues(). An item
                     that is not in state.issues is therefore not a deleted
                     item (settleIssueDrafts()).
lib/cvss.js          CVSS 3.1 base score from a vector, pure. The item stores
                     the vector only (`cvss`); cvssEstimate() in
                     lib/issues.js works out the score at read time, from the
                     field or from the severity text. 3.1 because the CNAs
                     and bounty programs these reports go to score with it;
                     4.0 has no formula, only a table. Never add a guess from
                     the class or the access level: a made-up number looks
                     the same as a considered one.
lib/search.js        `status.js search` and GET /api/search (issue #69): pure
                     functions over plain data that server.js takes from both
                     stores. It holds no state and no index: a search over
                     1000 cards with 20,000-character bodies and 500 items
                     holds the thread for about 0.1 s, less than one
                     GET /api/board on the same data. Rules to keep:
                       * the scope never widens by itself. No folder and no
                         all=1 is a 400, and search() given neither matches
                         nothing. A sub-folder, a parent and a worktree are
                         other projects (normalizePath() equality); the CLI
                         OFFERS a parent folder that has sessions and does
                         not search it, because a parent is often a folder
                         full of unrelated projects;
                       * an item is in a project when a linked session's card
                         is in the folder, its localRepo is the folder, or
                         its repo is the folder's GitHub repository, taken
                         from the project row (so the user's edited link
                         wins). Never a git call here;
                       * a new text field in FIELDS (lib/issues.js) is
                         searched with no change here. History lines are
                         not, except the note in them: historyNote() in
                         lib/issues.js strips the words the store writes, so
                         a new kind of history line needs a look there;
                       * results include security items. An extension api
                         call built on this must hide them, and the cards of
                         their sessions, without the readSecurity grant;
                       * the command creates no card and touches no clock. It
                         learns the caller's folder from GET
                         /api/resolve?session=, never from
                         resolveOrCreateSession(). It has its own flag parser
                         (searchArgs()): parseArgs() would read the word
                         after --all as its value.
lib/extensions.js    the extension host (issue #68). An extension is a folder
                     under extensions/ (extension.json, server.js, client.js,
                     client.css, all optional but one of the two .js files).
                     This file is the ONE door between an extension and the
                     dashboard: it never hands over the Store, the IssueStore,
                     a path into data/ or req/res. An extension's server code
                     gets `api` (buildApi()), and every read and write of it
                     goes through `core`, a plain object of functions that
                     server.js builds (extensionCore()). The rules live in
                     buildApi(), in one place:
                       * reads return JSON copies, never live store objects;
                       * a security item does not exist for an extension
                         without the user's readSecurity grant: not in a
                         list, not by id, not through its notes, and not as
                         the target of a write. The same grant covers the
                         CARDS of the sessions linked to a security item
                         (hiddenSessions(), from core.securitySessions()):
                         the item is a summary, and the unreported details
                         are in that session's card text. Such a card is
                         hidden whole, a project row loses its name as
                         "latest card", and a non-security item it also
                         touched shows the session with no card. This fails
                         closed on purpose; do not narrow it to "only the
                         card text that mentions the item", nothing here can
                         tell which text is which;
                       * writes need the user's write grant, run the same
                         store methods as the core routes, and cannot reach
                         Done (hard constraint 5): no archive, no end, no
                         delete is offered at all;
                       * a secret is an environment value the manifest names;
                         it goes to the extension's server code only, and
                         log() and the stored failure reason have it removed:
                         every value that is set, whatever its length, the
                         longest first (so a value that starts with another
                         leaves no tail).
                     The two grants bind the extension's SERVER code only.
                     Its client.js is a same-origin page script with the
                     user's rights: it can fetch /api/issues (security items
                     included) and post any core route (a move to Done, a
                     settings save, and so its own two grants and another
                     extension's on switch). The page api does not filter by grant,
                     on purpose: fetch() would bypass any filter, and a
                     filter there would read as a boundary that is not one.
                     Turning an extension on is the decision that covers its
                     page code; README and the Settings hint say so. Do not
                     write docs that say "an extension cannot…" about
                     anything only the server api enforces.
                     NOT a sandbox: server.js of an extension is local Node
                     code with the server's rights. That is why nothing is
                     ever loaded unless settings.extensions.enabled names it
                     (default: empty), and why sync() runs on 'listening',
                     not in createServer(): an EADDRINUSE loser must not run
                     extension code against its stale snapshot.
                     Lifecycle: sync() loads what was turned on and unloads
                     what was turned off (every in-flight request's
                     ctx.signal is aborted and the host then ends its
                     response itself, a 503 or the end of the stream, because
                     a handler may never look at the signal; then dispose(),
                     then the folder's modules leave require.cache, by the
                     real path load() recorded, so on-again runs the files
                     as they are now, also when the folder was deleted and
                     put back meanwhile). A disposer that an async activate()
                     returns after the unload is run at once, not dropped. Unloading does NOT revoke the api
                     object: code of the old instance that is still running
                     can still call it. Two things follow, and both have a
                     test: the secret names are remembered per name for the
                     life of the host (secretNames; a load adds to the list
                     and never replaces it), so a line logged after
                     the unload is still redacted; and a request that
                     outlived its instance and then throws is logged, and
                     does not turn off the fresh instance that replaced it. A throw at load, or a route that
                     throws or rejects, turns the extension off for the life
                     of the process (failed map) until the user turns it off
                     and on. A route that never answers is a 500, not a
                     failure of the extension. A floating promise an
                     extension does not await (issue #77) reaches the
                     process's unhandledRejection handler in server.js,
                     which logs it, saves the board and GOES ON, for the
                     core's own promises too. It first asks
                     claimRejection(): every call into an extension runs
                     under running.run(entry, …) (AsyncLocalStorage), so
                     the rejection can name the instance that started the
                     work, and that instance is turned off. A new call into
                     extension code must go through running.run() as well.
                     Tracing is a best effort, and it differs between Node
                     versions (the comment at `running` has the list), so
                     for a rejection staying up must never depend on it.
                     A throw out of an extension's timer or event handler
                     (issue #81) reaches onUncaughtException() in server.js,
                     and there it does: claimException() answering true
                     turns the extension off and the process GOES ON; every
                     other error is logged, the board is saved, and the
                     process ends with code 1 (the user's decision: only an
                     error that names an extension keeps the server on). So
                     every doubt in claimException() must be a false.
                     The entry alone is not enough, because it follows
                     everything started under it: the store's save timer,
                     set inside an api.write call, would name the extension
                     when the dashboard's own code fails in it. Three things
                     keep the two apart, each with a test that fails without
                     it:
                       * outside() runs the dashboard's code with no entry.
                         Every function that server.js gives the host, and
                         every use of `res`, goes through it, and so does
                         savePending(). A new way from an extension into the
                         dashboard must as well;
                       * an error that a `core` function throws while the
                         extension's callback calls it is in ownFaults, and
                         ends the process. So the stores must go on
                         answering bad input with { error } and not a throw;
                       * an error whose stack holds only files of the
                         dashboard ends it too (onlyOwnCode()): the net
                         under a call that somebody adds without outside().
                         The exception is an error that left a function the
                         extension holds (badCalls), because it can hand
                         that function itself to a timer and then be in no
                         line of the stack. So every object with functions
                         that an extension gets is made by handOut().
                     The reverse holds as well: whatever calls into the
                     extension needs the entry, an abort() that runs its
                     listeners included. test/unhandled-rejections.test.js
                     covers both sides.
                     Both handlers log through redactAll().
                     The process goes on after flushSync() now, so a
                     flushSync() that fails must leave a save pending (both
                     stores schedule one before they rethrow).
                     The promise a disposer returns is not such a promise:
                     the host calls dispose() itself, in runDisposer(), so
                     it handles a throw and a rejection there, logs either,
                     and changes nothing else (the extension was going away).
                     Page files: only client.js and client.css are ever
                     served (clientFile()), and only for a running extension.
                     Data: data/ext-<name>.json and data/ext-<name>.<key>.json
                     (the "." separator cannot appear in a name or a key, so
                     two extensions' files cannot collide).
bin/status.js        the one CLI: hook subcommands, Claude subcommands,
                     `issue` (the Issues tab), `search`, `card show`,
                     ensure-server, session resolution.
                     `card show <id>` (issue #86) prints one card, from the
                     board or the archive. Rules to keep:
                       * it only reads, and it has no route of its own. The
                         card comes from GET /api/resolve?session=, which is
                         as old as the search, so a server that found an id
                         can print it. The column labels and the project
                         names come from two more GETs, and the stored values
                         stand in when one of them fails. Never
                         resolveOrCreateSession();
                       * stored text goes to a terminal: cell() for one line,
                         block() for text that keeps its line breaks,
                         jsonText() for JSON. Each takes out or escapes the
                         other control characters, because an escape sequence
                         in a card could move the cursor or hide text;
                       * no `card` command writes. A session changes its card
                         with `set` and the others, and userNote is the
                         user's alone.
public/index.html    markup for all three views (board/projects/archive)
public/app.js        the entire front end. No framework, no build — and the
                     largest file in the repo, so it is worth grepping for the
                     render function you want rather than reading it top to
                     bottom.
public/styles.css    all styling, hand-written custom properties
test/                node:test suites (no runner dependency)
.github/workflows/   claude-review.yml only (issue #39): an owner-only
                     "@claude" PR review. Its token cannot write repo
                     contents, but it can still write PR and issue comments.
                     Not a test runner, and not a runtime dependency. Actions
                     are pinned to commit SHAs; keep it in step with
                     Hibearnate's copy.
.github/dependabot.yml  github-actions only (there is no npm dependency to
                     track): monthly, a 7-day cooldown, minor and patch
                     grouped. It is what bumps the pinned SHAs above. Also
                     kept in step with Hibearnate's copy.
examples/            hook JSON, CLAUDE.md snippet, /post-status — setup copy
extensions/          one folder per extension. gitignored: each extension is
                     its own repository or a local folder, and this
                     repository tracks none. AGENT_STATUS_EXTENSIONS (an
                     absolute path) points the server at another folder.
data/                runtime state. gitignored. see constraint 4.
```

### Data flow, end to end

```
Claude Code hook ──► bin/status.js <subcmd> ──► HTTP POST ──► server.js
                                                                 │
                                              lib/store.js ◄─────┘
                                                   │
                              debounced atomic write to data/board.json
                                                   │
                                          store.emit('change')
                                                   │
                                    SSE /api/events ──► public/app.js
```

`bin/status.js` calls `ensureServer()` before most requests, which
health-checks `/api/health` and spawns `server.js` detached if it is down, in
the dashboard's own folder and never the caller's
(`config.serverSpawnOptions()` has the two reasons). There are two deliberate
exceptions:

- The skip-listed branch of `hook-user-prompt`: a session that only ever runs
  `/git-commit-message` must not start the dashboard at all, so that path does
  its skip-list check against a local file *before* any network or spawn.
- `hook-session-end`. Claude Code cuts the whole SessionEnd phase off at
  **1.5 s** unless a hook declares a `timeout` (the bound is
  `max(1500, min(largest hook timeout, 60000))` ms, or
  `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`), and a spawn plus readiness poll
  cannot fit. It POSTs once with a short timeout and falls back to a
  `lib/pending-ends.js` marker. Issue #32 was this hook dying inside
  `ensureServer()`, which left every such card on "idle" forever. Do not put
  `ensureServer()` back on this path.

---

## Running and testing

```sh
node server.js                     # foreground; usually already running
node bin/status.js ensure-server   # start only if down
node bin/status.js url             # print the dashboard URL
npm test                           # node --test in test/, and nowhere else
```

- **`npm test` is `cd test && node --test`** (issue #87). With no `cd`,
  `node --test` also finds the tests of every installed extension, because
  `extensions/` is below this folder. `node --test test/` is not the shorter
  way to say it: an argument is a glob or a file, so that is an error ("Cannot
  find module"). A glob (`test/*.test.js`) works too. The `cd` is there
  because it is also right on older versions of Node, where a glob fails under
  Windows and nothing would say why. `test/npm-test-scope.test.js` runs
  the script from `package.json` over a small tree and fails if an extension's
  test runs. One consequence: a file you name is relative to `test/`, so it is
  `npm test -- store-files.test.js`. An extension's tests run from its own
  folder.

- **Front-end changes** (`public/*`) need only a browser reload. Everything is
  served with `Cache-Control: no-store`, so there is no cache to bust.
- **Server changes** (`server.js`, `lib/*`) need a restart, and a restart is a
  visible event for the user — see below.
- **Tests** are `node:test` with `node:assert`. `test/store-projects.test.js`
  is the pattern to copy: construct a real `Store` with
  `new Store({ files: false })`, stub `_scheduleSave`, and replace
  `store.board` with a fixture. `files: false` matters: the plain constructor
  reads `data/board.json`, `archive.json` and `projects.json`, and
  `readJsonSafe()` renames a corrupt one aside, so a plain `new Store()` in a
  suite can move a file in the user's `data/`. With the option the store reads
  and writes no file (`test/store-files.test.js` pins this). Preserve that
  property in any new suite. A suite that needs the real files of a `Store`
  copies `lib/` to a temp folder and loads the store from there, because the
  store uses the `data/` folder beside its own `lib/`:
  `test/archive-write-order.test.js` is the pattern, and it can stop a save after
  any write. `files: false` covers `Store` only: `lib/settings.js`,
  `lib/pending-ends.js` and `lib/skip-prompts.js` have their own `data/` paths,
  so a suite that uses them must point them at a temp folder or a stand-in.
- **A test of a CLI subcommand must not spawn `bin/status.js`.** Almost every
  subcommand calls `ensureServer()`, and a health check that times out on a
  busy machine would then start a real server on the user's `data/`. Split
  the command as `search` is split: `runSearch()` does the requests and
  returns the text, `searchCommand()` starts the server, prints and exits.
  `test/search.test.js` calls the first with `PORT` set to its own server.
  `card show` has the same split (`runCard()`, `cardCommand()`,
  `test/card-show.test.js`).
- **Route tests** go through `createServer()` from `server.js`:
  `test/server-routes.test.js` is the pattern. Requiring `server.js` starts
  nothing; `node server.js` runs `main()` only because it is the entry point
  (`require.main === module`). `createServer(opts)` takes stand-ins for every
  collaborator that touches the disk or the network (`store`, `issueStore`,
  `settings` — use `settingsLib.createSettingsStore(null)`, which never
  writes — `usage`, `repo`, `skipPrompts`), and `background: false` turns off
  the Hibearnate lease, the pending-end drain, the repo-link backfill, the
  watched-column prune and the usage poll. Listen on port `0`, and call
  `close()` in `after`: it clears every interval the server started. The pid
  file, the `EADDRINUSE` exit and the process handlers live in `main()`, so a
  test never gets them. One server per process: the routes read module
  bindings, so a second `createServer()` before `close()` throws.
- **Extension tests** (`test/extensions.test.js`) pass `extensions: { dir,
  dataDir, env, log }` to `createServer()`: a temp folder of extensions
  written by `before()`, a temp data folder, a stand-in environment for
  secrets, and a log sink. The fixture extensions are written at run time and
  are NOT files under `test/`: `node --test` runs every `.js` file in a folder
  named `test`, so a fixture's `server.js` there would be run as a test. With
  no `extensions` option the host looks at the real `extensions/` folder, but
  loads only what the settings store turns on, so a suite with an in-memory
  settings store runs no extension unless it turns one on. `extensions:
  false` gives a host over no folder.
- **Page code** has no module to require. `test/issue-board.test.js` lifts a
  pure top-level function out of `public/app.js` by name and runs it in a
  `vm` context with the state it reads (`pageFunction()`). Use that for a
  decision the page makes, and keep such a decision in a function of its own;
  what needs a DOM is checked in a browser.
- `lib/origin.js` is a pure function of two headers and a port precisely so
  the gate can be tested without binding a port. Keep new security decisions
  equally testable.

### Working on a live system

- **Restarting the server is user-visible.** Every other open session's card
  lives in this process. `flushSync()` on `SIGINT`/`SIGTERM` protects the data,
  but the user's dashboards will blink and reconnect. Say so before you do it,
  and prefer doing it once at the end over a restart per iteration.
- **A second instance is harmless but useless.** `EADDRINUSE` makes the new
  process exit quietly, leaving the original owner of `data/board.json` in
  place. If a change seems not to have taken effect, check whether the old
  process is still the one on the port (`node bin/status.js ensure-server`
  reports health, not identity — check `data/server.pid`). An instance on
  *another* port (a scratch copy under `PORT=4799`) is not harmless on
  Windows: it writes its own Hibearnate lease (`agent-dashboard-4799`) from
  its copied board, whose Working cards then keep the laptop awake until they
  go stale. Start scratch copies with `AGENT_STATUS_HIBEARNATE=0`.
- **Never hand-edit `data/board.json` while the server is up.** The in-memory
  board is authoritative and the next debounced save overwrites the file.
- **Verifying in a browser touches real data.** The board shows real project
  names and session text. Screenshots of it must not be committed —
  `.gitignore` blocks stray `*.png`/`*.jpg` for this reason, with only curated
  `docs/` images allowed through.

---

## Architecture notes worth having before you edit

### `lib/store.js` — the data model

- The board is one in-memory object; writes mutate it and call
  `_scheduleSave()`, which debounces 120 ms and then does an **atomic write**
  (temp file + rename), falling back to an in-place write on Windows `EPERM`.
  One `'change'` event fires per debounced save, so an SSE burst is coalesced.
- **A card that moves is in the file that gains it before it leaves the file
  that loses it** (issue #80). The process can stop between two writes, and
  "board, then archive" for every save lost a card that was just archived.
  `_writeFiles()` has the order: a save that puts a card in the archive writes
  the board with that card still in it, then the archive, then the board without
  it; every other save writes the board, and the archive only when it changed.
  Three things depend on it:
  - A card goes from the board to the archive only through `_putInArchive()`,
    and back only through `_takeFromArchive()`. The first one tells the save
    which cards are new in the archive. The second one records in
    `takenFromArchive` which entry `archive.json` can still have.
  - A board card with an `archivedAt`, in Done, is a card that a stop caught on
    its way. `mergeDoubledCards()` puts it in the archive at the next start. So
    nothing else may set `archivedAt` on a card that stays on the board.
  - The archive never goes first. If `archive.json` cannot be written, the save
    fails there, and every other change of the board is on the disk already.
- **Paths are compared through `normalizePath()`** (separators folded to `\`,
  lowercased). Every place that groups by project — `listCards()`,
  `projects()`, `projectSummary()`, `resolveByProject()` — must go through it,
  or the same folder recorded with a different drive-letter case splits into
  two projects. This is Windows-shaped and knowingly so; see the README's
  platform section.
- A **corrupt JSON file is backed up, not lost** (`readJsonSafe` renames it
  to a `.corrupt-<timestamp>` sibling and falls back). Keep that behaviour in
  any new file reader.
- A **save that fails is tried again until it succeeds** (issue #97), in both
  stores, with the waits of `lib/save-retry.js`. `hasPendingSave()` means
  "memory is ahead of the disk" and is a flag, not a look at the timer: the
  fault handlers in `server.js` ask it before the process ends. A row of
  failures is one log line, and a try that has nothing new to tell sends no
  `'change'` event. The timer code is written out in each store on purpose.
- **One card for each session id** (issue #74). An id is on the board or in
  the archive, never in both. `upsertSession()` is the one place that makes a
  card, and it looks in the archive before it does: an archived card comes back
  to Working through `_bringBack()`. Anything new that puts a card on the board
  must keep that. `getCardAnywhere()` reads the board first, so a second, empty
  card hides the archived text from `issue notes` and the Issues tab.
  `mergeDoubledCards()` repairs pairs from an older version, and pairs from a
  stop between two file writes. It runs in `startBackground()`, not in the
  constructor, because an `EADDRINUSE` loser builds a Store too. It puts the
  archived text above the board card's own, because `_capBody()` trims from the
  top and only the archived text has a backup. A card that leaves the archive
  keeps the entry's `archivedAt` in `takenFromArchive`, so an entry that a
  failed write of `archive.json` left behind is dropped and not merged again.
  Only a real merge copies `archive.json` first: a pair from a stop is one card
  twice, and the copy is as large as the archive.
  With no session id, `bin/status.js` makes the id from the WHOLE folder path
  (`folderSessionId()`). An id that two folders can share lets a command in one
  project bring back and overwrite the card of another. Pairs from the time
  when they did share one are not merged: `_giveOwnId()` moves the archived
  card to its own id. A merged description may pass `MAX_BODY` once, because
  the user's decision is that the merge loses no text.
- Columns: `DEFAULT_COLUMNS` are reconciled into an existing board on every
  boot, so label/colour changes propagate — but the user's custom columns and
  their chosen order are left alone. `done` stays pinned last.

### `public/app.js` — the front end

One file, no framework, no build. Conventions in force:

- **`el(tag, attrs, children)`** is the only DOM constructor. It handles
  `class`, `text`, `html`, `style`, `on*` handlers and plain attributes. Use it
  rather than template strings — the one remaining string path
  (`renderCommandFilter`, which replaces a `<select>`'s `<option>` list
  wholesale) escapes every interpolation through `escapeHtml()`.
- **A re-render must not rebuild a control that is open.** `render()` runs on
  every poll and every SSE event, so anything rewritten unconditionally is
  rewritten under whoever is using it — closing a dropdown, resetting a scroll
  box, or destroying the node `aria-activedescendant` points at (which several
  screen readers announce again). Two guards implement this, and new UI needs
  one of them: `setOptions(sel, html)` for `<select>` options, and the
  `list.dataset.sig` check in `renderComboList()` for the project combobox.
  Both compare a signature of what would be drawn and bail when it matches.
  Controls that must survive the rebuild can also live outside `#boardView`
  altogether: the selection bar (`#bulkBar`, issue #34) does, and `render()`
  only syncs it in place. A per-card control that takes focus (the note
  editor, the selection checkbox) needs its focus put back after the rebuild —
  see `focusedNoteControl()` and the `data-select-id` restore in `render()`.
- **A card on the page has no `history` and no `externalEdits`.** `refresh()`
  asks for `GET /api/board?light=1`, and `lightCard()` in `server.js` swaps the
  two lists for `historyCount`, `externalEditCount` and `listsKey`. They were
  three quarters of an answer that every tab reads again on every change of any
  session. `loadCardDetails()`, called at the end of `render()`, gets them from
  `POST /api/card-details` for the cards that are open and drawn. Rules to keep:
  - The answer is put into the cards that are on the page
    (`fillCardLists()`), and never calls `render()`: that would take focus off
    the control that opened the card, and a failed load would ask and render
    without an end.
  - `listsKey` says which version of the lists a card has. `listsOf()` makes it
    from the two lengths and the newest entry of each list, for the board and
    for the lists alike, and the page keeps the lists under the key they CAME
    with. So a new way to change a list has to change its length or its newest
    entry; an edit in the middle of a list would not be seen.
  - A failed load is shown (`LISTS_FAILED`, or `LISTS_OLD` above the rows the
    page already had) and tried again only after the next board answer
    (`detailsFailed`), because `render()` also runs on every filter change.
  - A new field that only an open card shows, and that can be long, belongs in
    `lightCard()` and in `/api/card-details`, not in the board answer.
  - `light=1` is asked for, never the default: a tab that was open before the
    update, an extension's `api.dashboard('GET', '/api/board')` and the user's
    own scripts expect whole cards. The reverse holds too: `cardLists()` reads
    a card with no `historyCount` as a whole one, for the archive and for an
    older server.
- **The board's sideways scrollbar is a second element, `#boardScroll`.**
  `#boardView` scrolls sideways inside its own box, and that box's scrollbar
  is at the bottom of the board, which on a real board is several screens
  down. A side panel (issue #68) takes 420px, five columns stop fitting, and
  the columns off to the right could then be reached only from the end of the
  page. `#boardScroll` is a one-line scroll box after the board with
  `position: sticky; bottom: 0`; `syncBoardScroll()` gives it the board's
  scroll width, shows it only when the board overflows, and hides the board's
  own scrollbar meanwhile (`.proxied`). The two positions are copied to each
  other with a pixel of slack (`copyScrollLeft()`), which is what stops an
  echo at fractional zoom. It is `aria-hidden` with `tabindex="-1"`: the
  board itself is the keyboard's scroll target. Anything new that changes how
  much of the board fits without a `render()` must call `syncBoardScroll()`
  (`setView()` and `syncSidePanels()` do); the `ResizeObserver` is only the
  net under that, and it runs a frame late. The Issues board has a bar of its
  own, `#issueScroll`: `BOARD_SCROLLS` lists the pairs, and one function syncs
  both.
- **The header stays at the top in large windows only** (issue #85, the user's
  decision). styles.css decides it: more than 900px wide, at least 600px high,
  and more than 1320px wide while a side panel is open. On the Board tab the
  header is 597px high at 320px wide, so a header that always stays would leave
  nothing of the page. Two things to keep:
  - `body` has `min-height: 100%` and never `height: 100%`. A sticky element
    stays inside its parent, so a body of one window's height takes the header
    away with it on a longer page. Nothing fails when that comes back; the
    header only scrolls away again.
  - `syncHeaderHeight()` gives the page a `scroll-padding-top` of the header's
    height. Without it, Shift+Tab up a long board put 19 of 60 controls behind
    the header. It reads from the computed style whether the header stays, so
    the conditions are written once. A change that can make the header stay or
    go with no change of its size must call it (`syncSidePanels()` does).
- **The Issues tab has two layouts and one render** (issue #75).
  `renderIssues()` draws the list or the board into the same `#issueList`, so
  every guard in it holds for both; do not give the board a render of its own.
  A card is `issueNode()` in a wrapper that adds the Move control, which is
  what keeps "no public link on a security item" and the extension sections
  true on the board without a second copy. What the board adds:
  - A rebuild also waits while a card is dragged (`issueDrag`) and between
    the press and the release of a click (`issuePressUntil`). The second one
    is for the list too: the press on a button is what takes focus from a
    select, that starts the rebuild that waited for the select, and the button
    was gone before the release, so the browser sent no click.
  - After a rebuild, focus goes back to the same control in the card's new
    column. The page scrolls there only after the user's own Move or Save
    status (`issueFollow`), never after a background refresh or a drop. When
    the card left the board, focus goes to the column it was in.
  - The drag handle is the `<summary>`, and the drag carries its own type
    (`ISSUE_DRAG_TYPE`), not `text/plain`. With the whole card draggable, the
    mouse could not select text in an open card; with `text/plain`, a drag of
    that text would be read as a card.
  - A move and **Save status** both send through `postIssueStatus()`, which
    keeps the counts that protect an unsaved choice while a request runs.
  - A column that refuses the card's kind still takes the drop. The browser
    sends no event for a drop that is not taken, and the reason could then not
    be given.
- **State lives in the `state` object at the top**, preferences persist through
  `loadPrefs()`/`savePrefs()` into one `localStorage` key. **Every persisted
  value is validated on read** against a known set, because a stale or
  hand-edited pref must never leave the user looking at an empty board, or a
  hidden panel, with no visible way back. Follow that pattern for anything new.
- **Client-side filters call `render()`, not `refresh()`.** `refresh()` is a
  round trip and is only needed when the server's answer changes (the project
  filter, which is a query parameter).
- **SSE uses a leader election.** Browsers cap concurrent HTTP/1.1 connections
  per origin at 6, and an `EventSource` holds one open indefinitely — a stream
  per tab meant six open dashboards starved every subsequent `fetch`. One tab
  holds a Web Lock, owns the only stream, and fans events out over
  `BroadcastChannel`. Do not open an `EventSource` anywhere else.
- **Extensions reach the page through `Dashboard.extend(name, setup)`** (issue
  #68; the "extensions" section near the end of the file, and the `ext`
  registry near the top). `loadExtensions()` asks `GET /api/extensions` and
  adds a same-origin `<script src="/ext/<name>/client.js">` (and a
  stylesheet) for each running extension, after everything else at boot and
  never awaited: the board draws and polls whatever an extension does. The
  hooks follow the re-render rule above by construction, in two kinds:
  - *inside* the core's render (`cardBadge`; `issueBadge` on the closed row of
    an item, inside its `<summary>`; `issueSection` in the open item): the hook
    returns a node and the core places it during the render, because a node
    added from outside would be gone at the next poll. They run through
    `extNodes()`, which removes a hook that throws, so one bad extension
    cannot leave the board half drawn on every poll.
  - *beside* it (`addTab`, `addPanel`, `settingsSection`): the extension gets
    an element of its own that `render()` never touches. A tab joins the real
    tablist (`TABS` is pushed to, so roving tabindex and the arrow keys just
    work); a side panel lives in `#sidePanels`, outside `<main>`. `setCount()` on the
    panel's handle puts a number on its button in place, like a tab's.
  An extension's tab and open panel are persisted (`view: 'ext:name:id'`,
  `sidePanel: 'name:id'`), validated by shape on read, and only restored when
  an extension registers exactly that key (`ext.wantedView`/`wantedPanel`),
  because at `loadPrefs()` time no extension script has run and it may never.
  A restored panel must not take focus: `onOpen({ byUser: false })`.
  At 900px and under a panel covers the page (styles.css), and then the page
  behind it is made `inert` (`syncSidePanels()`, `SIDE_BEHIND`): otherwise
  Tab leaves the panel for controls that are on screen nowhere (WCAG 2.4.11).
  The width is written twice, in the media query and in `SIDE_COVERS`; change
  both together. `api.showCard()` goes through `showCardForExtension()`, not
  `showLinkedCard()`: the latter falls back to the Issues tab, which is wrong
  for a caller that is not on it.
  Turning an extension on or off reloads the page (`location.reload()` after
  the settings save): a script that has run cannot be taken back out. That
  covers the tab that saved. Every OTHER tab finds out from the board poll:
  `GET /api/board` carries `extensions`, the names whose page files are
  served now (`extensions.clientNames()`, from memory, no disk read), and
  `extensionWentAway()` reloads a tab that runs one that is no longer in the
  list. Only a name going away reloads; a list the server does not send (an
  older server under a newer page) is not an answer; and a tab reloads for
  this at most once a minute (`sessionStorage`), so a fault can never turn
  the board into a reload loop. The user chose the reload over a notice
  (2026-12-21): "off" has to be true of every tab, and the cost is a
  half-typed note in a tab the user is not looking at.
  The Settings dialog sends `extensions` only when the user changed one of
  its boxes (`settingsExtensionsAsOpened`): the lists decide which code runs,
  and a dialog opened before another tab revoked something must not send its
  old lists back with an unrelated save.
- **Accessibility is a maintained property here, not an afterthought.** The
  view switcher is a real `role="tablist"` with roving `tabindex` and
  activation-follows-focus; the filter note is a `role="status"` live region
  because the board is rebuilt wholesale and would otherwise change in silence;
  the scrollable table is focusable; the usage meters redraw under forced
  colours. New UI is expected to hold the same line. `wordpress-accessibility-patterns`
  is not the right reference here (this is not WordPress) — WCAG 2.2 AA and the
  ARIA APG patterns are.
- **A dialog with a Save bar can hide what the user needs behind that bar**
  (issue #82). The dialog element is the scroll box and `.pe-actions` sticks to
  its bottom edge, so whatever is at the end of the form is under the bar or
  below the window. Two rules follow. The error of a failed save goes *in* the
  bar (`.with-error`), and in the two edit dialogs only through
  `showEditError()`, which makes room for the taller bar before it moves focus
  to the field. And the dialog's `scroll-padding-bottom` is the height of the
  bar: change the two together. The `keyup` listener beside `showEditError()` is
  for text boxes, where the browser scrolls to the text cursor and not to the
  box.

### The write gate

`lib/origin.js` decides it, `server.js` applies it **once** at the top of
`handleApi()`. A GET needs a loopback `Host` only (no CORS headers, so another
origin cannot read a response, but a DNS-rebinding page can, and
`/api/issues` holds unreported security details). Every other method needs a
trusted `Origin` (exact match against this server's own two origins, or
absent — which is how the non-browser CLI gets through) *and* a loopback
`Host` (which is what defeats DNS rebinding).

The single check point is the design: it started life guarding only
`open-folder`, and `DELETE /api/cards/:id` sat unprotected because a
cross-origin form POST with `Content-Type: text/plain` still parses as JSON on
the way in. **Do not reintroduce per-route gating** — a new write endpoint must
be covered the day it is added.

Extension routes (issue #68) keep that property by construction.
`/api/ext/<name>/…` is dispatched from inside `handleApi()`, on the lines
right after the gate, and `api.route()` is the only way an extension can add
a route, so no extension route can exist outside the gate. Do not give
extensions a way to see `req`/`res`, to add a listener to the server, or to
register a path outside `/api/ext/<name>/`: each would be a way round it.
Their page files (`/ext/<name>/client.js`, `client.css`) are static files,
served like `public/`, with the same security headers.

Extension routes pass one more check, at that same dispatch point:
`origin.allowsFetchSite()` refuses a request whose `Sec-Fetch-Site` header is
present and is not `same-origin` or `none`. The gate lets a GET through on its
`Host` alone, and that is sound for the core because every core GET only
reads; it says nothing about what an extension's GET handler does, and a page
on another site can start a GET with an `<img>` (no `Origin` header to
refuse). The user chose to enforce this for extension routes only, and to
leave the core gate as it is (2026-12-21). It is not per-route gating: it is
asked once, for every extension route and every method, at the one place
those routes are dispatched. A request with no such header passes (the CLI,
the hooks, the route tests), so do not write a test or a doc that says "an
extension route cannot be reached from another origin" without that caveat.

`open-folder` keeps an extra restriction on top: the path comes only from a
stored card record, never from the request body.

**The gate compares against the bound port.** `server.js` passes
`server.address().port`, taken on `'listening'`, as the third argument of
`allowsRequest()`. `lib/origin.js` no longer reads `config.resolvePort()`
itself: that read `PORT` or `data/server.port` on every request, so an edit to
the file under a running server made every browser write fail with a 403. With
no usable port the gate refuses any request that has an `Origin`, which is the
safe way for a missing argument to fail (the CLI sends none).

Two things sit beside the gate in `server.js`, in `route()` and `listener()`,
and cover what the gate does not:

- **`securityHeaders()` goes on every response**, built per response from the
  current settings. The gate decides which requests may change the board;
  `frame-ancestors` decides which pages may show the dashboard in a frame. The
  gate cannot answer the second question. It is a setting (`settings.framing`,
  ⚙ Settings → Frames):
  - **Off (the default):** `frame-ancestors 'none'` and `X-Frame-Options: DENY`.
  - **On:** `frame-ancestors 'self'` plus the allowlist (default
    `vscode-webview:`, `http://127.0.0.1:*`, `http://localhost:*`, which is
    what VS Code's Simple Browser and a local tool page need), and **no**
    `X-Frame-Options`: it has no allowlist form, and `DENY` would override the
    policy in a browser that reads both.

  Every allowlist entry is written into a header, so `lib/settings.js` checks
  each one against a whitelist grammar (`frameSourceError()`: a CSP
  scheme-source or host-source, at most 200 characters, no whitespace, `;`,
  `,`, quote, backslash or control character). A POST with a bad entry is
  refused whole with a 400 that names the entry (`framingPatchError()`); a
  hand-edited file has bad entries dropped on load (the `CLEANERS` entry), and
  a stored `allow` that is not a boolean reads as off. `securityHeaders()`
  filters the list once more at use: a CR or LF in a header value makes
  `setHeader()` throw, and that would turn every response into a 400.

  The rest of the policy is `script-src 'self'` with no `'unsafe-inline'` for
  scripts, so **do not add an inline `<script>`, an `onclick="…"` attribute,
  or a resource from another origin**. The browser blocks it, silently unless
  the console is open. Style *attributes* (what `el()` writes) are allowed by
  `'unsafe-inline'` in `style-src`, and `data:` in `img-src` is the favicon; a
  new external font, image or stylesheet needs the policy widened on purpose.
  The other headers are `X-Content-Type-Options: nosniff`,
  `Cross-Origin-Resource-Policy: same-origin` and `Referrer-Policy:
  no-referrer`.
- **The request listener is wrapped in a `try/catch`.** `handleApi()` is async,
  so its throws are rejected promises and 500s. The rest of `route()` runs
  synchronously inside the listener, and some calls there report bad input by
  throwing rather than by returning an error. The catch answers `400` with the
  strict headers for that one request. Keep new synchronous work in `route()`,
  inside that wrapper.
- **`readTarget()` reads the address of a request, and does not use
  `URL.pathname`** (issue #88, when `url.parse()` went). `URL` resolves `..`,
  also when it is written `%2e%2e`. `/../server.js` would then be a file that
  is not there (404) and no longer a path that leaves `public/` (403), and
  `/x/../api/board` would be an API request. The path is cut from the target as
  it was sent, and `URL` reads the query and throws for an address that is not
  valid. `test/request-target.test.js` holds the table of what `url.parse()`
  answered.

`/api/events` is checked as a read (loopback `Host`) before the stream opens.
It used to return before `handleApi()`, where that check lives.

`readBody()` always resolves to a plain object. JSON that parses to `null`, a
string, a number or an array reads as `{}`, so a route can take fields off the
body without a type check of its own — but each *field* is still whatever the
caller sent. Check a field's type before it becomes a key, a path or an
argument: `sessionOf()` requires a non-empty string for the session id on every
route that reads one, and `POST /api/cards` stores a non-string `project` as
`''`. The body is decoded with `req.setEncoding('utf8')`, so a multi-byte
character split across two TCP chunks arrives whole.

### Hooks and the skip list

Card creation is on `UserPromptSubmit`, not `SessionStart`, because opening a
chat you never use should not mint a ticket. Every *other* hook path — the Stop
backstop, model recording, external-edit tracking, session-end — **no-ops when
the card is absent** rather than creating one. That is what makes suppressing
creation at one point sufficient; preserve it.

`lib/skip-prompts.js` matching is deliberately strict: the prompt must be the
invocation and nothing else. Anything unrecognized falls through to "real
work", which is the safe direction to fail. A malformed or empty override file
restores the defaults rather than turning skipping off.

---

## Code conventions

- **`'use strict';` at the top of every file.** CommonJS throughout
  (`"type": "commonjs"`); no ESM, no `import`.
- **Comments explain *why*, at length.** This codebase's comments are unusually
  narrative on purpose: they record the reasoning and, often, the bug that
  produced the current shape ("this used to guard only open-folder, and…").
  That is the house style — match it. A comment that restates the code is
  noise; a comment that says which failure the line prevents is the point.
  When you change a behaviour, **update the comment that justified the old
  one** rather than leaving it to contradict the code.
- Two-space indent, semicolons, single quotes, trailing commas in multi-line
  literals.
- Errors degrade, they do not crash. `try/catch` with a `/* ignore */` or a
  best-effort fallback is idiomatic here — a hook must never take a session
  down, and a failed usage fetch must never blank the board.
- Front-end and back-end share no module system; small pieces of logic are
  deliberately mirrored (`skipCommandNames` exists in both `lib/store.js` and
  `public/app.js`). When you touch one, check the other — the mirroring is
  noted in comments at both sites.

### Documentation register

Per the user's global instructions: **README.md is written in Simplified
Technical English** for a human reader — short sentences, active voice, no
marketing language, every claim verified against the code. Use the
`readme-auditor` skill when revising it. **This file, and code comments, are
the verbose technical register** — say the *why* at whatever length it needs.

Keep the README honest. It documents behaviour in fine detail (thresholds,
counts, exactly which filter tracks which toggle), so a behaviour change that
lands without a README edit leaves a false statement in the manual.

### Version numbers

`package.json` is the only place the version is written. Per the user's global
rule: **bump the patch position only.** Minor and major are the user's call.

---

## Git

The user manages their own git workflow. **Do not commit, push, create PRs, or
comment on GitHub unless explicitly asked** — this is enforced by deny rules as
well as by instruction. `/git-review` is the user's pre-commit gate; running it
is their move, not yours.

Note the irony worth remembering: `/git-review`, `/git-commit-message` and
`/pr-description` are all on this project's own skip list, so a session that
only runs them leaves no card behind.

---

## Keeping your own card current

This project defines the dashboard the user watches. Its own status conventions
apply here as everywhere else:

```sh
node bin/status.js set --headline "…" --body "…"     # at the start of real work
node bin/status.js note --bullet "…"                 # as a task sprawls
node bin/status.js needs-input --body "…"            # blocked on the user
node bin/status.js done-for-review                   # you think it is ready
```

The session id resolves automatically from `CLAUDE_CODE_SESSION_ID`, so
`--session` is rarely needed. Never mark a card done.
