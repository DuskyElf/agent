# Pi agent

Pi harness for my two machines: `homelab`, a headless box that runs the schedules
and the planning, and `asus`, a laptop where the builds happen. `SYSTEM.md`
replaces Pi's default prompt instead of appending to it, so it holds the whole
thing: the tools on `PATH`, the delegation rules, the GitHub gate, and the voice.
The notes hold what a run reads on demand, one file per job, and the state a run
carries between runs stays out of the repo.

`notes/README.md` is the map of the notes. `notes/schedules/` holds the jobs that
run on their own. `tooling/` has one python file per tool, and
`tooling/default.nix` packages them.

## Setup

```sh
tooling/build      # the tools onto PATH
mkdir -p notes/state
for f in notes/state-template/*.example; do
  cp "$f" "notes/state/$(basename "$f" .example)"
done
agents schedule notes/schedules/heartbeat.md 30m
```

Secrets are read at run time from `~/.pi/user/<tool>/keys.env`, never from the
repo. `tooling/*.example` shows the format where one ships.

## This is not a template

The machine names, the model names, the schedule intervals and the state
templates describe this one setup. Renaming the boxes means `SYSTEM.md`, the
schedules and `tooling/models.env`. `notes/state/` and `notes/personal/` are
gitignored, and they are the only place personal data belongs.
