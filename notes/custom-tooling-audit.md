# Custom tooling audit

Read-only audit, 2026-12-09. Every number below comes from a command run on homelab against the live tree at `~/.pi/agent`. The command sits next to the number. `--help` is the argv source where it disagrees with a docstring.

`/usr/bin/time` does not exist on this host, so cost was measured with a wall clock plus `getrusage` max RSS instead: `python3 /tmp/mtime.py <command>` (three runs, the middle reported, script removed after). Import cost: `<nix-python> -X importtime tooling/<module>.py --help`, top three by cumulative microseconds.

## Verdict table

Who calls it today decides the move order. Columns are bots through bash, prompt files a bot reads, systemd units, humans. A tool with only bot callers moves first. A tool a human types moves last.

| Tool | Verdict | Bots via bash | Prompt files | Units | Humans | Moves |
|---|---|---|---|---|---|---|
| bot-cli | port | yes (`bot-cli BOT CHANNEL send`, taskie-1400, bots.md runbook) | yes | no | rare | first |
| atproto | port | yes (`python3 tooling/atproto.py`, atproto bot) | yes (atproto-refresh) | no | no | first |
| threads | port | yes (start, send, ps, schedule, notify-me) | yes (apalaka-*, ting-daily, asus-health*) | no | yes | second |
| bots | port | yes (`bots refresh`, runbooks) | no direct CLI use | no (invoked *by* the service) | yes (create, rename, retire) | second |
| threads-notify-service | port | via threads CLI | no | yes (threads-notify.service) | no | second |
| discord-bot-service | port, wrap Discord API | no (bots reach it through bot-cli) | no | yes (discord-heartbeat-bridge.service) | no | second |
| life | port, wrap gwscli | yes (taskie: `life today`, `life tasks complete`) | yes (taskie-*) | no | yes | third |
| search | port, wrap providers | yes (atproto, gitbot runbooks) | yes (gitbot-daily) | no | yes | third |
| fetch | port, wrap extractor and browser | yes (atproto, gitbot runbooks) | no | no | yes | third |
| channels | merge into the service | library only | no | no | no | with bots |
| discord CLI | merge into the bot-cli send/read route | no | no | no | yes (debug by id) | last |
| t3mcp CLI | merge into the service transport, drop the CLI | no | no | no | yes (debug only) | last |
| avatar | wrap | via bots.py subprocess | no | no | no | route only |
| zk | wrap | no | no | no | yes (notebook) | route only |
| subagent.ts | keep, already TypeScript | via Pi tool call, never bash | yes (bots.md step 3) | no | no | untouched |
| build, default.nix | drop, superseded | no | no | no | yes (rebuilds) | with skeleton |

Port means our Python logic, rewritten. Wrap means somebody else's binary or API, routed. Merge means one implementation behind the existing argvs. Drop means no caller, or the new build replaces it.

## threads

Our Python wrapping T3's MCP HTTP API. Orchestrates threads on homelab and asus through homelab's one session.

Argv: `ps [--project P] [--limit N] [--search Q] [--include-settled]`, `activity [--minutes N]`, `projects {list,add PATH [--title T] [--create],remove PROJECT} [--server]`, `start TITLE [--task T|-] [--project P|--scratch] [--server] [--heavy] [--mode LEVEL] [--wait] [--notify-me CMD]`, `schedule ID PROMPT SCHEDULE | --list | --cancel ID | --disable ID | --enable ID [--project] [--server] [--wait]`, `wait ID [--timeout S=120]`, `read ID [--limit N=10,1..100] [--no-toolcalls] [--full[=C,1..20000]]`, `send ID [MSG|-] [--fresh] [--wait] [--notify-me CMD]`, `notify-me ID -- CMD | --list | --cancel ID`, `stop ID [--reason R]`, `settle ID [--reopen]`, `snooze ID`, `inbox ID`. Global `--json`. Source: `bin/threads --help` and each `bin/threads SUB --help`, 2026-12-09.

Exit codes: 0 work done, 1 command failed or waited run not finished, 2 usage, 3 waited thread still running. `wait` past `--timeout` prints the last activity item on stdout and exits 3. A `start` or `send` whose dispatch worked but whose `--notify-me` registration failed exits 1: success with a nonzero status, by design (`tooling/threads.py:1905-1920`). A snooze warning after a delivered start or send does not change the status.

State: none of its own. It reads `~/.pi/user/threads/models.env` (MACHINE_LIGHT, MACHINE_HEAVY) and talks to the notify daemon over `~/.pi/agent/.tmp/threads/notify.sock`. Thread ids resolve as prefix, `machine/prefix`, or `t3-thread://` link; a bare prefix tries homelab first, then asus; 8 characters are enough.

Callers: every bot (bots.md runbook, state files, six schedule files), Duskyelf by hand. `threads.py` also imports `t3mcp` as a library (`tooling/threads.py:142`).

Built on: ours in Python wrapping T3's MCP HTTP API (outside endpoint, our mapping).

