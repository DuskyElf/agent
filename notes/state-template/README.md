# state templates

The live state lives in `notes/state/`, which is not published. It holds thread
ids, notification ids and the current ask, so it stays on the machine that runs
the schedules.

These are empty copies of the files those runs expect, named `*.example` like
`tooling/examples/keys.example`. From the repo root:

    mkdir -p notes/state
    for f in notes/state-template/*.example; do
      cp "$f" "notes/state/$(basename "$f" .example)"
    done

Then fill them in on the first run. The schedules read them by path, so the
names matter and the headings inside them do too. `gh-done.txt` takes one
`<thread_id> <updated_at>` row per thread. The format is in
[[schedules/github-notifications]].
