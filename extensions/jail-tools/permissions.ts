/**
 * Named, composable jail permission units for jail-tools.
 *
 * One deep module owns the catalog and the resolution of a unit selection
 * into one frozen ResolvedPermissions value. host.ts supplies the facts
 * (bound files, fixed mounts, skills, git dirs) through ResolveFacts, calls
 * each fact at most once while resolving, and then builds bwrap argv, the
 * path mapper, and the daemon guard roots from the one frozen list.
 * index.ts renders /jail and validates /jail-edit from the same resolved
 * value or from validateSelection.
 */
import path from "node:path";

export const GUEST_WORKSPACE = "/workspace";
export const GUEST_HOME = "/home/duskyelf";
export const RUNTIME_GUEST = "/run/jail-tools";
export const ENV_UNITS_VAR = "JAIL_TOOLS_PROFILE_UNITS";
export const AGENT_SOCKET_NAME = "agent.sock";

export type BindMode = "ro" | "rw";
export type AgentChoice = "dedicated" | "shared" | "dedicated+shared" | "off";
export type SelectionSource = "env" | "default" | "session" | "identity";

/** The named permission for a session that runs with no jail at all. A
 * Superbot home session with bot identity gets this unit and no other unit.
 * It expands to no binds and no bwrap args. host.ts refuses to start a jail
 * for it, and index.ts refuses to honour it for a session classifyIdentity
 * did not classify as passthrough or bot. */
export const NO_JAIL_UNIT = "superbot-passthrough";

export function isNoJailSelection(selection: readonly string[]): boolean {
  return selection.length === 1 && selection[0] === NO_JAIL_UNIT;
}

export interface RawBind {
  host: string;
  guest: string;
}

export interface ResolvedBind {
  host: string;
  guest: string;
  mode: BindMode;
  unit: string;
}

/** Facts host.ts knows about this host and this session. Each callback runs
 * at most once per resolveUnits call. */
export interface ResolveFacts {
  localCwd: string;
  runtimeDir: string;
  daemonFile: string;
  daemonSiblingFile: string;
  sharedAgentSocket: string;
  boundFiles(): RawBind[];
  fixedBinds(): RawBind[];
  skillsBinds(): RawBind[];
  linkedGitBinds(): RawBind[];
}

export interface ExtraArgs {
  unit: string;
  args: string[];
}

export interface ResolvedPermissions {
  selection: readonly string[];
  source: SelectionSource;
  binds: readonly ResolvedBind[];
  extraBwrapArgs: readonly string[];
  extraArgsByUnit: readonly ExtraArgs[];
  network: boolean;
  agentRequested: AgentChoice;
}

function policyError(message: string): Error {
  return new Error(`jail-tools: confinement error in jail "jail-tools": ${message}`);
}

interface ExpandCtx {
  facts: ResolveFacts;
  addBind(host: string, guest: string, mode: BindMode, unit: string): void;
  addArgs(unit: string, args: string[]): void;
  boundFilesOnce(): RawBind[];
  fixedBindsOnce(): RawBind[];
}

export interface UnitDef {
  name: string;
  description: string;
  locked: boolean;
  rwBinds: boolean;
  expand(ctx: ExpandCtx): void;
}

function agentParentArgs(guestSocket: string): string[] {
  if (guestSocket.startsWith(RUNTIME_GUEST + "/")) return [];
  const parts = guestSocket.split("/").filter(Boolean);
  parts.pop();
  const args: string[] = [];
  let current = "";
  for (const part of parts) {
    current += "/" + part;
    if (current === "/run" || current === RUNTIME_GUEST) continue;
    args.push("--dir", current);
  }
  return args;
}

const GIT_CONFIG_GUEST = path.join(GUEST_HOME, ".config", "git", "config");
const SSH_GUEST_DIR = path.join(GUEST_HOME, ".ssh");

