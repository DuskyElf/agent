/**
 * Profiles for jail-tools: the only module that knows profile names,
 * identity classification, and session-edit grants.
 *
 * permissions.ts is the generic engine. This file composes profiles
 * from its combinators, classifies a session into a profile from plain
 * inputs host.ts passes in, and defines the labeled grants /jail and
 * /jail-edit consume. Labels are display and session state only.
 * Nothing in permissions.ts resolves by label.
 */
import path from "node:path";
import {
  GUEST_WORKSPACE,
  asUnit,
  base,
  compose,
  etcRo,
  gitConfigRo,
  gitRw,
  hostHomeDir,
  jailChannel,
  network,
  nixStoreRo,
  roBind,
  rwBind,
  skillsRo,
  sshAgentDedicated,
  sshAgentShared,
  sshFilesRo,
  workspaceRw,
  type AgentChoice,
  type Permission,
  type ResolveFacts,
} from "./permissions.ts";

export type ProfileKey = "superbot" | "bot" | "worker";

export interface GrantDef {
  label: string;
  description: string;
  locked: boolean;
  rwBinds: boolean;
  kind?: "agent" | "network";
  validateGit?: boolean;
  lockedWhy?: string;
  build(facts: ResolveFacts, labels: readonly string[]): Permission;
}

/** One named session profile. Passthrough is data here, not a unit name
 * anywhere else. basePieces underlay every jailed profile as grants. */
export interface ProfileDef {
  key: ProfileKey;
  label: string;
  passthrough: boolean;
  reportEligible: boolean;
  grants: GrantDef[];
  defaultLabels: readonly string[];
  agentLabels: { dedicated: string; shared: string } | null;
}

const entryPairBind = (facts: ResolveFacts): Permission => {
  const entry = facts.linkedGitBinds.find((bind) => bind.guest === "/workspace/.git");
  return entry ? rwBind(entry.host, entry.guest) : compose();
};

const BASE_GRANTS: GrantDef[] = [
  {
    label: "base",
    description: "tmpfs /tmp, /dev, /proc, guest home dirs, and the runtime bind",
    locked: true,
    rwBinds: true,
    build: (facts) => base(facts),
  },
  {
    label: "etc-ro",
    description: "read-only /etc/passwd, group, nsswitch.conf, and hosts",
    locked: false,
    rwBinds: false,
    build: (facts) => etcRo(facts),
  },
  {
    label: "nix-store-ro",
    description: "read-only host nix store",
    locked: false,
    rwBinds: false,
    build: (facts) => nixStoreRo(facts),
  },
];

const NETWORK_GRANT: GrantDef = {
  label: "network",
  kind: "network",
  description: "shared host network namespace, bind host resolv.conf, and CA bundle",
  locked: false,
  rwBinds: false,
  build: (facts) => network(facts),
};

const WORKSPACE_GRANT: GrantDef = {
  label: "workspace-rw",
  lockedWhy: "workspace-rw cannot turn off in a jailed session",
  description: "read-write bind of the workspace at /workspace, with git metadata protected read-only on top",
  locked: true,
  rwBinds: true,
  build: (facts) => compose(workspaceRw(facts), entryPairBind(facts)),
};

const GIT_GRANT: GrantDef = {
  label: "git-rw",
  description: "read-write binds for git dirs outside the workspace entry",
  locked: false,
  rwBinds: true,
  validateGit: true,
  build: (facts) =>
    compose(
      ...facts.linkedGitBinds
        .filter((bind) => bind.guest !== "/workspace/.git")
        .map((bind) => rwBind(bind.host, bind.guest)),
    ),
};

const SKILLS_GRANT: GrantDef = {
  label: "skills-ro",
  description: "read-only bind of the agent skills directory",
  locked: false,
  rwBinds: false,
  build: (facts) => skillsRo(facts),
};

const SSH_FILES_GRANT: GrantDef = {
  label: "ssh-files-ro",
  description: "read-only ssh config, known_hosts, and public keys",
  locked: false,
  rwBinds: false,
  build: (facts) => sshFilesRo(facts),
};

const GIT_CONFIG_GRANT: GrantDef = {
  label: "git-config-ro",
  description: "read-only host git config",
  locked: false,
  rwBinds: false,
  build: (facts) => gitConfigRo(facts),
};

