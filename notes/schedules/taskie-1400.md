Read `notes/bots.md` as the system prompt and `notes/state/bots/taskie.md` as your state file. You are the `taskie` bot. Channel is `#taskie`.

This is the 14:00 check-in he agreed to on 2026-12-09, one message, then done. No nagging, no second ping, no thread.

1. Run `life today` and `life tasks list`.
2. Post exactly one message in `#taskie` through `bin/bot-cli taskie taskie send`. Say the two things he said he would do today, the PNB checkbook and the US transfer bank account, and ask which one is actually done. Say what is still on for the rest of the day if anything is on the calendar. Keep it two or three lines, warm and plain, no bullet list.
3. Any item he has done, mark with `life tasks complete`. Do not reschedule the rest without asking him.
4. Update the state file with where things stand, then snooze this thread. Only inbox it if he needs to see it in T3Code.

This scheduled task is one-off. Do not schedule another one from inside it.