export const UNIT_CATALOG: UnitDef[] = [
  {
    name: "base",
    description: "tmpfs /tmp, /dev, /proc, guest home dirs, and the runtime bind",
    locked: true,
    rwBinds: true,
    expand(ctx) {
      ctx.addArgs("base", [
        "--unshare-all",
        "--clearenv",
        "--die-with-parent",
        "--tmpfs",
        "/tmp",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--tmpfs",
        GUEST_HOME,
        "--dir",
        path.join(GUEST_HOME, ".ssh"),
        "--dir",
        path.join(GUEST_HOME, ".config"),
        "--dir",
        path.join(GUEST_HOME, ".config", "git"),
        "--dir",
        "/run",
        "--dir",
        RUNTIME_GUEST,
      ]);
      ctx.addBind(ctx.facts.runtimeDir, RUNTIME_GUEST, "rw", "base");
    },
  },
  {
    name: "etc-ro",
    description: "read-only /etc/passwd, group, nsswitch.conf, and hosts",
    locked: false,
    rwBinds: false,
    expand(ctx) {
      for (const bind of ctx.fixedBindsOnce()) {
        if (bind.guest === "/nix/store" || bind.guest === "/etc/resolv.conf") continue;
        ctx.addBind(bind.host, bind.guest, "ro", "etc-ro");
      }
    },
  },
  {
    name: "nix-store-ro",
    description: "read-only host nix store",
    locked: false,
    rwBinds: false,
    expand(ctx) {
      for (const bind of ctx.fixedBindsOnce()) {
        if (bind.guest !== "/nix/store") continue;
        ctx.addBind(bind.host, bind.guest, "ro", "nix-store-ro");
      }
    },
  },
  {
    name: "network",
    description: "share the host network namespace",
    locked: false,
    rwBinds: false,
    expand(ctx) {
      ctx.addArgs("network", ["--share-net"]);
    },
  },
  {
    name: "dns-resolv-try",
    description: "try to bind the host resolv.conf read-only (needs network)",
    locked: false,
    rwBinds: false,
    expand(ctx) {
      for (const bind of ctx.fixedBindsOnce()) {
        if (bind.guest !== "/etc/resolv.conf") continue;
        ctx.addBind(bind.host, bind.guest, "ro", "dns-resolv-try");
      }
    },
  },
  {
    name: "workspace-rw",
    description: "read-write bind of the workspace at /workspace",
    locked: true,
    rwBinds: true,
    expand(ctx) {
      ctx.addArgs("workspace-rw", ["--dir", GUEST_WORKSPACE]);
      ctx.addBind(ctx.facts.localCwd, GUEST_WORKSPACE, "rw", "workspace-rw");
    },
  },
  {
    name: "git-rw",
    description: "read-write binds for linked-worktree git dirs",
    locked: false,
    rwBinds: true,
    expand(ctx) {
      for (const bind of ctx.facts.linkedGitBinds()) {
        ctx.addBind(bind.host, bind.guest, "rw", "git-rw");
      }
    },
  },
  {
    name: "skills-ro",
    description: "read-only bind of the agent skills directory",
    locked: false,
    rwBinds: false,
    expand(ctx) {
      for (const bind of ctx.facts.skillsBinds()) {
        ctx.addBind(bind.host, bind.guest, "ro", "skills-ro");
      }
    },
  },
  {
    name: "ssh-files-ro",
    description: "read-only ssh config, known_hosts, and public keys",
    locked: false,
    rwBinds: false,
    expand(ctx) {
      for (const bind of ctx.boundFilesOnce()) {
        if (bind.guest === GIT_CONFIG_GUEST) continue;
        if (bind.guest === SSH_GUEST_DIR || bind.guest.startsWith(SSH_GUEST_DIR + "/")) {
          ctx.addBind(bind.host, bind.guest, "ro", "ssh-files-ro");
        }
      }
    },
  },
  {
    name: "git-config-ro",
    description: "read-only host git config",
    locked: false,
    rwBinds: false,
    expand(ctx) {
      for (const bind of ctx.boundFilesOnce()) {
        if (bind.guest === GIT_CONFIG_GUEST) ctx.addBind(bind.host, bind.guest, "ro", "git-config-ro");
      }
    },
  },
  {
    name: "ssh-agent-dedicated",
    description: "per-session ssh-agent holding only the configured keys",
    locked: false,
    rwBinds: true,
    expand(ctx) {
      ctx.addBind(
        path.join(ctx.facts.runtimeDir, AGENT_SOCKET_NAME),
        path.join(RUNTIME_GUEST, AGENT_SOCKET_NAME),
        "rw",
        "ssh-agent-dedicated",
      );
    },
  },
  {
    name: "ssh-agent-shared",
    description: "bind the shared host ssh-agent socket explicitly",
    locked: false,
    rwBinds: true,
    expand(ctx) {
      ctx.addArgs("ssh-agent-shared", agentParentArgs(ctx.facts.sharedAgentSocket));
      ctx.addBind(ctx.facts.sharedAgentSocket, ctx.facts.sharedAgentSocket, "rw", "ssh-agent-shared");
    },
  },
  {
    name: "jail-channel",
    description: "daemon files and the runtime socket channel",
    locked: true,
    rwBinds: false,
    expand(ctx) {
      ctx.addArgs("jail-channel", ["--dir", "/jail-tools"]);
      ctx.addBind(ctx.facts.daemonFile, "/jail-tools/daemon.ts", "ro", "jail-channel");
      ctx.addBind(ctx.facts.daemonSiblingFile, "/jail-tools/jail-path.ts", "ro", "jail-channel");
    },
  },
  {
    name: "bash-exec",
    description: "bash and user_bash run inside the jail (shown, no toggle in v1)",
    locked: true,
    rwBinds: false,
    expand() {},
  },
  {
    name: NO_JAIL_UNIT,
    description: "no jail for the Superbot home session; tools run on the host",
    locked: true,
    rwBinds: false,
    expand() {},
  },
];

