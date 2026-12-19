/**
 * Per-identity jail profiles for jail-tools.
 *
 * A profile is a composed list of permissions from permissions.ts.
 * profileForIdentity maps each identity kind host.ts derives to its unit
 * selection. Only the passthrough kind gets the passthrough selection.
 * The bot kind gets its own jailed selection below. Worker gets the
 * default selection.
 */
import {
  NO_JAIL_UNIT,
  defaultSelection,
  selectionPermission,
  superbotPassthrough,
  type IdentityKind,
  type Permission,
  type ResolveFacts,
} from "./permissions.ts";

export type ProfileName = "superbot" | "bot" | "worker";

export const PROFILE_NAMES: ProfileName[] = ["superbot", "bot", "worker"];

/** Unit selections for the three wired identities. Only superbot is the
 * passthrough selection alone. worker is the built-in default selection,
 * every unit except superbot-passthrough. bot is the smallest jailed
 * selection that runs a general bot session, in full: base, etc-ro,
 * nix-store-ro, network, dns-resolv-try, workspace-rw, git-rw, skills-ro,
 * ssh-files-ro, git-config-ro, and jail-channel. The ssh file and git
 * config units bind only public ssh files and git identity, and no
 * private credential. The profile holds no ssh-agent unit, so a bot
 * session gets no signing credential and never the passthrough unit.
 * Per-bot selections beyond this one static profile need a host-side
 * store, which this file does not hold. JAIL_TOOLS_PROFILE_UNITS is a host
 * launch override set only by the launcher on the host, and it can replace
 * this bot profile for that session. */
export const PROFILE_UNITS: Record<ProfileName, readonly string[]> = Object.freeze({
  superbot: Object.freeze([NO_JAIL_UNIT]),
  bot: Object.freeze([
    "base",
    "etc-ro",
    "nix-store-ro",
    "network",
    "dns-resolv-try",
    "workspace-rw",
    "git-rw",
    "skills-ro",
    "ssh-files-ro",
    "git-config-ro",
    "jail-channel",
  ]),
  worker: Object.freeze(defaultSelection()),
});

/** The unit selection for one derived identity. Only the passthrough
 * kind runs with no jail. The bot and worker kinds run jailed. */
export function profileForIdentity(identity: IdentityKind): string[] {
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

/** The composed permission for one profile. Facts come from host.ts through
 * ResolveFacts, as for a unit selection. */
export function profilePermission(name: ProfileName, facts: ResolveFacts): Permission {
  switch (name) {
    case "superbot":
      return superbotPassthrough;
    case "bot":
      return selectionPermission(facts, PROFILE_UNITS.bot);
    case "worker":
      return selectionPermission(facts, PROFILE_UNITS.worker);
    default: {
      const exhaustive: never = name;
      throw new Error(`jail-tools: unknown profile ${String(exhaustive)}`);
    }
  }
}
