/**
 * Host side of jail-tools. Owns jail startup, ssh-agent setup, the RPC client,
 * and path confinement. index.ts only wires these into Pi's tool events.
 */
import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveChain } from "./jail-path.ts";
import { AgentLogWriter, defaultAgentLogPath, startAgentProxy, type AgentProxy } from "./agent-proxy.ts";
import { canonical, isDir, linkedGitBinds, resolveGitBinds } from "./gitbinds.ts";
import type { OwnedPlaceholder } from "./permissions.ts";

export { canonical };
import {
  AGENT_SOCKET_NAME,
  ARDIA_BIN_GUEST,
  ARDIA_REAL_BIN_GUEST,
  ARDIA_SHIM_NAME,
  ARDIA_WS_FILE_NAME,
  GUEST_HOME,
  GUEST_WORKSPACE,
  RUNTIME_GUEST,
  daemonGuardRoots,
  hostHomeDir,
  hostUsername,
  resolvePermission,
  type AgentBindKind,
  type AgentChoice,
  type ArdiaBrowserFact,
  type SelectionSource,
  type ResolvedBind,
  type ResolvedPermissions,
} from "./permissions.ts";
import {
  DEFAULT_PASSTHROUGH_HOME,
  agentBindKindForMode,
  agentChoiceForLabels,
  buildProfilePermission,
  classifySession,
  consumeEnvProfile,
  profileByKey,
  type Classification,
  type ProfileDef,
} from "./config.ts";

export type { Classification };

export { GUEST_WORKSPACE };
export type { ResolvedBind, ResolvedPermissions };
export const JAIL_NAME = "jail-tools";
const SOCKET_NAME = "jail.sock";
const HOST_HOME = hostHomeDir();
const DEFAULT_PASSTHROUGH_CWD = DEFAULT_PASSTHROUGH_HOME;
const DEFAULT_BOT_TOKEN_ENV = "ORCA_AGENT_LAUNCH_TOKEN";
const DEFAULT_BOT_ID_ENV = "ORCA_BOT_ID";
function currentUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

const DEFAULT_SHARED_AGENT = `/run/user/${currentUid()}/gcr/ssh`;

function realBin(cmd: string): string | null {
  for (const dir of (process.env.PATH || "").split(":")) {
    if (!dir) continue;
    const candidate = path.join(dir, cmd);
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile() || (st.mode & 0o111) === 0) continue;
      return fs.realpathSync(candidate);
    } catch {
      continue;
    }
  }
  return null;
}

function profileToolBinInDirs(cmd: string, dirs: readonly string[]): string | null {
  for (const dir of dirs) {
    const candidate = path.join(dir, cmd);
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile() || (st.mode & 0o111) === 0) continue;
      return fs.realpathSync(candidate);
    } catch {
      continue;
    }
  }
  return null;
}

/** Resolve one host tool by absolute path from two profile paths, user
 * first, then system. PATH and the process env are never consulted, so a
 * stray tool on the Pi process PATH cannot take over the jail binaries.
 * A miss throws a policy error naming the command and the searched
 * profile bin dirs. Production passes only the default profile paths.
 * Tests pass fixture profiles directly. */
export function resolveJailTool(cmd: string, userProfile: string, systemProfile: string): string {
  const dirs = resolveProfileBinDirs(userProfile, systemProfile);
  const found = profileToolBinInDirs(cmd, dirs);
  if (found) return found;
  throw policyError(
    `${cmd} binary not found in the Nix profile bin dirs (searched: ${dirs.join(", ") || "no profiles"})`,
  );
}

function jailToolBin(cmd: string): string {
  return resolveJailTool(cmd, DEFAULT_USER_PROFILE, DEFAULT_SYSTEM_PROFILE);
}

export function bwrapBin(): string {
  return jailToolBin("bwrap");
}

/** The node binary for the jail daemon, resolved like bwrapBin. */
export function nodeBin(): string {
  return jailToolBin("node");
}
const DAEMON = path.join(path.dirname(fileURLToPath(import.meta.url)), "daemon.ts");
const PASSTHROUGH_CWD = process.env.JAIL_TOOLS_PASSTHROUGH_CWD || DEFAULT_PASSTHROUGH_CWD;
const BOT_TOKEN_ENV = process.env.JAIL_TOOLS_BOT_TOKEN_ENV || DEFAULT_BOT_TOKEN_ENV;
const BOT_ID_ENV = process.env.JAIL_TOOLS_BOT_ID_ENV || DEFAULT_BOT_ID_ENV;
// Orca puts a structured bot session's relay token under this name in the Pi
// process env. Terminal launches use the configured launch token name above.
// The decision runs in the Pi process before any jail starts, so either name
// is visible there even though the jailed guest env is cleared.
const ORCA_BOT_TOOLS_TOKEN_ENV = "ORCA_BOT_TOOLS_TOKEN";
const SHARED_AGENT = process.env.JAIL_TOOLS_SHARED_AGENT_SOCKET || DEFAULT_SHARED_AGENT;
const DEFAULT_USER_PROFILE = path.join(HOST_HOME, ".nix-profile");
const DEFAULT_SYSTEM_PROFILE = "/run/current-system/sw";
/** The bin dirs of the two default Nix profiles. These are the only
 * profile paths production resolution uses. No env var can redirect
 * them. */
function profileBinDirs(): string[] {
  return resolveProfileBinDirs(DEFAULT_USER_PROFILE, DEFAULT_SYSTEM_PROFILE);
}

/** One profile bin dir, resolved through the profile symlink and then
 * through the bin symlink itself. When confine is set, the resolved bin
 * dir must sit under /nix/store, because a default profile resolving
 * outside the store would put an unbound host path into the guest PATH.
 * A confined profile outside the store returns null and is skipped like
 * a missing profile. Tests pass confine false for fixture profiles
 * outside the store. Production always confines, because it only ever
 * passes the default profile paths. */
export function resolveProfileBin(profile: string, confine: boolean): string | null {
  try {
    const bin = fs.realpathSync(path.join(fs.realpathSync(profile), "bin"));
    if (!fs.statSync(bin).isDirectory()) return null;
    if (confine && bin !== "/nix/store" && !bin.startsWith("/nix/store/")) return null;
    return bin;
  } catch {
    return null;
  }
}

/** The bin dirs of two Nix profiles, user first then system. An
 * argument equal to a default profile path is confined to /nix/store.
 * Any other argument is a test fixture profile and is not confined.
 * Production passes only the default paths, so production profiles are
 * always confined. The resolved store paths go
 * into the guest PATH because the whole /nix/store is bound read-only
 * into the guest, while the symlink paths such as ~/.nix-profile and
 * /run/current-system/sw are not bound. This stops working if the
 * whole-store bind is replaced by a fixed closure set, unless that set
 * includes both profiles. */
export function resolveProfileBinDirs(userProfile: string, systemProfile: string): string[] {
  const dirs: string[] = [];
  const resolved = [
    resolveProfileBin(userProfile, userProfile === DEFAULT_USER_PROFILE),
    resolveProfileBin(systemProfile, systemProfile === DEFAULT_SYSTEM_PROFILE),
  ];
  for (const bin of resolved) {
    if (bin !== null && !dirs.includes(bin)) dirs.push(bin);
  }
  return dirs;
}

/** The guest PATH. Always the resolved Nix profile bin dirs, user first,
 * then system, joined. A consumer with no Nix profiles gets an empty
 * guest PATH. */
export function jailPath(): string {
  return profileBinDirs().join(":");
}

/** A clear policy error that names the jail, never a raw ENOENT. */
function policyError(message: string): Error {
  return new Error(`jail-tools: confinement error in jail "${JAIL_NAME}": ${message}`);
}

/** Resolve a cwd under the guest workspace mount back to its bind source.
 * A Pi process inside a bound guest reports /workspace, and the host
 * home path never appears there as a string. The source is the
 * JAIL_TOOLS_HOST_CWD env fact startJail sets from the canonical host cwd
 * at jail launch, joined with the remainder under /workspace. When the
 * fact is absent, a cwd under /workspace resolves to itself and fails the
 * home comparison and classifies by default profile. Fail closed with no
 * mountinfo reconstruction, because a mountinfo root field drops the host
 * mount prefix and cannot name the host path exactly. A cwd outside
 * /workspace resolves to itself. */
function resolveGuestCwd(cwd: string): string {
  const absolute = path.resolve(cwd);
  if (absolute !== GUEST_WORKSPACE && !absolute.startsWith(GUEST_WORKSPACE + "/")) return absolute;
  const hostCwd = process.env.JAIL_TOOLS_HOST_CWD;
  if (!hostCwd) return absolute;
  const rel = path.relative(GUEST_WORKSPACE, absolute);
  const base = path.resolve(hostCwd);
  return rel ? path.join(base, rel) : base;
}

/** The session identity decision lives in config.ts classifySession.
 * This wrapper only gathers plain inputs: the canonical guest-resolved
 * cwd, the canonical passthrough home, and env presence names. */
function presentEnvVar(names: readonly string[]): string | null {
  for (const name of names) {
    if ((process.env[name] || "").trim().length > 0) return name;
  }
  return null;
}

