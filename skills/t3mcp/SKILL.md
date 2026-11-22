---
name: t3mcp
description: t3mcp calls one MCP tool on a paired T3 Code server, local or remote. Use when the user names t3mcp, wants an agent to work in T3, or wants to read, start, message, stop, or settle a T3 thread.
---

# t3mcp

`t3mcp` calls one tool on a T3 Code server and prints its text. The script is
`~/.pi/agent/scripts/t3mcp.py`, and there is no `t3mcp` on `PATH`, so every
command block below spells out that path. Its shebang runs the venv beside it;
if that fails with 127, rebuild the venv:

    cd ~/.pi/agent/scripts && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt

The server owns the work: threads, projects, delegations, schedules, and the commands they run. This shell is not a T3 thread, so thread tools need an id from `t3_thread_list`, `t3_thread_launch`, or the user.

## Commands

`t3mcp` has six subcommands. `threads`, `list`, `read`, and `send` are not subcommands; thread operations are tools passed to `call`.

```
~/.pi/agent/scripts/t3mcp.py servers
~/.pi/agent/scripts/t3mcp.py default NAME
~/.pi/agent/scripts/t3mcp.py pair NAME --url URL [--code CODE] [--access LEVEL]
~/.pi/agent/scripts/t3mcp.py unpair NAME
~/.pi/agent/scripts/t3mcp.py tools [--server NAME]
~/.pi/agent/scripts/t3mcp.py call TOOL ['<json>' | -] [--server NAME]
```

`servers` marks the default with `*`. A call without `--server` uses `$T3MCP_SERVER`, then the default, then the only pairing. Pass `--server NAME` only to target another machine; `t3mcp default NAME` changes the default.

`call` takes one JSON object, or `-` for stdin. Use stdin when a message contains an apostrophe or newline:

```
~/.pi/agent/scripts/t3mcp.py call t3_thread_send - <<'JSON'
{"threadId":"mcp:...","message":"don't stop"}
JSON
```

## Output

`call` prints the tool's text, not a JSON envelope. Thread tools return one JSON object, `t3mcp tools` returns an array, and some tools return prose. `python3` is available; `jq` was not installed on homelab.

```
~/.pi/agent/scripts/t3mcp.py call t3_thread_list '{"allProjects":true,"limit":5}' | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["total"]); [print(t["threadId"], t["status"], t["title"]) for t in d["threads"]]'
```

Do not run bare `t3mcp tools` to learn one schema. It prints 62 tools and about 65 KB on homelab, and T3 truncates a single tool result at 20,000 characters, cutting the start. Filter by name when the table below is not enough:

```
~/.pi/agent/scripts/t3mcp.py tools | python3 -c 'import json,sys; print(json.dumps(next(t for t in json.load(sys.stdin) if t["name"]=="t3_thread_wait"), indent=2))'
```

Exit 0 means the call returned. Exit 1 means the CLI or the tool failed; the body still prints to stdout, often `{"_tag":"OrchestratorMcpFailure","code":"...","message":"..."}`. Exit 2 is a `t3mcp` usage mistake. The `t3` CLI is separate: an unknown flag prints help to stdout, the error to stderr, and exits 1.

## Tool shapes

| Tool | Required | Useful fields |
| --- | --- | --- |
| `t3_thread_list` | none, but outside a thread pass `allProjects:true` or `projectId` | `limit`, `cursor`, `titleContains`, `statuses`, `includeSubagents` |
| `t3_thread_launch` | `title` | `scratch`, `projectId`, `message`, `modelSelection`, `runtimeMode`, `clientRequestId` |
| `t3_thread_wait` | `threadId` | `runId`, `timeoutMs`, `untilDelegatedWorkSettled` |
| `t3_thread_read` | `threadId` | `view`, `limit`, `maxCharsPerItem`, `afterPosition`, `beforePosition`, `itemId`, `textOffset` |
| `t3_thread_send` | `threadId`, `message` | `mode`, `freshContext`, `clientRequestId` |
| `t3_thread_configure` | none | `threadId` (omit for this thread), `modelSelection` (needs `model`) |
| `t3_thread_organize` | `action` | `threadId` (omit for this thread), `snoozedUntil`; actions: `pin`, `unpin`, `snooze`, `unsnooze`, `settle`, `unsettle`, `archive`, `unarchive`, `mark_unread` |
| `t3_thread_interrupt` | `threadId` | `runId`, `reason`, `stop` |

