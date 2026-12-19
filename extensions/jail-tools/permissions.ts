/**
 * Named, composable jail permission units for jail-tools.
 *
 * Layer 1 is a set of leaf combinators. A Permission folds over a JailState
 * that holds bwrap argv tokens, an env map, and a side
 * record of binds. The argv is the source for the bwrap spawn. The side
 * record exists because the daemon guard roots and the /jail view need host
 * and guest paths, which argv strings cannot feed. The side record only
 * feeds the guard and the view.
 *
 * Layer 2 is the named units. Each unit is built only from leaves and keeps
 * its name, description, locked flag, and rwBinds flag. Fact-bound units
 * take the existing ResolveFacts at resolve time. host.ts supplies the
 * facts as plain arrays built once per resolution.
 *
 * resolveUnits folds the selected units in catalog order into one frozen
 * ResolvedPermissions. index.ts renders /jail and validates /jail-edit from
 * the same resolved value or from validateSelection. config.ts holds the
 * per-identity profiles built on these units.
 */
import os from "node:os";
import path from "node:path";

/** The host home directory, derived from the OS user database. */
export function hostHomeDir(): string {
  try {
    return os.userInfo().homedir;
  } catch {
    return os.homedir();
  }
}

/** The host username, derived from the OS user database. */
export function hostUsername(): string {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER || "jail";
  }
}

export const GUEST_WORKSPACE = "/workspace";
export const GUEST_HOME = hostHomeDir();
export const RUNTIME_GUEST = "/run/jail-tools";
/** Cap for the guest /tmp tmpfs, 256 MiB. bubblewrap --size sets the size
 * of the next --tmpfs mount. */
export const TMP_SIZE_BYTES = 256 * 1024 * 1024;
export const ENV_UNITS_VAR = "JAIL_TOOLS_PROFILE_UNITS";
export const AGENT_SOCKET_NAME = "agent.sock";

export type BindMode = "ro" | "rw";
export type AgentChoice = "dedicated" | "shared" | "dedicated+shared" | "off";
export type SelectionSource = "env" | "default" | "session" | "identity";

/** The session identity kinds host.ts classifyIdentity derives. One
 * definition lives here so config.ts profiles and host.ts cannot drift. */
export type IdentityKind = "passthrough" | "bot" | "worker";

/** The named permission for a session that runs with no jail at all. A
 * Superbot home session with passthrough identity gets this unit and no
 * other unit. It expands to no binds and no bwrap args. host.ts refuses to
 * start a jail for it, and index.ts refuses to honour it for a session
 * classifyIdentity did not classify as passthrough. */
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

/** Facts host.ts knows about this host and this session. host.ts builds
 * each list once per resolution and passes plain arrays. */
export interface ResolveFacts {
  localCwd: string;
  runtimeDir: string;
  daemonFile: string;
  daemonSiblingFile: string;
  /** Host path of the ssh-agent socket that actually runs, or an empty
   * string when no agent runs. host.ts sets the agent up before resolving
   * and passes the running socket and unit through these two fields, so
   * the resolved argv records the bind that runs. */
  agentSocket: string;
  agentUnit: string | null;
  boundFiles: RawBind[];
  fixedBinds: RawBind[];
  skillsBinds: RawBind[];
  linkedGitBinds: RawBind[];
  /** Read-only binds over git metadata. selectionPermission emits them
   * after every unit whenever workspace-rw is selected, so they mount on
   * top of all read-write binds. */
  protectedGitBinds: RawBind[];
  /** Guest paths that get an empty tmpfs mount in the same late step,
   * for git hooks dirs the host repo does not have. */
  protectedGitTmpfs: string[];
  /** Host path of a symlinked workspace .git entry, or null. A symlinked
   * entry cannot be its own mountpoint, so selectionPermission refuses
   * startup for it when workspace-rw is selected. */
  gitSymlinkEntry: string | null;
  /** Host files and dirs gitbinds pre-created for placeholder binds,
   * with the exact content recorded. host.ts removes a tracked file at
   * shutdown only when lstat shows a regular non-symlink file with
   * exactly the recorded content, and a tracked dir only when it is
   * still empty. User files at those paths stay untouched. */
  ownedArtifacts: OwnedPlaceholder[];
}

