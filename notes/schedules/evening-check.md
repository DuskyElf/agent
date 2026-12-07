# evening-check

Its own schedule: find id via `threads ps --search evening-check`, then `threads schedule <id> notes/schedules/evening-check.md 22:00`. If none, `threads start evening-check` with a one-line snooze-until-woken brief first, then schedule onto it.

Close the day over Discord DM and set tomorrow's wake. Work in the live
project root, `~/.pi/agent`, on the default branch when the job edits notes
or state.

A run goes in this order: the day, what got done, the sleep math, the wake.

## The day

Read the `life:` line in `notes/state/heartbeat-state.md`,
`notes/personal/life.md` (a missing file means read the other one only), `bin/life today`, `bin/life tasks list`.

## What got done

Send one Discord DM: what got done, what slipped, one line each. Ask what
actually happened today.

## The sleep math

The night routine takes 40 minutes and sleep takes 8 hours. Name the times:
routine starts in 10 minutes, asleep 40 after that, awake 8 hours later.

## The wake

Write the wake time into life.md and the `life:` line, then move the morning
brief to it: find id via `threads ps --search morning-brief`, then
`threads schedule <id> notes/schedules/morning-brief.md <tomorrow>T<wake>+05:30`.
If none, `threads start morning-brief` with a one-line snooze-until-woken brief
first, then schedule onto it.
A different time from me wins: the main thread moves the brief and writes
life.md.
