# notes

We follow progressive discloser and exact pre-decided "stories" when certain
knowledge might be needed. That's why you'd see "use before" everywhere. Currently
there's only one index, but that might grow in the future when certain types
of workflows might be nested (would need to be quite a workflow).

## Jobs and references

- [[talking-in-user-inbox]]: use before going into threads' inbox
- [[discord-chat]]: use before iterating me over discord
- [[bots]]: use for bot threads
- [[how-to-write-prompts]]: use before writing or editing a schedule prompt or a
  prompt note.
- [[git-commits]]: use before committing
- [[my-voice-replying-on-github]]: use before writing or approving anything that
  lands on GitHub under my name
- [[pi-documentation]]: use when the question is about Pi, its docs, or customizing
  the harness.

## Misc
- [[schedules/heartbeat]]: auto-ran dynamically every 10m to 4h
- [[schedules/github-notifications]]: auto-ran every 8h, polls github notifications
- [[schedules/verify-daily-update]]: auto-ran at 04:00 post update, decides weather to update
- [[schedules/morning-brief]]: briefs the day over Discord DM at the wake the evening check sets
- [[schedules/evening-check]]: auto-ran at 22:00, closes the day and sets the wake
- [[schedules/reminder]]: one nudge per run, armed by the morning brief, each run arms the next
- `notes/personal/life.md`: sleep plan, habits on watch and daily log; the three life schedules read it

### State, data and personal (not published)

These live under `notes/state/`, change every run, and stay out of the repo.

- `notes/state/heartbeat-state.md`: every schedule's main state, not only the heartbeat's
- `notes/state/tasks.md`: queued tasks and rants, the heartbeat uses it to be proactive
- `notes/state/gh-done.txt`: use when a run must know whether it already saw
  a thread, see [[schedules/github-notifications]].
- `notes/state/discord-chat.md`: the live chat line
- `notes/personal/`: notes about me that are not part of the workflow

`notes/state-template/` holds empty copies of these, named `*.example`. Its
README has the copy step.
