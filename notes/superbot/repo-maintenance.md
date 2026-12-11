# Repo maintenance

Runs just after bot maintenance, in the same midnight wake. Read `notes/superbot/bot-maintenance.md` first and finish it, then run this. Instructions stay separate on purpose. Run every part, on every invocation.

## Step 0: measure

```
git status --short
git worktree list
git branch --merged main
ls ~/ct-wt
du -sh .tmp 2>/dev/null
```

Note what is dirty, what worktrees exist past `~/ct-wt`, and which branches are merged. The main worktree at `~/.pi/agent` is never a cleanup target.

## Step 1: stale worktrees and branches

Remove a worktree only when all of these hold: its branch is merged into main, the worktree is clean, and no worker is running in it. Check with `git -C <path> status --short` and `threads ps` before removing.

```
git worktree remove <path>
git branch -d <branch>
git worktree prune
```

An unmerged branch, a dirty worktree, or a worktree with a live worker is reported, never deleted. A branch you cannot tell the owner of is reported, never deleted.

## Step 2: dead references in live docs

Live docs rot as files move. Grep the live surface for names that no longer exist, deleted note filenames, removed commands, old paths, and people who no longer own a job.

```
grep -rn "<stale name>" SYSTEM.md README.md notes/bots.md notes/threads.md notes/asus.md notes/homelab.md
```

Fix a dead reference by editing the pointer in a live doc. Leave dated history alone, audit notes, past logs in state files, and anything that records what was true at the time. If a fix needs a decision instead of a correction, report it in the close line instead of guessing.

Also sync the Repo tree section in superbot's state file during this step. The tree must match the files on disk after any deletion, move or addition this run made or found, and the state file stays under 6 KB while doing it.

## Step 3: generated artifacts

Remove only what you can prove is generated and stale: nix `result` out-links in the repo root, empty directories, and `.tmp` fetch runs older than seven days. Never touch `sessions/`, `notes/.zk/`, live state under `.tmp/custom-tooling` or `.tmp/discord`, or anything a running worker owns. Check `threads ps` first.

## Step 4: tracked hygiene

Confirm no credential file is tracked. Registered names only, never contents.

```
git ls-files | grep -iE "auth\.json|\.env|secret|credential|\.pem$|\.key$|id_rsa|id_ed25519" || echo clean
```

If a match appears, report it in the close line at once and change nothing. Removing a tracked credential file is DuskyElf's call.

## Close

Do not commit or push in this run. Leave doc fixes in the worktree for DuskyElf, and report them with `git diff --stat` in the close line.

Post one line in `#superbot` if anything was removed or fixed, with counts. If nothing changed, record that in your state file Watch and stay silent in the channel, apart from the bot maintenance close line.
