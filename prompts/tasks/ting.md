# ting

The brief for the standing ting entry in `notes/tasks.md`. One step per
heartbeat run.

ting lives on asus at `/home/duskyelf/Projects/ting`. Only that machine has the
repo, so the work happens there and the orchestration happens here. A child
launched on the ting project gets its own worktree from T3, which is the path I
`cd` into to try the change.

## The state

The entry carries one phase line and nothing else about ting:

    phase: proposed | building | tasting
    idea: what is being built
    child: the asus thread id, or none
    worktree: the path, once it exists
    branch: the branch name

Keep that block current in the same run you change it, and leave the rest of the
entry alone.

## The step

Read the phase, then do the one thing it names. Nothing more.

- `proposed`, and the entry says the question reached the inbox: leave it. Do
  not ask twice, do not propose again.
- `idle`: start one research child, `agents start --server asus --project ting
  --heavy`, titled `ting next`. Its brief: no edits, read `docs/ux.md` (the
  phase table is the backlog), `AGENTS.md`, the code, and the last ten commits,
  then answer with two or three next steps, each with the files it touches and
  an hours estimate. Tell it not to inbox itself and not to start other agents.
  Record its id, phase `proposing`.
- `proposing`, child finished: lift its candidates into the entry, phase
  `proposed`, and put this thread in the inbox with one line naming the pick.
- I picked, in my words or from the candidates: phase `building`, start one
  coding child with `agents code --server asus --project ting --heavy`, titled
  `ting <slug>`. Its brief is `prompts/tasks/ting-build.md` with the idea and
  the acceptance line filled in. Record its id.
- `building`, child finished: read its report. It must carry the branch, the
  diff and the verification evidence, and the child must have printed `pwd`.
  Get the path from T3 rather than trusting prose:

      t3mcp call t3_worktree_list '{"threadId":"<child id>"}' --server asus

  Phase `tasting`, write the path and the branch into the entry, and inbox me
  with the path, the branch, the command to try, and one sentence on what
  changed. That inbox line ends with the one thing I have to do: try it and say
  what feels wrong.
- `tasting` and I gave feedback: `agents send asus/<child> <feedback>`, phase
  `building`. If that child is gone, start a new one on the same worktree and
  branch with the same brief plus my feedback.
- `tasting` and I said it is good: open the PR only if I asked for one, then
  clear the idea and the path, phase `idle`, and let the next run propose.

## Never

- One coding child on ting at a time. Never start a second for the same idea.
- Never drop the standing entry, at any phase.
- Nothing reaches GitHub, and nothing merges, without my say.