for (const unit of UNIT_CATALOG) Object.freeze(unit);
Object.freeze(UNIT_CATALOG);

export const UNIT_NAMES: string[] = UNIT_CATALOG.map((unit) => unit.name);
// The no-jail unit is locked in its own session (the menu and catalog say
// so), but it is not in LOCKED_UNITS: a jailed session must not fail the
// locked-on check for a unit it never selects. validateSelection and the
// widening check refuse it there instead.
export const LOCKED_UNITS: string[] = UNIT_CATALOG.filter(
  (unit) => unit.locked && unit.name !== NO_JAIL_UNIT,
).map((unit) => unit.name);

export function unitDef(name: string): UnitDef | null {
  return UNIT_CATALOG.find((unit) => unit.name === name) ?? null;
}

export function isLockedUnit(name: string): boolean {
  return unitDef(name)?.locked ?? false;
}

/** The built-in default selection. This is the unit set host.ts built before
 * named units existed, with ssh-agent-shared included explicitly instead of
 * as a silent fallback. */
export function defaultSelection(): string[] {
  return UNIT_NAMES.filter((name) => name !== NO_JAIL_UNIT);
}

let envSelectionCache: { read: boolean; selection: string[] | null } = { read: false, selection: null };

/** Read JAIL_TOOLS_PROFILE_UNITS once per process, at session-start call
 * time, and delete it from the process env so no child inherits the
 * selection text. The parsed value stays cached at module level. Pi
 * creates a fresh extension instance for /new, /resume, /fork, and reload
 * in the same process, and a later instance must reuse the launch
 * selection instead of rereading a deleted env var and widening to the
 * default. Returns null when the variable was unset at the first read. */
export function consumeEnvSelection(): string[] | null {
  if (!envSelectionCache.read) {
    envSelectionCache.read = true;
    if (ENV_UNITS_VAR in process.env) {
      const raw = process.env[ENV_UNITS_VAR] ?? "";
      delete process.env[ENV_UNITS_VAR];
      const trimmed = raw.trim();
      envSelectionCache.selection = trimmed
        ? trimmed.split(",").map((entry) => entry.trim()).filter(Boolean)
        : [];
    }
  }
  return envSelectionCache.selection ? [...envSelectionCache.selection] : null;
}