export interface OwnedPlaceholder {
  path: string;
  kind: "file" | "dir";
  content: string;
  /** Identity from lstat at creation. Cleanup requires dev, ino, and
   * ctimeMs to still match, so a same-content replacement file with a
   * new inode survives shutdown. */
  dev: number;
  ino: number;
  ctimeMs: number;
}

export interface ExtraArgs {
  unit: string;
  args: readonly string[];
}

/** Mutable bucket used while a resolution folds. resolveUnits freezes
 * copies into the public ExtraArgs shape. */
interface MutableExtraArgs {
  unit: string;
  args: string[];
}

export interface ResolvedPermissions {
  selection: readonly string[];
  source: SelectionSource;
  binds: readonly ResolvedBind[];
  argv: readonly string[];
  env: readonly (readonly [string, string])[];
  extraBwrapArgs: readonly string[];
  extraArgsByUnit: readonly ExtraArgs[];
  network: boolean;
  agentRequested: AgentChoice;
}

function policyError(message: string): Error {
  return new Error(`jail-tools: confinement error in jail "jail-tools": ${message}`);
}

// Layer 1, leaves. A Permission folds over one JailState.

export interface JailState {
  args: string[];
  env: Map<string, string>;
  binds: ResolvedBind[];
  unit: string;
  extraArgsByUnit: MutableExtraArgs[];
}

export type Permission = (state: JailState) => void;

/** The initial state for one resolution. compose folds permissions over it
 * in order. */
export function reset(): JailState {
  return {
    args: [],
    env: new Map(),
    binds: [],
    unit: "",
    extraArgsByUnit: [],
  };
}

function pushArgs(state: JailState, tokens: readonly string[]): void {
  state.args.push(...tokens);
  if (!state.unit || tokens.length === 0) return;
  let bucket = state.extraArgsByUnit.find((entry) => entry.unit === state.unit);
  if (!bucket) {
    bucket = { unit: state.unit, args: [] };
    state.extraArgsByUnit.push(bucket);
  }
  bucket.args.push(...tokens);
}

function pushBind(state: JailState, flag: string, from: string, to: string, mode: BindMode): void {
  state.args.push(flag, from, to);
  state.binds.push(Object.freeze({ host: from, guest: to, mode, unit: state.unit }));
}

/** Append exact argv tokens. */
export function rawArgs(...tokens: string[]): Permission {
  return (state) => pushArgs(state, tokens);
}

export function roBind(from: string, to: string): Permission {
  return (state) => pushBind(state, "--ro-bind", from, to, "ro");
}

export function rwBind(from: string, to: string): Permission {
  return (state) => pushBind(state, "--bind", from, to, "rw");
}

/** Mount a tmpfs at p. When sizeBytes is given, emit --size before the
 * --tmpfs token, which sets the size of the next tmpfs mount. */
export function tmpfs(p: string, sizeBytes?: number): Permission {
  return (state) =>
    pushArgs(state, sizeBytes === undefined ? ["--tmpfs", p] : ["--size", String(sizeBytes), "--tmpfs", p]);
}

export function dir(p: string): Permission {
  return (state) => pushArgs(state, ["--dir", p]);
}

export const proc: Permission = (state) => pushArgs(state, ["--proc", "/proc"]);
export const dev: Permission = (state) => pushArgs(state, ["--dev", "/dev"]);

export const shareNet: Permission = (state) => pushArgs(state, ["--share-net"]);

/** Append --clearenv at this point in the argv, as the base unit does today.
 * Later --setenv pairs from finalizeArgs still apply after it. */
