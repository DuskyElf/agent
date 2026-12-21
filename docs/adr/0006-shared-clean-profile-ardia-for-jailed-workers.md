# Jailed workers get a shared clean-profile Ardia, never the owner's

Jailed workers and bots reach Ardia only through the shared clean-profile
instance, never through the owner's browser or its real profile. The
`ardia-browser` grant in `permissions.ts` emits a synthesized guest
`--dir` at the shared data path (not a host bind of that dir). The real
CLI bin dir binds read-only at `/ardia-real-bin`, and a host-generated
launcher shim file binds read-only as `/ardia-bin/ardia` on the guest PATH. It also binds
the host `Browse` dir read-write when it exists and the control socket
read-write when the shared app runs at jail start, and sets
`ARDIA_DATA_DIR` in the guest env. No `ARDIA_WS` env pair is emitted at
jail start.

Instead, the token-gated DevTools endpoint is rebuilt host-side from
the shared instance control file and kept in a host-only endpoint file
outside every guest bind. That file is created empty host-side before
spawn and read-only bound over the fixed guest path
`/run/jail-tools/ardia-ws`, on top of the runtime dir the base grant
binds read-write, so the guest can read the endpoint but can never
write or replace it. The host updates that same inode in place with no
temp file and no rename, truncating it when validation fails. At CLI
invocation time the shim asks the in-jail daemon over the existing
jail socket for the last host-refreshed value and exports it as
`ARDIA_WS` for the real CLI only, so the guest CLI connects directly
and never runs its host-pid liveness check, an app started after the
jail still earns its endpoint with no restart, and socket-only
commands still need the app running at jail start because that socket
bind is captured then. Revocation is refresh-driven: the host
revalidates ahead of its own daemon requests at most once per throttle
window, the daemon `ardiaWs` op itself triggers no host refresh, and a
stale endpoint can be served briefly after the app dies. Host
resolution refuses the owner config and installed-app profile dirs in
`host.ts`. Nothing under the owner profile binds into a worker jail.

## Consequences

- A page that needs the owner's logins, cookies, or credentials is
  unreachable from a jailed worker. That work belongs to a host-side
  owner session, and the worker says so instead of reaching for the
  owner profile.
- The shared GUI app running host-side is operator setup, not something
  a jail can start or approve prompts for. Without it the smoke path
  fails strict naming the shared socket.
- Reversing this would be a security-boundary change, not a convenience
  toggle: binding the owner profile would put the user's real browser
  state inside every worker jail.
