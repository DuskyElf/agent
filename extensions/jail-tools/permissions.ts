/**
 * Named, composable jail permission units for jail-tools.
 *
 * Layer 1 is a set of leaf combinators. A Permission folds over a JailState
 * that holds bwrap argv tokens, an env map, an includedOnce set, and a side
 * record of binds. The argv is the source for the bwrap spawn. The side
 * record exists because the daemon guard roots and the /jail view need host
 * and guest paths, which argv strings cannot feed. The side record only
 * feeds the guard and the view.
 *
 * Layer 2 is the named units. Each unit is built only from leaves and keeps
 * its name, description, locked flag, and rwBinds flag. Fact-bound units
 * take the existing ResolveFacts at resolve time. host.ts supplies the
 * facts and calls each fact callback at most once per resolveUnits call.
 *
 * resolveUnits folds the selected units in catalog order into one frozen
 * ResolvedPermissions. index.ts renders /jail and validates /jail-edit from
 * the same resolved value or from validateSelection. config.ts holds the
 * per-identity profiles built on these units.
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
  argv: readonly string[];
  /** Indices into argv where the ssh-agent bind triples start, recorded
   * during resolution. host.ts removes exactly those ranges and puts the
   * agent bind that runs at the first one. */
  agentBindArgvIndices: readonly number[];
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
  includedOnce: Set<string>;
  binds: ResolvedBind[];
  unit: string;
  extraArgsByUnit: ExtraArgs[];
  agentBindIndices: number[];
}

export type Permission = (state: JailState) => void;

/** The initial state for one resolution. compose folds permissions over it
 * in order. */
