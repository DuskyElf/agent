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
  ardiaBrowser,
  asUnit,
  base,
  binShRo,
  compose,
  etcRo,
  gitConfigRo,
  hostHomeDir,
  jailChannel,
  network,
  nixStoreRo,
  orcaRuntime,
  puckPdsEnvRo,
  rwBind,
  skillsRo,
  policyError,
  sshAgentDedicated,
  sshAgentShared,
  sshFilesRo,
  usrBinEnvRo,
  workspaceRw,
  type AgentBindKind,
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
  kind?: "network";
  validateGit?: boolean;
  lockedWhy?: string;
  /** The grant a jailed selection must include to start a jail. */
  required?: boolean;
  /** The grant that runs with no jail at all. It appears in every
   * profile grant list so /jail can show it, but a jailed selection
   * must never include it next to jail grants. */
  noJail?: boolean;
  build(facts: ResolveFacts): Permission;
}

/** One named session profile. Passthrough is data here, not a unit name
 * anywhere else. basePieces underlay every jailed profile as grants. */
export interface ProfileDef {
  key: ProfileKey;
  label: string;
  passthrough: boolean;
  reportEligible: boolean;
  identitySourceLabel: string;
  grants: GrantDef[];
  defaultLabels: readonly string[];
  agentLabels: { dedicated: string; shared: string } | null;
}

const AGENT_LABELS = { dedicated: "ssh-agent-dedicated", shared: "ssh-agent-shared" } as const;

const BASE_GRANTS: GrantDef[] = [
  {
    label: "base",
    required: true,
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
    description: "read-only host nix store, with /usr/bin/env and /bin/sh bound read-only from the store",
    locked: false,
    rwBinds: false,
    // The env and sh binds ride here because their host sources are store
    // paths under the store bind, so they land after that bind and go with it.
    build: (facts) => compose(nixStoreRo(facts), usrBinEnvRo(facts), binShRo(facts)),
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
  build: (facts) => workspaceRw(facts),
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
  description: "read-only ssh config, known_hosts, allowed_signers, and public keys",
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
  label: AGENT_LABELS.dedicated,
  description:
    "per-session ssh-agent holding only the configured keys, reached through a host logging proxy that records sign requests before forwarding and blocks signing when logging fails; falls back to the shared agent only when ssh-agent-shared is also selected; no grant turns sign logging off",
  locked: false,
  rwBinds: true,
  build: (facts) => sshAgentDedicated(facts),
};

const AGENT_SHARED_GRANT: GrantDef = {
  label: AGENT_LABELS.shared,
  description:
    "bind a host logging proxy socket at /run/jail-tools/agent.sock to the shared host ssh-agent explicitly, recording sign requests before forwarding and blocking signing when logging fails; also the fallback when both agent grants are selected and the dedicated agent cannot load its keys; no grant turns sign logging off",
  locked: false,
  rwBinds: true,
  build: (facts) => sshAgentShared(facts),
};

const JAIL_CHANNEL_GRANT: GrantDef = {
  label: "jail-channel",
  description: "daemon files and the runtime socket channel",
  locked: true,
  rwBinds: false,
  build: (facts) => jailChannel(facts),
};

const ORCA_RUNTIME_GRANT: GrantDef = {
  label: "orca-runtime",
  description:
    "exposes the Orca runtime metadata file read-only and its unix socket at their host paths to the guest CLI",
  locked: false,
  rwBinds: true,
  build: (facts) => orcaRuntime(facts),
};

/** Puck is the one bot whose authed session script reads her own
 * credential env file. The grant lives here in the bot permission
 * settings and is a bot default only. It still binds nothing unless
 * host.ts passes the fact, and host.ts passes the fact only for the
 * Puck identity classifySession decides below. A worker or any other
 * bot selecting the label by hand therefore still gets no bind.
 *
 * Structured Orca bot sessions (ORCA_STRUCTURED_SESSION) carry the
 * relay token in ORCA_BOT_TOOLS_TOKEN and never set ORCA_BOT_ID, so
 * requiring the bot id env value alone left every real Puck session
 * with no bind (measured live 2026-12-21). classifySession therefore
 * also accepts the exact Puck bot home classified as bot on a token
 * with no bot id env present. A bot id env that is present must still
 * match this trusted id, so contradictory identity signals fail
 * closed to no bind. */
export const PUCK_BOT_ID = "4262f0b8-0c10-4b06-928b-e0d3a0ab5b31";
export const PUCK_BOT_HOME_NAME = "puck";

const PUCK_PDS_ENV_GRANT: GrantDef = {
  label: "puck-pds-env-ro",
  description: "read-only bind of Puck's single PDS credential env file at its host path; Puck bot sessions only",
  locked: false,
  rwBinds: false,
  build: (facts) => puckPdsEnvRo(facts),
};

const ARDIA_BROWSER_GRANT: GrantDef = {
  label: "ardia-browser",
  description:
    "shared clean-profile Ardia instance only: the ardia CLI by name on the guest PATH through a launcher shim that fetches the currently validated DevTools endpoint (ARDIA_WS) from the jail daemon at invocation time, so an app started after the jail needs no restart, and when no live shared instance answers the host refresh ahead of a tool call starts the one shared instance host-side as the transient ardia-shared-instance systemd user unit against the shared data dir (bounded wait, no guest-side fallback launch), ARDIA_DATA_DIR at the shared data dir, its Browse dir and (when running at jail start) control socket bound, and an empty synthesized config folder; never the owner profile; needs nix-store-ro for the CLI interpreter",
  locked: false,
  rwBinds: true,
  build: (facts) => ardiaBrowser(facts),
};

const PASSTHROUGH_GRANT: GrantDef = {
  label: "superbot-passthrough",
  noJail: true,
  description: "no jail for the Superbot home session; tools run on the host",
  locked: true,
  rwBinds: false,
  build: () => compose(),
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
  ORCA_RUNTIME_GRANT,
  ARDIA_BROWSER_GRANT,
  PUCK_PDS_ENV_GRANT,
  PASSTHROUGH_GRANT,
];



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
  "orca-runtime",
  "ardia-browser",
  "puck-pds-env-ro",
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
  AGENT_LABELS.dedicated,
  AGENT_LABELS.shared,
  "jail-channel",
  "orca-runtime",
  "ardia-browser",
];

