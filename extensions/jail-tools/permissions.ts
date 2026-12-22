/** Generic jail permission engine for jail-tools.
 *
 * Layer 1 is leaves that emit raw argv tokens, bind records, and env
 * pairs over a JailState. Layer 2 is named composites built only from
 * leaves and compose. resolvePermission folds one composed permission
 * into a frozen resolved value: binds with unit tags for the path
 * mapper and daemon guard, argv for the spawn, env pairs, and extra
 * args by unit tag. This file knows nothing about profiles, identities,
 * or selections. config.ts composes profiles from these combinators.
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
export const AGENT_SOCKET_NAME = "agent.sock";

export type BindMode = "ro" | "rw";
export type AgentChoice = "dedicated" | "shared" | "dedicated+shared" | "off";
export type SelectionSource = "env" | "default" | "session" | "identity";
/** Which agent socket bind runs, decided by config.ts from the running
 * agent mode. The engine compares this kind, never a grant label. */
export type AgentBindKind = "dedicated" | "shared";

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
   * and passes the running socket and bind kind through these two fields,
   * so the resolved argv records the bind that runs. */
  agentSocket: string;
  agentBind: AgentBindKind | null;
  /** Host paths of the Orca runtime metadata file and the unix socket it
   * names, or empty strings when host.ts found neither. host.ts reads the
   * metadata at jail start and passes both paths through these fields,
   * the same shape as the agent facts. The guest binds land at the same
   * absolute paths. */
  orcaRuntimeFile: string;
  orcaSocket: string;
  /** Host and guest paths of Puck's single credential env file, or null
   * when this session is not Puck's bot session or the host file is
   * absent. host.ts sets it from the config-owned Puck identity
   * decision, so the bind lands read-only at the same absolute path. */
  puckPdsEnvBind: RawBind | null;
  /** Shared Ardia browser facts, or null when host.ts found no usable
   * shared clean-profile instance or no CLI binary beside its core. */
  ardiaBrowser: ArdiaBrowserFact | null;
  /** Host-only file holding the currently validated Ardia endpoint,
   * or an empty string when no endpoint channel runs. host.ts creates
   * it empty host-side before spawn, outside every guest bind, and
   * updates that same inode in place; the ardia-browser composite
   * ro-binds it over the fixed guest path inside the runtime dir. */
  ardiaEndpointFile: string;
  boundFiles: RawBind[];
  fixedBinds: RawBind[];
  skillsBinds: RawBind[];
  linkedGitBinds: RawBind[];
  /** Read-only binds over git metadata. The workspace grant emits them
   * after its read-write binds, so they mount on top of all read-write binds. */
  protectedGitBinds: RawBind[];
  /** Guest paths that get an empty tmpfs mount in the same late step,
   * for git hooks dirs the host repo does not have. */
  protectedGitTmpfs: string[];
  /** Host path of a symlinked workspace .git entry, or null. A symlinked
   * entry cannot be its own mountpoint, so the workspace grant refuses
   * startup for it when that grant is selected. */
  gitSymlinkEntry: string | null;
  /** Host files and dirs gitbinds pre-created for placeholder binds,
   * with the exact content recorded. host.ts removes a tracked file at
   * shutdown only when lstat shows a regular non-symlink file with
   * exactly the recorded content, and a tracked dir only when it is
   * still empty. User files at those paths stay untouched. */
  ownedArtifacts: OwnedPlaceholder[];
}

