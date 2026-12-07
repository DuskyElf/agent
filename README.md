# Pi agent

it's an always on agent that runs on my homelab and proactively manages all my
running threads, unblocks them, put em on my inbox when they need my attention,
and even monitors the entire homelab and my calendar.

I just rant to it via discord, and it finds a way to break that down into tasks
and queues them on one of my machines to be done.

It's been really helpful to get things done. I usually had lots and lots of ideas
but just didn't know in which order should I start. It keeps 3 - 5 agents running
on my each machine at any given time.

## Setup

```sh
tooling/build/build      # the tools onto PATH
mkdir -p notes/state
for f in notes/state-template/*.example; do
  cp "$f" "notes/state/$(basename "$f" .example)"
done
threads start heartbeat --task "Snooze until woken. You are the heartbeat."
threads ps --search heartbeat  # id
threads schedule <id> notes/schedules/heartbeat.md 30m
```

Secrets are read at run time from `~/.pi/user/<tool>/keys.env`, never from the
repo.

## Not a template

The machine names, models, intervals and state templates describe this one
setup. Renaming a box means `SYSTEM.md`, the schedules and `tooling/models.env`.
`notes/state/` and `notes/personal/` are gitignored and are the only place
personal data belongs.