export const PROFILES: Record<ProfileKey, ProfileDef> = {
  superbot: {
    key: "superbot",
    label: "superbot passthrough (no jail)",
    passthrough: true,
    reportEligible: false,
    identitySourceLabel: "bot home identity (superbot-passthrough)",
    grants: JAILED_GRANTS,
    defaultLabels: [PASSTHROUGH_GRANT.label],
    agentLabels: null,
  },
  bot: {
    key: "bot",
    label: "bot (jailed)",
    passthrough: false,
    reportEligible: false,
    identitySourceLabel: "bot identity profile",
    grants: JAILED_GRANTS,
    defaultLabels: BOT_DEFAULT_LABELS,
    agentLabels: AGENT_LABELS,
  },
  worker: {
    key: "worker",
    label: "worker (jailed)",
    passthrough: false,
    reportEligible: true,
    identitySourceLabel: "worker identity profile",
    grants: JAILED_GRANTS,
    defaultLabels: WORKER_DEFAULT_LABELS,
    agentLabels: AGENT_LABELS,
  },
};

function isProfileKey(key: string): key is ProfileKey {
  return Object.hasOwn(PROFILES, key);
}

export function profileByKey(key: string): ProfileDef {
  if (!isProfileKey(key)) {
    throw policyError(
      `unknown jail profile "${key}"; valid profiles are ${Object.keys(PROFILES).join(", ")}`,
    );
  }
  return PROFILES[key];
}

/** Whether a grant counts as locked in a profile session. The
 * passthrough profile counts its locked passthrough grant. Jailed
 * profiles exclude the no-jail grant, so only their jail grants lock
 * here. Display code and locked lists use this one check. */
export function isLockedForProfile(profile: ProfileDef, grant: GrantDef): boolean {
  if (profile.passthrough) return grant.locked;
  return grant.locked && !grant.noJail;
}

export function lockedLabelsFor(profile: ProfileDef): string[] {
  return profile.grants.filter((grant) => isLockedForProfile(profile, grant)).map((grant) => grant.label);
}

/** The agent bind kind for a running agent mode, from config-owned
 * grant data. Label strings never take part in this decision. */