const AGENT_DEDICATED_GRANT: GrantDef = {
  label: "ssh-agent-dedicated",
  description:
    "per-session ssh-agent holding only the configured keys; falls back to the shared agent only when ssh-agent-shared is also selected",
  locked: false,
  rwBinds: true,
  kind: "agent",
  build: (facts) => sshAgentDedicated(facts),
};

const AGENT_SHARED_GRANT: GrantDef = {
  label: "ssh-agent-shared",
  description:
    "bind the shared host ssh-agent socket explicitly; also the fallback when both agent grants are selected and the dedicated agent cannot load its keys",
  locked: false,
  rwBinds: true,
  kind: "agent",
  build: (facts) => sshAgentShared(facts),
};

const JAIL_CHANNEL_GRANT: GrantDef = {
  label: "jail-channel",
  description: "daemon files and the runtime socket channel",
  locked: true,
  rwBinds: false,
  build: (facts) => jailChannel(facts),
};

/** Every jailed grant in composition and display order. The git grant
 * composes before the workspace grant so protected metadata binds from
 * the workspace grant mount over the git read-write binds. */
const JAILED_GRANTS: GrantDef[] = [
  ...BASE_GRANTS,
  NETWORK_GRANT,
  GIT_GRANT,
  WORKSPACE_GRANT,
  SKILLS_GRANT,
  SSH_FILES_GRANT,
  GIT_CONFIG_GRANT,
  AGENT_DEDICATED_GRANT,
  AGENT_SHARED_GRANT,
  JAIL_CHANNEL_GRANT,
];

const PASSTHROUGH_GRANT: GrantDef = {
  label: "superbot-passthrough",
  description: "no jail for the Superbot home session; tools run on the host",
  locked: true,
  rwBinds: false,
  build: () => compose(),
};

const BOT_DEFAULT_LABELS: readonly string[] = [
  "base",
  "etc-ro",
  "nix-store-ro",
  "network",
  "git-rw",
  "workspace-rw",
  "skills-ro",
  "ssh-files-ro",
  "git-config-ro",
  "jail-channel",
];

const WORKER_DEFAULT_LABELS: readonly string[] = [
  "base",
  "etc-ro",
  "nix-store-ro",
  "network",
  "git-rw",
  "workspace-rw",
  "skills-ro",
  "ssh-files-ro",
  "git-config-ro",
  "ssh-agent-dedicated",
  "jail-channel",
];

const AGENT_LABELS = { dedicated: "ssh-agent-dedicated", shared: "ssh-agent-shared" } as const;

export const PROFILES: Record<ProfileKey, ProfileDef> = {
  superbot: {
    key: "superbot",
    label: "superbot passthrough (no jail)",
    passthrough: true,
    reportEligible: false,
    grants: [PASSTHROUGH_GRANT, ...JAILED_GRANTS],
    defaultLabels: ["superbot-passthrough"],
    agentLabels: null,
  },
  bot: {
    key: "bot",
    label: "bot (jailed)",
    passthrough: false,
    reportEligible: false,
    grants: JAILED_GRANTS,
    defaultLabels: BOT_DEFAULT_LABELS,
    agentLabels: AGENT_LABELS,
  },
  worker: {
    key: "worker",
    label: "worker (jailed)",
    passthrough: false,
    reportEligible: true,
    grants: JAILED_GRANTS,
    defaultLabels: WORKER_DEFAULT_LABELS,
    agentLabels: AGENT_LABELS,
  },
};

export function profileByKey(key: string): ProfileDef {
  const profile = (PROFILES as Record<string, ProfileDef | undefined>)[key];
  if (!profile) {
    throw new Error(
      `jail-tools: unknown jail profile "${key}"; valid profiles are ${Object.keys(PROFILES).join(", ")}`,
    );
  }
  return profile;
}

/** The agent choice a label set requests, from the profile agent grants. */
export function agentChoiceForLabels(profile: ProfileDef, labels: readonly string[]): AgentChoice {
  if (!profile.agentLabels) return "off";
  const dedicated = labels.includes(profile.agentLabels.dedicated);
  const shared = labels.includes(profile.agentLabels.shared);
  if (dedicated && shared) return "dedicated+shared";
  if (dedicated) return "dedicated";
  if (shared) return "shared";
  return "off";
}

/** Compose one profile permission from a grant label set, in grant
 * order, each grant tagged with its label for the bind side record.
 * Unknown labels fail closed naming the valid grants. */