Cost: `python3 /tmp/mtime.py bin/threads --help` gives middle 2.50 s, max RSS 77680 KB. Heaviest imports, cumulative: `t3mcp` 1967204 us, `mcp` 1830298 us, `mcp.types` 650707 us. The `mcp` package import is the whole bill.

Arcana: a launch asks T3 to snooze the thread out of the inbox, so `start` is `snooze` plus `inbox` later, and a scheduled run's pointer re-snoozes at its end. `schedule` resolves the prompt path against the thread's project workspaceRoot and binds with `bindToThread`, except on the thread itself, where it calls `schedule_task` directly. An ambiguous id prefix is refused, never guessed (`tooling/threads.py:1105-1204`).

## bots

Our Python over the abstract backend in `discord.py`. Provisions bot and group channels and wakes bot threads.

Argv: `list`, `create NAME [--avatar FILE] [--project P] [--title T] [--idle S=600]`, `rename OLD NEW`, `retire NAME`, `refresh NAME [--message MSG]`, `group create NAME | group retire CHANNEL | group CHANNEL --add BOT | group CHANNEL --remove BOT`, `notify --channel CHANNEL | --mention NAME`. Source: `bin/bots --help` plus each subcommand help.

Exit codes: 0 plus one confirmation line on stdout; any failure prints one `bots: ...` line on stderr and exits 1 (`tooling/bots.py:1032`). `notify` counts per-member failures and still fans out to the rest (`tooling/bots.py:1015-1031`). Removing a non-member stays silent.

State: reads and writes `~/.pi/agent/.tmp/discord/routes.json` (0600) with no lock, while the service reads it on every request. Seeds `notes/state/bots/NAME.md` when missing and rewrites the `bots-handles` comment there. Reads `replies.json` for the 30-minute fresh-context rule. Runs `~/.pi/agent/bin/avatar` by subprocess when no `--avatar` is given (`tooling/bots.py:402-418`). Imports `threads`, `channels`, `discord` as libraries (`tooling/bots.py:80-84`).

Callers: Duskyelf (create, rename, retire), the gateway service (`bots notify --channel/--mention` from discord-commands.json), bot runbooks (`bots refresh`). No schedule file calls the CLI directly.

Built on: ours in Python. The backend is our own `discord.py` interface; the avatars come from the `avatar` binary; the threads come from `threads.py`.

Cost: `python3 /tmp/mtime.py bin/bots list` gives middle 2.55 s, 76632 KB. Import chain is `threads` 2107341 us through `t3mcp` 1968962 us through `mcp` 1853760 us. Same bill as threads, inherited.

Arcana: `group CHANNEL --add` of a bot that is already a member re-ensures its webhook entry instead of refusing, so the same command repairs an avatar-less entry. `retire` keeps the state file as history. `refresh` exists because raw `threads send ID MSG --fresh` drops `notes/bots.md` from the new session's prompt. `create` picks a random avatar style out of beam, bauhaus and ring unless `--avatar` names a file.

## bot-cli

Our thin Python client. One bot's Discord, addressed by readable channel names.

Argv: `bot-cli BOT list-channels`, `bot-cli BOT CHANNEL send [MSG|-] [--reply-to ID] [--file PATH]`, `bot-cli BOT CHANNEL read [--limit N=10] [--before ID]`. `--help` alone exits 2 and demands a real form. `--file` repeats. Source: `bin/bot-cli --help`, which prints the usage and exits 0 only for `list-channels` or a channel plus verb.

Exit codes: every failure is one line on stderr and exit 1; there is no exit 0 refusal and no nonzero success (`tooling/bot-cli.py:150-285`).

State: none. Resolves names through `channels.py` against the service's `routes.json`, then calls the imported `discord` module over `ipc.sock`. Sets `sys.dont_write_bytecode` (`tooling/bot-cli.py:33`).

Callers: every bot, by name, from bash (bots.md `## bot-cli`, taskie-1400, gitbot.md, nixbtw.md). This is the tool the `custom-tooling` Pi call replaces first.

Built on: ours in Python, thin over our own service socket.

Cost: `python3 /tmp/mtime.py bin/bot-cli --help` gives middle 0.12 s. Heaviest imports are stdlib only (`site` 18239 us cumulative). The fast one, because it never imports `t3mcp`.

Arcana: a message holding a backtick, a `$` or a lone quote must stay out of the shell: single-quote it or send stdin with `- <<'MSG'`, or bash eats the value and the post goes out with a hole nobody marks (notes/bots.md `## bot-cli`). Webhook posts cannot make Discord replies, so a refused native reply falls back to a normal message quoting the target plus its jump link, with one stderr line. The local checks repeat the discord CLI's in the same words, in two files.

## discord (CLI)

Our thin Python client. Channel ids, not names. The debug and repair route to the same service.

