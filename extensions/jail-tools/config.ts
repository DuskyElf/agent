/**
 * Per-identity jail profiles for jail-tools.
 *
 * A profile is a composed list of permissions from permissions.ts. The
 * superbot, bot, and worker profiles are unit selections. profileForIdentity
 * wires the three identities host.ts already derives to those selections.
 * The reviewer and probe profiles are permission compositions, not unit
 * selections. They bind the workspace and git dirs read-only, so
 * validateSelection would refuse them. No identity classification selects
 * them. Tests prove them by resolving their argv.
 */
import {
  NO_JAIL_UNIT,
  base,
  bashExec,
  compose,
  defaultSelection,
  etcRo,
  gitRo,
  jailChannel,
  nixStoreRo,
  selectionPermission,
  skillsRo,
  superbotPassthrough,
  workspaceRo,
  type Permission,
  type ResolveFacts,
} from "./permissions.ts";

export type ProfileName = "superbot" | "bot" | "worker" | "reviewer" | "probe";

/** The identity kinds host.ts classifyIdentity derives. */
export type ProfileIdentity = "passthrough" | "bot" | "worker";

export const PROFILE_NAMES: ProfileName[] = ["superbot", "bot", "worker", "reviewer", "probe"];

/** Unit selections for the three wired identities. bot and worker are the
 * built-in default selection, every unit except superbot-passthrough.
 * superbot is superbot-passthrough alone. */
export const PROFILE_UNITS: Record<Exclude<ProfileName, "reviewer" | "probe">, readonly string[]> = Object.freeze({
  superbot: Object.freeze([NO_JAIL_UNIT]),
  bot: Object.freeze(defaultSelection()),
  worker: Object.freeze(defaultSelection()),
});

/** The unit selection for one derived identity. Passthrough identities run
 * with no jail. Every other identity runs jailed with its profile. */
export function profileForIdentity(identity: ProfileIdentity): string[] {
  if (identity === "passthrough") return [...PROFILE_UNITS.superbot];
  if (identity === "bot") return [...PROFILE_UNITS.bot];
  return [...PROFILE_UNITS.worker];
}

/** The composed permission for one profile. Facts come from host.ts through
 * ResolveFacts, as for a unit selection. */
export function profilePermission(name: ProfileName, facts: ResolveFacts): Permission {
  if (name === "superbot") return superbotPassthrough;
  if (name === "bot") return selectionPermission(facts, PROFILE_UNITS.bot);
  if (name === "worker") return selectionPermission(facts, PROFILE_UNITS.worker);
  if (name === "reviewer") {
    return compose(
      base(facts),
      etcRo(facts),
      nixStoreRo(facts),
      workspaceRo(facts),
      gitRo(facts),
      skillsRo(facts),
      jailChannel(facts),
      bashExec,
    );
  }
  return compose(base(facts), etcRo(facts), workspaceRo(facts), jailChannel(facts), bashExec);
}
