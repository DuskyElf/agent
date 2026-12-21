# Agent Context

The live Pi agent configuration: jailed Pi sessions, the search and
fetch tools, the packaged runtime that installs them, and the skills
they load. One context, because the subsystems share one vocabulary
and bind into one another.

## Jail

**Guest**:
The filesystem and process view a jailed session runs inside. Everything
the guest PATH and tools see comes through binds; nothing host-side is
visible by default.
_Avoid_: container, sandbox

**Guest PATH**:
The `PATH` inside a **guest**. It is the resolved bin dirs of the
**Nix profiles**, user profile first, plus `/ardia-bin` only when the
`ardia-browser` grant actually bound it. It is never the host `PATH`.
_Avoid_: host PATH, wrapper PATH

**Nix profile**:
A Nix profile, user `~/.nix-profile` first, then system
`/run/current-system/sw`, resolved through its symlink to the store bin
dir. The Nix profiles are the only source host.ts uses for the bwrap
and node binaries and for the guest PATH.
_Avoid_: profile, on its own

**Jail profile**:
One named session profile in jail-tools config (`superbot`, `bot`,
`worker`) that classifies a session by identity and carries its grant
list. A jail profile is not a Nix profile and not an Ardia profile.
_Avoid_: profile, on its own

**Grant**:
A labeled, named permission in a **jail profile** selection. Labels are
display and session state only. A grant in the selection does not mean
its binds were emitted, because emission still needs its **fact**.
_Avoid_: permission, bind

**Bind**:
One host path mounted into the **guest**, read-only or read-write. A
grant being selected and a bind landing in the jail argv are two
different events.
_Avoid_: mount, grant

**Fact**:
The host-resolved evidence behind a **grant**: that its source exists,
is valid, and is permitted to bind. A missing fact emits no bind and
fails closed, quietly, exactly as if the grant had never been offered.
_Avoid_: flag, setting, check

**Selection**:
The saved per-session set of grant labels, restored on every start and
edited through `/jail-edit`. A selection saved before a grant existed
does not gain that grant on its own, which is how a stale selection can
silently lack a reach the current profile **defaults** carry. One named
exception: `withRestoredBotArdiaGrant` (`config.ts:382-397`, called from
`index.ts`, dd7ddb1) restores `ardia-browser` into a stale **bot**
selection when the current bot defaults carry it and no saved selection
ever contained it, so a grant the user never saw stays gainable while a
grant seen and turned off stays off. Worker restore is unchanged.
_Avoid_: defaults, profile

**Passthrough**:
The no-jail profile, currently the `superbot` profile. The session runs
host-side with no bubblewrap jail at all, and the passthrough shows in
`/jail` so the absence is visible rather than default.
_Avoid_: unjailed, off

**Ardia profile**:
An Ardia browser profile, in one of two kinds that must never be
confused. The **owner profile** is the user's real profile and never
binds into a worker jail. The **shared profile** is the clean-profile
instance jailed workers are given, CLI, data dir, and control socket
and all.
_Avoid_: profile, on its own; clean profile, for the owner kind

## Packaging

**Agent whole**:
The one nix `agent` output: a `pi` wrapper carrying every runtime tool
the Pi-process extensions spawn, installed with one `home.packages`
entry or the home-manager module switched on. The whole is the package
and its installs together, never the bare `pi` binary.
_Avoid_: pi package, wrapper, on their own

## Skills

**Pin**:
The exact upstream commit a vendored skill or module was copied from.
The 59 pstack and 12 Matt Pocock skills carry their pins in
`skills/README.md`; each of the six vendored Orca/Ardia modules carries
its pin in its own folder README. A pin names provenance, not a version
line, and moving it is never autonomous.
_Avoid_: version, latest

**Bot-side, worker-side**:
The actor a vendored Orca module serves, read from the
`disable-model-invocation` flag in its frontmatter, nowhere else.
Bot-side modules carry the flag on. The worker-side module carries no
flag, on purpose, so a dispatched worker can load it.
_Avoid_: disabled, enabled

## Check

**Orca-managed file**:
One of the three extensions Orca ships and may overwrite at any time:
`orca-agent-status.ts`, `orca-prefill.ts`, and
`orca-titlebar-spinner.ts`. No check stage reads them, and local edits
to them never survive the next overwrite.
_Avoid_: Orca extension, generated file