Argv: `send [--reply-to ID] [--channel CID] [--as AS_BOT] [--file PATH...] [MSG]`, `read [--limit N=10] [--before ID] [--channel CID]`, `register-channel CHANNEL COMMAND...`, `unregister-channel CHANNEL`, `register-mention NAME COMMAND...`, `unregister-mention NAME`, `registrations`. `--file` repeats to 10. Source: `bin/discord --help` plus each subcommand help.

Exit codes: 1 on refusal or dead service, with one `discord: ...` line. A dead service fails in about two seconds and names the unit: `discord: service is down, start it with 'systemctl --user start discord-heartbeat-bridge'` (`tooling/discord.py:68-69`). No trim: a message over 2000 chars is refused, not cut (`tooling/discord.py:111-112`).

State: none. One JSON request per line over `$DISCORD_STATE/ipc.sock`, default `~/.pi/agent/.tmp/discord/ipc.sock`. File paths travel absolute; the service reads them.

Callers: humans only, for id-addressed debug. `bots.py`, `bot-cli.py` and the service import it as a library instead. `register-mention` and `unregister-mention` as CLI verbs have no caller anywhere in notes, schedules or bot files; `bots create` registers mentions through the backend directly (`tooling/bots.py:618`).

Built on: ours in Python, thin over our own socket.

Cost: `python3 /tmp/mtime.py bin/discord registrations` gives middle 0.18 s, 19240 KB. Heaviest import is stdlib (`dataclasses` 27714 us cumulative).

Arcana: a handle is the channel id in base36, a dot, then the webhook name, split at the first dot because names may contain dots; older base64-JSON handles still decode (`tooling/discord.py` docstring). `send` needs `--channel` or `--as`, and refuses an over-long message rather than trimming it.

## threads-notify-service

Our Python daemon. Owns the completion registry and the polling; the CLI never waits.

Argv: none. Any argument prints `threads-notify-service takes no arguments` and exits 2 (`tooling/threads-notify-service.py:1046-1050`). The CLI surface is `threads notify-me`.

Exit codes: 0 to serve until killed. A second copy exits through the lock path naming it.

State: `~/.pi/agent/.tmp/threads/` (0700): `notify.json` (0600, version plus registrations with command strings), `notify.lock`, `notify.sock` (0600). One locked writer shared by IPC, polling and child threads (`tooling/threads-notify-service.py:187-195`). Claim files with a gate per firing registration: on restart a `started` claim is dropped without rerunning, a live child's claim is left alone, an unspawned claim returns to `armed` (`tooling/threads-notify-service.py` docstring lines 36-60). `notify-me --list` shows ids, targets and states, never commands.

Callers: systemd unit `threads-notify.service` (`ExecStart=.../bin/threads-notify-service`, restart always). Bots reach it only through `threads notify-me` / `--notify-me`.

Built on: ours in Python, polling T3 through the `threads`/`t3mcp` import chain.

Cost: same import chain as threads (top cumulative `threads` 2003297 us), paid once at startup. Steady state costs nothing when no registration is armed or firing: the loop sleeps with no timeout and `register()` wakes it (`tooling/threads-notify-service.py:1001-1028`). While any registration is armed it lists both machines every `POLL_SECONDS = 5` (`tooling/threads-notify-service.py:86`). Graces are `WAIT_GRACE_SECONDS = 120` and `MISSING_GRACE_SECONDS = 120` on a monotonic clock, and a tick whose machine list failed does not age a miss.

Arcana: a registration for an already-finished thread fires once on the next tick. A start/send registration waits until it has seen the run working, so the idle snapshot between dispatch and run never counts. An ambiguous prefix is never dropped; it stays armed until a human narrows it. The firing text is pinned at spawn so a later run cannot swap it.

## discord-bot-service

Our Python daemon holding the one Discord gateway connection, plus the socket the thin clients talk to.

Argv: none but `-h`. Any run prints where it answers and serves until killed.

Exit codes: 1 when another forwarder holds `watch.lock` (`discord: another forwarder holds ...`), 1 when the socket cannot start. A missing token or user id is not fatal: the gateway loop logs once and retries every `GATEWAY_WAIT = 15` s while the socket keeps answering (`tooling/discord-bot-service.py:1196, 1919-1947`).

State in `~/.pi/agent/.tmp/discord/` (0700): `ipc.sock`, `routes.json` (0600, reread per request), `webhooks.json` (0600), `replies.json` (0600, bot name to last-reply epoch), `dm_channel` (0644, two snowflakes), `attachments/`, `watch.lock` (the single-forwarder `fcntl` lock, `tooling/discord-bot-service.py:1895-1906`). Registry source is `notes/state/discord-commands.json` (0600): channel ids and mention names to bash commands, written atomically, loaded afresh per fan-out.

Callers: systemd unit `discord-heartbeat-bridge.service` (`ExecStart=.../bin/discord-bot-service`, `DISCORD_GUILD_ID` from the `.d/guild.conf` override). Every bot message and every `bots notify` fan-out passes through it. No human CLI use.

