# Claude Session Status Dashboard

A local Kanban board that tracks the status of **every Claude Code & other agentic session** across
all your projects, so when you have several sessions running at once you can see
at a glance which are working, which need you, and which are ready for review.

Default location after install at **http://127.0.0.1:4787**.

![Screenshot of the dashboard: four Kanban columns of Claude session cards, beneath a row of usage meters.](docs/screenshot.jpg)

One **card per session**, keyed by its session id and tagged with the
project folder it ran in. Cards move through columns automatically as sessions
work and stop; **you** decide when something is truly *Done*.

Reading the shot above: **Working / Needs Input / Ready for Review** are the
three fixed columns Claude itself moves cards between, **Merging** is a custom
column managed by hand, and **Done** is hidden behind a toggle. Each card carries
its project folder, git remote and branch, the model that did the work, and a
**⚙ auto-captured** badge where Claude stopped without declaring an outcome.

---

## How it works

- **Zero dependencies.** Pure Node (v24+); nothing to `npm install`. A single
  long-lived server process owns `data/board.json`, so many sessions writing at
  once never race.
- **Auto-starts itself.** The first-prompt hook health-checks the server and
  launches it (detached) if it's down — you never have to remember to start it.
- **Cards are created and moved by hooks + a tiny CLI:**

| Trigger | What happens |
|---|---|
| **First prompt** (UserPromptSubmit hook) | Creates this session's card in **Working**, tagged with the folder. Only fires once you actually send a message, so opening an empty chat never makes a ticket. |
| **Your reply** (UserPromptSubmit hook) on a card in *Needs Input* | Moves it back to **Working** (logged in its history); the Stop backstop returns it to *Needs Input* if the turn ends without an outcome. |
| **Your reply** on a card in *Ready for Review* or your own column | The card stays in its column and shows **⟳ working on a reply** until the Stop hook runs or the card moves. Until then, it counts as **Working** for [Hibearnate](#hibearnate-keep-a-windows-laptop-awake). A card in *Done* does not change. |
| **Every prompt / Stop** | Refreshes the card's session metadata from the transcript: the **auto-generated session title** (same as the VS Code tab title — shown italic as the headline until Claude sets one), the plan **slug**, the **git branch** (⎇ badge, linked on GitHub repos), and the transcript path. |
| Claude runs `status.js set` | Sets the headline + description (stays **Working**). |
| Claude runs `status.js note` | Appends a bullet as the task sprawls. |
| Claude runs `status.js needs-input` | Deliberate hand-off → **Needs Input**. |
| Claude runs `status.js done-for-review` | Claude thinks it's ready → **Ready for Review**. |
| Claude runs `status.js end` | Marks the session **ended**, if you turned on **Let sessions mark themselves ended** in **⚙ Settings**. Off by default. The card stays in its column. |
| **Stop** hook (backstop) | If Claude left the card in *Working*, captures "where it left off" from the transcript, moves it to **Needs Input**, and flags it **⚙ auto-captured**. If the session is already **ended**, the card stays in *Working*, because an ended session does not wait for you. If you replied to a card in *Ready for Review* or your own column, and no column change came after the reply, the hook captures "where it left off" and flags it **⚙ auto-captured**. The card stays in its column. |
| **PostToolUse(Edit\|Write)** hook | Any file edited *outside* the project folder is listed on the card (⚠ external edits). |
| **SessionEnd** hook | Marks the session **ended** (live-dot turns grey). If the server is not running or returns an error, the hook leaves a marker file. The server applies the marker when it next starts. |
| You, in the UI | **Mark done**, **Archive**, **Restore**, or **Delete**. Select several cards to mark them done, mark them ended, archive them, or move them (see [Selecting cards](#selecting-cards)). |

The **⚙ auto-captured** badge is the tell: it means the Stop backstop wrote
"where it left off" because Claude didn't declare an outcome. On a card that
was in *Working*, the backstop also moved it to *Needs Input*, unless the
session had ended. On a card in
*Ready for Review* or your own column, the card did not move.

---

## Setup

Requires **Node 24+**. There is nothing to install — no dependencies, no build
step. Setup is three files you copy, and it matters that you do **all three**:
the hooks put cards on the board, and the `CLAUDE.md` block is what makes those
cards say anything.

```sh
git clone https://github.com/mattcowan/claude-status-dashboard.git
cd claude-status-dashboard
node bin/status.js ensure-server     # verify it starts, then open the URL it prints
```

Everywhere below, `<DASHBOARD_PATH>` is the absolute path to that clone.

### 1. Wire up the hooks *(creates and moves cards)*

Merge the four entries from [`examples/settings.hooks.json`](examples/settings.hooks.json)
into the `hooks` object of your `~/.claude/settings.json`, substituting
`<DASHBOARD_PATH>`.

> **Merge, don't replace.** Each event holds an *array* of hook groups and Claude
> Code runs all of them. If you already have a `Stop` or `UserPromptSubmit` hook,
> append to that array — pasting over it silently disables what you had.

> **Keep the `SessionEnd` timeout.** The `SessionEnd` entry sets
> `"timeout": 10`. Without it, Claude Code gives all `SessionEnd` hooks together
> 1.5 seconds and then stops them. A stopped hook cannot mark the card
> **ended**, so the card stays **idle**.

Restart Claude Code, send a prompt in any project, and a card should appear.
If nothing shows up, see [Troubleshooting](#troubleshooting).

### 2. Add the `CLAUDE.md` block *(makes cards meaningful)*

Paste the block from [`examples/CLAUDE.md-snippet.md`](examples/CLAUDE.md-snippet.md)
into `~/.claude/CLAUDE.md` (every project) or a single project's `CLAUDE.md`.

**This step is not optional decoration.** Hooks can create a card, move it
between columns, and scrape a fallback summary from the transcript — but nothing
in a hook can know that Claude is "tracking down a rounding bug in the checkout
tax". Only Claude can say that, and it only says it because this block asks it
to. Skip this step and every card lands as an italic auto-title stamped
**⚙ auto-captured**, which is the board telling you the truth: nobody declared
anything.

It's worth reading as the design point of the project — the prompt is a
configuration file, sitting alongside the hooks rather than beneath them.

### 3. Install `/post-status` *(optional)*

Copy [`examples/commands/post-status.md`](examples/commands/post-status.md) to
`~/.claude/commands/post-status.md` and substitute `<DASHBOARD_PATH>`. Then
`/post-status` in any session posts an on-demand snapshot — useful for sessions
that were already open before you installed the hooks.

### Troubleshooting

| Symptom | Cause |
|---|---|
| No cards appear at all | Hooks not firing. Most often `node` isn't on the PATH that Claude Code hands hooks — replace `"command": "node"` with an absolute binary path (e.g. `C:/Program Files/nodejs/node.exe`, or the output of `which node`). |
| Cards appear but are all italic and **⚙ auto-captured** | Step 2 is missing. The hooks are working; Claude hasn't been told to write a status. |
| Cards appear for some projects only | A project-level `CLAUDE.md` is in play instead of the global one. |
| Cards stay **idle** and never turn **ended** | The `SessionEnd` hook has no `"timeout"`, so Claude Code stops it after 1.5 seconds. Add `"timeout": 10` to that hook (see [`examples/settings.hooks.json`](examples/settings.hooks.json)). Sessions that crash, or that close with the computer, never send an end signal. Mark those cards ended by hand (see [Selecting cards](#selecting-cards)). |
| Port 4787 already in use | Another instance owns it (harmless — the server exits quietly). Change it with the `PORT` env var or by writing a number into `data/server.port`. |

---

## Running it manually

```sh
node server.js            # start the server (usually unnecessary — hooks do it)
node bin/status.js ensure-server   # start it only if not already running
node bin/status.js url    # print the dashboard URL
```

Port is `4787` by default; override with the `PORT` env var or by writing a
number into `data/server.port`.

**After you update the code, restart the server.** The running server keeps
the code it started with, and `ensure-server` does not replace a server that
answers. The page files load from the folder on each request, so an old server
can show a new page. An old server ignores item fields it does not know. Its
next save writes the whole issues file, which removes those fields from every
item. A return to an older version has the same result. To restart, stop the
process in
`data/server.pid`, then run `node bin/status.js ensure-server`.

## The CLI (what Claude calls)

```sh
node bin/status.js set --headline "Fix checkout tax rounding" --body "…"
node bin/status.js note --bullet "Reproduced with a 3-item cart"
node bin/status.js needs-input --body "Confirm whether the AJAX handler is public"
node bin/status.js done-for-review
node bin/status.js end
```

**`end`** marks this session's card **ended**. It works only when
**Let sessions mark themselves ended** is on in **⚙ Settings**. The setting is
off by default. When it is off, `end` prints a message, changes nothing, and
exits 0, so Claude does not treat it as an error.

- `end` does not create a card, and it does not move the card to another
  column. Ended is not Done.
- `end` needs the session id. It reads `CLAUDE_CODE_SESSION_ID`, or you can
  pass `--session`. It does not guess the card from the folder, because two
  sessions can share a folder.
- `end` is a soft end. The next prompt in that session reopens the card, the
  same as a resumed session. Any other `status.js` command reopens it too, so
  `end` must be the last command.
- The ended badge's tooltip says who ended the session: the `SessionEnd` hook,
  or the session itself.

**`issue`** adds and changes items on the **Issues** tab: bugs, upstream bugs
and security reports. See [The Issues view](#the-issues-view).

```sh
node bin/status.js issue add --file item.json      # one item, or a JSON array
node bin/status.js issue set gb-combobox-enter --status pr-open --pr-url "https://…"
node bin/status.js issue set gb-combobox-enter --add-pr-url "https://…"   # one more
node bin/status.js issue list [--kind bug|upstream|security] [--json]
node bin/status.js issue list --sort severity      # or bounty; the default is updated
node bin/status.js issue list --project searchwp --bounty eligible
node bin/status.js issue list --archived           # the items you archived
node bin/status.js issue show gb-combobox-enter    # the item as JSON
node bin/status.js issue prompt gb-combobox-enter  # the starter prompt only
node bin/status.js issue statuses                  # the status keys per kind
```

**`search`** finds earlier work on the same subject. It prints the cards, the
issue items and the projects that contain all the words you give.

```sh
node bin/status.js search "upload limit"           # in the project of this session
node bin/status.js search upload limit --all       # in every project
node bin/status.js search upload --project "C:\work\my-plugin"
node bin/status.js search upload --kind card       # or issue, or project
node bin/status.js search upload --limit 50        # the default is 20, the maximum is 500
node bin/status.js search upload --json
```

Each result is one line. The columns are the kind, the id, the date, the state,
the folder and the title, with a tab between them. The newest result is first.

| Kind | Text that is searched | Date | State |
|---|---|---|---|
| `card` | Headline (or the automatic title, if there is no headline), description, "where it left off", your note and branch. Cards on the board and in the archive. | Last activity | The column key, or `archived` |
| `issue` | The id, all text fields, the two drafts, the notes on session links, and the notes in the history | Last change | The kind and the status |
| `project` | Name, folder name, keywords and note | Last activity of its newest session | The number of sessions |

- One result must contain all the words, but they can be in different fields.
  Upper case and lower case are the same. The words can come before or after
  the flags. Put `--` before a word that starts with `--`.
- For an item, use its id with `issue show` or `issue notes`. For a card, use
  its id with `card show`. The id of a card is the session id, so you can also
  run `claude --resume <id>` in its folder. A project has no id, so that column
  shows `-`. An item with no known folder shows its repository or slug.
- With no `--project` and no `--all`, `search` uses the folder on this
  session's card. If the session has no card, it uses the current folder.
- A project is one folder. The search does not include its sub-folders or its
  parent folder. A git worktree is a different folder from its main checkout,
  so a session in a worktree does not find the cards of the main checkout. To
  search those cards, use `--project <main checkout>` or `--all`.
- An issue item belongs to a project when one of these is true:
  - A session linked to the item has its card in that folder.
  - The item's `localRepo` is that folder.
  - The item's `repo` is the GitHub repository of that folder. This is the
    link that the Projects view shows, so a link that you set there replaces
    the detected link. A worktree has the same repository as its main
    checkout, so both find the item.
- When there is no result, the message gives the folder that was searched. If
  no session worked in that folder but one worked in a parent folder, the
  message gives the command option that searches the parent folder.
- `search` with no words is an error. So is a flag that it does not know, and
  a search text of more than 300 characters.
- `search` does not change your data. It does not create a card, it does not
  reopen an ended card, and it does not count as activity. If the server does
  not run, the command starts it.

**Security items are in the results.** The output can contain details of
vulnerabilities that are not yet reported. Do not paste it into a public issue,
pull request or commit message.

`GET /api/search` gives the same results as JSON. The parameters are `q`,
`project` or `all=1`, `kind` and `limit`. The server sends status 400 when `q`
is empty, when there is no `project` and no `all=1`, and when `kind` or `limit`
is not a permitted value. `total` is the number of results before the limit.
Each result has `kind`, `id`, `title`, `project` (the folder) and `at` (the
date). For a project, `id` is the folder.

**`card show`** prints one card in full. Use it to read a card that `search`
found.

```sh
node bin/status.js card show <id>
node bin/status.js card show <id> --json
```

- The text has the headline (or the automatic title), the session id, the
  project, the folder and branch, the column, the dates, the card text, your
  note and "where it left off". An empty field is not printed. The dates are in
  the time zone of the computer.
- It finds cards on the board and in the archive, in every project. The line
  with the session id shows `archived` for an archived card and `ended` for a
  session that ended.
- `--json` prints the stored card as JSON, with its history. It adds two
  fields: `archived` (`true` or `false`) and `columnLabel` (the name of the
  column). `projectLabel` is the name that the Projects view shows.
- `<id>` must be the full id of one card. If no card has that id, the command
  prints an error and exits with code 1. It does the same when there is no id,
  when there is more than one id, and for a flag that it does not know.
- `card show` does not change your data. It does not create a card, it does
  not reopen an ended card, and it does not count as activity. If the server
  does not run, the command starts it.

The card of a session that worked on a security item can contain details that
are not yet reported. Do not paste it into anything public.

**Session resolution** (so Claude rarely needs to know its id): `--session <id>`
→ the `CLAUDE_CODE_SESSION_ID` env var Claude Code exposes to Bash → the
most-recently-active non-done card whose project equals the current working
directory. If no card exists yet (e.g. a `/post-status` in a session that
predates the hooks), the CLI creates one. `end`, `issue`, `search` and `card`
do not create a card.

## Hooks (installed in `~/.claude/settings.json`)

Copy-paste config: [`examples/settings.hooks.json`](examples/settings.hooks.json).

All four call this one script in **exec form** (the hook JSON arrives on stdin):

```jsonc
{ "type": "command", "command": "node",
  "args": ["<DASHBOARD_PATH>/bin/status.js", "<subcmd>"] }
```

| Event | Subcommand |
|---|---|
| `UserPromptSubmit` (appended after the existing hooks) | `hook-user-prompt` — creates the card on the first prompt that isn't skip-listed |
| `Stop` (appended after the existing hook) | `hook-stop` |
| `PostToolUse` matcher `Edit\|Write` | `hook-post-edit` |
| `SessionEnd` (appended after the existing hook) | `hook-session-end` |

(Card creation is on `UserPromptSubmit` rather than `SessionStart` on purpose:
`SessionStart` fires when a chat *opens*, which produced empty tickets for
sessions you never used.)

## Skipped prompts (commands that don't earn a card)

Some slash commands are bookkeeping, not work. `/git-commit-message` is the
motivating case: it's run inside an already-open, higher-tier session precisely
to avoid switching models just to draft a commit message. A session that only
ever does that isn't a task, so it shouldn't appear on the board at all.
`/git-review` — a read-only pre-commit gate over changes some other session
already made — is the same shape, and is skipped for the same reason. So is
`/pr-description`, which writes up a branch that some other session built. All
three describe work rather than do it.

`hook-user-prompt` checks the prompt against a **skip list** ([`lib/skip-prompts.js`](lib/skip-prompts.js))
*before* it contacts or spawns the server, so a session that only runs skipped
commands never even starts the dashboard. The check itself is one small file
read. A prompt that actually matches then writes its marker (see below), which
also sweeps the marker directory — a `readdir` plus a `stat` per marker. It is
all local file I/O either way: no HTTP, no server process.

Suppressing creation at this one point is sufficient, because every other hook
path — the Stop backstop, model/meta recording, external-edit tracking,
session-end — no-ops when the card is absent rather than creating one.

**Configuring the list.** There is one list, in one place. The shipped default
is `DEFAULT_COMMANDS` at the top of [`lib/skip-prompts.js`](lib/skip-prompts.js)
— currently `["git-commit-message", "git-review", "pr-description"]`. Add a
command there to skip it for every install.

To override it on one machine without touching the code, write a JSON array of
command names (leading slash optional) to `data/skip-prompts.json`:

```json
["git-commit-message", "git-review", "pr-description", "insights"]
```

That file **replaces** the default rather than adding to it, so repeat any
built-ins you still want skipped. It lives under the gitignored `data/`, which
makes it the right home for commands specific to your own setup — and means a
fresh clone falls back to `DEFAULT_COMMANDS`. A missing or malformed file also
falls back to the default rather than silently skipping everything (or nothing).

That fallback has no "off" switch, which is worth knowing before you reach for
one. A file that is well-formed but yields no usable names — `[]`, `[""]`,
`["  "]`, `["/"]`, `[0]` — is treated exactly like a missing one and restores
`DEFAULT_COMMANDS`; it does **not** turn skipping off. That is deliberate, so a
file that got truncated or emptied by accident can't silently put every
bookkeeping command back on the board. To genuinely skip nothing, empty
`DEFAULT_COMMANDS` in the source instead.

**What counts as a match.** The prompt must be the invocation and *nothing more* —
either the raw typed form on a **single line** (`/git-commit-message`,
`/git-commit-message --no-cosign`), or the expanded form Claude Code stores in
transcripts, where **every** line is a `<command-name>` / `<command-message>` /
`<command-args>` wrapper:

```
<command-message>git-commit-message</command-message>
<command-name>/git-commit-message</command-name>
```

Prose anywhere in the prompt means real work, even if a slash command appears in
it — a prompt that merely *quotes* `<command-name>/git-commit-message</command-name>`
(a code review of this very file, say) still gets a card. Anything the matcher
doesn't recognize — an unclosed tag, a wrapper Claude Code adds in future — also
falls through to "real work", which is the safe direction to fail.

### The `⤴ started late` badge

Skipping is per-*prompt*, not per-session, so a session can start with
`/git-commit-message` and then be given real work — usually by accident, since
the point of running it there was to *not* spend that model on the session. When
that happens, the card is created on the first real prompt and flagged:

- a purple **`⤴ started late`** badge on the card (hover for the count, which
  commands, and when the session actually began), and
- a history entry: *"Card created late — 2 earlier turns skipped
  (/git-commit-message)"*.

Without the flag, `createdAt` would quietly understate the session's real age.

Mechanically: each skipped prompt writes a small marker under
`data/skipped-sessions/<sha256 of the session id>.json` (one file per session,
so concurrent sessions can't race); the first non-skipped prompt consumes it and
passes the count along on the card-creation POST. Markers for sessions that
never came back are swept after 7 days. The flag is only applied when that POST
is what *creates* the card — running `/git-commit-message` midway through an
established session is routine and gets no *started late* badge. It does get a
command tag, below.

### Command tags — which sessions ran a skipped command

Skipped commands still say something useful about a session, even though they
never earn one a card: which sessions have been through the pre-commit gate,
which have had a commit message drafted, and which have had a pull request
written up. Cards carry a tag per command — **🔍 `/git-review`**,
**✎ `/git-commit-message`**, **🔀 `/pr-description`**, or **⌘ `/name`** for
anything else on your skip list — with a **×n** run count and the last run time
in the tooltip.

The **Command** filter narrows the board to sessions carrying a given tag, or to
*Ran any of these*. Its options come from the commands actually recorded on the
board rather than from a fixed list, so a third entry added to
`data/skip-prompts.json` appears there on its own; with nothing recorded yet, the
filter is disabled rather than offered as a control that does nothing.

A name only gets a tag if it looks like a slash command: up to 60 characters of
letters, digits and `. _ - : + /`, starting with a letter or digit. That covers
the shapes commands really take (`git-review`, `plugin:skill`,
`frontend/deploy`) and keeps whitespace, markup and pasted text out of
`board.json`, where these names are stored as keys. Both recording paths apply
the same rule, so a name cannot work before the card exists and then silently
stop working afterwards.

Two paths feed a tag, and the difference matters for the counts:

- **Runs on an established card** are reported live. `hook-user-prompt` posts to
  `/api/hook/skipped-command` *without* `ensureServer()` — the point of a skipped
  prompt is that it never starts the dashboard, so when nothing is listening the
  request fails fast and the tag is simply lost. The endpoint never creates a
  card either: it tags one already on the board, or does nothing. Recording a tag
  deliberately does **not** bump `lastActiveAt`, for the same reason a model
  reading doesn't — drafting a commit message is not the session doing work, and
  bumping the clock would reorder the board and strip the 💤 badge off a session
  that really has gone quiet. Only the first run of each command writes a history
  entry, so a session that drafts six commit messages doesn't bury its own log.
- **Runs from before the card existed** arrive with the *started late* marker
  described above. That marker keeps one count across *all* skipped commands in
  the session, not a tally per command, so it can only prove a given command ran
  at least once — those tags read **×1+** rather than claiming an exact figure.

## The `/post-status` command

Run **`/post-status`** inside any Claude session to make it post its current
status to the board on demand (handy for sessions that were already running
before the hooks existed, or any time you want an up-to-the-moment snapshot).
It's a custom slash command at `~/.claude/commands/post-status.md` — ship it from
[`examples/commands/post-status.md`](examples/commands/post-status.md). The session
summarizes its work, picks Working / Needs Input / Ready for Review, and posts via
the CLI. Add a note inline, e.g. `/post-status blocked on the staging DB creds`.

(Named `post-status` rather than `status` deliberately — Claude Code has a
built-in `/status`, so a custom `status` command would collide with it.)

## Usage limits strip

The bar under the header shows your Claude subscription usage — the 5-hour
session window, the weekly all-models window, and any per-model weekly windows.
Buckets are **discovered dynamically** from the response, so when Anthropic
changes the definitions (Opus-only week, Sonnet-only week, …) the strip follows
without code changes.

Each meter carries a small **pace marker** — a tick showing where usage *would*
be if it were spread evenly across the window (`elapsed / window length`). If the
fill sits left of the tick you're **under pace**; right of it (tick turns red)
you're **on track to exceed** before the reset. Hover any meter for the exact
numbers ("Even pace ≈ 54% by now · you're at 52% (on pace)"). The window length
is inferred from the bucket kind (5 hours for the session, 7 days for weekly);
an unrecognized bucket simply shows no marker.

**Color follows pace, not the raw percentage** — a number on its own says little,
since 70% used is fine 80% into the window and alarming 20% in. Meters stay green
while at or under pace, turn amber once usage runs more than 2 points ahead of
pace (a small deadband, so a meter sitting right on the tick doesn't flicker),
and go red only when ahead of pace *and* at 90% or more — within 10 points of the
cap. So a high-but-on-track meter
stays green, while a session that burns 30% in its first 15 minutes goes amber
immediately. (A bucket with no known window length has no pace to compare against
and falls back to fixed 60% / 85% thresholds.)

Under **Windows Forced Colors / high-contrast**, the meters redraw with system
colors (track outline + marker in `CanvasText`, fill in `Highlight`) so the bar
and pace tick stay visible — the color coding is replaced by the tick position
and the % text, which carry the same meaning without relying on hue.

- **Where it comes from:** Anthropic's **undocumented** OAuth usage endpoint,
  authenticated with the same token Claude Code already stores in
  `~/.claude/.credentials.json`. It may change or break without notice (the ⓘ
  in the strip says the same); failures degrade to a stale/error note, never a
  crash. A response the normalizer doesn't recognize is dumped to
  `data/usage-last-raw.json` so `lib/usage.js` can be recalibrated against it.
- **Redirects:** the request carries your token, so it does not follow a
  redirect. If the endpoint answers with a redirect, the strip shows "usage
  endpoint redirected" and keeps the last values.
- **When it refreshes:** whenever a session pings the dashboard (throttled to
  once per 5 min), or via the strip's **↻** button (30s floor). Background
  polling on a timer exists but is **off by default** — enable it in
  **⚙ Settings** (topbar, or the strip's **⚙**). Settings are saved on the
  server in `data/settings.json`. The server keeps the poll interval between
  5 minutes and 24 hours, also for a value written into that file by hand.
- **If the server cannot write the settings file:** the new settings are in
  effect, but only until the server stops. The old settings come back when it
  starts again. An extension or a permission that you turned off also comes
  back. The Settings dialog stays open and shows a message with the error code.
  After a save that turns an extension on or off, the page loads again and
  shows the message at the top. Correct the problem with
  `data/settings.json`, for example a read-only file or a full disk. Then save
  the settings again. The server writes one line with the error code to its log
  for each failed write.
- If the token has expired, the strip says so; opening any Claude Code session
  refreshes it.
- The strip has three links. They open in a new tab:
  - **Plan usage ↗** opens `claude.ai/settings/usage`, the authoritative page
    for the plan limits. The meters in the strip are a copy.
  - **API usage ↗** opens the Usage page in the Claude Console
    (`platform.claude.com/usage`), for API calls made with an API key.
  - **Status ↗** opens `status.claude.com`, the Claude status page.
- The dashboard does not read these pages. They are links only.

## Live updates & notifications

- The board listens on **SSE** (`/api/events`) and re-renders the moment a hook
  fires; polling (3s) remains as a fallback and slows to a 15s heartbeat while
  SSE is healthy.
- **🔔 Notify** (topbar) sends a desktop notification when a card *enters*
  **Needs Input** or **Ready for Review** — only for changes that happen while
  the tab is unfocused, and only after you opt in (permission is requested from
  the toggle, never on load).
- Cards idle for 10+ minutes (and not ended) get a **💤** badge with the
  relative time — an at-a-glance "this one's waiting on someone."

## Session state: live / idle / ended

Every card on the board carries one of three state badges. Only one of them is
a fact:

| Badge | Meaning |
|---|---|
| 🟢 **live** | Activity within the last 4 hours. The dot pulses. |
| 🟠 **idle** | Quiet for 4+ hours with no end signal. May still be open, may be long gone — we can't tell. No pulse. |
| ⚪ **ended** | The session's `SessionEnd` hook fired, or the session ran `status.js end` (only when that setting is on). Definitive. |

`ended` is written by the `SessionEnd` hook, which is reliable but **not
guaranteed** — a session lost to a crash, a reboot, or a force-quit never fires
it. Claude Code also stops `SessionEnd` hooks after 1.5 seconds unless the hook
sets a `"timeout"` — keep the one in
[`examples/settings.hooks.json`](examples/settings.hooks.json). So the absence
of an end signal cannot be read as "still running." Earlier versions did read
it that way, and cards sat there claiming **live** for days.

The hook does not start the server, because that takes longer than the time
limit. If the server is down or returns an error, the hook writes a marker to
`data/pending-ends/`. The server applies each marker at startup, and checks
again every minute. A marker uses the time the session ended, not the time the
server read it. The server ignores a marker that is older than the card's last
activity, because that session was resumed after the marker was written. The
server deletes a marker only after it saves the board, so a crash does not lose
the end.

**This is a longer threshold than the 💤 badge's, on purpose.** The two answer
different questions. 💤 (10 minutes, `STALE_MS`) asks *is this waiting on
someone?* — that's an attention signal, and ten minutes is the useful answer.
live/idle (4 hours, `IDLE_MS`) asks *is this session alive at all?*, where ten
minutes of thinking proves nothing. So a card can read **💤 20m** and **live**
at the same time; that isn't a contradiction, it's "awake, and waiting for you."
Both constants are at the top of [`public/app.js`](public/app.js).

A card with a missing, unparseable, or future-dated `lastActiveAt` reads `idle`
rather than `live` — with no trustworthy clock, "alive" is not a claim the board
can make.

**Filtering.** The **Session** dropdown in the topbar filters the board to one
state (or *Any state*). It's applied client-side, so it re-evaluates against the
clock on every render — a card ages out of *Live* on its own without a
round-trip — and the choice persists in `localStorage`. When it hides anything,
the topbar says how many, so a filtered board never reads as an empty one.

## Selecting cards

Press **☐ Select** in the toolbar to act on several cards at once. Each card
then shows a checkbox, and a bar under the toolbar shows these actions:

| Action | What it does |
|---|---|
| **✓ Mark done** | Moves the cards to **Done**, the same as each card's **✓ Mark done** button. If **Show done** is off, the cards then leave the board and the selection. |
| **Mark ended** | Marks the sessions **ended**. Use this for sessions that closed without their `SessionEnd` hook. The cards stay in their columns. The tooltip on the badge says *Marked ended from the dashboard*. |
| **Archive** | Moves the cards to the Archive, the same as each card's **Archive** button. |
| **Move to … → Move** | Moves the cards to the column you choose, the same as a drag. You can choose **Done**. |
| **Select all shown** | Selects every card that the board shows now. |
| **Clear** | Clears the selection. |

- The count says how many cards are selected and how many the board shows,
  for example *3 of 12 selected*. **Select all shown** selects the second
  number.
- The selection holds only cards that the board shows. If a filter hides a
  selected card, or the card leaves the board, it is removed from the
  selection. An action never changes a card that you cannot see.
- After each action, the bar says what changed. It also says how many cards
  were already in that state, and how many were no longer on the board.
- Press **Escape** in the bar or on a checkbox, or press **☑ Selecting**, to
  stop selecting. Changing to another tab also stops it. The selection is not
  saved between visits.

## Plan & transcript on the card

Expanded cards link to the artifacts behind the session: **📄 Plan** opens the
plan file Claude Code wrote for that session (`~/.claude/plans/<slug>*.md`) in a
modal, and the transcript path is shown with a **📋** copy button.

## The 📁 badge: session folder actions

The badge shows the friendly project label, with the session's **full working
directory** in its tooltip. Clicking it opens a small menu with the path in full
plus three actions:

- **📂 Open in Explorer** — `POST /api/cards/:id/open-folder`. The server (same
  machine) shells out to `explorer.exe` (`open -R` on macOS, `xdg-open` on
  Linux). On macOS, Finder shows the folder selected in its parent folder.
  `open -R` never starts a program, also when the folder is an app bundle.
  A browser cannot navigate from an `http://` page to a `file://` URL, so this
  round trip is the only reliable way to open the real folder window.
- **🧩 Open in VS Code** — a plain `vscode://file/…?windowId=_blank` link. Custom
  schemes *are* handed to the OS from a web page, so this needs no server call.
  `windowId=_blank` is what forces a **new** window; without it VS Code's
  protocol handler reuses the last active one and replaces what you were looking
  at.
- **📋 Copy path** — the working directory to the clipboard.

**Every write is gated.** Any request that is not a `GET` must carry an `Origin`
this dashboard recognizes (its own loopback origin, or none at all) *and* a
loopback `Host`. The API has no auth — it is a local board — so those two
headers are what stands between it and a page on another origin. A browser
cannot forge `Origin`; a DNS-rebinding page resolving to `127.0.0.1` still sends
its own name in `Host`. Two callers get through: this dashboard's own page, and
a non-browser client (the CLI and the hooks), which sends no `Origin` at all.

**One user on one machine.** The dashboard is for one person on a computer
that nobody else uses. Any program on the computer can call the API, because
the CLI sends no `Origin` and the API has no token. Do not use it on a
computer that other people log in to. Do not forward its port, for example
from a container or a remote development host. Files in `data/` are written
with the default file permissions.

The gate is one check at the top of the API router rather than a condition
repeated per route, so a new write endpoint is covered the day it is added.
It lives in [`lib/origin.js`](lib/origin.js) as a pure function of the two
headers, so [`test/origin.test.js`](test/origin.test.js) can exercise it without
standing a server up.
That matters, because it started life guarding only open-folder — on the
reasoning that launching a process deserved more care than "mutating board
data" — and the data endpoints turned out to include `DELETE /api/cards/:id`
and `/api/archive-done`. A cross-origin form `POST` reaches those without a
preflight, because a "simple request" with `Content-Type: text/plain` still
parses as JSON. Losing a card is not less bad than opening a folder.

open-folder keeps its extra restriction on top of the gate: the path comes only
from the card record, never from the request body, so it can only ever open a
folder already on the board.

The gate compares the `Origin` with the port that the server listens on. It
does not read `data/server.port` again for each request. If that file changes
while the server runs, browser writes continue to work.

**A read is checked too.** A `GET` on the API must carry a loopback `Host`. The
live event stream (`/api/events`) has the same check. A DNS-rebinding page
fails it, so that page cannot read the board or the Issues list.

**Every response carries security headers.**

- `Content-Security-Policy`. The policy permits scripts, style sheets and
  connections from the dashboard's own origin only. The page has no inline
  script. The policy also permits inline styles (`'unsafe-inline'` in
  `style-src`), because the board sets `style` attributes on its elements.
- A frame rule. By default, the policy has `frame-ancestors 'none'`, and the
  response also has `X-Frame-Options: DENY`. No other page can show the
  dashboard in a frame. To change this, see
  [Show the dashboard in a frame](#show-the-dashboard-in-a-frame).
- `X-Content-Type-Options: nosniff` and
  `Cross-Origin-Resource-Policy: same-origin`. Another origin cannot use an
  API response as a script or an image.
- `Referrer-Policy: no-referrer`.

**Request errors cost one request.** If an error occurs while the server reads
a request (before any asynchronous work starts), the server sends `400` and
writes the error to its error output (`data/server.log` when the CLI starts the
server). A missing file still gets `404`, and an
error in an API route after that point gets `500`. In each case, the server
does not stop.

**Request bodies are checked.** A body that is not a JSON object (`null`, a
string, a number or a list) counts as an empty object. A route that needs a
field then sends `400`, because the field is missing. A route that needs no
field, such as `POST /api/archive-done`, works as before. A session id must be
a non-empty string. A project folder that is not a string is stored as no
folder.

### Show the dashboard in a frame

By default, no other page can show the dashboard in a frame. VS Code's Simple
Browser shows each page in a frame, so the dashboard does not load there
until you change this setting.

1. Open **⚙ Settings**.
2. Under **Frames**, tick **Let other pages show the dashboard in a frame**.
3. Optional: edit **Pages that can show it, one per line**.
4. Select **Save**.

The new rule applies to the next response. You do not have to restart the
server.

When the setting is on, the frame rule is `frame-ancestors 'self'` followed by
the list, and the response has no `X-Frame-Options` header. The default list
is:

- `vscode-webview:` (VS Code's Simple Browser)
- `http://127.0.0.1:*` and `http://localhost:*` (a local page on any port)

Each line must be a scheme, such as `vscode-webview:`, or an origin, such as
`https://tools.example.com` or `http://127.0.0.1:*`. A line can have at most
200 characters, and the list can have at most 20 lines. The server refuses a
line that has a space, a quote, a backslash, `;`, `,` or a control character.
It also refuses a line that lets every site show the dashboard: `*`, `http:`,
`https:`, `ws:`, `wss:`, an origin whose host is only `*`, such as
`https://*`, or `*.` with one label after it, such as `*.com`. A line such as
`https://*.example.com` names one domain, so it is accepted. The server also
accepts a line such as `*.co.uk`, because it cannot tell a public suffix with
two labels from a domain. Do not add such a line. The server also
refuses `data:`, `blob:`, `filesystem:` and `javascript:`, because these
cannot name a page. It refuses a line with a path, such as
`http://localhost:3000/tools/`, because a frame rule matches only the origin
of the page. The error names the origin to use. **Save** then shows which line
is wrong, and nothing is saved. If
`data/settings.json` has a bad line, the server ignores that line when it
starts. If `framing.allow` in that file is not `true` or `false`, the setting
is off.

When you untick the box and save, the server keeps the list for the next time.

## Sorting the board

**Sort** in the header sets the order of the cards. One order applies to every
column, so a card's position means the same thing wherever it is. Choose the
date to order by, then press the button beside it to reverse the direction.

- **Last active** — the last time the session did something. This is the
  default.
- **Started** — when the session began. For a session that ran a bookkeeping
  command first, this is the earlier "session began" time, not the time the
  card appeared. See *The ⤴ started late badge* above.
- **Last updated** — the last time the status changed.
- **Session ended** — when the session ended.

The button shows the direction in use — **Newest first** or **Oldest first** —
and its tooltip says what the next press does.

A card with no date for the chosen sort goes to the bottom of its column, in
both directions. **Session ended** is the sort where this happens most: it is
empty for every session that still runs, and oldest-first must not bury the
live cards under the finished ones.

Sorting is a display choice, not a filter, so **↺ Reset filters** leaves it
alone. Both the date and the direction are remembered between visits. The sort
acts on the board only: the **Archive** view keeps its own order, and the
**Projects** table has its own sort.

You can still drag a card to a different column while a sort is active. Where
the card lands depends on the sort. A move counts as activity, so it sets both
**Last active** and **Last updated** to now: under either of those the card
goes to the top of its new column, or to the bottom with oldest first. Under
**Started** and **Session ended** the dates do not change, so the card takes
the place its own date gives it.

## Views: Board, Projects, Archive, Issues

The four views are tabs in the header, not four panels that hide each other.
It is a real `role="tablist"`, so it behaves the way a tab set is supposed to:

- **Arrow keys** move between tabs and wrap; **Home** and **End** jump to the
  first and last. Activation follows focus, so arrowing to a tab opens it.
- **Tab** leaves the group in one press. Only the selected tab is in the page's
  tab order (a roving `tabindex`), so the tablist is one stop rather than three.
- A screen reader announces "Projects, tab, 2 of 4" and ties each panel to the
  tab that owns it (`aria-controls` and `aria-labelledby`). `aria-selected` says
  which view you are in, so the answer does not depend on seeing a colour.
- Each tab carries a count. **Board** is the number of cards actually rendered —
  after *Show done* and both filters — while **Projects** and **Archive** are
  whole-store totals that ride along on the board fetch, so neither view has to
  be open for its count to stay current. **Issues** counts the open items only:
  it leaves out items that are merged, closed or disclosed.
- When the tabs do not fit on one line, they wrap to a second line, so the
  page does not scroll sideways.

The header is two rows. The top row holds the tabs and the controls that mean
the same thing everywhere: **Dump done → archive**, **Notify** and the refresh
clock. **Dump done → archive** sits there because it acts on the stored cards,
not on what the board is drawing, so it works from any tab — and from
**Archive** you see the result arrive. That is also why it asks first when
your filters hide part of what it will sweep: the filters are on the second
row, which is hidden on those tabs, so what the button will take is not on
screen. The second row holds the board filters and the sort, and it is hidden
outright on the Projects and Archive tabs rather than left sitting above a
view it cannot filter. Both rows are inside the one header, so the filters
travel with the tabs.

The header stays at the top of the window while you scroll, if the window is
more than 900 pixels wide and at least 600 pixels high. In a smaller window it
scrolls away with the page, because it would cover too much of it. While a side
panel is open, the window must be more than 1320 pixels wide.

A **skip link** (first Tab stop) jumps past the whole header to the current
panel. Your last tab is remembered.

## The Projects view

The **Projects** tab shows one row per project folder any
session has ever run in — the board **and** the archive, which is the point:
the board can only tell you what is in flight, while this answers what you have
worked on and when you last touched it. Rows are keyed by normalized path, so
two sessions that recorded the same folder with a different drive-letter case or
slash direction fold into one row.

Each row carries:

- the project label, with the same **📁 folder menu** the cards use (Open in
  Explorer / Open in VS Code / Copy path). "Open in Explorer" is pointed at the
  project's most recent card, so the path still comes from a stored record and
  never from the request body;
- an **✎ Edit** button, and the project's keywords and note if it has them
  (see [Editing a project](#editing-a-project)). A long note shows its first
  three lines; hover it for the full text;
- the total session count, split into *on board / done / archived*;
- the most recent session's headline and where that card sits now;
- when it was last active;
- **git links** — the repo (↗) and the branch (⎇), linked on GitHub remotes. The
  repo URL is taken from the most recent card that *has* one rather than simply
  the most recent card: a session opened in a sub-folder may never have resolved
  a remote, and blanking the row over that would drop a working link. A card's
  link follows its folder's git remote, with no restart. The card gets the new
  link at the session's next prompt or status update. A new card shows its
  link a moment after the card appears: the server reads git in the
  background, so a slow git does not stop other requests. The dashboard keeps a
  folder's remote for 30 seconds before it reads it again, so a prompt in the
  first 30 seconds after the change can still show the old link, until the
  prompt after it. A card keeps its link when git cannot read a remote. A
  repository link set in the edit dialog replaces the detected one.

There is no *Commands* column. The per-project command tags said less than the
Board tab's **Command** filter already says per session, and they used the width
that the project path and the last headline need.
(`/api/projects/summary` still returns the counts; this view does not show
them.)

**Search.** The **Search** box above the table filters the rows as you type. It
matches the project name, the full path and the project's keywords, so `wamp`
finds a project by where it is on disk when you cannot remember its name. The
line beside the box gives
the result — "13 of 30 projects match “wamp”, 45 sessions" — so a short table is
never mistaken for a short history. Press **Escape** to clear the box. The
search is not remembered between page loads: it is a search, not a setting, and
a restored query would hide rows for a reason nothing on screen explains.

**Sorting.** Click **Project**, **Sessions** or **Last active** to sort by that
column. Click the same header again to reverse it. The first click on a column
uses the useful end of it: names go A→Z, counts and dates lead with the largest
and the newest. A caret in the header shows the direction, and the column *and*
the direction are both remembered.

The table scrolls inside its own box (header pinned) so a long list or a wide
path never makes the page scroll sideways. Hover the **Last active** cell for
the exact times, including when the project's first session ran.

### Editing a project

Click **✎ Edit** on a row to open the edit dialog. It has these fields:

- **Name** — the name the board, the cards and the **Project** filter show.
- **Repository link** — the link the repo (↗) and branch (⎇) badges use, on the
  row and on every card of the project. Use an `http` or `https` link. You can
  also paste a git remote, such as `git@github.com:owner/repo.git`. The
  dashboard changes it to a web link. An `http` or `https` link that holds a
  user name or a token is refused. In a git remote, the dashboard removes the
  user part, so no token is saved.
- **Other links** — more links for the project, for example a staging site.
  Click **+ Add link** to add a row, and **Remove** to delete one. Each link has
  a label and a URL. A link with no label shows its host name. The links show
  in the row's **Links** column, after the git links. They do not show on
  cards. A project can have up to 10 links. Each URL must start with `http://`
  or `https://`, and a URL that holds a user name or a token is refused. A URL
  can have up to 500 characters after encoding; a non-ASCII letter such as `é`
  uses 6 of them.
- **Keywords** — words that the **Search** box and the **Project** filter also
  match. Separate keywords with commas. A project can have up to 20 keywords, of
  40 characters or fewer each. Duplicates are removed.
- **Note** — free text, up to 2000 characters. Line breaks are kept. The note
  shows in the project's row. Search does not match it.

The project path, and the name and links that git gives, stay the defaults.
The **Name** and **Repository link** boxes show the value the dashboard found
by itself. Clear one of these boxes and save to go back to that value.
**Escape** or **Cancel** closes the dialog without a save. When a save fails,
the dialog shows why and puts the cursor in the box that has the problem.

The edits apply to the folder, not to one session. They also apply to the cards
already on the board and in the archive. The stored cards do not change, so
clearing an edit restores what each card showed before. The edits are kept in
`data/projects.json`.

## The Issues view

The **Issues** tab tracks three kinds of item that sessions find while they
work:

- **Bugs**: a bug in a project that you work in, such as a plugin you
  contribute to, that is not reported there yet.
- **Upstream bugs**: a bug in a project that another team owns, such as
  Gutenberg or WordPress core.
- **Security reports**: a vulnerability in a plugin, a theme or other code,
  before and after it is reported.

Sessions add the items. You change the status, the links and the notes. The
dashboard never posts to GitHub or sends a report. Its links open a page for
you to check and submit.

### Add an item from a session

A session writes the item to a JSON file, then runs:

```sh
node bin/status.js issue add --file item.json --by "my-plugin session"
```

The file holds one object or an array of objects. `kind` and `title` are
necessary. All other fields are optional. Use a JSON file for long text,
because shell quoting changes line breaks and quotes. Keys can be camelCase
(`foundIn`) or snake_case (`found_in`).

| Field | What it holds |
|-|-|
| `id` | A short name, such as `gb-combobox-enter`. Lower-case letters, digits and hyphens. If you do not give one, the title makes one. |
| `kind` | `bug`, `upstream` or `security`. A bug and an upstream bug have the same statuses. |
| `title`, `status` | The status must be one of the kind's statuses (`issue statuses`). The default is `found`. |
| `repo` | A GitHub `owner/repo`. The issue and pull request links use it. |
| `slug` | The plugin, theme or package slug, such as `searchwp` or `@wordpress/components`. The **Project** filter uses it when there is no `repo`. |
| `severityLevel` | `critical`, `high`, `medium`, `low` or `info`. The **Severity** sort uses it. If it is not set, the level comes from `severity`: the most severe level word before any `(`, or a CVSS score. A `cvss` vector comes before the text. |
| `cvss` | A CVSS 3.1 vector, such as `AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N`. The tab shows the score as an estimate. See [The CVSS estimate](#the-cvss-estimate). |
| `bounty` | Bug bounty eligibility: `eligible`, `maybe` (check the program rules) or `ineligible`. Not set means "not assessed". |
| `bountyProgram`, `bountyUrl`, `bountyNotes` | The program, the link to its rules, and why the item is or is not eligible. |
| `cveEligible` | `true` when a CNA (such as Wordfence, Patchstack, WPScan or GitHub) would assign a CVE to the find. The words `yes` and `no` also work. `no` or `false` clears the field. Any other value is an error. |
| `triage` | One line, 500 characters at most, that says why the item needs a person to look again. Any text marks the item. An empty value clears the mark. |
| `repoUrl`, `channelUrl`, `issueUrl`, `prUrl`, `advisoryUrl` | Links. Each must start with `http://` or `https://` and must not hold a user name or token. |
| `prUrls` | A list of pull request links, 20 at most. `prUrl` is the first link of the list. See [Pull request links](#pull-request-links). |
| `product`, `foundIn`, `versions`, `severity`, `class`, `auth`, `cve`, `trackingId`, `fixedIn` | One-line facts. |
| `reportedAt`, `deadline` | Dates, such as `2026-12-02`. |
| `summary`, `impact`, `steps`, `expected`, `actual`, `evidence`, `verification`, `search`, `fix`, `workaround`, `localMitigation`, `channel`, `poc`, `notes` | Text. Line breaks are kept, and links in the text can be selected. |
| `draftPath`, `localRepo` | Local paths. An absolute path is a link that opens the file, or the folder, in VS Code. Each has a copy button. |
| `issueDraft` | `{ title, body, template }`. `template` is the name of a GitHub issue form, such as `Bug_report.yml`. |
| `prDraft` | `{ title, body, base, branch, head }`. `head` is the fork owner when the branch is on a fork. |
| `starterPrompt` | The prompt to paste into a new session that builds the fix. |

A bad field stops the add, and the error names the field. With an array, the
other items are still added.

`issue set <id>` changes an item. Only the fields you send change. An empty
value clears a field. `--note "…"` adds a line to the item's history. Every
status change goes into the history too, with who made it. When the command
runs outside a Claude Code session and has no `--by`, the history says `cli`.

To mark an item for a second look, without a change to its status:

```sh
node bin/status.js issue set example-item --triage "reporting link gives 404"
node bin/status.js issue set example-item --triage ""        # clear the mark
node bin/status.js issue set example-item --cve-eligible yes # or no
```

`issue list --triage` shows only the marked items. `issue list --cve eligible`
shows the items marked CVE eligible, `--cve hunt` shows those with no `cve`
yet, and `--cve unmarked` shows the others. In the list, the title of a marked
item starts with `⚑`.

There is no `issue delete` and no command to archive an item. Only you can
delete or archive an item, from the tab.

### Pull request links

An item can have more than one pull request, for example a fix and a
follow-up. The item keeps them in `prUrls`, in order. `prUrl` is always the
first link of that list. An item from an older version has only `prUrl`. The
dashboard reads it as a list with one link.

```sh
node bin/status.js issue set example-item --add-pr-url "https://…"    # add one link
node bin/status.js issue set example-item --pr-url "https://…"        # change the first link
node bin/status.js issue set example-item --pr-urls "https://… https://…"  # replace the list
node bin/status.js issue set example-item --pr-urls ""                # remove all links
```

- `--add-pr-url` puts the link at the end. If the item has the link already,
  nothing changes.
- `--pr-url` changes only the first link. The other links stay. If the link is
  in the list already, it moves to the front. An empty value removes the first
  link.
- `--pr-urls` takes links with a space between them. In a JSON file, `prUrls`
  can be a list.
- If you send `prUrl` and `prUrls` together, `prUrl` must be one of the links
  in `prUrls`. It becomes the first link.
- A link that is in the list two times is kept one time.
- A bad link, or a list with more than 20 links, stops the change.

### Sessions on an item

An item shows the sessions that worked on it. Use this to find the notes of
the session that found a bug, before you start a fix.

To link the current session to an item:

```sh
node bin/status.js issue link example-item --role fixing --note "branch fix/x"
```

The roles are `discovered`, `verified`, `fixing`, `reviewed`, `reported` and
`mentioned`. With no `--role`, the role is `mentioned`. `issue add` and
`issue set` also take `--role`, which links the session in the same command. A
link needs a session: run the command inside a Claude Code session, or give
`--session <id>`. To link the same session with the same role and note again
changes nothing.

The dashboard also counts these sessions, with no command:

- The session that added the item, as **Found it**.
- Each session that changed the item, as **Changed the item**, when it has no
  other role.

An item holds at most 50 links. When it has 50, a new link removes the oldest.

To print what each linked session left on its card (headline, folder, branch,
where it left off, card text and your note):

```sh
node bin/status.js issue notes example-item
```

`issue notes`, `issue list` and `issue prompt` print a space in place of each
control character, such as the start of a terminal escape sequence. The output
of `issue show`, and of the other commands with `--json`, has the exact text.

### The CVSS estimate

An item can show an estimated CVSS score, such as **CVSS est. 6.5**. The
dashboard uses CVSS 3.1. The score comes from the first of these that the item
has:

1. The vector in the `cvss` field.
2. A full CVSS 3.1 or 3.0 vector in the `severity` text.
3. A score in the `severity` text, such as "CVSS 3.1 6.5".

If the item has none of these, it shows no score. The dashboard does not guess
a score from the class or from the access level.

The number is an estimate by you or by a session. The project or the CNA that
publishes the vulnerability can set a different score. If the score comes from
a vector, an open item shows the vector, and a link that opens it in the
calculator of FIRST. The link holds only the vector.

To set the vector, use **Edit**, or this command:

```sh
node bin/status.js issue set example-item --cvss "AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N"
```

A vector of CVSS 4.0 or 2.0, or a score alone, gives an error in this field. If
the item has no `severityLevel`, the vector also sets the level that the
**Severity** sort uses.

### The archive of items

When work on an item is finished, you can put it in the archive. It then goes
out of the list, the board, the counts and the **Issues: N** buttons. Nothing is
deleted.

- **Archive** on an open item archives that item.
- **Archive finished (N)**, next to the filters, archives all finished items
  that match your filters. It ignores the **Status** filter. It first asks you,
  and shows how many items of each status it archives.

Finished means **Merged**, **Closed**, **Disclosed** or **Fixed**. A **Fixed**
security report can still need a disclosure, so look at the numbers before you
select **OK**. An item with a triage mark cannot go in the archive. If an item
changed after you saw it, the dashboard does not archive it, and a message says
so.

To see the archived items, set **Status** to **Archived**. **Restore** puts an
item back. An archived item also comes back by itself when its status changes to
one that is not finished, or when it gets a triage mark. A note or a session
link does not bring it back.

`status.js search` finds archived items and shows `archived` after the status.

### What the tab shows

The tab has two layouts. **List** shows each item as a row. **Board** shows
each item as a card in a column (see [The board of items](#the-board-of-items)).
The two buttons are next to the heading, and your choice is remembered.

In the list, select a row to open it. The row shows the kind, the
title, the status, the severity level, the CVSS estimate, the bug bounty state
and the repository. A row also shows **⚑ Needs triage** when `triage` is set, and
**CVE eligible** when `cveEligible` is set and `cve` is empty. When `cve` is
set, the row shows the CVE id. When the item has pull request links, the row
shows how many, such as **2 PRs**. A row with a dashed gray edge is an item that
is merged, closed or disclosed. An open item shows:

- **⚑ Needs triage** and the reason, when `triage` is set.
- **Actions.** For a bug or an upstream bug:
  - **New issue on GitHub** opens GitHub's new-issue page with the title, and
    the text when it fits in the link.
  - With an issue form (`template`), GitHub fills in only the title, so you
    copy the text with **Copy issue text**.
  - **Open pull request page** opens the compare page for the fix branch, when
    `prDraft` has `base` and `branch`. The branch must be pushed first.
  - **Open pull request** opens a pull request that the item links to, and
    replaces **Open pull request page**. With more than one link, there is one
    button for each, and its name has the number.
  - For a security report: **Open reporting channel**, **Private advisory
    form** (on GitHub, only when the repository accepts private reports) and
    **Copy report text**. A security report never gets a link that puts its
    text in a public issue or pull request.
- **Open draft in VS Code**, when `draftPath` is an absolute path. The
  browser can ask you to allow the `vscode:` link the first time.
- **Copy starter prompt**, **Edit**, **Archive** (on a finished item) and
  **Delete**.
- **Status** and **Save status**.
- All the fields that are set.
- **Sessions**: each session that worked on the item, with its role, card
  headline, project, branch and last activity. **Show card** opens the card on
  the Board, or in the Archive. **Copy resume command** copies
  `cd "<folder>" && claude --resume <session id>`. When the folder name holds
  `"`, `$`, `%`, `!` or a backtick, a shell can run part of the name, so the
  command leaves out the `cd` part. **Copy notes** copies the
  same text as `issue notes`, for that session. When a filter hides the card,
  **Show card** says so and stays on the Issues tab.
- The history.

A session card on the **Board** tab shows **Issues: N** when N items link to
its session. N counts every linked item that is not archived, in any status,
also an item that the session only changed.
Select it to see only those items on the Issues tab. A bar above the list says
that the other filters are off. Select **Show all items** to go back to your
filters. This view is not remembered.

The copied issue and report text leaves out where the bug was found, local
paths and local workarounds. Read the text before you paste it.

**Edit** opens a form in five groups: **Item** (title, status, severity, the
CVSS vector, the triage mark), **Where** (repository, slug), **Reporting** (reporting channel
and its link, bug bounty, **CVE eligible**, CVE id, fixed version), **Links**
(issue, pull requests, advisory) and **Notes**. **Save** and **Cancel** stay at
the bottom of the form while it scrolls. To close the form without a save,
select **×**, select **Cancel**, or push Escape. The project editor and
**⚙ Settings** also have a **×** button.

The **Kind**, **Status**, **Project**, **Bug bounty**, **CVE** and **Search**
controls filter the list and the board. **Project** lists each repository, or
each slug when an item has no repository. **Status** starts at **Open**.
**Status** also has
**Needs triage**, which shows the marked items of every status, and
**Archived**, which shows only the archived items. **CVE** has
**CVE eligible**, **Eligible, no CVE yet** and **Not marked eligible**.
**Sort** puts the list, and each column of the board, in
order of the last change, of severity (most severe first, and in one level the
highest CVSS estimate first), or of bug bounty
(eligible first, then severity). Your choices are remembered, except Search.

### The board of items

Select **Board** on the Issues tab. Each column is one stage. A bug and a
security report have different statuses, so a column holds the statuses of the
same stage:

| Column | Bugs and upstream bugs | Security reports |
|-|-|-|
| **Found** | Found | Found |
| **Verified** | Verified | Verified |
| **Ready to send** | Issue drafted, not filed; Fix ready, not submitted | Report drafted, not sent |
| **Sent** | Issue filed | Reported |
| **In review** | PR open | Acknowledged |
| **Fixed** | (none) | Fixed |
| **Done** | Merged; Closed | Disclosed; Closed |

A card shows the same things as a row of the list, and **Sessions: N** when
sessions are linked to the item. Select the card to open it in its column. An
open card has the same content as an open row.

There are two ways to move an item:

- Drag the card to a different column. Hold it by its title or its badges.
- On the card, select a column in **Move to**, then select **Move**.

The item gets the first status that the table shows for its kind in that
column. The history gets one line. To set a different status, open the card
and use **Status** and **Save status**.

- If the item is already in the column, nothing changes. An item with the
  status "Fix ready, not submitted" keeps it.
- A bug and an upstream bug have no status in **Fixed**. **Move to** does not
  list that column for them. If you drop such a card there, nothing changes,
  and a message says why.
- A move also clears a status that you selected in the open card but did not
  save.

While **Status** is **Open**, the board does not show the **Done** column. An
item that you move to **Done** then goes out of view, and a message says so.
With a different **Status**, or after you select **Issues: N** on a session
card, the board shows **Done**.

If the columns are wider than the window, the board scrolls sideways. In a
window of 720 pixels or less, each column is below the one before it.

### Where the items are

The items are in `data/issues.json`, which is not committed. Security items
can hold details of vulnerabilities that are not yet reported. Keep them out
of screenshots and issues.

## Hibearnate: keep a Windows laptop awake

[Hibearnate](https://github.com/mattcowan/hibearnate) is a Windows tray app. In its Auto mode, it keeps the laptop awake while work runs. The dashboard tells Hibearnate when a session is busy.

A session is busy when its card has all of these properties:

- The card is in a watched column. By default, only **Working** is watched.
- The card is not archived.
- The session did not end.
- The card has activity in the activity window of its column. The default window is 6 hours.

A card that shows **⟳ working on a reply** counts as a card in **Working**, if **Working** is watched. It uses the activity window of **Working**. If its own column is also watched, the longer window applies. A card in **Done** is never busy.

To change the watched columns, see [Choose the watched columns](#choose-the-watched-columns).

While one or more cards are busy, the server keeps a busy report in `%LOCALAPPDATA%\Hibearnate\leases\agent-dashboard-<port>.json`. For the default port, the file is `agent-dashboard-4787.json`. Each server changes only the report for its own port. Each report has a time limit of 3 minutes. The server renews the report every minute. When no card is busy, the server deletes the report. It also deletes the report when it stops. If the server crashes, the report ends by itself after 3 minutes.

When a card moves into a watched column or out of it, the server updates the report at once. Hibearnate then waits for its own quiet period before the laptop goes to Away. The dashboard cannot tell Hibearnate to go to Away.

The server writes the report only on Windows, and only if the folder `%LOCALAPPDATA%\Hibearnate` exists. Hibearnate makes this folder when it starts for the first time. The server never makes it.

To turn this off, set the environment variable `AGENT_STATUS_HIBEARNATE` to `0`, and then restart the server. The values `off` and `false` also turn it off.

If you run a test copy of the server on a different port, turn this off for that copy. The copy reports the busy cards on its own board, and it can keep the laptop awake.

### The laptop strip

Hibearnate also reports to the dashboard. The strip below the usage meters shows one line, with a bear. It tells you if the laptop stays awake, and why. For example: "Auto: awake for the agent dashboard, until 14:10 at the latest".

Click the line to see the details:

- The memory, the free disk space and the battery.
- The time of the last wake.
- The last sleep, and who asked for it: the lid, an idle timer, heat, Hibearnate or a different program.
- The number of times that the laptop hibernated because of heat.

If there is a problem, a warning shows above the line. Hibearnate finds most of the problems. Its readme has the list. Click **Hide** to hide a warning. If the problem ends and comes back, the warning shows again.

The dashboard adds one warning: **Hibearnate stopped without a clean exit**. Hibearnate cannot report this itself. If it kept the laptop awake at that time, the lid does nothing until you start Hibearnate again, and the laptop can stay on in a bag. The warning shows when the report is more than 3 minutes old and stays old for 2 minutes. If **notify me** is on, the browser also shows a notification.

The strip shows only on Windows, and only if Hibearnate writes the report. An old version of Hibearnate does not write it. The server reads the report from `%LOCALAPPDATA%\Hibearnate\status.json`. It only reads. To change the mode, use the tray menu of Hibearnate. `AGENT_STATUS_HIBEARNATE=0` also turns the strip off.

`GET /api/machine` returns the same data. `state` is `running`, `stopped` (a clean exit), `silent` (no report, without a clean exit), `absent` (no report file) or `off`.

### Choose the watched columns

Open **⚙ Settings**. Under **Keep the laptop awake (Hibearnate)**, tick each column that counts as busy. The list shows all columns in board order. **Done** is not in the list, and a card in **Done** is never busy.

Next to each column, select its activity window: 30 minutes, or 1, 2, 3, 6, 12 or 24 hours. A card counts as busy only while its last activity is in this window. The default is 6 hours. The window has an effect only when the column is ticked.

Then click **Save**. The server updates the busy report at once.

A watched column shows ☕ in its header. Hold the pointer on ☕ to see the window. The mark shows only when the server can write the busy report: on Windows, with Hibearnate installed, and with the report not turned off.

Hibearnate can also change this setting from its tray menu. Both places change the same setting, in `data/settings.json`.

- If no column is ticked, the server never keeps a busy report.
- If you rename a column, it stays watched.
- If you delete a column, it is removed from the setting, with its window. A new column with the same name is not watched until you tick it.

No hook moves a card out of a custom column. A reply makes the card busy only until the turn ends. If you watch a custom column, such as **Merging**, a card that you forget there keeps the laptop awake until its window ends. Give a custom column a short window, for example 1 hour. Hibearnate's own limit also stops Auto after 3 hours at a time.

Programs can read and change the setting through the API. `GET /api/settings` returns the watched keys in `hibearnate.columns`, and the windows in `hibearnate.freshMinutes`. `POST /api/settings` with `{"hibearnate":{"columns":["working","merging"]}}` replaces the list and keeps the windows. Send the full list. Use the column keys from `GET /api/columns`, not the labels. The server removes keys that are not current columns, and the `done` key. The response shows the saved list. A value that is not a list of strings gives status 400.

To change the windows, send `"freshMinutes":{"merging":60}` in the same `hibearnate` object. This replaces all windows. The values are minutes: 30, 60, 120, 180, 360, 720 or 1440. A column that is not in the object uses 6 hours. The server removes other values, and keys that are not current columns. A value that is not an object gives status 400.

`GET /api/board` also returns `keepAwake`: the watched columns, each with its window in minutes. The list is empty when the server cannot write the busy report.

`GET /api/board` also returns `extensions`: the names of the extensions whose page files the server gives to the page at that moment. See [Extensions](#extensions).

## Extensions

An extension adds a feature that not every user wants. It is a folder in `extensions/`, next to `server.js`. The dashboard does not load the code of an extension until you turn the extension on. With no `extensions/` folder, the dashboard works as before.

This repository does not track `extensions/`. Each extension is its own repository, or a local folder. To use an extension, put its folder in `extensions/`, or clone its repository there.

To use a different folder, set the environment variable `AGENT_STATUS_EXTENSIONS` to an absolute path. Then restart the server.

**An extension is not in a sandbox.** Turn on only code that you trust.

- Its `server.js` runs with the same rights as the dashboard server.
- Its `client.js` runs in the dashboard page with your rights. It can read all the data that the page can get, security items included. It can make each change that your buttons can make, a move to **Done** and a change of the settings included.

The two permissions in **⚙ Settings** apply to the server code of an extension, and to the API that the server gives it. They do not apply to its `client.js`.

The settings of the extensions are settings too. The `client.js` of an extension that is on can save them. So it can turn on a different extension, and it can give the two permissions to its own server code. "Off until you turn it on" protects you from an extension that is off. It does not limit an extension that is on.

### Turn an extension on or off

1. Open **⚙ Settings**.
2. Under **Extensions**, tick the extension.
3. Tick **Let … read security items** only if the server code of the extension must read the security items of the Issues tab. Without this tick, the server code cannot see them, or the cards of the sessions that are linked to them.
4. Tick **Let … change cards and items by itself** only if the server code of the extension must make changes without your click. The server code of an extension can never move a card to **Done**, or out of **Done**.
5. Click **Save**. The page loads again.

The two **Let …** boxes show only for an extension that has a `server.js`. All ticks are off for a new extension. When you turn an extension off, the server stops its routes and the requests that it handles at that moment. A request with no answer yet gets status 503, and a stream ends. The page no longer loads its files.

Each other open tab of the dashboard that runs the extension also loads again, at its next update of the board. This removes the page code of the extension from that tab. Text that you typed in that tab and did not save is lost. A tab does not load again when you turn an extension on in a different tab: load that tab again to get the extension.

A settings dialog sends the extension settings only when you changed one of them in that dialog. So a dialog that was open before a change in a different tab does not undo that change when you save a different setting.

If an extension causes an error when it starts, or in one of its routes, the server turns it off. It does the same when work that the extension started in the background fails, if it can find which extension started the work. The board continues to work. **⚙ Settings** shows the reason. To try again, turn the extension off, save, and turn it on. For some errors the server cannot find the extension. Then the server can stop, and the next hook starts it again: see [the server API](#the-server-api).

When an extension starts again, the server reads the files of its folder again. A module that the extension loads from outside its folder stays in memory until the server restarts.

Any program on this computer that can send a request to the dashboard can change these settings, as it can change the board.

Programs can read the list through the API. `GET /api/extensions` returns one entry for each folder, with these values:

- `name`, `title`, `description` and `version`.
- `enabled`: whether the extension is on.
- `state`: `on`, `off` or `error`. For `error`, `error` gives the reason.
- `readSecurity` and `write`: the two permissions.
- `secrets`: for each name, only whether the variable is set.

To change the settings, send `POST /api/settings` with `{"extensions":{"enabled":["<name>"]}}`. The lists `readSecurity` and `write` hold the names with each permission. Send the full list each time. The server removes a name that has no folder. A value that is not a list of names gives status 400.

`POST /api/settings` returns all the settings after the change. If the server could not write `data/settings.json`, the status is still 200, and the answer also has `saveError` with the error code. The settings are then in effect until the server stops.

### The folder

```
extensions/<name>/extension.json   optional: title, description, version, secrets
extensions/<name>/server.js        optional: routes and server code
extensions/<name>/client.js        optional: code for the page
extensions/<name>/client.css       optional: styles for the page
```

The folder name is the name of the extension. Use lower-case letters, digits and hyphens. Start with a letter. Use 40 characters or fewer.

A folder must have `server.js`, `client.js`, or both. The page can load only `client.js` and `client.css`. No URL gives a different file of the folder.

If the extension has tests, run them from its own folder. `npm test` in the folder of the dashboard runs only the tests of the dashboard.

`extension.json` can have these keys:

| Key | Value |
|---|---|
| `title` | The name that **⚙ Settings** shows. |
| `description` | One or two sentences about the extension. |
| `version` | The version of the extension. |
| `secrets` | A list of environment variable names that the server code reads, in upper case. At most 10. |

### The server API

`server.js` exports `activate(api)`. The server calls it one time when the extension starts. `activate` can return an object with a `dispose()` function. The server calls `dispose()` when the extension stops. `dispose()` can be async. If it throws or its promise rejects, the server writes the error to its log, and the extension stays off.

```js
module.exports.activate = function (api) {
  api.route('GET', '/count', (ctx) => {
    ctx.json(200, { cards: api.read.cards().length });
  });
};
```

| Call | Result |
|---|---|
| `api.route(method, path, handler)` | Adds a route at `/api/ext/<name><path>`. A `:word` in the path matches one segment. The methods are `GET`, `POST`, `PUT` and `DELETE`. |
| `api.read.cards()` | The cards on the board, newest activity first. |
| `api.read.archive()` | The archived cards. |
| `api.read.card(id)` | One card from the board or the archive, or `null`. |
| `api.read.columns()` | The columns, in board order. |
| `api.read.projects()` | One row for each project folder. |
| `api.read.issues()` | The items of the Issues tab, without the archived ones. |
| `api.read.issue(id)` | One item, or `null`. It also finds an archived item, which has `archivedAt`. |
| `api.read.issueNotes(id)` | The linked sessions of one item, with their card text. |
| `api.read.issueMeta()` | The status, severity and bounty tables. |
| `api.read.settings()` | All the server settings. The permissions of each extension are included. |
| `api.read.machine()` | The laptop, as Hibearnate reports it. The same data as `GET /api/machine`. |
| `api.read.usage()` | The last usage limits that the server read. It does not start a new read. |
| `api.read.canReadSecurity()` | `true` if the extension has the permission to read security items. |
| `api.write.allowed()` | `true` if the extension has the permission to change cards and items by itself. |
| `api.write.moveCard(id, column)` | Moves a card to a column. It refuses a move to **Done**, and a move of a card that is in **Done**. |
| `api.write.setCardNote(id, text)` | Sets the personal note of a card. |
| `api.write.updateIssue(id, patch)` | Changes an item, as `POST /api/issues/:id` does. |
| `api.write.linkIssue(id, link)` | Links a session to an item. |
| `api.secret(name)` | The value of an environment variable that `extension.json` lists. An empty string if it is not set. |
| `api.data.file(key)` | One JSON file of the extension: `read(fallback)`, `write(value)`, `remove()` and `exists()`. |
| `api.data.keys()` | The keys of the data files that exist. |
| `api.log(text)` | Writes one line to the server log. |

These rules apply:

- **Routes.** Each route is behind the same checks as the routes of the dashboard, and one more. A request that changes data (`POST`, `DELETE`) from a different origin gets status 403, as for the routes of the dashboard. A `GET` route of the dashboard answers a request from a different origin, because it only reads and the browser does not let the other origin read the answer. A route of an extension does not: if the browser marks a request as from a different site (the `Sec-Fetch-Site` header), the server answers 403 for each method. A page of a different web server on this computer is also refused, because a different port is a different origin. A request with no such header gets through. A program that is not a browser sends none, and a very old browser sends none. So write a `GET` handler that only reads. The handler never gets the request or the response objects.
- **Reads.** Each read returns a copy. A change to the copy does not change the board. Without the permission to read security items, the reads leave out the security items. They also leave out the card of each session that is linked to a security item, because that card can hold the details.
- **Writes.** Without the permission to change cards and items, each write returns `{ error, status }` with status 403. Each write uses the same checks as the route of the dashboard that makes the same change. The history of an item shows `ext:<name>`. The API has no call that archives a card, ends a session, or deletes something.
- **Secrets.** The value goes only to the server code of the extension. The page gets the name and whether the value is set. `api.log` removes each value from the line, also a short one.
- **Data.** An extension has no access to `data/board.json` or `data/issues.json`. Its own files are `data/ext-<name>.json` and `data/ext-<name>.<key>.json`. A key has lower-case letters, digits and hyphens.

A handler gets one object, `ctx`:

| Member | Use |
|---|---|
| `ctx.params`, `ctx.query` | The `:word` values of the path, and the query string. |
| `ctx.body()` | A promise for the JSON body. It is always an object. The limit is 1 MB. Each call returns the same promise. |
| `ctx.json(status, value)` | Sends one JSON answer. |
| `ctx.stream()` | Starts a stream of server-sent events. Call `send(event, data)` for each event, and then `end()`. `send` returns `false` when the connection is closed: stop then. |
| `ctx.signal` | An `AbortSignal`. It aborts when the browser closes the connection before the answer is complete, and when the extension stops. |

If a handler throws, or its promise rejects, the server turns the extension off. Catch the errors that you expect, and send an answer with an error status.

Handle the errors of background work too:

- **A promise that you do not wait for.** If it rejects and nothing handles it, the server writes one line to its log and continues. It turns the extension off if it can find that the promise came from the extension. It cannot find this for each promise. For example, it cannot when code outside the extension rejects the promise.
- **An error that a timer or an event handler throws.** The server writes one line to its log, saves the board, turns the extension off and continues. It does this only if it can find that the error came from the extension. If it cannot, it saves the board and stops, and the next hook starts it again. It cannot find the extension when code outside the extension emits the event, for example a `warning` event of `process`. The server also stops if its own code fails, for example in a call to the API from your timer. Use `try` and `catch` in the function that the timer or the event calls.
- **Work that continues after the extension stops.** The server does not stop your timers. Stop them in `dispose()`. If such work fails later, the server writes the first error to its log and ignores the subsequent errors.

### The page API

`client.js` calls `Dashboard.extend` with the name of the extension:

```js
Dashboard.extend('<name>', (api) => {
  api.cardBadge(({ card }) => (card.column === 'needs_input'
    ? api.el('span', { class: 'badge', text: 'waiting' }, [])
    : null));
});
```

| Call | Result |
|---|---|
| `api.el(tag, attrs, children)` | Makes an element. Use `text` for text. |
| `api.request(method, path, body)` | Calls a route of the extension. Returns `{ status, ok, json }`. |
| `api.stream(path, body, onEvent, signal)` | Sends a `POST` to a route of the extension, and reads its server-sent events. |
| `api.dashboard(method, path, body)` | Calls a route of the dashboard, with the rights of the user. Use it only for a change that the user asks for with a click. |
| `api.state()` | The cards, columns and items that the page has now, security items included. Do not change them. The cards on the board do not have their history or their list of edited files. To get them, use `api.dashboard('POST', '/api/card-details', { ids: [id] })`. |
| `api.refresh()` | Gets the board again. |
| `api.redraw()` | Draws the board and the Issues list again from the data that the page has. |
| `api.showCard(id)` | Goes to a card on the board or in the archive, and puts focus on it. Returns a promise for `{ shown: true, where }`, or for `{ shown: false, why }` when the page does not show that card. If a side panel covers the card, the page closes the panel. |
| `api.addTab({ id, label, render, onShow })` | Adds a tab. `render(panel)` runs one time. `onShow()` runs each time the tab opens. Returns `{ panel, setCount(n), show() }`. |
| `api.addPanel({ id, label, title, render, onOpen, onClose })` | Adds a panel at the right side, with a button in the top bar. `render(body)` runs one time. Returns `{ body, open(), close(), isOpen(), setCount(n, words) }`. `setCount` shows a number on the button, and `words` tells a screen reader what the number is. |
| `api.cardBadge(fn)` | `fn({ card, archived })` returns an element for the badge row of a card, or nothing. A card on the board has the same fields as in `api.state()`. |
| `api.issueBadge(fn)` | `fn({ issue })` returns an element for the closed row of an item, or nothing. The row is one control, so do not put a button or a link in the element. |
| `api.issueSection(fn)` | `fn({ issue })` returns an element for an open item, or nothing. |
| `api.onRefresh(fn)` | `fn()` runs after each refresh of the board. |
| `api.settingsSection({ title, render, save })` | Adds a group to **⚙ Settings**. `render(box)` runs each time the dialog opens. `save()` runs on **Save**. It returns nothing, or a sentence that says why the save failed. The page does not call `save()` for an extension that the user turns off in the same save. |

These rules apply:

- The page draws the board again every few seconds, and the function of `cardBadge` runs each time for each card. The functions of `issueBadge` and `issueSection` run each time the page draws the Issues list. Make these functions fast. Do not wait for a request in them. If one of them throws, the page removes it and draws the rest.
- A tab and a panel keep their content. The page does not draw them again.
- The page allows only scripts from the dashboard itself. Do not use inline script, an `onclick` attribute, or a file from a different site.
- A panel stays open while you use the board. **Esc** in the panel closes it. On a window of 900 pixels or narrower, the panel covers the page, and you cannot use the page until you close the panel.
- `onOpen` and `onClose` get `{ byUser }`. The value is `false` when the page opens the panel again after a reload. Put focus in the panel only when the value is `true`.

## Platform support

Developed on **Windows 11**; the core board (hooks, CLI, columns, SSE, plans,
transcripts) is plain Node and platform-neutral. Four things are not fully
portable yet, all of them non-fatal — each degrades to a message rather than a
crash. Reports welcome.

- **The usage strip needs a credentials *file*, which macOS may not have.** It
  reads the OAuth token from `~/.claude/.credentials.json`. That's where Claude
  Code keeps it on **Windows and Linux**, but on **macOS** it defaults to the
  system **Keychain** and the file may not exist — in which case the strip just
  reports a token error. Claude Code does support a file-based fallback in the
  same JSON format; if you have one, point this at it with the `CLAUDE_CRED_FILE`
  env var. The rest of the board is unaffected.
- **`CLAUDE_CONFIG_DIR` is not honored.** Both the credentials lookup above and
  the **📄 Plan** viewer assume `~/.claude/…`. If you've relocated your Claude
  Code config, plans won't be found; `CLAUDE_CRED_FILE` covers the credentials
  half only.
- **Path comparison is Windows-shaped.** `normalizePath` folds separators to `\`
  and lowercases, which is right on Windows and harmless on macOS's default
  case-insensitive volume, but on a **case-sensitive filesystem** two genuinely
  distinct paths differing only in case would be treated as one project.
- **Opening a folder** shells out to `explorer.exe` / `open` / `xdg-open`. The
  first two are verified; `xdg-open` is untested.

## Data & files

```
server.js            HTTP server (REST API + static UI + SSE)
lib/config.js        port / paths
lib/store.js         in-memory board + atomic debounced save + label logic
lib/transcript.js    transcript extractors (last message, model, title/slug/branch)
lib/usage.js         usage-limits fetcher + tolerant normalizer (undocumented API)
lib/settings.js      server-side settings (data/settings.json)
lib/skip-prompts.js  the skip list (commands that don't earn a card)
lib/origin.js        the Origin + Host gate on every write
lib/project-meta.js  checks for the edit dialog (name, links, keywords, note)
lib/pending-ends.js  SessionEnd markers written when the server cannot take the end
lib/hibearnate.js    the busy report for Hibearnate (Windows only)
lib/machine.js       reads the status report of Hibearnate (Windows only)
lib/issues.js        the Issues tab: field checks and data/issues.json
lib/search.js        the search over cards, issue items and projects
lib/extensions.js    finds, starts and stops extensions, and gives each its API
lib/log-rotate.js    rotates data/server.log when the CLI starts the server
bin/status.js        the one CLI (hooks + Claude subcommands + ensure-server)
public/              index.html, app.js, styles.css  (self-contained UI)
examples/            hook config, CLAUDE.md block, /post-status command (setup)
extensions/          one folder for each extension  (not in this repository)
data/                board.json, archive.json, settings.json, usage.json,
                     projects.json, issues.json, skip-prompts.json, skipped-sessions/,
                     pending-ends/, ext-<name>.json (the files of extensions),
                     server.port/pid/log, server.log.1  (runtime, gitignored)
```

- **Active** cards live in `data/board.json`; **archived** (dumped) cards move to
  `data/archive.json`. Both are plain JSON you can inspect or back up.
- A session has one card. When a session whose card is archived gets a new
  prompt, the card comes back to the board in **Working**, with its headline,
  description, "where it left off" and your note. The commands `set`, `note`,
  `needs-input` and `done-for-review` from that session also bring the card
  back, and then make their own change. For example, `done-for-review` then
  moves the card to **Ready for Review**. The commands `end` and `issue` do not
  bring the card back. A prompt on the skip list does not. If a command creates a
  card with no session id, the id of that card comes from the full path of the
  folder, so two folders never have the same card.
- An older version could leave a session with a card on the board and a second
  card in the archive. When the server starts, it makes them one card on the
  board. It fills the empty fields from the archived card. Where both cards
  have text, it puts the archived text at the start of the description, below
  the line "From the archived card". The text of the board card comes after it,
  below the line "After the session was resumed". Thus, when a later note makes
  the description too long, the archived text is removed first. Before the
  change, the server copies `archive.json` to
  `archive.json.bak-doubled-<time>`. This copy has the text of all the cards
  that were in the archive. The dashboard does not change it or delete it. If
  you delete an archived card, its text stays in the copy. Delete the copy when
  you do not need it.
- In an older version, a command with no session id could give the cards of two
  folders the same id. The server does not join such cards. The archived card
  stays in the archive with a new id.
- When a card goes to the archive or comes back from it, at least one of the two
  files has the card at each moment. If the server stops during such a save, the
  next start completes the move. The card is then in one place, with all its
  text. If the server stops before the save starts, the card stays where it was.
- Writes are atomic (temp file + rename) and debounced, and a corrupt file is
  backed up rather than lost.
- If the server cannot write the file of the board or of the items, it keeps the
  change and tries again until it succeeds. The first wait is one second, and
  the longest is one minute. The log has one line for the failure and one line
  for the save that succeeds. If the server stops while the disk still refuses,
  the change is lost.

### Size limits

A long session does not make the board file grow without limit. Each card has
these limits:

| Field | Limit | At the limit |
|---|---|---|
| History | 200 entries | The oldest entry is removed when a new entry is added. |
| Files edited outside the project | 100 files | The oldest file is removed from the list. A path longer than 1,024 characters is not recorded. |
| Headline | 300 characters | The text is cut and ends with "…". |
| Description | 20,000 characters | The text is cut and ends with "…". This applies to every command that writes the description, and to notes. |
| Notes (`note --bullet`) | 4,000 characters or 60 lines | The oldest notes are removed. The first line says "(older notes trimmed)". |
| "Where it left off" | 2,000 characters | The text is cut. The Stop hook already shortens it to 280 characters. |
| Column name | 60 characters | The name is cut. |
| Automatic title, session slug | 300 and 200 characters | The text is cut. |
| Git branch, transcript path, model | 255, 1,024 and 100 characters | A longer value is not recorded. The card keeps its old value. |

- A value of the wrong type is ignored. For example, a column name or a
  "where it left off" value must be text.
- A card from an older board file loads with all of its fields. Its history
  and its list of edited files become shorter at the next change of that list.
- When the server makes one card of two, it does not cut the text. The
  description can then be longer than the limit until the next note or the next
  change of the description.
- Each hook reads the transcript one time, from the end. It stops when it has
  the data that it needs. Thus a hook usually reads only the last part of a
  long transcript.

The page gets the board again after each change and at regular intervals. To
keep this answer small, the page asks for `GET /api/board?light=1`. In this
answer, a card does not have its history or its list of edited files. It has
`historyCount`, `externalEditCount` and `listsKey` instead. When you open a card,
the page gets the two lists of that card with `POST /api/card-details` and the
body `{"ids":["…"]}`. This answer has the lists and their `listsKey`. The key
changes when one of the two lists changes, and only then does the page get them
again. Without `light=1`, `GET /api/board` returns the full cards.

The server writes its messages to `data/server.log`. When the CLI starts the
server and the log is 1 MB or larger, the CLI renames the log to
`server.log.1`. The server then starts a new log. The CLI keeps only one old
copy: it replaces an older `server.log.1`. The CLI does this check only when it
starts the server. Thus a server that runs for a long time can make its log
larger than 1 MB. The next start rotates it.

## Notes

- Loopback only (`127.0.0.1`) — not exposed to your network.
- The board updates live via SSE (with polling as fallback); drag cards between
  columns or use the buttons.
- When the columns do not fit in the window, the board scrolls sideways. A
  scrollbar for the board then stays at the bottom of the window, also when
  the bottom of the board is far down the page. An open side panel takes
  room from the board, so the columns can stop fitting when you open one.
- "Done" is hidden by default (toggle **Show done**); **Dump done → archive**
  moves all done cards into the Archive view for long-term keeping. It sweeps
  the **whole store** — every done card, in every project — whatever the board
  is filtered to. It asks first when a **Project**, **Session** or **Command**
  filter hides part of that sweep. It then gives the true number and says how
  many of them your filters cover. A filter that already covers every done
  card hides nothing, so it stays one press — as it does with no filter on.
- The **Project** filter is a type-to-search box, not a plain dropdown. Click it
  (or press ↓) to see every project; type any part of a name, a path or a
  keyword to narrow the list. ↓ and ↑ move through the matches, **Enter** applies one, **Escape**
  closes the list and puts the current project back in the box.
- When the typed text matches two or more projects, the first option is
  **All matching "text"**. Choose it, or press **Enter** straight after you
  type, to show the cards of every project whose name, path or keywords
  contain the text. Its count is the total of those projects' counts. The box then shows
  the text. A new session in a matching folder also appears. With only one
  match, **Enter** applies that project.
- **↺ Reset filters** clears the **Project**, **Session** and **Command**
  filters in one press. It does not touch **Show done**, **Fill width** or which
  cards are expanded — those are display choices, not filters. The button says
  how many filters are active in its tooltip, and reports "No filters are
  active" rather than going dead when there is nothing to clear.
- The count beside each project in the **Project** filter is that project's
  cards on the board, and it follows the **Show done** toggle: with Done hidden
  it stops counting finished cards, which used to make the list overstate
  the work in flight. It tracks that toggle and nothing else — the *Session* and
  *Command* filters are applied to the cards already fetched, and once a project
  is selected those are only that project's cards, so there is nothing to
  compute the other projects' filtered counts from. The **Board** tab's count is
  the post-filter figure. A project whose cards are all done stays in the list
  with a count of **0** rather than disappearing — otherwise ticking **Show
  done** would leave nothing to select.

### Custom columns

**Working / Needs Input / Ready for Review** are the three fixed "root" columns
Claude uses; **Done** is always pinned last (hidden by default). You can add your
own columns in between — e.g. a **Merging** column you manage by hand:

- **＋ Column** in the header adds one (auto-assigned a color). Hover a column
  header for its controls: **‹ ›** reorder, **✎** rename, **×** delete.
- Custom columns are **yours only** — Claude never moves cards into them, and the
  Stop backstop won't touch a card you've dragged into one. Reorder any column
  freely (Done stays last).
- **Deleting a custom column that still holds cards** asks what to do with them:
  move them to another column, or archive them all.

---

## A note on your data

Everything stays on your machine — the board binds to `127.0.0.1` and the only
outbound request is the usage-limits fetch to Anthropic's own API.

Be aware of what accumulates in `data/`, though: `board.json` and `archive.json`
hold the headline, description and "where it left off" text for **every session
across every project**, plus working directories and transcript paths. On
client work that is very likely confidential. `data/` is gitignored and should
stay that way — don't commit it, and treat it like a work journal if you back it
up or sync the folder.

## License

MIT — see [LICENSE](LICENSE).