export function buildProfilePermission(
  profile: ProfileDef,
  labels: readonly string[],
  facts: ResolveFacts,
): Permission {
  const known = new Set(profile.grants.map((grant) => grant.label));
  const unknown = labels.filter((label) => !known.has(label));
  if (unknown.length > 0) {
    throw new Error(
      `jail-tools: unknown jail grant${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")} for profile ${profile.key}; valid grants are ${profile.grants.map((g) => g.label).join(", ")}`,
    );
  }
  if (profile.passthrough) return compose();
  const chosen = new Set(labels);
  const parts: Permission[] = [];
  for (const grant of profile.grants) {
    if (!chosen.has(grant.label)) continue;
    parts.push(asUnit(grant.label, grant.build(facts, labels)));
  }
  return compose(...parts);
}

/** The default passthrough home on this host, derived from the host
 * home. host.ts may override it with an env var for tests. */
/** Validate a grant label set for one profile and return it in grant
 * order. Unknown labels fail closed naming the valid grants. */
export function normalizeLabels(profile: ProfileDef, labels: readonly string[]): string[] {
  const known = new Set(profile.grants.map((grant) => grant.label));
  const unknown = labels.filter((label) => !known.has(label));
  if (unknown.length > 0) {
    throw new Error(
      `jail-tools: unknown jail grant${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")} for profile ${profile.key}; valid grants are ${profile.grants.map((g) => g.label).join(", ")}`,
    );
  }
  const chosen = new Set(labels);
  return profile.grants.filter((grant) => chosen.has(grant.label)).map((grant) => grant.label);
}

export const DEFAULT_PASSTHROUGH_HOME = path.join(hostHomeDir(), ".orca", "bots", "superbot");
export const PROFILE_ENV_VAR = "JAIL_TOOLS_PROFILE";

let envProfileCache: { read: boolean; name: string | null } = { read: false, name: null };

/** Read JAIL_TOOLS_PROFILE once per process and delete it from the
 * process env so no child inherits the selection text. Pi creates fresh
 * extension instances in the same process for /new, /resume, /fork, and
 * reload, and a later instance must reuse the launch profile instead of
 * rereading a deleted env var. Returns null when unset at first read. */
export function consumeEnvProfile(): string | null {
  if (!envProfileCache.read) {
    envProfileCache.read = true;
    if (PROFILE_ENV_VAR in process.env) {
      const raw = (process.env[PROFILE_ENV_VAR] ?? "").trim();
      delete process.env[PROFILE_ENV_VAR];
      envProfileCache.name = raw ? raw : null;
    }
  }
  return envProfileCache.name;
}

export interface ClassificationInput {
  resolvedCwd: string;
  superbotHome: string;
  tokenEnvVar: string | null;
  botIdEnvVar: string | null;
}

export interface Classification {
  profileKey: ProfileKey;
  label: string;
  passthrough: boolean;
  reportEligible: boolean;
  cwdMatch: boolean;
  resolvedCwd: string;
  identityEnvVar: string | null;
}

/** The session identity decision. Passthrough is the exact Superbot home
 * with a token present and no bot id. Bot is any other bot home exactly
 * one level under the bots root, which is the parent of the Superbot
 * home, with a bot id or a token present, and also the Superbot home
 * with a bot id present even when a token is present too. Worker is
 * everything else. Inputs are plain canonical paths and env presence
 * names only. Env values never enter this function. */
export function classifySession(input: ClassificationInput): Classification {
  const botsRoot = path.dirname(input.superbotHome);
  const isSuperbotHome = input.resolvedCwd === input.superbotHome;
  const isOtherBotHome = !isSuperbotHome && path.dirname(input.resolvedCwd) === botsRoot;
  let key: ProfileKey = "worker";
  if (isSuperbotHome && input.tokenEnvVar && !input.botIdEnvVar) key = "superbot";
  else if (isSuperbotHome && input.botIdEnvVar) key = "bot";
  else if (isOtherBotHome && (input.botIdEnvVar || input.tokenEnvVar)) key = "bot";
  const profile = PROFILES[key];
  const cwdMatch = isSuperbotHome || isOtherBotHome;
  return {
    profileKey: key,
    label: profile.label,
    passthrough: profile.passthrough,
    reportEligible: profile.reportEligible,
    cwdMatch,
    resolvedCwd: input.resolvedCwd,
    identityEnvVar: cwdMatch ? (input.tokenEnvVar ?? input.botIdEnvVar) : null,
  };
}