Built on: ours in Python wrapping the `discord.py` library (discordpy) and the Discord gateway plus webhook HTTP API. `import discord` here is the third-party library; the file hides its own directory from `sys.path` first so the sibling `discord.py` does not shadow it (`tooling/discord-bot-service.py:104-113`).

Cost: long-lived, import paid once. Top cumulative imports: `discord` (library) 601201 us through `discord.client` 586258 us through `aiohttp` 389325 us. Secrets in `~/.pi/user/discord/keys.env` are reread on every request, never cached.

Arcana: for a user message the service runs the channel command then each mention once; for a webhook or bot post it runs only the mentions, never the channel command, and a bot's mention of itself is skipped. Each handled message logs one stderr line with ids and skip reasons, never the text. Every post that reaches Discord stamps `replies.json`, which is the clock `bots.py` reads for the 30-minute fresh-context rule.

## life

Our Python wrapping Google's official `GWSCLI` binary. Calendar events and Google to-dos in one command.

Argv: `today | week | next | calendars | free [--cal NAME]`, `add TITLE --when WHEN --dur MINUTES [--repeat {none,daily,weekdays,weekly}]`, `quick TEXT`, `search QUERY`, `delete TITLE`, `reschedule TITLE --when WHEN [--dur MINUTES] [--series]`, `tasks {list [--all] [--list NAME], add TITLE [--for WHEN] [--due DATE] [--list NAME], complete TITLE, delete TITLE, reschedule TITLE --when WHEN}`. Global `--json` and repeatable `--cal NAME` before or after the command; add and quick take at most one calendar. Source: `bin/life --help` plus each subcommand help.

Exit codes: 0 with one line per item, or `{"events"|"tasks"|"calendars": [...]}` under `--json`. Writes answer `{"ok": true, ...}`; failures answer `{"error": ...}` and exit 1. Usage mistakes exit 2. `delete` and `tasks complete|delete|reschedule` exit 1 when nothing matches.

State: none of its own. Backend state is Google's. GWSCLI is the pinned binary from `$GWSCLI` and nothing else; without it the tool raises `gwscli is not installed; rebuild with 'build'` (`tooling/life.py:300-305`). Task dates go with `--timeZone` set to the host zone because gwscli resolves them in UTC otherwise.

Callers: taskie bot through bash (`life today`, `life tasks list|complete|reschedule` in taskie-1400, taskie-bank-check, taskie-bank-confirm, taskie-pnb-morning, taskie-series-poke), Duskyelf by hand. No unit, no service.

Built on: ours in Python wrapping somebody else's CLI. The mapping table is explicit (`tooling/life.py:170-216`): events read `recurrence` and `recurringEventId`, write with `--recurrenceData`; to-dos write the series end with `--recurrenceRule`.

Cost: `python3 /tmp/mtime.py bin/life calendars --help` gives middle 0.21 s. Heaviest imports are stdlib (`_colorize` 41557 us cumulative). Backend calls dominate real runs, not imports.

Arcana: events and to-dos are two vocabularies on purpose. `life add --repeat` writes `RRULE:FREQ=DAILY`, `RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR` or `RRULE:FREQ=WEEKLY` (`tooling/life.py:232-235`); to-dos have no repeat flag at all and a repeating to-do ends by stamping its recurrence with an end date. `search` without `--cal` is the semantic primary-calendar search; with `--cal` it is a title-substring match across those calendars, looking a year either side of today. `delete` matches a case-insensitive substring with no confirm, and because stdin stays closed an approval-gated delete fails with the command to run instead of hanging. `quick` with two different repeat words is a usage mistake.

## search

Our Python over Tavily, Exa and TinyFish. One JSON object on stdout.

Argv: `search QUERY... [--limit N=10,1..20] [--freshness {day,week,month,year}] [--provider {tavily,exa,tinyfish}]`. Source: `bin/search --help`, matching the target note's shape.

Exit codes: 0 when a provider answered, 1 when none did, with `{"error": "..."}` on stdout and per-provider reasons on stderr. A provider that has not answered in 20 s (`BUDGET = 20`, `TIMEOUT = 10` per socket op) counts as refused.

State: none. Keys from `~/.pi/user/search/keys.env` (or `$SEARCH_KEYS`), read every run; a provider with no key is never picked (`tooling/search.py:18-52`).

Callers: bots by runbook (atproto, gitbot), the gitbot-daily schedule, Duskyelf by hand.

Built on: `custom-tooling/tools-search.ts` since the cut-over; `tooling/search.py` was deleted with the port, so the line numbers below name the file that is gone. Ours wrapping three outside HTTP APIs. Each run picks one keyed provider at random and fails over to the next on 401, 402, 429, 5xx or timeout.

Cost: `python3 /tmp/mtime.py bin/search --help` gives middle 0.26 s. Heaviest imports are stdlib (`urllib.request` 48026 us cumulative).

