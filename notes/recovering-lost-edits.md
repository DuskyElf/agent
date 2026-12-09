# Recovering lost edits

Read this when work is missing: a worktree a reboot wiped, a checkout a settle removed, a thread stopped mid-edit. Every edit a thread made is still on disk, committed or not, and it is recoverable without redoing the job.

T3 keeps every turn item in its own state at `~/.t3/userdata/statev2.sqlite`, table `orchestration_v2_projection_turn_items`, rows where `type = 'file_change'`. Each row's `payload_json` carries `fileName` and `diffStr`, a unified diff against the file as it was, and `ordinal` puts the edits in the order they happened. nixbtw got 5310 lines over 34 edits back this way on 2026-12-09, after a reboot wiped the asus tmpfs.

Read it read-only, never write to that file:

    python3 -c 'import sqlite3,json,os
    c=sqlite3.connect("file:%s?mode=ro"%os.path.expanduser("~/.t3/userdata/statev2.sqlite"),uri=True)
    for t,o,p in c.execute("select thread_id,ordinal,payload_json from orchestration_v2_projection_turn_items where type=\"file_change\" order by thread_id,ordinal"):
        i=json.loads(p); print(t,o,i.get("fileName"),len(i.get("diffStr") or ""))'

Then feed the `diffStr` values for one thread to `git apply` in `ordinal` order, oldest first, onto the commit the thread started from, and check with `git apply --check` before applying. Do not hand-replay them by `oldStr`/`newStr`; `diffStr` is the whole patch.

There is no `threads files ID` command yet. When that arrives it will be this query, and until then it is this page.
