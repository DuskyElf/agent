# Custom tooling: the one service

DuskyElf's target, written down on 2026-12-09 so the work has something to check itself against. Every claim here was said by him in `#superbot` that night, and the decisions marked **decided** are mine until he overrules them.

## What is wrong now

Every `bin/` command starts a Python interpreter, imports a dozen modules, prints one line and dies. Three seconds a call, and a bot makes ten calls to answer one message. Two services poll on timers. The interface has grown by accretion: nine commands, six tool names, three different ways to say "this thread finished".

## What it becomes

One long-running TypeScript service, started once, that owns:

- **Discord**: the gateway, the webhook posting, channel and group provisioning, and the mention fan-out that wakes a bot.
- **Threads and notifications**: T3 thread listing, watching, completion notifications, and the scheduled task list.
- **The tool surface**: every command that exists today, answered in-process or routed to whatever it wraps.

**A bot reaches it through a Pi tool named `custom-tooling` and nothing else.** Not bash, not a binary on the path, not a heredoc: a tool call, the way `subagent` is a tool call. That is his rule and it removes a whole class of bug by construction, because there is no shell to eat a backtick, a `$` or a quote before the tool sees the text.

**Humans get one command of the same name** on the path, to try a tool by hand. That command is not a bot's route to anything, and nothing a bot does may depend on it.

## The three decisions that make it different from MCP

1. **The context carries an index, not a catalog.** A model sees the `custom-tooling` tool and a short list of tool names. Each call carries the command line the tool has always had, `search QUERY... --limit 10`, split like a shell would with no shell involved; `custom-tooling` with no arguments returns the index, and `custom-tooling <tool> --help` returns the flags. Same shape, same defaults, no schema dump. When the tool lands, the `$ command` blocks in `notes/bots.md` become the tool's argument shapes rather than shell lines.

2. **The system prompt is injected, not read.** `t3_thread_launch` has no systemPrompt parameter, and it does not need one: a Pi extension can set the prompt from `before_agent_start`. When a bot session starts, the extension asks the service "which bot is this thread" and injects `notes/bots.md` plus that bot's state file as the system prompt. A worker thread gets `notes/threads.md`. The first-turn file read, and the cold start after a 30 minute gap, both disappear.

3. **Nothing that is not ours is rewritten.** `zk` is a 0.15.7 binary, `avatar` is a nix package, `life` sits on Google's own `GWSCLI`, and search and fetch sit on Tavily, Exa, TinyFish and crawl4ai. Those are routes in the service. Only our own logic, the nine Python modules, gets rewritten in TypeScript.

## What must survive the change

- **The argv.** A caller that works today keeps working: same subcommands, same flags, same defaults, same exit codes, same refusal text. Bots quote those refusals back to DuskyElf.
- **The state.** `notify.json` (0600), the claim files, the socket, `routes.json`. A restart mid-notification must not fire twice and must not lose one.
- **The proof.** The Python suites are the specification: `tooling/tests/test-*.py`, 1 500+ checks between them, every backend faked. They run against the new implementation through the wrappers, so parity is measured and not asserted.
- **The availability.** Bots must be able to post at every moment of the migration. The `bin/` shims stay, as two-line execs into `custom-tooling`, until every caller of each one is ported and proved. A tool flips one at a time, and one environment variable flips it back.

## Order of work

1. The audit (`notes/custom-tooling-audit.md`): what exists, what it costs, what it hides, and a port / wrap / merge / drop verdict per tool.
2. The skeleton: one unit, one socket, one extension tool, the prompt injection, and the parity harness that runs the existing suites against the new code.
3. The migration, in the order the audit ranks, each tool proved before the next one starts.

## Not in scope, no matter how tempting

- Changing what a bot says or how a bot behaves. That is `notes/bots.md`, and it is his.
- Deleting a Python tool before its replacement answers the same suite.
- Anything MCP. This is a Pi extension and a local socket.