Arcana: result text is whitespace-collapsed and cut at `MAX_CONTENT_CHARS = 1200` with no marker (`tooling/search.py:81`), so a long answer silently ends mid-sentence. The random pick spends the three free tiers evenly; `--provider` pins one for debugging.

## fetch

Our Python over trafilatura, with Chromium through Crawl4AI and Playwright for pages that need rendering, and OpenCode Go for `--query`.

Argv: `fetch URL [--json] [--crawl4ai] [--images] [--query Q] [--out DIR]`. `--images` needs `--crawl4ai` (else `parser.error`, exit 2). A non-http(s) URL is a usage mistake. Source: `bin/fetch --help`.

Exit codes: stdout carries markdown, or the fetch object under `--json` (`{url, status, text, text_file, images, screenshot, fetched_at, filter, llm, llm_error, extractor, note}`). With `--json` a failure prints `{"error": ...}` and exits 1; a bad URL exits 2. A PDF or image is refused because it is not text. A page trafilatura reads as empty fails naming `--crawl4ai`.

State: runs land under `~/.pi/agent/.tmp/fetch/runs/<stamp>-<rand>/`, pruned at 24 hours and 256 MB newest-first. `--out DIR` writes there instead and the directory is reused as-is: stale artifacts from a previous run stay. Crawl4AI's cache and browser-path file live in a temporary directory removed at run end. Keys in `~/.pi/user/fetch/keys.env` plus model names in `~/.pi/user/fetch/models` (`$FETCH_KEYS`, `$FETCH_MODELS` override), read per run.

Callers: bots by runbook, Duskyelf by hand. The `--images`, `--query`, `--out` and `--crawl4ai` flags have no caller in any schedule or bot file; they are his debug route.

Built on: ours in Python wrapping trafilatura (plain path), Crawl4AI plus the nix Playwright Chromium (render path, sandbox on, `PLAYWRIGHT_BROWSERS_PATH` from the wrapper), and an LLM over HTTP for `--query`.

Cost: `python3 /tmp/mtime.py bin/fetch --help` gives middle 0.37 s. Top cumulative import is `asyncio` 133212 us; trafilatura and crawl4ai import lazily on the read paths. The docstring's "about two of the three seconds go to importing trafilatura" (`tooling/fetch.py` docstring) describes a full default read, not startup; no network-free run was available to re-prove it.

Arcana: the plain path checks the URL, every redirect hop and the response peer against the public-address rule; the browser path rechecks every routed request, follows navigation redirects one hop at a time and refuses non-public WebSocket hosts, with a documented DNS-vs-connect gap. With no key, or no model that answers, `--query` silently falls back to keeping the paragraphs that mention its words. A result that looks like a shell carries a `note` saying so, on stderr and in the object.

## t3mcp

Our Python over T3's MCP endpoint. Homelab is the single entry; asus answers through its link.

Argv: `servers`, `tools [--server NAME=homelab]`, `call TOOL [JSON|-] [--server NAME=homelab]`. Source: `bin/t3mcp --help` plus each subcommand help.

Exit codes: 0 on success, 1 when the CLI or the tool failed (a tool error body still goes to stdout), 2 for usage (`tooling/t3mcp.py` docstring).

State: none. Token from `~/.pi/user/t3mcp/config.json` (`{"url", "token"}`); an older per-server `servers` shape still reads its homelab entry. Inside a T3 thread, `T3_MCP_URL`, `T3_MCP_BEARER_TOKEN` and `T3CODE_THREAD_ID` give the thread's own session, which the library uses and the CLI ignores.

Callers: nobody calls the CLI. No schedule, no bot file, no note invokes `t3mcp servers|tools|call`; it is a human debug route. The library is imported by `threads.py` (`call_tool`, `Failure`, `LINK_HELP`, `NO_ENV_TOOLS`, `resolve`, `run_mcp`, `thread_entry`, `thread_id`; the split between CLI injection and library injection is marked at `tooling/t3mcp.py:86-110`).

Built on: ours in Python wrapping the outside MCP HTTP endpoint through the `mcp` package and `httpx2`.

Cost: `python3 /tmp/mtime.py bin/t3mcp --help` gives middle 2.40 s, 72076 KB. Top cumulative import is `mcp` 1848335 us. Same bill as threads, because it is the bill.

Arcana: tools that take no environment id are probed live and pinned in `NO_ENV_TOOLS` (`tooling/t3mcp.py:55-73`, probed 2026-12-06); a linked-machine call naming one runs on homelab itself, and the answer says so.

## atproto

Our Python with no `bin/` wrapper, by decision. Indexes Duskyelf's Bluesky world from the public API, no login.

Argv: `refresh` only. Run as `python3 tooling/atproto.py refresh` from the project root. Any failure prints `atproto: ...` and exits 1 (`tooling/atproto.py:411-430`).

Exit codes: 0 and one line (`N follows, M feed errors, wrote ...`). 1 on fetch or write failure.

