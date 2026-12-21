# Jailed workers get a shared clean-profile Ardia, never the owner's

Jailed workers and bots reach Ardia only through the shared clean-profile
instance, never through the owner's browser or its real profile
(478123b). The `ardia-browser` grant (`permissions.ts:495-511`) emits
exactly `dir(fact.dataDir)`, a synthesized guest `--dir` at the shared
data path and not a host bind of that dir, `roBind(fact.binDir,
"/ardia-bin")` for the ardia CLI bin dir, `rwBind(fact.browseDir,
<dataDir>/Browse)` when the Browse dir exists, `rwBind(
fact.controlSocket, fact.controlSocket)` when the shared app runs, and
`envPair("ARDIA_DATA_DIR", fact.dataDir)` plus, when host resolution
validates the DevTools endpoint, `envPair("ARDIA_WS", fact.wsUrl)`.
Host resolution refuses the owner config and installed-app profile
dirs (`host.ts:414-477`). Nothing under the owner profile binds into a
worker jail.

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
