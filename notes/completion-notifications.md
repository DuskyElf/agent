# Completion notifications

Read this when the timing of a registration matters, when one has not fired, or when you are debugging the watcher itself. The everyday three lines are in `notes/threads.md`.

The local `threads-notify-service` owns the registry in `~/.pi/agent/.tmp/threads/notify.json` (0600) and polls T3 through `threads.py`'s own MCP path. A command string never goes in the service log or in `--list`.

A `notify-me` registration for an already-finished thread fires once on the next tick. Start and send registrations wait for the run they dispatched, so the brief idle state before T3 shows a run does not fire early. A terminal status counts even if the daemon missed the running state. A start or send registration on a thread that settles idle without ever showing work gets one check after a 2-minute grace: the registration recorded the run id at dispatch, so a new run since then still fires, even with no message text, while an unchanged run id means the thread never ran and is dropped. Both graces run on a monotonic clock, so a wall-clock step never expires them.

The service holds a claim lock across spawn and marks when the child started. After a restart, a started command is not run twice, a live child is left alone, and a claim that never spawned is rearmed. Failures are one log line with the exit status, and the registration is removed either way.

A registration is not free: while one is armed the daemon lists the threads of both machines on every tick, and a target that never appears costs that list until the 2-minute miss grace drops it. A tick whose machine list failed does not count toward that grace. `threads notify-me --list` is the first thing to read when the box feels heavy and no thread is working.