/** Classify this session through config.ts with plain inputs: the
 * canonical guest-resolved cwd, the canonical passthrough home, and env
 * presence names only. */
export function classifyIdentity(cwd: string): Classification {
  return classifySession({
    resolvedCwd: canonical(resolveGuestCwd(cwd)),
    superbotHome: canonical(PASSTHROUGH_CWD),
    tokenEnvVar: presentEnvVar([BOT_TOKEN_ENV, ORCA_BOT_TOOLS_TOKEN_ENV]),
    botIdEnvVar: presentEnvVar([BOT_ID_ENV]),
    botIdValue: (process.env[BOT_ID_ENV] || "").trim() || null,
  });
}

/** Guest path of Puck's credential env file. Production binds the
 * host file at this same absolute path, derived from the host home
 * the guest home already uses. */
const PUCK_PDS_ENV_GUEST = path.join(HOST_HOME, ".pi", "user", "puck-pds.env");

/** The single-file bind fact for the puck-pds-env-ro grant in
 * config.ts. host.ts consumes the config-owned Puck identity
 * decision and adds the bind only for it. A missing host file reads
 * as absent, so Puck sessions fail exactly as they did before this
 * grant existed. JAIL_TOOLS_PUCK_PDS_ENV overrides the host source
 * for tests with a dummy file. The guest path never moves, and no
 * directory bind happens here. */
export function readPuckPdsEnvBind(puckBot: boolean): BindPair | null {
  if (!puckBot) return null;
  const host = process.env.JAIL_TOOLS_PUCK_PDS_ENV || PUCK_PDS_ENV_GUEST;
  try {
    if (!fs.statSync(host).isFile()) return null;
  } catch {
    return null;
  }
  return { host, guest: PUCK_PDS_ENV_GUEST };
}

/** Shared Ardia app data dir. Production reads it from the env
 * override or the XDG data home, never the owner profile dirs. The
 * owner GUI profile under ~/.config/ardia and the installed app
 * default ~/.local/share/ardia-gpui are both refused, so a stray env
 * value cannot aim worker binds at the owner instance. */
function ardiaDataDir(): string {
  const override = process.env.JAIL_TOOLS_ARDIA_DATA_DIR;
  if (override) return path.resolve(override);
  const dataHome = process.env.XDG_DATA_HOME || path.join(HOST_HOME, ".local", "share");
  return path.join(dataHome, "ardia-shared");
}

/** Canonicalize a path for the owner-profile refusal, following
 * symlinked parents. The nearest existing ancestor resolves through
 * realpath and the missing remainder rides along verbatim, so a path
 * that does not exist yet keeps the allowance the lexical check gave
 * it. A component that cannot be canonicalized, such as a broken
 * symlink or a loop, returns null so the caller refuses. */
function canonicalForRefusal(candidate: string): string | null {
  const rest: string[] = [];
  let current = path.resolve(candidate);
  for (;;) {
    try {
      return rest.length === 0 ? fs.realpathSync(current) : path.join(fs.realpathSync(current), ...rest);
    } catch {
      // realpath failed. An entry that exists but does not resolve, such
      // as a broken symlink or a loop, cannot be canonicalized, so
      // refuse. Only a truly missing entry walks up to its parent.
      try {
        fs.lstatSync(current);
        return null;
      } catch {
        /* missing entry, walk up */
      }
      const parent = path.dirname(current);
      if (parent === current) return null;
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** The app control file the CLI reads the DevTools endpoint from:
 * <data>/Chromium/ArdiaControl.json, falling back to
 * <data>/ArdiaControl.json when that file or a sibling Local State
 * file exists. This mirrors the CLI's own candidate order for an
 * explicit data dir. */
function ardiaControlFile(dataDir: string): string {
  const chromium = path.join(dataDir, "Chromium", "ArdiaControl.json");
  const flat = path.join(dataDir, "ArdiaControl.json");
  const exists = (p: string): boolean => {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };
  if (exists(chromium)) return chromium;
  if (exists(flat) || exists(path.join(dataDir, "Local State"))) return flat;
  return chromium;
}

/** The token-gated DevTools ws endpoint for the guest ARDIA_WS env,
 * rebuilt from the app control file under the shared data dir.
 * Validated host-side the way the CLI validates it guest-side: a
 * regular non-symlink file owned by this user at mode 0600, a port in
 * range, a /devtools/browser/<id> path, a printable token, and a pid
 * that is actually alive in this (host) pid namespace. kill(pid, 0)
 * succeeding or EPERM counts as alive; ESRCH means the file is stale
 * and no endpoint is emitted. Any doubt returns an empty string, so
 * the grant falls back to the pre-endpoint behaviour and never hands
 * the guest a guessed or stale endpoint.
 *
 * The control-file path itself is canonicalized through the same
 * nearest-existing-ancestor mechanism as the data dir, and must land
 * inside the canonical shared data dir and outside every canonical
 * owner dir. A symlinked Chromium dir pointing at the owner profile
 * passes the leaf lstat, so without this the endpoint would be
 * sourced from outside the shared dir while the Browse and socket
 * binds still point at it. Only the endpoint drops in that case:
 * those binds were validated at the shared paths themselves, so
 * they stay consistent with what was checked.
 *
 * Residual, accepted: kill(pid, 0) proves liveness, not identity.
 * An unrelated alive process that reuses the app pid, together with
 * a crafted control file, a rebound loopback port, and a jail start
 * inside that window, could still yield an endpoint. No sound cheap
 * identity check exists in this codebase's patterns: there is no
 * /proc exe or cmdline precedent to reuse, the app exe name is not
 * recorded authoritatively anywhere here, and argv contents are
 * attacker-controllable by the same-uid writer the check would have
 * to distrust. Exploiting the residual also needs pid wrap plus a
 * port rebind, and a same-uid attacker who can write the 0600
 * control file already holds its token, so the guest gains nothing
 * the writer could not read host-side directly. */
function readArdiaWsUrl(dataDir: string, canonicalDataDir: string, canonicalOwnerDirs: readonly string[]): string {
  const file = ardiaControlFile(dataDir);
  const canonicalFile = canonicalForRefusal(file);
  if (canonicalFile === null || !isWithin(canonicalDataDir, canonicalFile)) return "";
  for (const canonicalOwnerDir of canonicalOwnerDirs) {
    if (isWithin(canonicalOwnerDir, canonicalFile)) return "";
  }
  let parsed: unknown;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || st.uid !== currentUid() || (st.mode & 0o7777) !== 0o600) return "";
    parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  } catch {
    return "";
  }
  if (!isRecord(parsed)) return "";
  const { port, browser, token, pid } = parsed;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) return "";
  if (typeof browser !== "string" || !/^\/devtools\/browser\/[0-9A-Za-z-]{1,128}$/.test(browser)) return "";
  if (typeof token !== "string" || !/^[!-~]{16,1024}$/.test(token)) return "";
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1 || pid >= 2 ** 31) return "";
  try {
    process.kill(pid, 0);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code !== "EPERM") return "";
  }
  return `ws://127.0.0.1:${port}${browser}?token=${encodeURIComponent(token)}`;
}

/** Probe the control socket with one connect-and-close. A socket
 * file left behind by a hard-killed app passes lstat but refuses the
 * connection, so lstat alone would earn a stale socket an rw bind
 * and the endpoint env. Any error or a one-second timeout reads as
 * not live. The probe sends no bytes, matching the connect-and-close
 * the harness fake servers already handle. */
async function probeControlSocket(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ path: socketPath });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), 1000);
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

/** Canonical shared data dir plus canonical owner dirs, or null when
 * any of them cannot be canonicalized or the data dir lands inside an
 * owner dir. Shared by jail-start resolution and by every endpoint
 * refresh, so a late-created alias into the owner profile earns
 * nothing at either time. */
function ardiaCanonicalDirs(dataDir: string): { canonicalDataDir: string; canonicalOwnerDirs: string[] } | null {
  const dataHome = process.env.XDG_DATA_HOME || path.join(HOST_HOME, ".local", "share");
  const configHome = process.env.XDG_CONFIG_HOME || path.join(HOST_HOME, ".config");
  const canonicalDataDir = canonicalForRefusal(dataDir);
  if (canonicalDataDir === null) return null;
  const ownerDirs = [
    path.join(HOST_HOME, ".config", "ardia"),
    path.join(configHome, "ardia"),
    path.join(HOST_HOME, ".local", "share", "ardia-gpui"),
    path.join(dataHome, "ardia-gpui"),
  ];
  const canonicalOwnerDirs: string[] = [];
  for (const ownerDir of ownerDirs) {
    const canonicalOwnerDir = canonicalForRefusal(ownerDir);
    if (canonicalOwnerDir === null) return null;
    if (isWithin(canonicalOwnerDir, canonicalDataDir)) return null;
    canonicalOwnerDirs.push(canonicalOwnerDir);
  }
  return { canonicalDataDir, canonicalOwnerDirs };
}

/** The currently validated shared DevTools endpoint for a fact whose
 * data dir was accepted at jail start, re-derived from scratch: the
 * control socket must exist as a socket-shaped entry and answer a
 * connect probe, and the control file must pass the same validation
 * readArdiaWsUrl applies at jail start. An app that started (or
 * restarted on a new port) after the jail earns its current endpoint
 * here; a stale socket from a hard-killed app earns nothing. */