export function reset(): JailState {
  return {
    args: [],
    env: new Map(),
    includedOnce: new Set(),
    binds: [],
    unit: "",
    extraArgsByUnit: [],
    agentBindIndices: [],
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
  if (state.unit === "ssh-agent-dedicated" || state.unit === "ssh-agent-shared") {
    state.agentBindIndices.push(state.args.length);
  }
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

export function tryRoBind(from: string, to: string): Permission {
  return (state) => pushBind(state, "--ro-bind-try", from, to, "ro");
}

/** bwrap has no --rw-bind-try flag. The try form for a read-write bind is
 * --bind-try, which ignores a missing source the same way. */
export function tryRwBind(from: string, to: string): Permission {
  return (state) => pushBind(state, "--bind-try", from, to, "rw");
}

export function tmpfs(p: string): Permission {
  return (state) => pushArgs(state, ["--tmpfs", p]);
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

/** Record one env var. finalizeArgs emits it as a --setenv pair. */
export function setEnv(name: string, value: string): Permission {
  return (state) => {
    state.env.set(name, value);
  };
}

/** Prepend one directory to env PATH, as jail.nix addPath does. */
export function addPath(p: string): Permission {
  return (state) => {
    const current = state.env.get("PATH");
    state.env.set("PATH", current ? `${p}:${current}` : p);
  };
}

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

/** Apply a permission only the first time per resolution. Later folds with
 * the same key add nothing. */
export function includeOnce(key: string, permission: Permission): Permission {
  return (state) => {
    if (state.includedOnce.has(key)) return;
    state.includedOnce.add(key);
    permission(state);
  };
}

/** The env map as --setenv pairs, in the order the vars were first set. */
export function envArgs(state: JailState): string[] {
  const args: string[] = [];
  for (const [name, value] of state.env) args.push("--setenv", name, value);
  return args;
}

function guestParentDirs(guest: string): string[] {
  const parts = guest.split("/").filter(Boolean);
  parts.pop();
  const dirs: string[] = [];
  let current = "";
  for (const part of parts) {
    current += "/" + part;
    dirs.push(current);
  }
  return dirs;
}

function hasDirTokenBefore(args: readonly string[], at: number, p: string): boolean {
  for (let i = 0; i + 1 < at; i++) {
    if (args[i] === "--dir" && args[i + 1] === p) return true;
  }
  return false;
}

/** Return argv with the bind triples at the recorded indices removed and
 * the replacement bind triple inserted at the first recorded index, plus
 * the index where that triple starts. No other token moves, so a
 * duplicate triple elsewhere survives. With no recorded indices the
 * replacement goes at the end. A null replacement only removes and
 * reports bindIndex -1. Any --dir token for a guest parent of the
 * replacement that does not already appear before the insertion point is
 * emitted immediately before the replacement triple, shallowest first,
 * because a bind needs its guest parent chain to exist. Indices come
 * from resolution state, never from string matching over argv. */
export function replaceBindTriples(
  argv: readonly string[],
  indices: readonly number[],
  replacement: { host: string; guest: string } | null,
): { argv: string[]; bindIndex: number } {
  const args = [...argv];
  const descending = [...indices].sort((a, b) => b - a);
  for (const at of descending) args.splice(at, 3);
  if (!replacement) return { argv: args, bindIndex: -1 };
  const at = indices.length > 0 ? Math.min(...indices) : args.length;
  const missing = guestParentDirs(replacement.guest).filter((p) => !hasDirTokenBefore(args, at, p));
  const tokens: string[] = [];
  for (const p of missing) tokens.push("--dir", p);
  tokens.push("--bind", replacement.host, replacement.guest);
  args.splice(at, 0, ...tokens);
  return { argv: args, bindIndex: at + missing.length * 2 };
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
    tmpfs("/tmp"),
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
    .fixedBinds()
    .filter((bind) => bind.guest !== "/nix/store" && bind.guest !== "/etc/resolv.conf")
    .map((bind) => roBind(bind.host, bind.guest));
  return compose(...binds);
}

export function nixStoreRo(facts: ResolveFacts): Permission {
  const binds = facts
    .fixedBinds()
    .filter((bind) => bind.guest === "/nix/store")
    .map((bind) => roBind(bind.host, bind.guest));
  return compose(...binds);
}

export const network: Permission = shareNet;

export function dnsResolvTry(facts: ResolveFacts): Permission {
  const binds = facts
    .fixedBinds()
    .filter((bind) => bind.guest === "/etc/resolv.conf")
    .map((bind) => roBind(bind.host, bind.guest));
  return compose(...binds);
}

export function workspaceRw(facts: ResolveFacts): Permission {
  return compose(dir(GUEST_WORKSPACE), rwBind(facts.localCwd, GUEST_WORKSPACE));
}

/** Read-only workspace bind for profiles that must not write. Not a catalog
 * unit. validateSelection still requires workspace-rw for a jailed unit
 * selection. */
export function workspaceRo(facts: ResolveFacts): Permission {
  return compose(dir(GUEST_WORKSPACE), roBind(facts.localCwd, GUEST_WORKSPACE));
}

export function gitRw(facts: ResolveFacts): Permission {
  return compose(...facts.linkedGitBinds().map((bind) => rwBind(bind.host, bind.guest)));
}

/** Read-only git binds for profiles that must not write. Not a catalog unit. */
export function gitRo(facts: ResolveFacts): Permission {
  return compose(...facts.linkedGitBinds().map((bind) => roBind(bind.host, bind.guest)));
}

export function skillsRo(facts: ResolveFacts): Permission {
  return compose(...facts.skillsBinds().map((bind) => roBind(bind.host, bind.guest)));
}

export function sshFilesRo(facts: ResolveFacts): Permission {
  const binds = facts
    .boundFiles()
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
    .boundFiles()
    .filter((bind) => bind.guest === GIT_CONFIG_GUEST)
    .map((bind) => roBind(bind.host, bind.guest));
  return compose(...binds);
}

export function sshAgentDedicated(facts: ResolveFacts): Permission {
  return rwBind(
    path.join(facts.runtimeDir, AGENT_SOCKET_NAME),
    path.join(RUNTIME_GUEST, AGENT_SOCKET_NAME),
  );
}

export function sshAgentShared(facts: ResolveFacts): Permission {
  return compose(
    ...agentParentDirs(facts.sharedAgentSocket).map((p) => dir(p)),
    rwBind(facts.sharedAgentSocket, facts.sharedAgentSocket),
  );
}

export function jailChannel(facts: ResolveFacts): Permission {
  return compose(
    dir("/jail-tools"),
    roBind(facts.daemonFile, "/jail-tools/daemon.ts"),
    roBind(facts.daemonSiblingFile, "/jail-tools/jail-path.ts"),
  );
}

/** Shown in /jail as today. It expands to no argv tokens. */
export const bashExec: Permission = () => {};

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
    description: "read-only /etc/passwd, group, nsswitch.conf, and hosts",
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
    description: "read-write binds for linked-worktree git dirs",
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
    description: "per-session ssh-agent holding only the configured keys",
    locked: false,
    rwBinds: true,
    build: sshAgentDedicated,
  },
  {
    name: "ssh-agent-shared",
    description: "bind the shared host ssh-agent socket explicitly",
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
    name: "bash-exec",
    description: "bash and user_bash run inside the jail (shown, no toggle in v1)",
    locked: true,
    rwBinds: false,
    build: () => bashExec,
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

export function isLockedUnit(name: string): boolean {
  return unitDef(name)?.locked ?? false;
}

/** The built-in default selection. This is the unit set host.ts built before
 * named units existed, with ssh-agent-shared included explicitly instead of
 * as a silent fallback. config.ts uses it for the worker profile. */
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

/** Wrap facts so each list callback runs at most once per resolution, even
 * when several units read the same list. Profile compositions that build
 * from facts directly must go through this wrapper too. */
export function cachedFacts(facts: ResolveFacts): ResolveFacts {
  let boundFilesCache: RawBind[] | null = null;
  let fixedBindsCache: RawBind[] | null = null;
  let skillsBindsCache: RawBind[] | null = null;
  let linkedGitBindsCache: RawBind[] | null = null;
  return {
    ...facts,
    boundFiles() {
      if (boundFilesCache === null) boundFilesCache = facts.boundFiles();
      return boundFilesCache;
    },
    fixedBinds() {
      if (fixedBindsCache === null) fixedBindsCache = facts.fixedBinds();
      return fixedBindsCache;
    },
    skillsBinds() {
      if (skillsBindsCache === null) skillsBindsCache = facts.skillsBinds();
      return skillsBindsCache;
    },
    linkedGitBinds() {
      if (linkedGitBindsCache === null) linkedGitBindsCache = facts.linkedGitBinds();
      return linkedGitBindsCache;
    },
  };
}

/** The Permission for one validated selection, folded in catalog order. */
export function selectionPermission(facts: ResolveFacts, selection: readonly string[]): Permission {
  const units = validateSelection(selection);
  const cached = cachedFacts(facts);
  const parts: Permission[] = [];
  for (const unit of UNIT_CATALOG) {
    if (!units.includes(unit.name)) continue;
    parts.push(asUnit(unit.name, unit.build(cached)));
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
    agentBindArgvIndices: Object.freeze([...state.agentBindIndices]),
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
