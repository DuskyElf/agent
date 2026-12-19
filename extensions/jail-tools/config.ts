/**
 * Per-identity jail profiles for jail-tools.
 *
 * A profile is a composed list of permissions from permissions.ts.
 * profileForIdentity wires the three identities host.ts already derives to
 * unit selections. The reviewer and probe profiles are permission
 * compositions, not unit selections. They bind the workspace and git dirs
 * read-only, so validateSelection would refuse them. No identity
 * classification selects them. Tests prove them by resolving their argv.
 */
import {
  NO_JAIL_UNIT,
  asUnit,
  base,
  bashExec,
  cachedFacts,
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

/** Unit selections for the three wired identities. host.ts classifies both
 * the passthrough kind and the bot kind as no-jail identities, so superbot
 * and bot are the passthrough selection alone. worker is the built-in
 * default selection, every unit except superbot-passthrough. */
export const PROFILE_UNITS: Record<Exclude<ProfileName, "reviewer" | "probe">, readonly string[]> = Object.freeze({
  superbot: Object.freeze([NO_JAIL_UNIT]),
  bot: Object.freeze([NO_JAIL_UNIT]),
  worker: Object.freeze(defaultSelection()),
});

/** The unit selection for one derived identity. The passthrough and bot
 * kinds run with no jail. The worker kind runs jailed. */
export function profileForIdentity(identity: ProfileIdentity): string[] {
  switch (identity) {
    case "passthrough":
      return [...PROFILE_UNITS.superbot];
    case "bot":
      return [...PROFILE_UNITS.bot];
    case "worker":
      return [...PROFILE_UNITS.worker];
    default: {
      const exhaustive: never = identity;
      throw new Error(`jail-tools: unknown identity kind ${String(exhaustive)}`);
    }
  }
}

/** The read-only base both test-only profiles share. The nix store bind is
 * in it because the node daemon binary lives there and a jail without it
 * cannot start. */
function readOnlyBase(facts: ResolveFacts): Permission {
  return compose(
    asUnit("base", base(facts)),
    asUnit("etc-ro", etcRo(facts)),
    asUnit("nix-store-ro", nixStoreRo(facts)),
    asUnit("workspace-ro", workspaceRo(facts)),
  );
}

/** The composed permission for one profile. Facts come from host.ts through
 * ResolveFacts, as for a unit selection. Reviewer and probe build from the
 * cached facts wrapper, so each fact list runs at most once per resolution,
 * and every part carries a unit label for the bind side record. */
export function profilePermission(name: ProfileName, facts: ResolveFacts): Permission {
  switch (name) {
    case "superbot":
      return superbotPassthrough;
    case "bot":
      return selectionPermission(facts, PROFILE_UNITS.bot);
    case "worker":
      return selectionPermission(facts, PROFILE_UNITS.worker);
    case "reviewer": {
      const cached = cachedFacts(facts);
      return compose(
        readOnlyBase(cached),
        asUnit("git-ro", gitRo(cached)),
        asUnit("skills-ro", skillsRo(cached)),
        asUnit("jail-channel", jailChannel(cached)),
        bashExec,
      );
    }
    case "probe": {
      const cached = cachedFacts(facts);
      return compose(readOnlyBase(cached), asUnit("jail-channel", jailChannel(cached)), bashExec);
    }
    default: {
      const exhaustive: never = name;
      throw new Error(`jail-tools: unknown profile ${String(exhaustive)}`);
    }
  }
}