export async function refreshArdiaWsUrl(fact: ArdiaBrowserFact): Promise<string> {
  const canonical = ardiaCanonicalDirs(fact.dataDir);
  if (canonical === null) return "";
  // Repeat the jail-start data dir checks before reading anything
  // under it: a real user-owned directory, never a symlink. The dir
  // was accepted at jail start, but a later swap must earn nothing.
  try {
    const st = fs.lstatSync(fact.dataDir);
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== currentUid()) return "";
  } catch {
    return "";
  }
  const controlSocket = path.join(fact.dataDir, "ArdiaControl.sock");
  try {
    const st = fs.lstatSync(controlSocket);
    if (!st.isSocket() || st.isSymbolicLink()) return "";
  } catch {
    return "";
  }
  if (!(await probeControlSocket(controlSocket))) return "";
  return readArdiaWsUrl(fact.dataDir, canonical.canonicalDataDir, canonical.canonicalOwnerDirs);
}

/** Create the empty host endpoint file in a fresh host-only sibling
 * dir of the runtime dir. The dir comes from mkdtemp, so its name is
 * not guessable and no guest bind ever reaches it; the file is
 * created once with O_EXCL|O_NOFOLLOW at mode 0600 and never renamed
 * or replaced after that. Returns both paths so the caller owns
 * cleanup of the whole dir. */
export function createArdiaEndpointFile(runtimeDir: string): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(path.dirname(path.resolve(runtimeDir)), "jail-tools-ardia-"));
  const file = path.join(dir, ARDIA_WS_FILE_NAME);
  try {
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.closeSync(fd);
  } catch (error) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ }
    throw error;
  }
  return { dir, file };
}

/** Maintain the host-only endpoint file. The file was created empty
 * host-side before spawn and ro-binds over the fixed guest path, so
 * the guest can read it but never write it. Updates happen in place
 * on that same inode (open with O_NOFOLLOW, truncate, write, close);
 * no temp file is ever created and nothing is renamed over a
 * guest-visible name, so a guest-planted symlink or FIFO at any temp
 * name cannot be followed or block the host. A symlink swapped in
 * place of the file itself is refused by the lstat and O_NOFOLLOW
 * checks. An empty url truncates the file; the bind and its inode
 * stay. A failed refresh leaves the previous content in place until
 * the next successful truncation or write; the next refresh retries. */
export function writeArdiaEndpointFile(endpointFile: string, url: string): void {
  try {
    const st = fs.lstatSync(endpointFile);
    if (!st.isFile() || st.isSymbolicLink() || st.uid !== currentUid()) return;
    const fd = fs.openSync(endpointFile, fs.constants.O_WRONLY | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW);
    try {
      fs.writeFileSync(fd, url ? url + "\n" : "");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* a failed refresh serves no new endpoint; the next refresh retries */
  }
}

/** Refresh and publish the shared endpoint for one fact. Returns the
 * validated URL (empty when nothing validated). Never throws. When
 * no live shared instance answers, the refresh first attempts the
 * bounded host-side start (ensureArdiaSharedEndpoint) before
 * publishing, so a guest CLI invocation riding a tool call finds a
 * started instance instead of spawning its own app core in the jail. */
export async function refreshArdiaEndpointFile(endpointFile: string, fact: ArdiaBrowserFact, opts: ArdiaStartOptions = {}): Promise<string> {
  let url = "";
  try {
    url = await ensureArdiaSharedEndpoint(fact, opts);
  } catch {
    url = "";
  }
  writeArdiaEndpointFile(endpointFile, url);
  return url;
}

/** Name of the transient systemd user unit that runs the one shared
 * Ardia instance. --collect drops it when the app exits, so a later
 * refresh may start it again under the same name. */
export const ARDIA_SHARED_UNIT = "ardia-shared-instance";

/** One unit-manager command run for the shared-instance start. The
 * production runner spawns the real binaries; tests inject a fake
 * that records argv and drives a fake app. */
export type ArdiaUnitRun = (cmd: string, args: string[]) => Promise<{ code: number; stdout: string }>;

export interface ArdiaStartOptions {
  run?: ArdiaUnitRun;
  timeoutMs?: number;
  pollMs?: number;
  backoffMs?: number;
}

const ARDIA_START_POLL_MS = 200;
const ARDIA_START_BACKOFF_MS = 10_000;
const ARDIA_START_TIMEOUT_MS = 30_000;

/** Last failed start attempt per appBin+dataDir, so a permanently
 * broken app does not make every refresh pay a launch attempt plus
 * the full bounded wait. A successful start clears the entry. */
const ardiaStartFailures = new Map<string, number>();

function defaultUnitRun(cmd: string, args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15_000 }, (error, stdout) => {
      const code = !error ? 0 : typeof error.code === "number" ? error.code : -1;
      resolve({ code, stdout: String(stdout ?? "") });
    });
  });
}

function ardiaStartTimeoutMs(): number {
  const raw = Number(process.env.JAIL_TOOLS_ARDIA_START_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : ARDIA_START_TIMEOUT_MS;
}

/** Serve the live shared endpoint, starting the one shared instance
 * host-side first when nothing live answers. Idempotent: a validated
 * endpoint, a live control socket whose endpoint does not validate,
 * or an already-active ardia-shared-instance unit each mean no new
 * launch. The launch is one transient unit,
 * `systemd-run --user --collect --unit=ardia-shared-instance
 * <appBin> --data-dir <sharedDir>`, then a bounded poll of the same
 * control-file validation every refresh runs. Any failure (no app
 * binary, unit manager unreachable, unit failed, timeout) returns
 * the empty not-running shape and remembers the failure for the
 * backoff window. This never falls back to a guest-side launch: the
 * guest shim just reads the endpoint file through the daemon. */
export async function ensureArdiaSharedEndpoint(fact: ArdiaBrowserFact, opts: ArdiaStartOptions = {}): Promise<string> {
  const live = await refreshArdiaWsUrl(fact);
  if (live) return live;
  if (!fact.appBin) return "";
  const controlSocket = path.join(fact.dataDir, "ArdiaControl.sock");
  try {
    const st = fs.lstatSync(controlSocket);
    if (st.isSocket() && !st.isSymbolicLink() && (await probeControlSocket(controlSocket))) return "";
  } catch {
    /* no socket yet; fall through to the start attempt */
  }
  const run = opts.run ?? defaultUnitRun;
  const timeoutMs = opts.timeoutMs ?? ardiaStartTimeoutMs();
  const pollMs = opts.pollMs ?? ARDIA_START_POLL_MS;
  const backoffMs = opts.backoffMs ?? ARDIA_START_BACKOFF_MS;
  const key = `${fact.appBin}\n${fact.dataDir}`;
  const lastFailure = ardiaStartFailures.get(key);
  if (lastFailure !== undefined && Date.now() - lastFailure < backoffMs) return "";
  const systemctl = process.env.JAIL_TOOLS_SYSTEMCTL_BIN || "systemctl";
  const systemdRun = process.env.JAIL_TOOLS_SYSTEMD_RUN_BIN || "systemd-run";
  const unitState = async (verb: string): Promise<number> => {
    try {
      return (await run(systemctl, ["--user", verb, ARDIA_SHARED_UNIT])).code;
    } catch {
      return -1;
    }
  };
  let launched = false;
  if ((await unitState("is-active")) !== 0) {
    let started: { code: number; stdout: string };
    try {
      started = await run(systemdRun, ["--user", "--collect", `--unit=${ARDIA_SHARED_UNIT}`, fact.appBin, "--data-dir", fact.dataDir]);
    } catch {
      started = { code: -1, stdout: "" };
    }
    if (started.code !== 0) {
      ardiaStartFailures.set(key, Date.now());
      return "";
    }
    launched = true;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const url = await refreshArdiaWsUrl(fact);
    if (url) {
      ardiaStartFailures.delete(key);
      return url;
    }
    if (launched && (await unitState("is-failed")) === 0) break;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  ardiaStartFailures.set(key, Date.now());
  return "";
}

/** The guest ardia launcher shim script, generated host-side and
 * bound read-only at ARDIA_BIN_GUEST/ardia. At CLI invocation time it
 * asks the in-jail daemon (over the existing jail socket) for the
 * currently validated endpoint, exports it as ARDIA_WS for the real
 * CLI only, and execs the real binary beside its core. An empty or
 * failed answer unsets ARDIA_WS, so a stale start-time value can
 * never be reused after the app dies or restarts. An explicit guest
 * --ws flag still wins over the env inside the CLI, as documented. */
export function ardiaShimScript(): string {
  let node = "node";
  try {
    node = nodeBin();
  } catch {
    /* guest PATH lookup remains as fallback */
  }
  // JS strings here use double quotes only: the whole program rides
  // inside a single-quoted shell -e argument in the generated shim.
  const ask = [
    'const net=require("net");',
    `const s=net.createConnection(${JSON.stringify(path.join(RUNTIME_GUEST, SOCKET_NAME))});`,
    'let b="";',
    "const t=setTimeout(()=>{s.destroy();},2000);",
    's.on("connect",()=>s.write(JSON.stringify({id:1,op:"ardiaWs",args:{}})+"\\n"));',
    's.on("data",(d)=>{b+=d;const i=b.indexOf("\\n");if(i>=0){clearTimeout(t);try{const m=JSON.parse(b.slice(0,i));if(m.type==="result"&&typeof m.value==="string"&&/^ws:\\/\\//.test(m.value))process.stdout.write(m.value);}catch(e){}s.destroy();}});',
    's.on("error",()=>{clearTimeout(t);});',
  ].join("");
  return [
    "#!/bin/sh",
    "# Generated by jail-tools at jail start. Do not edit; regenerated per jail.",
    `ws=$(${node} --input-type=commonjs -e '${ask}' 2>/dev/null)`,
    `if [ -n "$ws" ]; then ARDIA_WS="$ws"; export ARDIA_WS; else unset ARDIA_WS; fi`,
    `exec ${path.join(ARDIA_REAL_BIN_GUEST, "ardia")} "$@"`,
    "",
  ].join("\n");
}

/** Host path of the shared Ardia app binary for the bounded
 * host-side start. JAIL_TOOLS_ARDIA_APP_BIN overrides for tests.
 * Otherwise the Pi process PATH dirs and then the Nix profile bin
 * dirs are searched for a candidate named `ardia` whose real bin
 * dir carries no ardia-core sibling: the CLI dirs always carry
 * ardia-core beside the launcher, and the official app output
 * ships bin/ardia alone (its CLI rides at bin/ardia-cli), so the
 * sibling test tells the app from the CLI on the shared PATH.
 * Empty when nothing resolves, and the start attempt then serves
 * no endpoint exactly as before. */
function ardiaAppBinPath(): string {
  const override = process.env.JAIL_TOOLS_ARDIA_APP_BIN;
  if (override) {
    try {
      const resolved = fs.realpathSync(path.resolve(override));
      const st = fs.statSync(resolved);
      return st.isFile() && (st.mode & 0o111) !== 0 ? resolved : "";
    } catch {
      return "";
    }
  }
  const dirs = [...(process.env.PATH || "").split(":"), ...profileBinDirs()];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir, "ardia");
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile() || (st.mode & 0o111) === 0) continue;
      const resolved = fs.realpathSync(candidate);
      if (fs.existsSync(path.join(path.dirname(resolved), "ardia-core"))) continue;
      return resolved;
    } catch {
      continue;
    }
  }
  return "";
}