export const clearEnv: Permission = (state) => pushArgs(state, ["--clearenv"]);

/** Tag a permission with a unit name for the duration of its fold. Binds
 * recorded while it runs carry that name, and non-bind tokens land in
 * that unit's extra args bucket. */
export function asUnit(name: string, permission: Permission): Permission {
  return (state) => {
    const previous = state.unit;
    state.unit = name;
    try {
      permission(state);
    } finally {
      state.unit = previous;
    }
  };
}

/** Fold permissions over the state in order. */
export function compose(...permissions: Permission[]): Permission {
  return (state) => {
    for (const permission of permissions) permission(state);
  };
}

/** The env map as --setenv pairs, in the order the vars were first set. */
export function envArgs(state: JailState): string[] {
  const args: string[] = [];
  for (const [name, value] of state.env) args.push("--setenv", name, value);
  return args;
}

/** The full argv for one state. Leaf tokens keep their fold order. Env
 * pairs go last, so a --clearenv earlier in the argv does not wipe them. */
export function finalizeArgs(state: JailState): string[] {
  return [...state.args, ...envArgs(state)];
}

// Layer 2, composites. Named units built only from leaves.

const GIT_CONFIG_GUEST = path.join(GUEST_HOME, ".config", "git", "config");
const SSH_GUEST_DIR = path.join(GUEST_HOME, ".ssh");

function agentParentDirs(guestSocket: string): string[] {
  if (guestSocket.startsWith(RUNTIME_GUEST + "/")) return [];
  const parts = guestSocket.split("/").filter(Boolean);
  parts.pop();
  const dirs: string[] = [];
  let current = "";
  for (const part of parts) {
    current += "/" + part;
    if (current === "/run" || current === RUNTIME_GUEST) continue;
    dirs.push(current);
  }
  return dirs;
}

export function base(facts: ResolveFacts): Permission {
  return compose(
    rawArgs("--unshare-all"),
    clearEnv,
    rawArgs("--die-with-parent"),
    tmpfs("/tmp", TMP_SIZE_BYTES),
    dev,
    proc,
    tmpfs(GUEST_HOME),
    dir(path.join(GUEST_HOME, ".ssh")),
    dir(path.join(GUEST_HOME, ".config")),
    dir(path.join(GUEST_HOME, ".config", "git")),
    dir("/run"),
    dir(RUNTIME_GUEST),
    rwBind(facts.runtimeDir, RUNTIME_GUEST),
  );
}

export function etcRo(facts: ResolveFacts): Permission {
  const binds = facts
    .fixedBinds
    .filter((bind) => bind.guest !== "/nix/store" && bind.guest !== "/etc/resolv.conf")
    .map((bind) => roBind(bind.host, bind.guest));
  return compose(...binds);
}

export function nixStoreRo(facts: ResolveFacts): Permission {
  const binds = facts
    .fixedBinds
    .filter((bind) => bind.guest === "/nix/store")
    .map((bind) => roBind(bind.host, bind.guest));
  return compose(...binds);
}

export const network: Permission = shareNet;

export function dnsResolvTry(facts: ResolveFacts): Permission {
  const binds = facts
    .fixedBinds
    .filter((bind) => bind.guest === "/etc/resolv.conf")
    .map((bind) => roBind(bind.host, bind.guest));
  return compose(...binds);
}

export function workspaceRw(facts: ResolveFacts): Permission {
  return compose(dir(GUEST_WORKSPACE), rwBind(facts.localCwd, GUEST_WORKSPACE));
}

export function gitRw(facts: ResolveFacts): Permission {
  return compose(...facts.linkedGitBinds.map((bind) => rwBind(bind.host, bind.guest)));
}

export function skillsRo(facts: ResolveFacts): Permission {
  return compose(...facts.skillsBinds.map((bind) => roBind(bind.host, bind.guest)));
}

