# index

We follow progressive discloser and exact pre-decided "stories" when certain
knowledge might be needed. That's why you'd see "use before" everywhere. Currently
there's only one index, but that might grow in the future when certain types
of workflows might be nested (would need to be quite a workflow).

## Jobs and references

- [[talking-in-user-inbox]]: use before going into agents' inbox
- [[discord-chat]]: use before iterating me over discord.
- [[how-to-write-prompts]]: use before writing or editing a schedule prompt or a
  prompt note, for the voice, the run order, and the edit.
- [[pi-documentation]]: use when the question is about Pi, its docs, or customizing
  the harness.

## Misc
- [[schedules/heartbeat]]: auto-ran dynamically every 10m to 4h
- [[schedules/github-notifications]]: auto-ran every 8h, polls github notifications
- [[schedules/verify-daily-update]]: auto-ran at 04:00 post update, decides weather to update

### State and data (constantly changing)
- [[heartbeat-state]]: all schedule's main state, not only heartbeat's 
- [[tasks]]: queued tasks and rants, heartbeat uses this to be proactive
- `gh-done.txt`: thread ids already marked done.