/** The shared Ardia browser fact for the ardia-browser grant. Null
 * when the CLI binary or its ardia-core sibling is missing, when the
 * shared data dir is not a real user-owned directory, or when it
 * points at the owner profile. The CLI binary resolves from the host
 * PATH like the other host tools, or from JAIL_TOOLS_ARDIA_BIN for
 * tests. Only its bin dir binds, read-only, so the launcher still
 * finds ardia-core beside it in the guest. Async because the
 * control-socket liveness probe connects to the socket. */
export async function readArdiaBrowserFact(): Promise<ArdiaBrowserFact | null> {
  const binOverride = process.env.JAIL_TOOLS_ARDIA_BIN;
  const binPath = binOverride ? path.resolve(binOverride) : realBin("ardia");
  if (!binPath) return null;
  let binDir: string;
  try {
    binDir = path.dirname(fs.realpathSync(binPath));
    if (!fs.statSync(path.join(binDir, "ardia-core")).isFile()) return null;
  } catch {
    return null;
  }
  const dataDir = ardiaDataDir();
  const canonical = ardiaCanonicalDirs(dataDir);
  if (canonical === null) return null;
  const { canonicalDataDir, canonicalOwnerDirs } = canonical;
  try {
    const st = fs.lstatSync(dataDir);
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== currentUid()) return null;
  } catch {
    return null;
  }
  const controlSocket = path.join(dataDir, "ArdiaControl.sock");
  let socket = "";
  try {
    const st = fs.lstatSync(controlSocket);
    if (st.isSocket() && !st.isSymbolicLink()) socket = controlSocket;
  } catch {
    /* shared app not running */
  }
  // An lstat-shaped socket can still be stale (a hard-killed app
  // leaves its socket file behind), so the bind and the endpoint
  // require a connectable socket, not just a socket-shaped entry.
  if (socket && !(await probeControlSocket(socket))) socket = "";
  const browseDir = path.join(dataDir, "Browse");
  let browse = "";
  try {
    const st = fs.lstatSync(browseDir);
    if (st.isDirectory() && !st.isSymbolicLink()) browse = browseDir;
  } catch {
    /* daemon creates it guest-side until the first run lands it host-side */
  }
  return {
    binDir,
    appBin: ardiaAppBinPath(),
    dataDir,
    controlSocket: socket,
    browseDir: browse,
    // The endpoint env only makes sense against a running app, so it
    // requires the live control socket beside a validated control file.
    wsUrl: socket ? readArdiaWsUrl(dataDir, canonicalDataDir, canonicalOwnerDirs) : "",
  };
}

/** Guest parent dirs the ardia data dir placeholder needs at mode
 * 0700 for the CLI private-dir guard. A bound Browse dir keeps its
 * host mode and stays off this list. */
export function ardiaDataParentDirs(fact: ArdiaBrowserFact | null): string[] {
  if (!fact) return [];
  const dirs = [fact.dataDir];
  if (!fact.browseDir) dirs.push(path.join(fact.dataDir, "Browse"));
  return dirs;
}

export function isPassthrough(cwd: string): boolean {
  return classifyIdentity(cwd).passthrough;
}

/** Git validation, run when the git grant is in a label set. The resolver in
 * gitbinds.ts throws a policy error for a crafted gitfile. */
export function validateGitBinds(localCwd: string): void {
  linkedGitBinds(localCwd);
}

/** One host path bound at one guest path. The bwrap argv and the path
 * mapper both consume this shape, for bound files, git dirs, and skills. */
interface BindPair {
  host: string;
  guest: string;
}

function configuredKeys(): string[] {
  const raw = process.env.JAIL_TOOLS_SSH_KEYS || path.join(HOST_HOME, ".ssh", "id_ed25519_signing");
  return raw.split(":").map((entry) => entry.trim()).filter(Boolean);
}

/** The agent dir the way Pi resolves it, as a deliberate subset of Pi's
 * getAgentDir. PI_CODING_AGENT_DIR wins when set, else ~/.pi/agent under
 * HOST_HOME, which this file already pins for the guest home. Plain paths
 * and the ~ and ~/ forms expand. file:// values and a HOME different
 * from HOST_HOME do not, and fall through to path.resolve. Read at call
 * time, because Pi applies --agent-dir by setting the env var after
 * modules load. JAIL_TOOLS_SKILLS_DIR overrides the skills directory
 * itself, for tests with a dummy skills tree. */
function agentDir(): string {
  const env = process.env.PI_CODING_AGENT_DIR;
  if (!env) return path.join(HOST_HOME, ".pi", "agent");
  if (env === "~") return HOST_HOME;
  if (env.startsWith("~/")) return path.join(HOST_HOME, env.slice(2));
  return path.resolve(env);
}

/** Read-only bind for the skills directory only, at its verbatim host path
 * and its resolved form. The agent root stays outside the jail, so agent
 * state such as auth.json stays unreachable inside. No bind when the
 * skills directory does not exist. */
function skillsBinds(): BindPair[] {
  const override = process.env.JAIL_TOOLS_SKILLS_DIR;
  const dir = override ? path.resolve(override) : path.join(agentDir(), "skills");
  if (!isDir(dir)) return [];
  const pairs: BindPair[] = [{ host: dir, guest: dir }];
  const resolved = canonical(dir);
  if (resolved !== dir) pairs.push({ host: resolved, guest: resolved });
  return pairs;
}

/** The optional host files the jail binds, and where each lands in the guest.
 * Both the bwrap argv and the path mapper use this one list. */
function boundFiles(): BindPair[] {
  const files: BindPair[] = [];
  const add = (host: string, guest: string, ownedOnly = false) => {
    try {
      const st = fs.statSync(host);
      if (ownedOnly && (st.uid !== currentUid() || (st.mode & 0o022) !== 0)) return;
      files.push({ host, guest });
    } catch {
      /* not present on this host */
    }
  };
  add(path.join(HOST_HOME, ".config", "git", "config"), path.join(GUEST_HOME, ".config", "git", "config"));
  add(path.join(HOST_HOME, ".ssh", "config"), path.join(GUEST_HOME, ".ssh", "config"), true);
  add(path.join(HOST_HOME, ".ssh", "known_hosts"), path.join(GUEST_HOME, ".ssh", "known_hosts"));
  add(path.join(HOST_HOME, ".ssh", "allowed_signers"), path.join(GUEST_HOME, ".ssh", "allowed_signers"));
  for (const key of configuredKeys()) {
    const pub = `${key}.pub`;
    add(pub, path.join(GUEST_HOME, ".ssh", path.basename(pub)));
  }
  return files;
}

