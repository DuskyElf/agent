# git commits

Read it before you commit. It is the commit half of the commit-planner skill I
use in opencode, written down here so a clone carries it too.

A commit is a message to whoever reads the log in six months, usually me. It
says what changed and why it mattered, not which functions moved.

## What goes in one

One concern per commit. Three commits that each explain themselves beat one that
lists three things under a title that names none of them.

Never the state: `notes/state/`, `notes/personal/`, sessions, logs, built
binaries, lock noise. `.gitignore` holds the list; read `git status` before
`git add -A`.

Stage by hand when the change spans concerns. `git add -A` is how unrelated files
end up travelling together.

## The title

Lowercase after the prefix, imperative, no full stop. `docs:`, `fix:`, `feat:`,
`refactor:`, `chore:`, with a scope when the repo uses one.

The title says why it matters, not what the diff touches:

    bad    perf(server): negotiate permessage-deflate on the websocket
    good   perf(server): cut websocket frame size by 70%+ with gzipping

Read the repo's recent log first and follow its habit. Conventional prefixes are
the default, not a rule that overrides the repo.

## The body

Open with the problem, in the words of whoever hit it. Then the solution, in a
line or two. A body that opens with an inventory of renamed functions and
deleted helpers has the order backwards:

    bad    Remove implicit workspace carry-over from every "new thread" entry
           point (cmd+n, sidebar v1/v2, command palette). Deleted
           buildContextualThreadOptions, startNewThreadInProjectFromContext.
    good   My "new worktree" defaults were ignored when starting threads on an
           existing worktree. Unintuitive. Now preferences always apply.

Blank line after the title, wrap the body, keep it shorter than the diff it
explains. `git show --stat` already has the file list.

## Before you push

Review the diff against the base branch, `origin/main` or `upstream/master`, and
check it does what the title claims. A commit that fixes three things the title
does not mention is two commits.

Sign with `git commit -S` when a key is configured. Without one, say the commit
is unsigned instead of leaving it silent.

Push only when asked. A commit on main is local work. The remote is a decision I
make, and so is a force push.

## History is part of the commit

The author name and email go into every commit and stay there. Mine is
`DuskyElf <duskyelf.dev+git@gmail.com>`. Before publishing a repo, check
`git log --format='%an <%ae>' | sort -u`. A wrong noreply address credits someone
else: the number before the `+` is the account id, not a label.

Rewriting history keeps the dates as long as `GIT_AUTHOR_DATE` and
`GIT_COMMITTER_DATE` are left alone. Prove it by diffing the date list before and
after, not by trusting the filter.

Force push with `--force-with-lease`, and say it was forced.

## What I do not want

A title that names the mechanism and hides the point.

A body that leads with the file list.

A commit named after the agent, the tool or the session that made it.

State, transcripts or build output in the repo, ever.
