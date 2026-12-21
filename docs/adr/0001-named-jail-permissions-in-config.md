# Named jail permissions live in jail-tools config

Named jail permissions are data in `extensions/jail-tools/config.ts`, and
only there. `permissions.ts` is the generic engine: leaf combinators that
compose into one frozen resolved permission, with nothing in it resolving
by label. `config.ts` composes the profiles from those leaves, classifies
a session into a profile from plain inputs, and defines the labeled
grants `/jail` and `/jail-edit` consume. `host.ts` consumes profiles and
grants generically through the `ProfileDef` values `config.ts` supplies
(`profileByKey`, `defaultLabels`, `passthrough`), with one profile literal
left at HEAD: `classification.profileKey === "worker"` (`host.ts:1241`,
245fd08) only chooses whether the startup source reads `default` or
`identity`. Profile knowledge itself lives in `config.ts`, which holds the
`ProfileKey` union, the profile definitions, and the bot-only ardia
restore. Session classification is split between `config.ts`, whose
`classifySession` (`config.ts:529`) decides the profile from plain
inputs, and `host.ts`, whose `classifyIdentity` (`host.ts:224`) gathers
those inputs (the canonical guest-resolved cwd, the canonical
passthrough home, and env presence names only) and calls
`classifySession`. `permissions.ts` holds no profile or identity
literals. This started as a frozen unit catalog in `permissions.ts`
(c9ee0db), was rebuilt on leaf combinators over one jail state because a
new mount kind kept needing the same edit in the catalog, the argv
builder, and the tests separately (945b356), and was then split into a
generic engine and profile config, deleting `UNIT_CATALOG`,
`resolveUnits`, and `ENV_UNITS` and making `config.ts` the profile-aware
module (c65b418).

Labels are display and session state only. Nothing resolves by label, so
renaming a grant cannot change what a jail binds, and a new grant is a
config entry plus its fact, never a new branch in host code.

## Consequences

- A grant being in the selection and its binds landing are different
  events. Bind emission still needs the host fact, and a missing fact
  fails closed with no bind.
- `/jail` shows the frozen resolved state, and `/jail-edit` changes this
  session only, through typed verbs or a chat menu, with a diff and a
  confirm reply.