/** Fixed read-only mounts, shared by the bwrap argv and the path mapper.
 * /etc/resolv.conf joins only when the host has it as a regular file. The
 * host path resolves through any symlink, so the guest file holds the target
 * content. JAIL_TOOLS_RESOLV_CONF overrides the host source, for tests with a
 * dummy file. The CA bundle at /etc/ssl/certs/ca-certificates.crt joins
 * the same way, with JAIL_TOOLS_CA_CERTS as its test override, and rides
 * in the etc-ro unit. The host env binary at /usr/bin/env joins the same
 * way, with JAIL_TOOLS_ENV_BIN as its test override. Its host path
 * resolves through the /usr/bin/env symlink to the store coreutils env,
 * and the guest bind lands at /usr/bin/env in the nix-store-ro unit. The
 * host shell at /bin/sh joins the same way, with JAIL_TOOLS_SH_BIN as
 * its test override, resolving through the /bin/sh symlink to the store
 * bash-interactive sh, and lands at /bin/sh in the same unit. A
 * missing host file skips the bind instead of failing startup. */
function fixedBinds(): BindPair[] {
  const binds = ["/nix/store", "/etc/passwd", "/etc/group", "/etc/nsswitch.conf", "/etc/hosts"].map((p) => ({
    host: p,
    guest: p,
  }));
  const resolvHost = process.env.JAIL_TOOLS_RESOLV_CONF || "/etc/resolv.conf";
  try {
    if (fs.statSync(resolvHost).isFile()) binds.push({ host: canonical(resolvHost), guest: "/etc/resolv.conf" });
  } catch {
    /* absent on this host, so the jail starts without name resolution */
  }
  const caHost = process.env.JAIL_TOOLS_CA_CERTS || "/etc/ssl/certs/ca-certificates.crt";
  try {
    if (fs.statSync(caHost).isFile())
      binds.push({ host: canonical(caHost), guest: "/etc/ssl/certs/ca-certificates.crt" });
  } catch {
    /* absent on this host, so the jail starts without the CA bundle bind */
  }
  const envHost = process.env.JAIL_TOOLS_ENV_BIN || "/usr/bin/env";
  try {
    if (fs.statSync(envHost).isFile()) binds.push({ host: canonical(envHost), guest: "/usr/bin/env" });
  } catch {
    /* absent on this host, so the jail starts without an env shebang target */
  }
  const shHost = process.env.JAIL_TOOLS_SH_BIN || "/bin/sh";
  try {
    if (fs.statSync(shHost).isFile()) binds.push({ host: canonical(shHost), guest: "/bin/sh" });
  } catch {
    /* absent on this host, so the jail starts without a sh shebang target */
  }
  return binds;
}

export interface AgentFact {
  socket: string;
  bind: AgentBindKind | null;
}

export interface OrcaRuntimeFact {
  runtimeFile: string;
  socket: string;
}

interface UnixTransport {
  kind: "unix";
  endpoint: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One named guard for the unix transport shape in the runtime metadata.
 * It checks both fields the caller reads, kind and endpoint. */
function isUnixTransport(value: unknown): value is UnixTransport {
  return isRecord(value) && value.kind === "unix" && typeof value.endpoint === "string" && value.endpoint !== "";
}

/** The host paths of the Orca runtime metadata file and the unix socket
 * it names, read at jail start. The metadata path follows the CLI: the
 * JAIL_TOOLS_ORCA_RUNTIME_FILE test override first, then the
 * ORCA_USER_DATA_PATH env var, then XDG_CONFIG_HOME or ~/.config plus
 * /orca, with orca-runtime.json inside. A missing file, bad JSON, a
 * metadata file with no unix transport, or a named socket that no
 * longer exists yields empty paths, so the jail starts with no runtime
 * binds instead of failing on a doomed socket bind. */
export function readOrcaRuntimeFact(): OrcaRuntimeFact {
  const empty: OrcaRuntimeFact = { runtimeFile: "", socket: "" };
  const userData =
    process.env.ORCA_USER_DATA_PATH ||
    path.join(process.env.XDG_CONFIG_HOME || path.join(HOST_HOME, ".config"), "orca");
  const runtimeFile = process.env.JAIL_TOOLS_ORCA_RUNTIME_FILE || path.join(userData, "orca-runtime.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(runtimeFile, "utf8")) as unknown;
  } catch {
    return empty;
  }
  if (!isRecord(parsed)) return empty;
  const candidates: unknown[] = [];
  if (Array.isArray(parsed.transports)) candidates.push(...parsed.transports);
  if (isRecord(parsed.transport)) candidates.push(parsed.transport);
  for (const candidate of candidates) {
    if (!isUnixTransport(candidate)) continue;
    try {
      if (!fs.statSync(candidate.endpoint).isSocket()) continue;
    } catch {
      continue;
    }
    return { runtimeFile, socket: candidate.endpoint };
  }
  return empty;
}

/** The two guest parent directories the Orca CLI checks on the socket
 * path. The CLI requires both parents owned by the user with no group
 * or other permission bits set. Guest placeholder dirs from bwrap
 * --dir come out 0755, so the daemon chmods these two dirs to 0700 at
 * startup. Root and /tmp itself are never on the list. */
export function orcaSocketParentDirs(socket: string): string[] {
  if (!socket) return [];
  const parent = path.dirname(socket);
  const dirs = [parent, path.dirname(parent)].filter((dir) => dir !== "/" && dir !== "/tmp");
  return [...new Set(dirs)];
}

/** Facts for resolution. The list fields are plain arrays built once
 * here, and the agent fields name the socket and unit that actually run,
 * because startJail sets the agent up before it resolves. */
export function resolveFacts(
  localCwd: string,
  runtimeDir: string,
  agent: AgentFact = { socket: "", bind: null },
  orca: OrcaRuntimeFact = { runtimeFile: "", socket: "" },
  ardia: ArdiaBrowserFact | null = null,
  ardiaEndpointFile = "",
) {
  const gitBinds = resolveGitBinds(localCwd);
  return {
    localCwd: canonical(localCwd),
    runtimeDir,
    daemonFile: DAEMON,
    daemonSiblingFile: path.join(path.dirname(DAEMON), "jail-path.ts"),
    agentSocket: agent.socket,
    agentBind: agent.bind,
    orcaRuntimeFile: orca.runtimeFile,
    orcaSocket: orca.socket,
    puckPdsEnvBind: readPuckPdsEnvBind(classifyIdentity(localCwd).puckBot),
    ardiaBrowser: ardia,
    ardiaEndpointFile,
    boundFiles: boundFiles(),
    fixedBinds: fixedBinds(),
    skillsBinds: skillsBinds(),
    linkedGitBinds: gitBinds.linked,
    protectedGitBinds: gitBinds.protectedBinds,
    protectedGitTmpfs: gitBinds.protectedTmpfs,
    gitSymlinkEntry: gitBinds.symlinkEntry,
    ownedArtifacts: gitBinds.ownedArtifacts,
  };
}

interface AgentSetup {
  /** Host path of the logging proxy socket inside the runtime dir. This
   * is the only agent path that reaches binds and resolution facts. */
  socket: string;
  guestSocket: string;
  /** Host path of the real upstream agent socket. Host side only: it
   * never reaches binds or facts, in any mode. */
  upstreamSocket: string;
  /** Host-only sibling mkdtemp dir holding the dedicated upstream
   * socket, removed at shutdown. Null when no dedicated upstream product
   * of ours needs removal, including shared modes where the upstream
   * belongs to the host. */
  upstreamDir: string | null;
  proxy: AgentProxy | null;
  mode: "dedicated" | "shared" | "shared-fallback" | "off";
  warning: string | null;
  child: ChildProcess | null;
}

function sharedAgent(mode: "shared" | "shared-fallback", warning: string | null): AgentSetup {
  if (!fs.existsSync(SHARED_AGENT)) {
    throw policyError(`shared ssh-agent socket ${SHARED_AGENT} is missing; cannot supply credentials without a fallback`);
  }
  return {
    socket: SHARED_AGENT,
    guestSocket: "",
    upstreamSocket: SHARED_AGENT,
    upstreamDir: null,
    proxy: null,
    mode,
    warning,
    child: null,
  };
}

/** Stop the proxy, kill the agent child, and remove the dedicated
 * upstream sibling dir. Used on startup failure paths where the owning
 * setup is discarded. */
async function stopAgentSetup(agent: AgentSetup | undefined): Promise<void> {
  if (!agent) return;
  try {
    await agent.proxy?.close();
  } catch {
    /* already gone */
  }
  agent.proxy = null;
  if (agent.child && agent.child.exitCode === null) agent.child.kill("SIGKILL");
  if (agent.upstreamDir) {
    try {
      fs.rmSync(agent.upstreamDir, { recursive: true, force: true });
    } catch {
      /* already gone */
    }
  }
}

function sharedFallback(reason: string): AgentSetup {
  return sharedAgent("shared-fallback", `jail-tools: ${reason}; fell back to the shared ssh-agent at ${SHARED_AGENT}`);
}

function exitStatus(cmd: string, args: string[]): number | null {
  try {
    execFileSync(cmd, args, { stdio: "ignore" });
    return 0;
  } catch (error) {
    if (typeof error === "object" && error !== null && "status" in error) {
      const status = (error as { status?: unknown }).status;
      return typeof status === "number" ? status : null;
    }
    return null;
  }
}

class DedicatedAgentError extends Error {}

/** Image type from magic bytes, for the read tool image path. Returns
 * null for anything that is not PNG, JPEG, GIF, or WebP. */
export function detectImageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  )
    return "image/webp";
  return null;
}