State: rewrites `notes/state/atproto-index.md`; its first line is a stamp (`ISO | public reads: ... | not read: ...`) that moves every run. Credentials from `~/.pi/user/atproto.env` (0600, `KEY=value`, `$ATPROTO_KEYS` overrides), read per run, never printed. The state file says there is deliberately no nix wrapper: `bin/` is store paths and `default.nix` is superbot's, so `python3 tooling/atproto.py` is the interface (notes/state/bots/atproto.md line 30).

Callers: the atproto bot through the atproto-refresh schedule. No unit, no human CLI use.

Built on: ours in Python over the public Bluesky HTTP API (`urllib`, stdlib only).

Cost: `python3 /tmp/mtime.py python3 tooling/atproto.py --help` gives middle 0.25 s. Top cumulative import is `concurrent.futures` 64264 us.

Arcana: the account does not exist yet (2026-12-09), so refresh runs the public half only. The bot owns only its own state file and the index; another bot's file gets a proposal, never a rewrite.

## avatar

Outside Go binary, nix-built. Draws one deterministic 128 px PNG per name.

Argv: `avatar NAME --out PATH [--variant beam|bauhaus|ring=beam] [--colors #a,#b,...]`. `--out` is required; a missing name, an extra positional or an unknown variant exits 2; a failed run exits 1; `--help` anywhere exits 0. Same name, variant and palette always give the same bytes. Source: `bin/avatar --help` and `tooling/avatar/main.go:39-84`.

Exit codes: 0 and the output path on stdout; 2 usage; 1 run failure including `rsvg-convert` errors, which also remove a half-written file (`tooling/avatar/main.go:116-145`).

State: none. `RSVG_CONVERT` names the converter, default `rsvg-convert` on PATH, pinned from nix in the wrapper.

Callers: `bots create` by subprocess when no `--avatar` file is given. Tests (`tooling/tests/test-avatar.py`, 37 checks, needs `bin/avatar` and `rsvg-convert`).

Built on: outside binary we merely call. Vendored `boring-avatars-go` generators in `tooling/avatar/avatars`, Go standard library only, `vendorHash = null`.

Cost: `python3 /tmp/mtime.py bin/avatar --help` gives middle 0.01 s. No interpreter at all.

Arcana: the style is the caller's choice, never random at this layer; the randomness of new-bot pictures lives in `bots.py`, which picks the variant.

## zk

Outside binary from nixpkgs. The agent's notebook.

Argv: `zk list [PATH...] [-m QUERY] [-M fts|exact|re] [-t TAG] ...` and the rest of the zk command set. `ZK_NOTEBOOK_DIR` defaults to `~/.pi/agent/notes` when unset; a notebook at or above cwd still wins. Source: `bin/zk --help`, `tooling/build/default.nix` zk wrapper.

Exit codes: zk's own.

State: the notebook at `notes/` plus `notes/.zk/notebook.db`. Read-only for this audit.

Callers: none in the tree. No schedule, bot file, prompt or module invokes `bin/zk`. Human-only.

Built on: outside binary we merely call.

Cost: `python3 /tmp/mtime.py bin/zk --help` gives middle 0.06 s, 20136 KB.

Arcana: none found. It is the only tool with no in-tree caller and no state of its own.

## channels

Our Python with no CLI. The one readable name for a Discord channel and the lookup back.

Argv: none. Pure functions over the routes channel map: `slugify`, `new_channel_name`, `stored_name`, `channel_name`, `channel_order`, `channel_entry` (`tooling/channels.py`, 100 lines).

Exit codes: not applicable. No printing, no state.

State: none. Reads whatever map the caller passes.

Callers: `bots.py`, `bot-cli.py`, `discord-bot-service.py` import it; tests cover it through `test-bots.py`, `test-bot-cli.py`, `test-discord.py`, `test-discord-service.py`.

Built on: ours in Python, stdlib only.

Cost: unmeasurable alone; it rides inside every bot-cli and discord call at microseconds.

Arcana: a stored `name` beats any name derived from membership, so `bots` still reaches `#bot-manager` after a bot named `bot-manager` exists; two candidates of one kind settle on the older channel, never on dict order; a leading `#` is ignored and any whitespace rejects the lookup.

## extensions/subagent.ts

The Pi extension tool `subagent`, already TypeScript, already in-process. One self-contained child session per call, foreground or background.

Surface: `subagent {task, background?, model?, ...}` plus a `subagents` companion to list and stop background children. Results carry `details.results[]` (agent, task, messages, exitCode, stopReason, stderr, model, finished, id) because T3 Code renders that array as a native subagent node. Source: `extensions/subagent.ts` (469 lines).

Exit codes: the child's `exitCode` and `stopReason` travel in the result; a background child is capped at 30 minutes (`BACKGROUND_TIMEOUT_MS`) and stopped children settle quietly.

State: in-process only. No files.

Callers: bots through the Pi tool call, never bash (bots.md step 3). The correction to the target note keeps it that way.

Built on: ours in TypeScript over the Pi extension API. Not part of the rewrite; it is the shape the rewrite copies.