export interface ArdiaBrowserFact {
  /** Host dir holding the ardia launcher and ardia-core beside it. */
  binDir: string;
  /** Host path of the shared Ardia app binary the host starts when no
   * live shared instance answers, or an empty string when no app
   * binary resolved. The official app output ships bin/ardia with no
   * ardia-core beside it, which is how host resolution tells it from
   * the CLI dirs. JAIL_TOOLS_ARDIA_APP_BIN overrides for tests. */
  appBin: string;
  /** Host shared data dir. The guest binds land at this same path. */
  dataDir: string;
  /** Host path of the shared instance control socket, or an empty
   * string when the shared app is not running. */
  controlSocket: string;
  /** Host Browse dir the CLI daemon writes under the data dir, or an
   * empty string when it does not exist yet. */
  browseDir: string;
  /** Token-gated DevTools ws endpoint of the shared instance as
   * validated at jail start, rebuilt host-side from the app's control
   * file, or an empty string when host resolution could not positively
   * validate it. The guest CLI checks the app pid with kill(pid, 0)
   * before it ever connects, which always fails for a host pid seen
   * from the guest pid namespace, so the plain control-file path can
   * never work in a jail. An explicit ARDIA_WS endpoint skips that
   * check and connects directly, and the token is what the DevTools
   * server demands: a bare --ws or --port handshake is rejected.
   * The guest never receives this value as a jail-start env pair: the
   * host rewrites it into a host-only endpoint file that ro-binds
   * over the fixed guest path in the runtime dir, refreshed ahead of
   * host daemon requests (throttled, at most once per throttle
   * window; the daemon ardiaWs op itself triggers no host refresh),
   * and the guest ardia launcher shim reads the file back through
   * the jail daemon at CLI invocation time, so an app started after
   * the jail still earns its endpoint with no restart. When no live
   * shared instance answers, that same host refresh first starts the
   * one shared instance host-side (transient ardia-shared-instance
   * systemd user unit running the fact's appBin against the shared
   * data dir) and waits bounded for its endpoint, so a guest CLI
   * invocation through a tool call starts the app with no
   * coordinator in the loop and never spawns its own app core in the
   * jail. This field only seeds that file at start. */
  wsUrl: string;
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

/** Mutable bucket used while a resolution folds. resolvePermission freezes
 * copies into the public ExtraArgs shape. */
interface MutableExtraArgs {
  unit: string;
  args: string[];
}

export interface ResolvedPermissions {
  source: SelectionSource;
  binds: readonly ResolvedBind[];
  argv: readonly string[];
  env: readonly (readonly [string, string])[];
  extraBwrapArgs: readonly string[];
  extraArgsByUnit: readonly ExtraArgs[];
  network: boolean;
  agentRequested: AgentChoice;
}

export function policyError(message: string): Error {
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

/** Set one guest env var. Env pairs finalize after leaf tokens, so a
 * later clearEnv in fold order does not wipe them. */
export function envPair(name: string, value: string): Permission {
  return (state) => {
    state.env.set(name, value);
  };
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

function parentDirs(guestSocket: string): string[] {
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

export const CA_GUEST_PATH = "/etc/ssl/certs/ca-certificates.crt";
export const ENV_GUEST_PATH = "/usr/bin/env";
export const SH_GUEST_PATH = "/bin/sh";

export function etcRo(facts: ResolveFacts): Permission {
  const binds = facts.fixedBinds
    .filter(
      (bind) =>
        bind.guest !== "/nix/store" &&
        bind.guest !== "/etc/resolv.conf" &&
        bind.guest !== CA_GUEST_PATH &&
        bind.guest !== ENV_GUEST_PATH &&
        bind.guest !== SH_GUEST_PATH,
    )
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

/** The host env binary bound read-only at /usr/bin/env, so scripts with an
 * env shebang run in the guest. host.ts resolves the host /usr/bin/env
 * symlink to its store coreutils target, so the source sits under the
 * /nix/store bind that lands before this leaf in the nix-store-ro grant. */
export function usrBinEnvRo(facts: ResolveFacts): Permission {
  const binds = facts.fixedBinds
    .filter((bind) => bind.guest === ENV_GUEST_PATH)
    .map((bind) => roBind(bind.host, bind.guest));
  if (binds.length === 0) return compose();
  return compose(dir("/usr"), dir("/usr/bin"), ...binds);
}

/** The host shell bound read-only at /bin/sh, so scripts with an sh
 * shebang run in the guest. host.ts resolves the host /bin/sh symlink
 * to its store bash-interactive target, so the source sits under the
 * /nix/store bind that lands before this leaf in the nix-store-ro grant. */
export function binShRo(facts: ResolveFacts): Permission {
  const binds = facts.fixedBinds
    .filter((bind) => bind.guest === SH_GUEST_PATH)
    .map((bind) => roBind(bind.host, bind.guest));
  if (binds.length === 0) return compose();
  return compose(dir("/bin"), ...binds);
}

export function dnsResolvTry(facts: ResolveFacts): Permission {
  const binds = facts.fixedBinds
    .filter((bind) => bind.guest === "/etc/resolv.conf")
    .map((bind) => roBind(bind.host, bind.guest));
  return compose(...binds);
}

export function caBundleRo(facts: ResolveFacts): Permission {
  const binds = facts.fixedBinds
    .filter((bind) => bind.guest === CA_GUEST_PATH)
    .map((bind) => roBind(bind.host, bind.guest));
  return compose(...binds);
}

/** The network composite: shared network namespace, resolv.conf, and
 * the CA bundle bind as one permission, so no caller can take name
 * resolution without the namespace it needs. */
export function network(facts: ResolveFacts): Permission {
  return compose(shareNet, dnsResolvTry(facts), caBundleRo(facts));
}

export function workspaceRw(facts: ResolveFacts): Permission {
  if (facts.gitSymlinkEntry !== null) {
    throw policyError(
      `symlinked .git entry at ${facts.gitSymlinkEntry} in workspace ${facts.localCwd} cannot be protected as a mountpoint; refusing to start the jail`,
    );
  }
  // The workspace .git entry pair binds next, as its own mountpoint on
  // top of the workspace bind, and protected metadata binds mount after
  // it so nothing read-write covers them.
  const entryPair = facts.linkedGitBinds.find((bind) => bind.guest === "/workspace/.git");
  return compose(
    dir(GUEST_WORKSPACE),
    rwBind(facts.localCwd, GUEST_WORKSPACE),
    ...(entryPair ? [rwBind(entryPair.host, entryPair.guest)] : []),
    ...facts.protectedGitBinds.map((bind) => roBind(bind.host, bind.guest)),
    ...facts.protectedGitTmpfs.map((guest) => tmpfs(guest)),
  );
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
  if (facts.agentBind !== "dedicated" || !facts.agentSocket) return compose();
  return rwBind(facts.agentSocket, path.join(RUNTIME_GUEST, AGENT_SOCKET_NAME));
}

export function sshAgentShared(facts: ResolveFacts): Permission {
  if (facts.agentBind !== "shared" || !facts.agentSocket) return compose();
  // The fact names the host logging proxy socket inside the runtime dir,
  // never the upstream shared agent socket, so the shared mode binds the
  // proxy at the guest runtime path exactly like the dedicated mode and
  // needs no guest parent dirs for the upstream host path.
  return rwBind(facts.agentSocket, path.join(RUNTIME_GUEST, AGENT_SOCKET_NAME));
}

/** The Orca runtime composite: the metadata file read-only and the unix
 * socket it names, each bound at its own host path in the guest. Both
 * facts must be present, because the CLI needs the file to find the
 * socket and the socket to reach the runtime. */
export function orcaRuntime(facts: ResolveFacts): Permission {
  if (!facts.orcaRuntimeFile || !facts.orcaSocket) return compose();
  return compose(
    ...parentDirs(facts.orcaRuntimeFile).map((p) => dir(p)),
    roBind(facts.orcaRuntimeFile, facts.orcaRuntimeFile),
    ...parentDirs(facts.orcaSocket).map((p) => dir(p)),
    rwBind(facts.orcaSocket, facts.orcaSocket),
  );
}

/** Puck's credential env file, read-only at its host path in the guest.
 * The fact is null for every session that is not Puck's bot session
 * and when the host file is missing, so this composite then emits
 * nothing. The bind is one file only, never its parent directory. */
export function puckPdsEnvRo(facts: ResolveFacts): Permission {
  if (!facts.puckPdsEnvBind) return compose();
  return compose(
    ...parentDirs(facts.puckPdsEnvBind.guest).map((p) => dir(p)),
    roBind(facts.puckPdsEnvBind.host, facts.puckPdsEnvBind.guest),
  );
}

/** Guest dir holding the generated ardia launcher shim, read-only.
 * host.ts prepends it to the guest PATH only when this grant emitted
 * binds, so `ardia` by name lands on the shim, never the real binary. */
export const ARDIA_BIN_GUEST = "/ardia-bin";

/** Guest dir the real ardia CLI bin dir binds at, read-only. The shim
 * execs the real binary from here after setting ARDIA_WS. */
export const ARDIA_REAL_BIN_GUEST = "/ardia-real-bin";

/** File name, inside the host runtime dir, of the generated launcher
 * shim script. host.ts writes it before spawn; the composite binds
 * that one file over the shim dir. */
export const ARDIA_SHIM_NAME = "ardia-shim";

/** File name of the currently validated DevTools endpoint at its
 * fixed guest path inside the runtime dir. The host file itself
 * lives outside every guest bind and ro-binds over this name, so
 * the guest can read it but never write it; host.ts updates the
 * same inode in place (truncates it when validation fails). The
 * in-jail daemon serves its content through the ardiaWs op, which
 * the guest launcher shim calls at CLI invocation time. The daemon
 * mirrors this name as a literal because it imports no host modules. */
export const ARDIA_WS_FILE_NAME = "ardia-ws";

/** The shared Ardia browser composite. The CLI resolves its data dir
 * from ARDIA_DATA_DIR (else the installed app's), its config folder as
 * <data>/config, its control socket as <data>/ArdiaControl.sock, and
 * its browse daemon state under <data>/Browse. The guest shows the
 * shared data dir at its host path, with an empty guest config folder
 * as the synthesized minimal config view, the host Browse dir bound
 * read-write when it exists, and the control socket bound read-write
 * when the shared app runs at jail start. The real CLI bin dir binds
 * read-only at ARDIA_REAL_BIN_GUEST and the host-generated launcher
 * shim binds as ARDIA_BIN_GUEST/ardia on the guest PATH: at CLI
 * invocation time the shim asks the jail daemon for the currently
 * validated DevTools endpoint and exports it as ARDIA_WS for the real
 * CLI only, so the guest CLI connects directly and never runs its
 * host-pid liveness check, which a pid namespace always fails, and
 * an app started after the jail earns its endpoint with no restart.
 * The host-only endpoint file also ro-binds at
 * RUNTIME_GUEST/ARDIA_WS_FILE_NAME, on top of the runtime dir the
 * base grant binds read-write, so the guest can read the endpoint
 * through the daemon but can never write or replace the file the
 * host maintains. No ARDIA_WS env pair is emitted at jail start.
 * Nothing under the owner config dir binds. A null fact emits
 * nothing. */
export function ardiaBrowser(facts: ResolveFacts): Permission {
  const fact = facts.ardiaBrowser;
  if (!fact) return compose();
  const browseGuest = path.join(fact.dataDir, "Browse");
  const parts: Permission[] = [
    dir(ARDIA_BIN_GUEST),
    roBind(path.join(facts.runtimeDir, ARDIA_SHIM_NAME), path.join(ARDIA_BIN_GUEST, "ardia")),
    ...(facts.ardiaEndpointFile ? [roBind(facts.ardiaEndpointFile, path.join(RUNTIME_GUEST, ARDIA_WS_FILE_NAME))] : []),
    dir(ARDIA_REAL_BIN_GUEST),
    roBind(fact.binDir, ARDIA_REAL_BIN_GUEST),
    ...parentDirs(fact.dataDir).map((p) => dir(p)),
    dir(fact.dataDir),
    dir(path.join(fact.dataDir, "config")),
    fact.browseDir ? rwBind(fact.browseDir, browseGuest) : dir(browseGuest),
    envPair("ARDIA_DATA_DIR", fact.dataDir),
  ];
  if (fact.controlSocket) parts.push(rwBind(fact.controlSocket, fact.controlSocket));
  return compose(...parts);
}

export function jailChannel(facts: ResolveFacts): Permission {
  return compose(
    dir("/jail-tools"),
    roBind(facts.daemonFile, "/jail-tools/daemon.ts"),
    roBind(facts.daemonSiblingFile, "/jail-tools/jail-path.ts"),
  );
}

/** Options for resolvePermission. */
export interface ResolveOptions {
  source?: SelectionSource;
  agentRequested?: AgentChoice;
}

/** Fold one composed permission over the facts into the frozen resolved
 * shape. The caller composed the permission and already set the agent
 * up through the facts, so binds and argv record the agent bind that
 * runs in this one pass. */
export function resolvePermission(
  permission: Permission,
  facts: ResolveFacts,
  options: ResolveOptions = {},
): ResolvedPermissions {
  const state = reset();
  permission(state);
  const extraArgsByUnit = state.extraArgsByUnit.map((entry) =>
    Object.freeze({ unit: entry.unit, args: Object.freeze([...entry.args]) }),
  );
  const env = [...state.env.entries()].map(([name, value]) => Object.freeze<[string, string]>([name, value]));
  const resolved: ResolvedPermissions = {
    source: options.source ?? "default",
    binds: Object.freeze(state.binds),
    argv: Object.freeze(finalizeArgs(state)),
    env: Object.freeze(env),
    extraBwrapArgs: Object.freeze(extraArgsByUnit.flatMap((entry) => [...entry.args])),
    extraArgsByUnit: Object.freeze(extraArgsByUnit),
    network: state.args.includes("--share-net"),
    agentRequested: options.agentRequested ?? "off",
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