// Per-process cache for the ssh-keygen passphrase probe, keyed by key path
// plus file size and mtime, so repeated jail starts in one Pi process do
// not re-run ssh-keygen for every key. A changed key file re-probes.
const keyProbeCache = new Map<string, { size: number; mtimeMs: number; ok: boolean }>();

function keyProbeOk(key: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(key);
  } catch {
    return false;
  }
  const cached = keyProbeCache.get(key);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.ok;
  const ok = exitStatus("ssh-keygen", ["-y", "-P", "", "-f", key]) === 0;
  keyProbeCache.set(key, { size: stat.size, mtimeMs: stat.mtimeMs, ok });
  return ok;
}

/** Start a dedicated per-session ssh-agent holding only the configured keys.
 * ssh-add loads the keys host-side, so no key contents pass through this process.
 * A passphrase-protected key cannot load without a prompt, so the exact limit
 * is reported. The caller decides whether a shared fallback is allowed. */
async function tryDedicatedAgent(runtimeDir: string): Promise<AgentSetup> {
  const keys = configuredKeys().filter((key) => fs.existsSync(key));
  const protectedKeys = keys.filter((key) => !keyProbeOk(key));
  if (keys.length === 0 || protectedKeys.length > 0) {
    const reason = protectedKeys.length
      ? `a dedicated agent cannot load the passphrase-protected key ${path.basename(protectedKeys[0])} without a prompt (ssh-keygen -y -P '' was refused)`
      : "no private key is available for a dedicated agent";
    throw new DedicatedAgentError(reason);
  }
  // The dedicated upstream socket lives in a host-only sibling mkdtemp
  // dir, never inside the guest-bound runtime dir, so no guest bind can
  // reach it. The proxy listener takes the runtime dir socket instead.
  const upstreamDir = fs.mkdtempSync(path.join(path.dirname(runtimeDir), "jail-tools-agent-"));
  const socket = path.join(upstreamDir, "upstream.sock");
  const child = spawn("ssh-agent", ["-D", "-a", socket], { stdio: "ignore" });
  try {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !fs.existsSync(socket)) {
      await new Promise((rest) => setTimeout(rest, 25));
    }
    if (!fs.existsSync(socket)) throw new Error(`the dedicated agent did not create ${socket}`);
    const env = { ...process.env, SSH_AUTH_SOCK: socket, SSH_ASKPASS_REQUIRE: "never" };
    for (const key of keys) execFileSync("ssh-add", [key], { env, stdio: "ignore" });
    return {
      socket,
      guestSocket: path.join(RUNTIME_GUEST, AGENT_SOCKET_NAME),
      upstreamSocket: socket,
      upstreamDir,
      proxy: null,
      mode: "dedicated",
      warning: null,
      child,
    };
  } catch (error) {
    child.kill("SIGKILL");
    try {
      fs.rmSync(upstreamDir, { recursive: true, force: true });
    } catch {
      /* already gone */
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new DedicatedAgentError(`a dedicated agent could not load the keys (${reason})`);
  }
}

/** How long an identical agent log failure message stays suppressed
 * after it was first reported. A different message always reports. */
export const AGENT_LOG_FAILURE_DEDUPE_MS = 60_000;

export interface AgentLogFailureReporterDeps {
  logPath: string;
  notify?: ((message: string, level: "error") => void) | null;
  writeStderr?: (text: string) => void;
  now?: () => number;
  dedupeWindowMs?: number;
}

export function agentLogFailureMessage(error: Error, logPath: string): string {
  return `jail-tools: ssh-agent sign logging failed (${error.message}); the sign request was blocked and not forwarded. Investigate the agent log at ${logPath}`;
}

/** Report an agent log failure host-side, independent of the failing
 * log file itself. stderr is always written first; ctx.ui.notify is
 * also called when present, wrapped so a throwing notify can never
 * suppress stderr. An identical message repeated within the dedupe
 * window (60s by default) is suppressed after its first report, so a
 * guest reconnect-signing against a broken log cannot spam unbounded
 * notifies; a different message reports again. */
export function createAgentLogFailureReporter(deps: AgentLogFailureReporterDeps): (error: Error) => void {
  const writeStderr = deps.writeStderr ?? ((text: string) => { process.stderr.write(text); });
  const now = deps.now ?? Date.now;
  const windowMs = deps.dedupeWindowMs ?? AGENT_LOG_FAILURE_DEDUPE_MS;
  let lastMessage: string | null = null;
  let lastReportedAt = Number.NEGATIVE_INFINITY;
  return (error: Error): void => {
    const message = agentLogFailureMessage(error, deps.logPath);
    const at = now();
    if (message === lastMessage && at - lastReportedAt < windowMs) return;
    lastMessage = message;
    lastReportedAt = at;
    try {
      writeStderr(`${message}\n`);
    } finally {
      try {
        deps.notify?.(message, "error");
      } catch {
        /* a throwing notify must not suppress or mask the stderr report */
      }
    }
  };
}

interface AgentLogContext {
  profileKey: string;
  hostCwd: string;
  onLogFailure: (error: Error) => void;
}

/** Start the logging proxy in setup beside the agent it fronts, at the
 * runtime dir socket the guest binds. A proxy that cannot start fails
 * loud in the policy error style and cleans up the agent setup it was
 * fronting. There is no fallback to a direct bind: an unlogged agent
 * socket never reaches the guest. On success the setup socket becomes
 * the proxy path in both modes, while the upstream path stays in its
 * separate field, outside binds and facts. */
async function attachAgentProxy(setup: AgentSetup, runtimeDir: string, log: AgentLogContext): Promise<AgentSetup> {
  const proxyPath = path.join(runtimeDir, AGENT_SOCKET_NAME);
  let proxy: AgentProxy;
  try {
    proxy = await startAgentProxy({
      listenPath: proxyPath,
      upstreamPath: setup.upstreamSocket,
      logWriter: new AgentLogWriter(defaultAgentLogPath()),
      agentMode: setup.mode,
      profileKey: log.profileKey,
      hostCwd: log.hostCwd,
      runtimeDirBasename: path.basename(runtimeDir),
      orcaAgentSessionId: process.env.ORCA_AGENT_SESSION_ID || null,
      onLogFailure: log.onLogFailure,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await stopAgentSetup(setup);
    throw policyError(`ssh-agent logging proxy could not start at ${proxyPath} (${reason}); refusing to run an unlogged agent socket`);
  }
  setup.socket = proxyPath;
  setup.guestSocket = path.join(RUNTIME_GUEST, AGENT_SOCKET_NAME);
  setup.proxy = proxy;
  return setup;
}

/** Set up the ssh-agent the selection asked for. No silent fallback: the
 * shared socket runs only when the shared grant is in the label set. */
async function setupAgent(
  runtimeDir: string,
  requested: AgentChoice,
  dedicatedLabel: string | null,
  log: AgentLogContext,
): Promise<AgentSetup> {
  if (requested === "off") {
    return { socket: "", guestSocket: "", upstreamSocket: "", upstreamDir: null, proxy: null, mode: "off", warning: null, child: null };
  }
  if (requested === "shared") return attachAgentProxy(sharedAgent("shared", null), runtimeDir, log);
  let setup: AgentSetup;
  try {
    setup = await tryDedicatedAgent(runtimeDir);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (requested === "dedicated") {
      throw policyError(`${reason}; ${dedicatedLabel ?? "dedicated"} only selection forbids the shared ssh-agent socket`);
    }
    setup = sharedFallback(reason);
  }
  return attachAgentProxy(setup, runtimeDir, log);
}

type GuestMapper = (p: unknown) => string;

/** True when child is parent itself or sits below it. A relative
 * path names the parent itself only as ".." or "../..."; a child
 * literally named "..foo" stays inside. */
function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!(rel === ".." || rel.startsWith(".." + path.sep)) && !path.isAbsolute(rel));
}