Cost: one child session, no process spawn.

Arcana: model-facing text cuts at `MAX_RESULT_CHARS = 20_000`; the full messages stay in `details`, so a renderer sees more than the model does. An unknown model reference falls back to the parent model, so a typo never fails the call.

## tooling/build

The build that makes `bin/` possible. `build` (shell) rebuilds every tool from `default.nix` and relinks `bin/`; `default.nix` (nix) defines one shared interpreter plus crawl4ai, discordpy, trafilatura, mcp, httpx/httpx2, the pinned `gwscli` binary, the Go `avatar` CLI and the `zk` wrapper.

Surface: `tooling/build/build`, `nix-build . -A <tool>`, `python3 ../tests/test-<name>.py` per the header comment. The `bin/.pi-tools` manifest lists the twelve linked names so a removed tool leaves no dangling command, and the single GC root under `$XDG_STATE_HOME/nix/gcroots/pi-tools` keeps `nix-collect-garbage` from eating live wrappers.

State: the out-link GC root. Service restart logic fingerprints interpreter plus source: a unit restarts only when its own wrapper changed, then waits for its socket (`tooling/build/build`).

Callers: humans. Nothing at runtime.

Built on: nix. Superseded by the new build when the service lands.

Cost: a no-change rebuild takes seconds; a changed interpreter rebuilds the world, which is why the fingerprint check exists.

Arcana: `bin/` also holds Pi's own `fd` and `rg`; the manifest is what keeps them out of reach. The test files read the wrapper's `exec` line to find the interpreter, so the wrapper must stay a plain file with an `exec` line (`tooling/build/default.nix` mkTool comment).

## The systemd units

`threads-notify.service`: runs `bin/threads-notify-service`, restart always, 10 s. `discord-heartbeat-bridge.service`: runs `bin/discord-bot-service`, restart always, 10 s, with `DISCORD_GUILD_ID=1579463156250497155` from `discord-heartbeat-bridge.service.d/guild.conf`. Despite the bridge name, the unit runs the gateway. The cut-over retires both units (`units/*.service.bak`) because the service hosts the gateway and the watcher itself, and the guild id moves onto `custom-tooling.service`. The refusal strings still name the bridge (`tooling/discord.py:68-69`, `custom-tooling/tools-discord.ts:25`, `custom-tooling/discord-ipc.ts:17`): they cannot change before the Python goes, because the bots and threads-write suites compare those two strings, so renaming them to `custom-tooling.service` belongs in the commit that deletes the Python. Neither unit takes arguments; both die and restart clean because the registry, the claims and `replies.json` all survive the process.

## The state, file by file

`~/.pi/agent/.tmp/threads/` (0700): `notify.json` (0600, live: one armed registration for this audit, `homelab/mcp:launch:9cf7d0cb...` running `bot-cli superbot superbot send "audit finished: $THREAD_LINK"`), `notify.lock`, `notify.sock` (0600). Readers and writers: the service (locked writer) and the threads CLI (IPC client).

`~/.pi/agent/.tmp/discord/` (0700): `ipc.sock`, `routes.json` (0600: 9 channels, bots taskie, nixbtw, superbot, gitbot, atproto, ting, apalaka), `webhooks.json` (0600), `replies.json` (0600: per-bot last-reply epochs), `dm_channel` (0644, two snowflakes), `attachments/`, `watch.lock`. Writers: the service; `bots.py` writes `routes.json` lock-free while the service rereads it per request.

`notes/state/` (bots/ 0700, files 0644): `atproto-index.md`, per-bot state files, `discord-commands.json` (0600, channel id to `bin/bots notify --channel ...` shell). The channel-to-command map and the channel-to-members map are two files describing one guild; they agree today.

`~/.t3/userdata/` (observed, untouched): T3 Code's own data (attachments, logs, secrets, settings). Nothing here is ours to migrate; the rewrite must not write to it.

Secrets under `~/.pi/user/` (never printed, only validated by the runs above): `t3mcp/config.json`, `discord/keys.env`, `search/keys.env`, `fetch/keys.env` plus `fetch/models`, `threads/models.env`, `atproto.env`. Each tool reads only its own file. No tool reads a 0600 file it should not.

## The inconsistencies, with lines

Two names for recurrence (`tooling/life.py:175-176`, `205-206`, `232-235`). Events write `--recurrenceData` with `RRULE:...` chosen by `--repeat {none,daily,weekdays,weekly}`; to-dos end a series with `--recurrenceRule` carrying an end date and have no repeat flag at all. A newcomer porting "recurrence" once gets one backend wrong.

Stale name key after rename. `bots rename` updates `routes.json` and the state file but never `replies.json` (`tooling/bots.py:686-760` vs `242-264`). After a rename the bot reads as never-replied and gets a fresh-context wake it did not earn.

