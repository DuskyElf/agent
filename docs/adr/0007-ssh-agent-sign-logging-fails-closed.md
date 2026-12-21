# ssh-agent sign requests are logged before forwarding, fail-closed

A jailed guest never talks to the real ssh-agent directly. It connects
to a host logging proxy bound at `/run/jail-tools/agent.sock`, and the
proxy opens one upstream connection per guest connection to the real
agent, which stays host-side only (`agent-proxy.ts`, 4ffd431). Only the
guest-to-upstream direction is framed. A sign request is forwarded only
after its log line has been appended synchronously; if the append
fails, both connections are destroyed and the upstream never sees the
request. No grant turns sign logging off (`config.ts` ssh-agent grant
descriptions).

## Consequences

- Every signature made from inside a jail leaves a host-side record
  with the key fingerprint, profile, and cwd before the agent sees it.
- A broken log blocks signing from jails outright. That availability
  cost is accepted over the alternative, unlogged signing or a
  per-session switch to bypass the log.
- Dropping the proxy would silently reopen unlogged signing from
  jailed guests, so the proxy is a boundary, not a debugging aid to
  toggle off when it is in the way.
