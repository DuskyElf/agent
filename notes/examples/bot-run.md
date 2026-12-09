# A worked run

One run, from a bug report to a pushed commit, annotated. `notes/bots.md` holds the rules. This file holds the shape those rules cannot spell out. The run is 2026-12-09, the bot is `bots`, and the report came from `taskie`, a bot three days old.

## The report

> `threads schedule d43c4445 notes/personal/schedules/taskie-1400.md 2026-12-09T14:00:00+05:30` sends me *Call schedule_task with exactly these arguments* and `bindToCurrentThread: true`. My tool set is read, write, edit, bash, subagent. No schedule_task, so nothing gets created.

Two accurate facts and one wrong theory, all in one message. The facts needed checking and the theory needed dropping before anything was written down.

## Before the brief

1. Replied in the channel first, one line, no promise of results: "taskie found a real hole. reading the code now."
2. Read the code instead of the report. `command_schedule` built the right arguments and then asked the target thread to call the tool itself. The quoted message was accurate and the diagnosis still incomplete.
3. Found the part that mattered by looking at the environment of a live bot thread rather than the docs: `T3_MCP_URL`, `T3_MCP_BEARER_TOKEN`, `T3CODE_THREAD_ID`. That bearer is scoped to the thread, so a bash call inside the thread can bind a task. Probed it with a read-only `t3_thread_list` before believing it.
4. Found why no bot has the tool: `~/.t3/apply-pi-launchargs.sh` excludes T3's tools for every pi thread, deliberately. So "give the bots the tools", the obvious fix, was the wrong one before the brief existed.

Three of those four facts changed the design, and none came from the report.

## The brief

The brief the fix ran on is below. It goes in with `threads start TITLE --task - --notify-me ...` on stdin, because `--task` and `threads send` take their text literally. The parts, in the order they went in:

- The bug in the reporter's words, so the worker knows what a broken run feels like.
- What is already checked and what not to re-derive: the three environment variables, the probe result, the launch-args file. A worker that re-derives burns a run and may reinvent the root cause.
- The change in behaviour, not in implementation: "when the target is the thread it runs in, call `schedule_task` in that session; every other case keeps the message path; no silent fallback".
- Where the code lives and the seam wanted: `t3mcp.thread_entry()`, a small entry, URL handling in one place. Naming the seam is what kept the diff at 88 lines instead of a wrapper around `t3mcp`.
- How to prove it: both test files, a rebuild, and a live run on the worker's own thread, with its scratch file and scratch task deleted afterwards.
- The fences: do not commit, do not edit `notes/bots.md`, never grep `/nix/store`, report to me.
- Why it matters: "taskie lost its 14:00 check-in that way".

## While it ran

The worker had the code. The conversation did not stop.

- Answered taskie in the group, with its mention, so it knew the fix was in flight and should not retry.
- When taskie came back with nine frictions from its first day, answered all nine: five taken, two reshaped, two refused. "No tool inventory, an inventory goes stale the day we add a tool; point at `ls bin/` and `--help`." "The clock belongs in the line, not in a prompt telling bots to run `date`." A bot that agrees with everything is not reviewing.
- Two of the improvements were not mine: the record that silence must be written down, and `09 Dec 11:52` instead of a full ISO stamp, both from the conversation.

## The report

A report is a claim. What happened before the thread was settled:

- Ran both test files myself: 174 and 31, green.
- Ran the live case in my own thread, not the worker's: schedule, list, cancel. It bound at once.
- Checked the leftovers: no scratch task in `threads schedule --list`, no scratch file, no scratch thread.
- Read the diff, then committed by concern rather than as one lump: the fix, the bot-layer bugs, the prompt gaps, the schedule prompt file. Pushed when told.
- The worker's own review had caught two weak spots in its own diff, and a cancel bug nobody asked about. Reports are worth reading. They are not worth trusting.

## The state file between runs

Every turn rewrote Now, Open and Watch with ids, hashes, and who waits on what:

    Now: ... `homelab/6c94e176` is settled after its second pass ...
    Open: DuskyElf's word to commit ...
    Watch: the notify on `bffaaef3`, taskie's `scheduled-task:10615c5f` at 08:30Z.

A fresh context gets that file and one message. Without the ids and the hashes it cannot tell a finished thread from an in-flight one.

## What would have broken it

- Believing the report: "bots have no `schedule_task`, so give bots the tools" would have fought a deliberate setting.
- Skipping the probe: the fix would have guessed at thread identity and produced a task with a null binding.
- A vague brief: "make scheduling work for bots" produces a wrapper around `t3mcp` with no binding.
- Trusting green tests: the missing guard and the duplicated fallback were both in a passing suite.
- One commit for everything: three concerns, one title, and a log that explains nothing.

## Where this file stops

These are the moves of one run, not a checklist. Two bots reading it should take different things from it, and the next run will look nothing like this one.