Silent trims. `search` cuts result text at 1200 characters with no marker (`tooling/search.py:52, 81`). A corrupt `discord-commands.json` or `routes.json` loads as empty and the service carries on (`tooling/discord-bot-service.py:529-565`, `582-600`). `--query` with no key or no answering model falls back to paragraph matching without saying so (`tooling/fetch.py` docstring). `threads read` cuts at 2000/20000 characters but says so in `--help`, so it is documented, not silent.

Refusal shapes. No exit-0 refusal was found. One nonzero success exists: `threads start|send` prints the id, delivers the work, then exits 1 when only the `--notify-me` registration failed (`tooling/threads.py:1905-1920`). `--help` is accurate everywhere checked except stale synopses in docstrings: the `threads schedule` synopsis omits `--disable/--enable` (`tooling/threads.py:19-20` vs `bin/threads schedule --help`), and the `fetch` docstring's "three seconds" no longer matches the measured 0.37 s startup.

Lockless shared writes. Everything except the notify registry is written without a lock: `routes.json` (`bots.py` writes, service rereads per request), `replies.json` (service writes, `bots.py` reads), `discord-commands.json` (service writes). Single writers each, so the risk is a torn read during a rewrite, not a lost update. The notify registry is the exception with its locked writer.

Loops on timers. All three are asked for: the notify poll sleeps with no timeout when nothing is armed; the gateway must hold its connection; the schedules are his. The 19%-of-a-core incident from three dead registrations was already cancelled 2026-12-09 (notes/state/bots/superbot.md line 8).

Dead surface. The `t3mcp` CLI (`servers`, `tools`, `call`) has no caller in notes, schedules, bot files or tooling. The `discord register-mention` and `unregister-mention` CLI verbs have none either; `bots create` registers mentions through the backend. `threads activity --minutes` has none outside tests, though `activity` itself serves asus-health. None of these cost anything at rest, but each is argv the rewrite would otherwise have to keep.

## What the rewrite must preserve

Ordered by how much getting it wrong would hurt.

1. The refusal lines bots quote back. `bots: unknown bot {name!r}`, `bots: bot needs a name`, `bots: cannot notify {member!r}: missing thread`, `discord: service is down, start it with 'systemctl --user start discord-heartbeat-bridge'`, `threads: ...` usage errors, `life` delete's approval-gated failure text, `fetch`'s empty-page message naming `--crawl4ai`. Bots paste these to Duskyelf; a rewording breaks the runbook.

2. The completion promise. Fire once, never twice, never lost across a restart: the claim file with its gate, the `started` versus spawned versus unspawned recovery, the pinned firing text, the run-id check that skips the dispatch snapshot, the 5 s poll, the 120 s graces on a monotonic clock, the never-drop ambiguous prefix. The live registration for this audit (`notify.json`) must survive the migration untouched.

3. The notify environment. `THREAD_ID`, `THREAD_MACHINE`, `THREAD_TITLE`, `THREAD_STATUS`, `THREAD_LINK`, `THREAD_RUN_ID`, `THREAD_NOTIFY_ID` on every firing, final message on stdin, through `sh -c`. `notify-me --list` never prints commands; the registry and socket stay 0600.

4. The channel-name truth. Stored `name` beats derived, older channel wins ties, leading `#` ignored, whitespace rejected, numeric ids still resolve (`tooling/channels.py:38-80`, `bots list` output shape `display project agent title idle channels`, group lines `group NAME bots=...`). `bots-handles` carries `channel` plus `thread_id` and nothing else; the groups copy was deleted tonight and the tests pin its absence.

5. The argv defaults callers depend on. Light model unless `--heavy`; full access unless `--mode`; `--timeout 120`; read `--limit 10` to 100, `--full` to 20000; `idle 600`; search `--limit 10` with random provider and 20 s budget; fetch plain read first, browser only when asked; `life` host-zone dates and primary-calendar writes; `avatar` beam default with `--out` required.

6. The fan-out shape. `<from:discord> #CHANNEL@AUTHOR at AT (reply to "QUOTE"): text`, local minute-precision time, `(reply text unreadable)` when the target cannot be read, mentions-only for bot posts, self-mention skipped, one member failure never blocks the rest, `replies.json` stamped per post with the 30-minute fresh-context rule read from it.

7. The per-tool secrets discipline. Each route reads only its own `~/.pi/user/` file per run, the token files keep their shapes including the legacy `servers` entry, and nothing secret reaches a log. The `dm_channel` file is world-readable today while everything around it is 0600; either restrict it or keep it readable on purpose.

8. The availability order. Bot-only first (`bot-cli`, `atproto`), bot core next (threads, bots, both daemons), shared tools after (life, search, fetch), human-only last (discord CLI, t3mcp CLI, zk, avatar routes). The `bin/` shims stay as two-line execs into `custom-tooling` until every caller of each one is ported and proved, with one environment variable to flip back. The test suites (about 2,000 asserts and checks across `tooling/tests/test-*.py`, backends faked) run against the new implementation through the wrappers before any tool flips.