function makeMapper(localCwd: string, bindList: readonly ResolvedBind[]): GuestMapper {
  const workspace = canonical(localCwd);
  const roots = bindList.map((bind) => bind.guest).map(canonical);
  const binds = [...bindList].sort((a, b) => {
    if (b.host.length !== a.host.length) return b.host.length - a.host.length;
    const aExact = a.guest === a.host ? 0 : 1;
    const bExact = b.guest === b.host ? 0 : 1;
    return aExact - bExact || a.guest.length - b.guest.length;
  });
  const guestBinds = binds
    .filter((bind) => bind.guest !== "/")
    .sort((a, b) => b.guest.length - a.guest.length);
  return function mapPath(p: unknown): string {
    const trimmed = String(p ?? "").trim().replace(/^@/, "");
    if (!trimmed) return GUEST_WORKSPACE;
    const absolute = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(workspace, trimmed);
    let candidate = absolute;
    if (candidate === GUEST_WORKSPACE || candidate.startsWith(GUEST_WORKSPACE + "/")) {
      const guestRel = path.relative(GUEST_WORKSPACE, candidate);
      candidate = guestRel ? path.join(workspace, guestRel) : workspace;
    }
    // A request that already names a guest bind path goes straight through.
    // Resolving it on the host first can land on the host target behind a
    // symlink, which misses a bind whose guest path differs from its host
    // path, such as the resolv.conf override in tests. The daemon checks
    // guest symlinks again inside the jail.
    for (const bind of guestBinds) {
      if (absolute === bind.guest || (bind.guest !== bind.host && isWithin(bind.guest, absolute))) {
        return absolute.split(path.sep).join("/");
      }
    }
    const effective = resolveChain(workspace, candidate);
    if (isWithin(workspace, effective)) {
      const rel = path.relative(workspace, effective);
      return rel ? path.posix.join(GUEST_WORKSPACE, rel.split(path.sep).join("/")) : GUEST_WORKSPACE;
    }
    for (const bind of binds) {
      if (isWithin(bind.host, effective)) {
        const hostPart = path.relative(bind.host, effective);
        return (hostPart ? path.join(bind.guest, hostPart) : bind.guest).split(path.sep).join("/");
      }
    }
    for (const bind of binds) {
      if (isWithin(bind.guest, effective)) {
        return effective.split(path.sep).join("/");
      }
    }
    for (const root of roots) {
      if (isWithin(root, effective)) {
        return effective.split(path.sep).join("/");
      }
    }
    throw policyError(
      `${absolute} is not bound into the jail; only the workspace, git dirs, skills and bound files are visible`,
    );
  };
}

export function removeOwnedArtifacts(owned: readonly OwnedPlaceholder[]): void {
  for (const artifact of owned) {
    try {
      const st = fs.lstatSync(artifact.path);
      if (st.dev !== artifact.dev || st.ino !== artifact.ino || st.ctimeMs !== artifact.ctimeMs) continue;
      if (artifact.kind === "file") {
        if (!st.isFile() || st.isSymbolicLink()) continue;
        if (fs.readFileSync(artifact.path, "utf8") !== artifact.content) continue;
        fs.rmSync(artifact.path, { force: true });
      } else {
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        if (fs.readdirSync(artifact.path).length > 0) continue;
        fs.rmdirSync(artifact.path);
      }
    } catch {
      /* already gone */
    }
  }
}

export class Jail {
  seq = 0;
  ownedArtifacts: OwnedPlaceholder[] = [];
  labels: readonly string[] = [];
  socketPath: string;
  child: ChildProcess;
  runtimeDir: string;
  agent: AgentSetup;
  mapPath: GuestMapper;
  permissions: ResolvedPermissions;
  /** Optional pre-request refresher, set only when the ardia-browser
   * grant bound. Runs ahead of host daemon requests (throttled by
   * the closure startJail installs, at most once per throttle
   * window), so the host-only endpoint file is revalidated against
   * the live shared app at tool call time rather than only at jail
   * start. The daemon ardiaWs op itself triggers no host refresh:
   * a guest query between host requests reads the file as the last
   * host refresh left it, so a stale endpoint can be served briefly
   * after the app dies. When no live instance answers, the refresh
   * instead starts the shared instance host-side (bounded, see
   * ensureArdiaSharedEndpoint) before serving, so the first guest
   * CLI invocation through a tool call after a cold start works
   * with no coordinator in the loop. */
  ardiaRefresh: (() => Promise<void>) | null = null;
  /** Host-only endpoint file ro-bound into the guest, and the
   * host-only sibling dir holding it. Both empty when the
   * ardia-browser grant did not run. Shutdown removes the dir. */
  ardiaEndpointFile = "";
  ardiaEndpointDir: string | null = null;

  constructor(
    socketPath: string,
    child: ChildProcess,
    runtimeDir: string,
    agent: AgentSetup,
    mapPath: GuestMapper,
    permissions: ResolvedPermissions,
  ) {
    this.socketPath = socketPath;
    this.child = child;
    this.runtimeDir = runtimeDir;
    this.agent = agent;
    this.mapPath = mapPath;
    this.permissions = permissions;
  }

  nextId(): number {
    return ++this.seq;
  }

  async send(id: number, op: string, args: Record<string, unknown>, onData?: (chunk: Buffer) => void, timeoutMs?: number): Promise<unknown> {
    if (this.ardiaRefresh) {
      try {
        await this.ardiaRefresh();
      } catch {
        /* a failed refresh serves no endpoint; tool calls continue */
      }
    }
    return this.sendRequest(id, op, args, onData, timeoutMs);
  }

  private sendRequest(id: number, op: string, args: Record<string, unknown>, onData?: (chunk: Buffer) => void, timeoutMs?: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ path: this.socketPath });
      let buf = "";
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const done = (fn: (value: unknown) => void, value: unknown) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        sock.destroy();
        fn(value);
      };
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => done(reject, new Error(`jail-tools: daemon request ${op} timed out after ${timeoutMs}ms`)), timeoutMs);
      }
      sock.on("connect", () => sock.write(JSON.stringify({ id, op, args }) + "\n"));
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          let msg: unknown;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (typeof msg !== "object" || msg === null) continue;
          if (!("id" in msg) || msg.id !== id) continue;
          const type = "type" in msg ? msg.type : undefined;
          if (type === "data") onData?.(Buffer.from(String("text" in msg ? (msg.text ?? "") : ""), "utf8"));
          else if (type === "result") done(resolve, "value" in msg ? msg.value : undefined);
          else if (type === "error") done(reject, new Error(String("message" in msg ? (msg.message ?? "daemon error") : "daemon error")));
        }
      });
      sock.on("error", (error) => done(reject, error));
      sock.on("close", () => {
        if (!settled) done(reject, new Error("jail daemon closed the connection"));
      });
    });
  }

  /** One daemon request with a 30 second timeout, so a hung daemon fails
   * the tool call instead of hanging it. Bash streaming calls go through
   * send directly and keep no fixed timeout beyond the caller timeout. */
  request(op: string, args: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<unknown> {
    return this.send(this.nextId(), op, args, undefined, timeoutMs);
  }

  /** Typed sibling for the daemon readFile op, which returns base64 text.
   * The runtime shape check keeps the cast at this one boundary. */
  async readFileBase64(guestPath: string): Promise<string> {
    const result = await this.request("readFile", { path: guestPath });
    if (typeof result !== "string") {
      throw new Error("jail-tools: daemon readFile returned a non-text result");
    }
    return result;
  }

  async shutdown(): Promise<void> {
    try {
      await Promise.race([
        this.request("shutdown"),
        new Promise((_resolve, reject) => setTimeout(() => reject(new Error("daemon shutdown timed out")), 800)),
      ]);
    } catch {
      /* daemon already gone; the kills below still run */
    }
    try {
      await this.agent.proxy?.close();
    } catch {
      /* proxy already gone */
    }
    this.agent.proxy = null;
    const agentChild = this.agent.child;
    if (agentChild && agentChild.exitCode === null) {
      agentChild.kill("SIGTERM");
      await new Promise((rest) => setTimeout(rest, 100));
      if (agentChild.exitCode === null) agentChild.kill("SIGKILL");
    }
    const child = this.child;
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((rest) => setTimeout(rest, 150));
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    removeOwnedArtifacts(this.ownedArtifacts);
    try {
      fs.rmSync(this.runtimeDir, { recursive: true, force: true });
    } catch {
      /* already gone */
    }
    if (this.ardiaEndpointDir) {
      try {
        fs.rmSync(this.ardiaEndpointDir, { recursive: true, force: true });
      } catch {
        /* already gone */
      }
      this.ardiaEndpointDir = null;
    }
    if (this.agent.upstreamDir) {
      try {
        fs.rmSync(this.agent.upstreamDir, { recursive: true, force: true });
      } catch {
        /* already gone */
      }
    }
  }
}

export interface StartJailOptions {
  profile?: ProfileDef;
  labels?: readonly string[];
  source?: SelectionSource;
  runtimeDir?: string;
}

/** Start one jail for one config profile and grant label set. The
 * ssh-agent runs before resolution, and the running socket and unit
 * pass through the facts, so the resolved argv and binds record the
 * agent bind that runs in one pass. Every failure removes the runtime
 * dir and stops the agent. The same bind list feeds bwrap argv, the
 * path mapper, and the daemon JAIL_BIND_ROOTS guard roots. */
