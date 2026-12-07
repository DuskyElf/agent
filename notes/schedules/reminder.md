# reminder

Its own schedule: none. The morning brief arms it per nudge and each run arms
the next. Re-running the same title updates the task.

Deliver one nudge over Discord DM. Work in the live project root,
`~/.pi/agent`, on the default branch when the job edits notes or state.

A run goes in this order: the nudge, the next.

## The nudge

Read the `life:` line in `notes/state/heartbeat-state.md` and send the first
due reminder over Discord DM, one line. Nothing due means stop with no
reschedule.

## The next

Drop the sent reminder from the line. Reminders left means arm the next one:
find own id via `threads ps --search reminder`, then
`threads schedule <id> notes/schedules/reminder.md HH:MM`. None left means stop.