export function sshFilesRo(facts: ResolveFacts): Permission {
  const binds = facts
    .boundFiles
    .filter(
      (bind) =>
        bind.guest !== GIT_CONFIG_GUEST &&
        (bind.guest === SSH_GUEST_DIR || bind.guest.startsWith(SSH_GUEST_DIR + "/")),
    )
    .map((bind) => roBind(bind.host, bind.guest));
  return compose(...binds);
}

export function gitConfigRo(facts: ResolveFacts): Permission {
  const binds = facts
    .boundFiles
    .filter((bind) => bind.guest === GIT_CONFIG_GUEST)
    .map((bind) => roBind(bind.host, bind.guest));
  return compose(...binds);
}

export function sshAgentDedicated(facts: ResolveFacts): Permission {
  if (facts.agentUnit !== "ssh-agent-dedicated" || !facts.agentSocket) return compose();
  return rwBind(facts.agentSocket, path.join(RUNTIME_GUEST, AGENT_SOCKET_NAME));
}

export function sshAgentShared(facts: ResolveFacts): Permission {
  if (facts.agentUnit !== "ssh-agent-shared" || !facts.agentSocket) return compose();
  return compose(
    ...agentParentDirs(facts.agentSocket).map((p) => dir(p)),
    rwBind(facts.agentSocket, facts.agentSocket),
  );
}

export function jailChannel(facts: ResolveFacts): Permission {
  return compose(
    dir("/jail-tools"),
    roBind(facts.daemonFile, "/jail-tools/daemon.ts"),
    roBind(facts.daemonSiblingFile, "/jail-tools/jail-path.ts"),
  );
}

/** The no-jail permission. It expands to nothing. host.ts refuses to start
 * a jail for a selection holding only this unit. */
export const superbotPassthrough: Permission = () => {};

export interface UnitDef {
  name: string;
  description: string;
  locked: boolean;
  rwBinds: boolean;
  build(facts: ResolveFacts): Permission;
}

