---
name: t3mcp
description: t3mcp drives T3 Code on a paired server from this machine. Use when the user names t3mcp or a paired server, asks to read or drive T3 threads, projects, pull requests, issues, or scheduled tasks on another machine, or wants this agent to work in T3 over there.
---

# t3mcp

t3mcp calls one MCP tool on one paired T3 Code server and prints the result. Use it for T3 work on another machine.

## Run a tool

1. Pick the server. `t3mcp servers` lists the paired servers and marks the default with `*`. Pass `--server NAME` on every call so the default never sends work to the wrong machine. Done when the name and URL match the machine the user named.

2. Find the tool. `t3mcp tools --server NAME` prints every tool with its description and JSON input schema. Match the request to one tool. Done when you can name the tool and every argument its schema requires.

3. Get the thread when the tool works on one. A thread-scoped tool needs a `threadId`, and this shell is not a T3 thread, so a call without one answers `target_required`. List threads on that server with its thread-list tool, then pass the id of the thread the user means. Done when the tool needs no thread or you hold a thread id from that server.

4. Call the tool. `t3mcp call TOOL '<json>' --server NAME`. Done when exit status is 0 and the printed body answers the request. A nonzero status has its own section below.

## Access

`t3mcp servers` shows each pairing's access level. `read-only` can read projects and threads, and cannot start, message, or change anything. `approval-required`, the default, is T3's Supervised mode: the thread asks before commands and file changes, so unattended work waits for the user to approve in T3. `auto-accept-edits` approves edits and asks before other actions. `auto` lets supported providers approve routine actions. `full-access` allows commands and edits without prompts. A pairing caps the runtime mode of every thread it starts or messages, so a target thread set to a broader mode cannot raise that cap.

## Sessions

A pairing lasts 30 days. When a call says the session was refused, it expired or was revoked: mint a code on that server with `t3 auth pairing create --json --ttl 15m`, then run the `t3mcp pair` command the refusal printed. Add `--access LEVEL` when the pairing needs a level other than the default. Ask the user to mint the code when the server is another machine. Done when `t3mcp servers` shows a fresh expiry.

`t3mcp unpair NAME` forgets the token on this machine only. To revoke it on the server, run `t3 auth session list --json` there, then `t3 auth session revoke ID`. Done when the server no longer lists `t3mcp:NAME`.

## Exit status

0 means the call succeeded. 1 means the CLI or the tool failed, and a tool error body still goes to stdout, so read it before retrying. 2 means a usage mistake, and `t3mcp call --help` shows the shape.
