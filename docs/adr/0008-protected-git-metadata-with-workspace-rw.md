# Protected git metadata rides on workspace-rw, not git-rw

Whenever `workspace-rw` is selected, protected git metadata binds emit
inside `workspaceRw` (`permissions.ts:396-413`), whether or not
`git-rw` is selected (2fcec00). Later grants compose after
`workspace-rw` in `config.ts:237-247`, so they do not re-cover the
protected binds. The protective ordering holds because `GIT_GRANT`
composes before `WORKSPACE_GRANT` (so the git read-write binds land
first) and `workspaceRw` emits the protected binds after its own
read-write binds, mounting them on top. The
coverage includes the workspace `.git` gitfile for non-directory
entries, `config`, `config.worktree`, `commondir`, `gitdir`, and hooks
in both the gitdir and common-dir guest bases. A missing common config
refuses startup with a policy error; a missing hooks dir gets a guest
tmpfs so writes never reach the host.

## Consequences

- Turning `git-rw` off does not expose `.git/config` or hooks to the
  bare workspace write bind, but it also does not remove the protected
  binds. `workspace-rw` alone carries them.
- A repo whose common config is missing fails jail startup instead of
  starting unprotected. That startup failure is the accepted cost of
  never mounting a writable workspace over unguarded git metadata.
- Re-attaching protection to `git-rw` would reopen the hole:
  `workspace-rw` without `git-rw` would hand the guest a writable
  `.git` through the workspace bind itself.