export const UNIT_CATALOG: UnitDef[] = [
  {
    name: "base",
    description: "tmpfs /tmp, /dev, /proc, guest home dirs, and the runtime bind",
    locked: true,
    rwBinds: true,
    build: base,
  },
  {
    name: "etc-ro",
    description: "read-only /etc/passwd, group, nsswitch.conf, hosts, and CA certificates",
    locked: false,
    rwBinds: false,
    build: etcRo,
  },
  {
    name: "nix-store-ro",
    description: "read-only host nix store",
    locked: false,
    rwBinds: false,
    build: nixStoreRo,
  },
  {
    name: "network",
    description: "share the host network namespace",
    locked: false,
    rwBinds: false,
    build: () => network,
  },
  {
    name: "dns-resolv-try",
    description: "try to bind the host resolv.conf read-only (needs network)",
    locked: false,
    rwBinds: false,
    build: dnsResolvTry,
  },
  {
    name: "workspace-rw",
    description: "read-write bind of the workspace at /workspace",
    locked: true,
    rwBinds: true,
    build: workspaceRw,
  },
  {
    name: "git-rw",
    description: "read-write binds for git dirs, with git config and hooks bound read-only on top",
    locked: false,
    rwBinds: true,
    build: gitRw,
  },
  {
    name: "skills-ro",
    description: "read-only bind of the agent skills directory",
    locked: false,
    rwBinds: false,
    build: skillsRo,
  },
  {
    name: "ssh-files-ro",
    description: "read-only ssh config, known_hosts, and public keys",
    locked: false,
    rwBinds: false,
    build: sshFilesRo,
  },
  {
    name: "git-config-ro",
    description: "read-only host git config",
    locked: false,
    rwBinds: false,
    build: gitConfigRo,
  },
  {
    name: "ssh-agent-dedicated",
    description: "per-session ssh-agent holding only the configured keys; falls back to the shared agent only when ssh-agent-shared is also selected",
    locked: false,
    rwBinds: true,
    build: sshAgentDedicated,
  },
  {
    name: "ssh-agent-shared",
    description: "bind the shared host ssh-agent socket explicitly; also the fallback when both agent units are selected and the dedicated agent cannot load its keys",
    locked: false,
    rwBinds: true,
    build: sshAgentShared,
  },
  {
    name: "jail-channel",
    description: "daemon files and the runtime socket channel",
    locked: true,
    rwBinds: false,
    build: jailChannel,
  },
  {
    name: NO_JAIL_UNIT,
    description: "no jail for the Superbot home session; tools run on the host",
    locked: true,
    rwBinds: false,
    build: () => superbotPassthrough,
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

/** The built-in default selection. Every unit except the no-jail unit and
 * ssh-agent-shared. Dedicated is the default agent path, and shared is an
 * explicit opt-in through env selection or /jail-edit. config.ts uses this
 * for the worker profile. */
export function defaultSelection(): string[] {
  return UNIT_NAMES.filter((name) => name !== NO_JAIL_UNIT && name !== "ssh-agent-shared");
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
  if (!chosen.has("base")) {
    throw policyError("unit base is required; it holds the tmpfs mounts and the runtime bind");
  }
  return UNIT_NAMES.filter((name) => chosen.has(name));
}

/** The Permission for one validated selection, folded in catalog order. */
export function selectionPermission(facts: ResolveFacts, selection: readonly string[]): Permission {
  const units = validateSelection(selection);
  const parts: Permission[] = [];
  for (const unit of UNIT_CATALOG) {
    if (!units.includes(unit.name)) continue;
    parts.push(asUnit(unit.name, unit.build(facts)));
  }
  // Protected git metadata binds last, after every read-write bind, and
  // whenever workspace-rw is selected, whether or not git-rw is selected.
  // That ordering mounts the read-only binds on top of the workspace and
  // git dir binds. Missing hooks dirs get a guest tmpfs in the same step
  // so guest writes never reach the host.
  if (units.includes("workspace-rw")) {
    if (facts.gitSymlinkEntry !== null) {
      throw policyError(
        `symlinked .git entry at ${facts.gitSymlinkEntry} in workspace ${facts.localCwd} cannot be protected as a mountpoint; refusing to start the jail`,
      );
    }
    const late: Permission[] = [];
    if (!units.includes("git-rw")) {
      // Scope guard: with git-rw off, only the workspace .git entry pair
      // binds read-write as its own mountpoint. External gitdir and
      // commonDir pairs stay unbound. With git-rw selected, the git-rw
      // unit emits every pair and protected binds mount over them below.
      const entryPair = facts.linkedGitBinds.find((bind) => bind.guest === "/workspace/.git");
      if (entryPair) late.push(rwBind(entryPair.host, entryPair.guest));
    }
    late.push(...facts.protectedGitBinds.map((bind) => roBind(bind.host, bind.guest)));
    late.push(...facts.protectedGitTmpfs.map((guest) => tmpfs(guest)));
    parts.push(asUnit("workspace-rw", compose(...late)));
  }
  return compose(...parts);
}

export function resolveUnits(
  selection: readonly string[],
  facts: ResolveFacts,
  source: SelectionSource = "default",
): ResolvedPermissions {
  const units = validateSelection(selection);
  const state = reset();
  selectionPermission(facts, units)(state);
  const extraArgsByUnit = state.extraArgsByUnit.map((entry) =>
    Object.freeze({ unit: entry.unit, args: Object.freeze([...entry.args]) }),
  );
  const extraBwrapArgs = extraArgsByUnit.flatMap((entry) => [...entry.args]);
  const env = [...state.env.entries()].map(([name, value]) => Object.freeze<[string, string]>([name, value]));
  const resolved: ResolvedPermissions = {
    selection: Object.freeze([...units]),
    source,
    binds: Object.freeze(state.binds),
    argv: Object.freeze(finalizeArgs(state)),
    env: Object.freeze(env),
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