export function agentBindKindForMode(mode: string): AgentBindKind | null {
  if (mode === "dedicated") return "dedicated";
  if (mode === "shared" || mode === "shared-fallback") return "shared";
  return null;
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

/** Restore a saved bot selection that predates the ardia-browser
 * grant. Structured bot chats restore their saved jail selection on
 * every start, so a selection saved before the grant landed in the
 * bot defaults would leave ardiaBrowser emitting nothing forever,
 * even though the current bot profile carries the grant (measured
 * live on Puck 2026-12-21: a stale saved selection had every other
 * bot default and no ardia-browser). When the bot profile currently
 * defaults to the grant and no saved selection ever contained it,
 * the user never had the chance to turn it off, so the restored
 * selection gains it. A saved selection that ever contained the
 * grant means it was seen and turned off, and stays as saved.
 * Worker profiles are untouched: worker sessions start fresh from
 * their defaults and keep the restore path byte-identical. */
export function withRestoredBotArdiaGrant({
  profile,
  savedSelections,
  selection,
}: {
  profile: ProfileDef;
  savedSelections: readonly (readonly string[] | null)[];
  selection: readonly string[];
}): string[] {
  const label = ARDIA_BROWSER_GRANT.label;
  if (profile.key !== "bot") return [...selection];
  if (selection.includes(label)) return [...selection];
  if (!profile.defaultLabels.includes(label)) return [...selection];
  if (savedSelections.some((saved) => saved?.includes(label))) return [...selection];
  return [...selection, label];
}

/** Compose one profile permission from a grant label set, in grant
 * order, each grant tagged with its label for the bind side record.
 * The label set must pass validateLabels first. */
export function buildProfilePermission({
  profile,
  labels,
  facts,
}: {
  profile: ProfileDef;
  labels: readonly string[];
  facts: ResolveFacts;
}): Permission {
  const normalized = validateLabels(profile, labels);
  if (profile.passthrough) return compose();
  const chosen = new Set(normalized);
  const parts: Permission[] = [];
  for (const grant of profile.grants) {
    if (!chosen.has(grant.label)) continue;
    parts.push(asUnit(grant.label, grant.build(facts)));
  }
  return compose(...parts);
}

/** Validate a grant label set for one profile and return it in grant
 * order. Every failure is a policy error. Unknown labels fail closed
 * naming the valid grants. An empty set, a jailed set without the
 * required grant, the no-jail grant next to jail grants, and known
 * jail grants on the passthrough profile all fail closed too. */
export function validateLabels(profile: ProfileDef, labels: readonly string[]): string[] {
  const known = new Set(profile.grants.map((grant) => grant.label));
  const unknown = labels.filter((label) => !known.has(label));
  if (unknown.length > 0) {
    throw policyError(
      `unknown jail grant${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")} for profile ${profile.key}; valid grants are ${profile.grants.map((g) => g.label).join(", ")}`,
    );
  }
  if (labels.length === 0) {
    throw policyError(`empty jail grant selection for profile ${profile.key}; select at least one grant`);
  }
  const chosen = new Set(labels);
  const noJailGrant = profile.grants.find((grant) => grant.noJail);
  if (profile.passthrough) {
    if (!noJailGrant || chosen.size !== 1 || !chosen.has(noJailGrant.label)) {
      throw policyError(
        `profile ${profile.key} accepts only the no-jail grant${noJailGrant ? ` ${noJailGrant.label}` : ""}; jail grants cannot combine with it`,
      );
    }
    return [noJailGrant.label];
  }
  if (noJailGrant && chosen.has(noJailGrant.label)) {
    throw policyError(
      `unit ${noJailGrant.label} runs with no jail at all and cannot combine with jail units; use it on its own`,
    );
  }
  const requiredGrant = profile.grants.find((grant) => grant.required);
  if (requiredGrant && !chosen.has(requiredGrant.label)) {
    throw policyError(`unit ${requiredGrant.label} is required; it holds the tmpfs mounts and the runtime bind`);
  }
  return profile.grants.filter((grant) => chosen.has(grant.label)).map((grant) => grant.label);
}

export function normalizeLabels(profile: ProfileDef, labels: readonly string[]): string[] {
  return validateLabels(profile, labels);
}

/** The default passthrough home on this host, derived from the host
 * home. host.ts may override it with an env var for tests. */
export const DEFAULT_PASSTHROUGH_HOME = path.join(hostHomeDir(), ".orca", "bots", "superbot");
export const PROFILE_ENV_VAR = "JAIL_TOOLS_PROFILE";

const envProfileCache: { read: boolean; name: string | null } = { read: false, name: null };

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
  /** The bot id env var value, or null when absent. Only host.ts reads
   * it from the process env. classifySession compares it against the
   * one trusted bot id for the Puck bind decision and never exposes it.
   * Absent in structured Orca bot sessions, which carry a token
   * instead; see PUCK_BOT_ID above. */
  botIdValue: string | null;
}

export interface Classification {
  profileKey: ProfileKey;
  label: string;
  passthrough: boolean;
  reportEligible: boolean;
  cwdMatch: boolean;
  resolvedCwd: string;
  identityEnvVar: string | null;
  /** True only for Puck's own bot session: the exact Puck bot home
   * under the bots root, classified as bot, and either the trusted
   * Puck bot id present or a token present with no bot id env at all
   * (the structured-session launch shape). This is the carrier for
   * the puck-pds-env-ro fact. */
  puckBot: boolean;
}

/** The session identity decision. Passthrough is the exact Superbot home
 * with a token present and no bot id. Bot is any other bot home exactly
 * one level under the bots root, which is the parent of the Superbot
 * home, with a bot id or a token present, and also the Superbot home
 * with a bot id present even when a token is present too. Worker is
 * everything else. Inputs are plain canonical paths and env presence
 * names only, plus the bot id value host.ts read from the bot id env
 * var for the one Puck identity comparison. No other env value enters
 * this function, and the bot id value never leaves it. The Puck
 * identity is the exact Puck bot home classified as bot, with the
 * trusted bot id when a bot id env is present, or with a token and
 * no bot id env (structured Orca bot sessions set no bot id env). */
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
  const puckBot =
    key === "bot" &&
    input.resolvedCwd === path.join(botsRoot, PUCK_BOT_HOME_NAME) &&
    ((input.botIdEnvVar === null && input.tokenEnvVar !== null && input.botIdValue === null) ||
      input.botIdValue === PUCK_BOT_ID);
  return {
    profileKey: key,
    label: profile.label,
    passthrough: profile.passthrough,
    reportEligible: profile.reportEligible,
    cwdMatch,
    resolvedCwd: input.resolvedCwd,
    identityEnvVar: cwdMatch ? (input.tokenEnvVar ?? input.botIdEnvVar) : null,
    puckBot,
  };
}