export async function startJail(
  localCwd: string,
  ctx?: ExtensionContext,
  forced = false,
  options: StartJailOptions = {},
): Promise<Jail> {
  if (forced) throw new Error(`jail startup failed: forced by JAIL_TOOLS_FORCE_START_FAILURE in ${JAIL_NAME}`);
  let profile = options.profile;
  let source = options.source;
  if (!profile) {
    const envName = consumeEnvProfile();
    if (envName !== null) {
      profile = profileByKey(envName);
      source ??= "env";
    } else {
      const classification = classifyIdentity(localCwd);
      profile = profileByKey(classification.profileKey);
      source ??= classification.profileKey === "worker" ? "default" : "identity";
    }
  }
  const labels: readonly string[] = options.labels ?? profile.defaultLabels;
  if (profile.passthrough && !isPassthrough(localCwd)) {
    throw policyError(`profile ${profile.key} runs with no jail and needs a passthrough session; this session is jailed`);
  }
  if (profile.passthrough) {
    throw policyError(`profile ${profile.key} runs with no jail and must not start a jail`);
  }
  const runtimeDir = options.runtimeDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "jail-tools-"));
  let agent: AgentSetup;
  let orca: OrcaRuntimeFact = { runtimeFile: "", socket: "" };
  let ardia: ArdiaBrowserFact | null = null;
  let ardiaEndpointDir: string | null = null;
  let ardiaEndpointFile = "";
  let resolved: ResolvedPermissions;
  let ownedArtifacts: OwnedPlaceholder[] = [];
  // Reporting seam for agent log failures, chosen deliberately. The
  // proxy runs in this host Pi process. createAgentLogFailureReporter
  // always writes the Pi process stderr and also calls ctx.ui.notify
  // when present (guarded, so a throwing notify cannot suppress
  // stderr), surfacing the failure host-side independent of the
  // failing log file so it can be investigated where a line in that
  // same failing log would not. Identical repeats within the dedupe
  // window are suppressed after the first report. The guest
  // connection is blocked by the proxy either way.
  const reportAgentLogFailure = createAgentLogFailureReporter({
    logPath: defaultAgentLogPath(),
    notify: (message, level) => { ctx?.ui?.notify?.(message, level); },
  });
  try {
    agent = await setupAgent(runtimeDir, agentChoiceForLabels(profile, labels), profile.agentLabels?.dedicated ?? null, {
      profileKey: profile.key,
      hostCwd: canonical(localCwd),
      onLogFailure: reportAgentLogFailure,
    });
    orca = readOrcaRuntimeFact();
    ardia = await readArdiaBrowserFact();
    if (ardia) {
      // Create the empty host-only endpoint file before resolution,
      // so the ro-bind the grant emits over the fixed guest path
      // always has a real source file at spawn.
      const endpoint = createArdiaEndpointFile(runtimeDir);
      ardiaEndpointDir = endpoint.dir;
      ardiaEndpointFile = endpoint.file;
    }
    const facts = resolveFacts(localCwd, runtimeDir, { socket: agent.socket, bind: agentBindKindForMode(agent.mode) }, orca, ardia, ardiaEndpointFile);
    // Assign ownership immediately: resolveFacts already pre-created
    // placeholder files, and building the profile permission can still
    // throw (for example the symlinked .git refusal). The catch below
    // must clean exactly the tracked artifacts on that failure path too.
    ownedArtifacts = facts.ownedArtifacts;
    resolved = resolvePermission(buildProfilePermission({ profile, labels, facts }), facts, {
      source: source ?? "default",
      agentRequested: agentChoiceForLabels(profile, labels),
    });
  } catch (error) {
    await stopAgentSetup(agent!);
    removeOwnedArtifacts(ownedArtifacts);
    if (ardiaEndpointDir) {
      try { fs.rmSync(ardiaEndpointDir, { recursive: true, force: true }); } catch { /* already gone */ }
    }
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    throw error;
  }
  let child: ChildProcess | null = null;
  try {
    const socketHost = path.join(runtimeDir, SOCKET_NAME);
    // The guest PATH stays profile-only unless the ardia-browser
    // grant actually emitted its bin bind. The unit tag is the
    // recorded fact, so a selected grant with no usable fact adds
    // nothing to PATH.
    const ardiaBound = resolved.binds.some((bind) => bind.unit === "ardia-browser");
    if (ardiaBound && ardia) {
      // The launcher shim binds at ARDIA_BIN_GUEST/ardia, so its host
      // file must exist before spawn. The endpoint file was created
      // empty host-side before resolution and seeds from the
      // start-time validated URL; refreshes ahead of later host
      // requests keep it current (or truncate it) from then on.
      fs.writeFileSync(path.join(runtimeDir, ARDIA_SHIM_NAME), ardiaShimScript(), { mode: 0o755 });
      writeArdiaEndpointFile(ardiaEndpointFile, ardia.wsUrl);
    }
    const socketParentDirs = [
      ...(orca.runtimeFile && resolved.binds.some((bind) => bind.host === orca.socket)
        ? orcaSocketParentDirs(orca.socket)
        : []),
      ...(ardiaBound ? ardiaDataParentDirs(ardia) : []),
    ];
    const args: string[] = [...resolved.argv];
    args.push(
      "--setenv", "HOME", GUEST_HOME,
      "--setenv", "JAIL_TOOLS_HOST_CWD", canonical(localCwd),
      "--setenv", "USER", hostUsername(),
      "--setenv", "PATH", ardiaBound ? `${ARDIA_BIN_GUEST}:${jailPath()}` : jailPath(),
      "--setenv", "SSH_AUTH_SOCK", agent.guestSocket,
      "--setenv", "JAIL_BIND_ROOTS", daemonGuardRoots(resolved).join(":"),
      "--setenv", "TERM", "dumb",
      ...(process.env.LANG ? ["--setenv", "LANG", process.env.LANG] : []),
      ...(orca.runtimeFile && resolved.binds.some((bind) => bind.host === orca.socket)
        ? ["--setenv", "ORCA_USER_DATA_PATH", path.dirname(orca.runtimeFile)]
        : []),
      ...(socketParentDirs.length > 0
        ? ["--setenv", "JAIL_SOCKET_PARENT_DIRS", socketParentDirs.join(":")]
        : []),
      "--setenv", "JAIL_SHELL", realBin("bash") || "/bin/bash",
      "--chdir", GUEST_WORKSPACE,
      nodeBin(), "/jail-tools/daemon.ts", path.join(RUNTIME_GUEST, SOCKET_NAME),
    );

    let log = "";
    let spawnError: Error | null = null;
    child = spawn(bwrapBin(), args, { stdio: ["ignore", "pipe", "pipe"] });
    child.on("error", (error) => { spawnError = error; });
    if (child.stdout) child.stdout.on("data", (data: Buffer) => { log += data.toString("utf8"); });
    if (child.stderr) child.stderr.on("data", (data: Buffer) => { log += data.toString("utf8"); });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (fs.existsSync(socketHost)) break;
      if (child.exitCode !== null) throw new Error(`bwrap exited ${child.exitCode}: ${log.trim()}`);
      await new Promise((rest) => setTimeout(rest, 40));
    }
    if (!fs.existsSync(socketHost)) throw new Error(`socket never appeared: ${log.trim()}`);

    const created = new Jail(socketHost, child as ChildProcess, runtimeDir, agent, makeMapper(localCwd, resolved.binds), resolved);
    created.ownedArtifacts = ownedArtifacts;
    created.labels = [...labels];
    created.ardiaEndpointFile = ardiaEndpointFile;
    created.ardiaEndpointDir = ardiaEndpointDir;
    let ready = false;
    for (let attempt = 0; attempt < 50 && !ready; attempt++) {
      try {
        await created.request("ping");
        ready = true;
      } catch {
        await new Promise((rest) => setTimeout(rest, 40));
      }
    }
    if (!ready) throw new Error(`daemon did not answer ping: ${log.trim()}`);
    if (ardiaBound && ardia) {
      // Re-validate the shared endpoint from scratch (socket probe
      // plus control-file checks) ahead of host daemon requests,
      // throttled to one refresh per second and deduped while in
      // flight. A CLI invocation rides its bash tool call, so the
      // shim usually reads an endpoint revalidated moments earlier,
      // an app that appears after jail start included. When no live
      // instance answers, the refresh first makes the bounded
      // host-side start attempt, so a cold guest invocation starts
      // the one shared instance instead of the guest CLI spawning
      // its own app core in the jail; a failed start serves no
      // endpoint and the shim unsets ARDIA_WS as before. Known limits:
      // the daemon ardiaWs op itself triggers no host refresh, so a
      // guest querying the daemon directly (or invoking the CLI
      // repeatedly inside one long-running bash call) can be served
      // the endpoint as the last host refresh left it, and a stale
      // endpoint can be served briefly after the app dies, until
      // the next host request refresh truncates it. Failures clear
      // the endpoint file and never block the tool call itself.
      const ardiaFact = ardia;
      let lastRefreshAt = 0;
      let inflightRefresh: Promise<void> | null = null;
      created.ardiaRefresh = () => {
        if (inflightRefresh) return inflightRefresh;
        if (Date.now() - lastRefreshAt < 1000) return Promise.resolve();
        lastRefreshAt = Date.now();
        inflightRefresh = (async () => {
          try {
            await refreshArdiaEndpointFile(ardiaEndpointFile, ardiaFact);
          } catch {
            writeArdiaEndpointFile(ardiaEndpointFile, "");
          } finally {
            inflightRefresh = null;
          }
        })();
        return inflightRefresh;
      };
    }
    if (agent.warning) ctx?.ui?.notify?.(agent.warning, "warning");
    return created;
  } catch (error) {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    await stopAgentSetup(agent);
    removeOwnedArtifacts(ownedArtifacts);
    if (ardiaEndpointDir) {
      try { fs.rmSync(ardiaEndpointDir, { recursive: true, force: true }); } catch { /* already gone */ }
    }
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`jail startup failed: ${detail}`);
  }
}
