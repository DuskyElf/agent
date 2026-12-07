# morning-brief

Its own schedule: none fixed. The evening check sets it nightly to the planned
wake: find id via `threads ps --search morning-brief`, then `threads schedule <id> notes/schedules/morning-brief.md 2026-12-07T06:50:00+05:30`. If none, `threads start morning-brief` with a one-line snooze-until-woken brief first, then schedule onto it.
Re-running the same title updates the task.

Brief me for the day over Discord DM. Work in the live project root,
`~/.pi/agent`, on the default branch when the job edits notes or state.

A run goes in this order: the state, the day, the briefing, the reminders.

## The state

Read the `life:` line in `notes/state/heartbeat-state.md` and
`notes/personal/life.md`. A missing file means read the other one only. No `life:` line yet means a first run: use the
targets in life.md and say so in one line.

## The day

`bin/life today` and `bin/life tasks list`. A blocked read is an error, never
an empty day. A failed read means one Discord line saying so, then stop.

## The briefing

Send one Discord DM: what is fixed, what is flexible, what order to take them
in. Name times. Streaks and slips from life.md get one line each, no lecture.
End with one question only when something needs my call. Silence means the
order stands. Writes wait for my explicit yes.

## The reminders

Write the day's nudges into the `life:` line as
`reminders: HH:MM text; HH:MM text`, then arm the first: find id via `threads ps --search reminder`, then
`threads schedule <id> notes/schedules/reminder.md HH:MM`. If none,
`threads start reminder` with a one-line snooze-until-woken brief first,
then schedule onto it. One nudge per block that
has a start time. No blocks means no reminders.