export function agentChoiceOf(selection: readonly string[]): AgentChoice {
  const dedicated = selection.includes("ssh-agent-dedicated");
  const shared = selection.includes("ssh-agent-shared");
  if (dedicated && shared) return "dedicated+shared";
  if (dedicated) return "dedicated";
  if (shared) return "shared";
  return "off";
}

/** Validate a selection and return it in catalog order. Throws a policy
 * error that names the jail, through the same fail-closed path as startup. */
export function validateSelection(selection: readonly string[]): string[] {
  const unknown = selection.filter((name) => !unitDef(name));
  if (unknown.length > 0) {
    throw policyError(
      `unknown jail permission unit${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")} in selection; valid units are ${UNIT_NAMES.join(", ")}`,
    );
  }
  const chosen = new Set(selection);
  if (chosen.has(NO_JAIL_UNIT)) {
    if (chosen.size !== 1) {
      throw policyError(
        `unit ${NO_JAIL_UNIT} runs with no jail at all and cannot combine with jail units; use it on its own`,
      );
    }
    return [NO_JAIL_UNIT];
  }
  if (chosen.has("dns-resolv-try") && !chosen.has("network")) {
    throw policyError("unit dns-resolv-try requires unit network; add network or remove dns-resolv-try");
  }
  if (!chosen.has("workspace-rw")) {
    throw policyError("unit workspace-rw is required in v1; a jailed session cannot run without the workspace bind");
  }
  if (!chosen.has("base")) {
    throw policyError("unit base is required; it holds the tmpfs mounts and the runtime bind");
  }
  return UNIT_NAMES.filter((name) => chosen.has(name));
}

export function resolveUnits(
  selection: readonly string[],
  facts: ResolveFacts,
  source: SelectionSource = "default",
): ResolvedPermissions {
  const units = validateSelection(selection);
  const binds: ResolvedBind[] = [];
  const extraArgsByUnit: ExtraArgs[] = [];
  let boundFilesCache: RawBind[] | null = null;
  let fixedBindsCache: RawBind[] | null = null;
  const ctx: ExpandCtx = {
    facts,
    addBind(host, guest, mode, unit) {
      binds.push(Object.freeze({ host, guest, mode, unit }));
    },
    addArgs(unit, args) {
      if (args.length > 0) extraArgsByUnit.push(Object.freeze({ unit, args: Object.freeze([...args]) }));
    },
    boundFilesOnce() {
      if (boundFilesCache === null) boundFilesCache = facts.boundFiles();
      return boundFilesCache;
    },
    fixedBindsOnce() {
      if (fixedBindsCache === null) fixedBindsCache = facts.fixedBinds();
      return fixedBindsCache;
    },
  };
  for (const unit of UNIT_CATALOG) {
    if (units.includes(unit.name)) unit.expand(ctx);
  }
  const extraBwrapArgs = extraArgsByUnit.flatMap((entry) => [...entry.args]);
  const resolved: ResolvedPermissions = {
    selection: Object.freeze([...units]),
    source,
    binds: Object.freeze(binds),
    extraBwrapArgs: Object.freeze(extraBwrapArgs),
    extraArgsByUnit: Object.freeze(extraArgsByUnit),
    network: units.includes("network"),
    agentRequested: agentChoiceOf(units),
  };
  return Object.freeze(resolved);
}

/** Guest paths the daemon guard may allow: every resolved bind guest plus
 * the base roots /tmp, /dev, and /proc. Nothing broader. */
export function daemonGuardRoots(resolved: ResolvedPermissions): string[] {
  const roots = new Set<string>(["/tmp", "/dev", "/proc"]);
  for (const bind of resolved.binds) roots.add(bind.guest);
  return [...roots];
}
