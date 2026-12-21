# Nix profiles are the only guest PATH and jail binary source

`host.ts` resolves bubblewrap and node by absolute path from the resolved
Nix profile bin dirs, user profile `~/.nix-profile` first, then system
profile `/run/current-system/sw`, and the guest PATH is those same dirs
joined. Never from `PATH`, and never from an env override. The guest PATH
used to come from probing 27 hard-coded command names on the host `PATH`,
which tied the jail to whatever the host happened to carry (2b6c67b).
The never-`PATH` fix landed in b15b25e, which also introduced the
`JAIL_TOOLS_BWRAP`, `JAIL_TOOLS_NODE`, and `JAIL_TOOLS_GUEST_PATH` env
overrides: host.ts resolved env override, then profile dirs, and never
`PATH`, because a stray profile tool could hijack the names `PATH`
resolution trusted, while the wrapper exported the three vars as
conditional defaults so a caller-set value won. dce90b2 then dropped
those three vars from host.ts and the wrapper, leaving profile dirs as
the only source, and 9660308 dropped the last two resolution overrides,
`JAIL_TOOLS_USER_PROFILE` and `JAIL_TOOLS_SYSTEM_PROFILE`. At HEAD only
the default profile paths resolve binaries and guest PATH, with no
`JAIL_TOOLS_*` resolution vars at all; tests pass fixture profiles
directly instead.

## Considered Options

- Env override, then `PATH`, then profiles: dropped. The override
  contradicts the fail-closed story in the docs, and `PATH` lookup lets
  any tool on the host impersonate bwrap or node.
- The wrapper exporting resolved paths: dropped with the override. The
  agent wrapper sets no jail-tools variables.

## Consequences

A consumer with no Nix profiles loses the jail binaries and the guest
PATH source. That cost is accepted. This laptop always has profiles, and
the home profile must carry bubblewrap and node for the jail to start.
This also stops working if the whole-store bind is ever replaced by a
fixed closure set, unless that set includes both profiles.