Launch outside a thread needs `scratch:true` or `projectId`. Do not combine `scratch` with `projectId` or `workspaceStrategy`. Inside a thread, omit `projectId`, `modelSelection`, and `runtimeMode` to inherit them. Outside, pass your provider with `model:"default"`, for example `{"provider":"pi","model":"default"}`. Do not guess a concrete model unless the user names one. `runtimeMode` cannot exceed the pairing's access.

`t3_thread_wait` returns at once when the thread is idle. On `timedOut:true` with no `next`, call it again; with `next`, do what it says and end your turn. A long `timeoutMs` can still return early, so treat a timeout as progress.

`t3_thread_read` defaults to `view:"messages"`, newest first. Use `view:"activity"` for commands and tool calls. `limit` caps at 100 and `maxCharsPerItem` at 20000. If an item is truncated, read it again with `itemId` and `textOffset:nextTextOffset`. Reading a child's final result marks it delivered; name its `link` in your reply.

`t3_thread_send` defaults to `mode:"auto"`: it starts an idle thread, steers a running turn, or queues. Sending to a finished child starts a fresh task. Reuse `clientRequestId` to retry a lost launch or send; a new value duplicates the work.

To clear finished work, settle it: `t3mcp call t3_thread_organize '{"threadId":"mcp:...","action":"settle"}'`. `t3_thread_list` takes `settled:false` to find threads still open. Settling a running thread applies at turn end.

## Default loop

```
~/.pi/agent/scripts/t3mcp.py servers
~/.pi/agent/scripts/t3mcp.py call t3_thread_list '{"allProjects":true,"limit":5}'

# New work. Keep the returned threadId and link.
~/.pi/agent/scripts/t3mcp.py call t3_thread_launch '{"scratch":true,"title":"...","message":"...","modelSelection":{"provider":"pi","model":"default"},"runtimeMode":"full-access","clientRequestId":"unique-id"}'

# Wait, then read.
~/.pi/agent/scripts/t3mcp.py call t3_thread_wait '{"threadId":"mcp:...","timeoutMs":120000}'
~/.pi/agent/scripts/t3mcp.py call t3_thread_read '{"threadId":"mcp:...","view":"messages","limit":10}'

# More work in the same thread.
~/.pi/agent/scripts/t3mcp.py call t3_thread_send '{"threadId":"mcp:...","message":"...","clientRequestId":"unique-id-2"}'
~/.pi/agent/scripts/t3mcp.py call t3_thread_wait '{"threadId":"mcp:...","timeoutMs":120000}'
~/.pi/agent/scripts/t3mcp.py call t3_thread_read '{"threadId":"mcp:...","view":"messages","limit":10}'
```

That is the 8-call path. Do not add discovery calls when the shapes above cover the job.

## Access and pairing

Levels: `read-only`, `approval-required` (default), `auto-accept-edits`, `auto`, `full-access`. A pairing caps the runtime mode of every thread it starts or messages.

Mint a code on the server that will be paired:

```
t3 auth pairing create --json --label t3mcp --ttl 15m
```

`pairing create` has no `--access`; it exits 1 with `Unrecognized flag: --access`. Choose the level here instead:

```
~/.pi/agent/scripts/t3mcp.py pair NAME --url URL --code CODE --access full-access
```

Only `full-access` renews. A full-access pairing registers as a peer link: the server renews it to 30 days on use, at most once a day, and about 30 idle days end it. Lower levels get a fixed 30-day session. A peer link needs Linked environments on in the server's Settings, under Labs. Without it the pairing is refused and an existing link's calls fail with 403.

When the server is another machine, ask the user to run the mint there and pass the code. Use `--code -` to read it from stdin. `t3mcp servers` shows `renews while used` for a peer link and `ends DATE` for a fixed session. A refused call means the session expired or was revoked; pair again with a fresh code.

`t3mcp unpair NAME` only forgets the token here. On the server, `t3 auth session list --json` lists the client as `subject: mcp-client`, label `t3mcp:NAME`, so `t3 auth session revoke ID` works. If a build hides those from the list, revoke it in Settings > Sharing & access.

## Failures

- `target_required`: a thread tool needs a `threadId`, or `t3_thread_list` needs `allProjects:true` or `projectId`.
- `401` or "expired or was revoked": mint and pair again.
- `403`: for a peer link, check Linked environments; otherwise the session lacks a scope.
- Exit 2: the command shape is wrong; `~/.pi/agent/scripts/t3mcp.py call --help` shows it. Exit 1 with a tool body is the tool's own error; read the body.
