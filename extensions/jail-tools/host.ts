/**
 * Host side of jail-tools. Owns jail startup, ssh-agent setup, the RPC client,
 * and path confinement. index.ts only wires these into Pi's tool events.
 */
import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveChain } from "./jail-path.ts";
import {
  AGENT_SOCKET_NAME,
  GUEST_HOME,
  GUEST_WORKSPACE,
  RUNTIME_GUEST,
  consumeEnvSelection,
  daemonGuardRoots,
  hostHomeDir,
  hostUsername,
  isNoJailSelection,
  NO_JAIL_UNIT,
  replaceBindTriples,
  resolveUnits,
  type AgentChoice,
  type IdentityKind,
  type ResolvedBind,
  type ResolvedPermissions,
  type SelectionSource,
} from "./permissions.ts";
import { profileForIdentity } from "./config.ts";

export type { IdentityKind };

export { GUEST_WORKSPACE };
export type { ResolvedBind, ResolvedPermissions };
export const JAIL_NAME = "jail-tools";
const SOCKET_NAME = "jail.sock";
const HOST_HOME = hostHomeDir();
const DEFAULT_PASSTHROUGH_CWD = path.join(HOST_HOME, ".orca", "bots", "superbot");
const DEFAULT_BOT_TOKEN_ENV = "ORCA_AGENT_LAUNCH_TOKEN";
const DEFAULT_BOT_ID_ENV = "ORCA_BOT_ID";
const DEFAULT_SHARED_AGENT = `/run/user/${process.getuid()}/gcr/ssh`;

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

function profileToolBin(cmd: string): string | null {
  for (const dir of resolveProfileBinDirs(USER_PROFILE, SYSTEM_PROFILE)) {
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

function bwrapBin(): string {
  const override = process.env.JAIL_TOOLS_BWRAP;
  if (override) return override;
  const found = profileToolBin("bwrap");
  if (found) return found;
  throw policyError("bwrap binary not found in the Nix profile bin dirs and JAIL_TOOLS_BWRAP is unset");
}

function nodeBin(): string {
  const override = process.env.JAIL_TOOLS_NODE;
  if (override) return override;
  const found = profileToolBin("node");
  if (found) return found;
  throw policyError("node binary not found in the Nix profile bin dirs and JAIL_TOOLS_NODE is unset");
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
const MOUNTINFO_PATH = process.env.JAIL_TOOLS_MOUNTINFO || "/proc/self/mountinfo";
const SHARED_AGENT = process.env.JAIL_TOOLS_SHARED_AGENT_SOCKET || DEFAULT_SHARED_AGENT;
const USER_PROFILE = process.env.JAIL_TOOLS_USER_PROFILE || path.join(HOST_HOME, ".nix-profile");
const SYSTEM_PROFILE = process.env.JAIL_TOOLS_SYSTEM_PROFILE || "/run/current-system/sw";

/** The bin dirs of the two Nix profiles, user first then system, each
 * resolved host side through its symlinks to the store path. A profile
 * that does not resolve or has no bin dir is skipped. The resolved store
 * paths go into the guest PATH because the whole /nix/store is bound
 * read-only into the guest, while the symlink paths such as
 * ~/.nix-profile and /run/current-system/sw are not bound. This stops
 * working if the whole-store bind is replaced by a fixed closure set,
 * unless that set includes both profiles. */
export function resolveProfileBinDirs(userProfile: string, systemProfile: string): string[] {
  const dirs: string[] = [];
  for (const profile of [userProfile, systemProfile]) {
    try {
      const bin = path.join(fs.realpathSync(profile), "bin");
      if (!fs.statSync(bin).isDirectory()) continue;
      if (!dirs.includes(bin)) dirs.push(bin);
    } catch {
      continue;
    }
  }
  return dirs;
}

export function jailPath(): string {
  return resolveProfileBinDirs(USER_PROFILE, SYSTEM_PROFILE).join(":");
}

/** A clear policy error that names the jail, never a raw ENOENT. */
function policyError(message: string): Error {
  return new Error(`jail-tools: confinement error in jail "${JAIL_NAME}": ${message}`);
}

export function canonical(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

interface MountEntry {
  root: string;
  mountpoint: string;
}

function decodeMountField(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_m, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));
}

/** Mounts from mountinfo. The root field is the bind source path inside its
 * source filesystem, and the mountpoint is where the guest sees it. A missing
 * or unreadable file gives no mounts, so callers fail closed. */
function readMounts(): MountEntry[] {
  let text: string;
  try {
    text = fs.readFileSync(MOUNTINFO_PATH, "utf8");
  } catch {
    return [];
  }
  const mounts: MountEntry[] = [];
  for (const line of text.split("\n")) {
    const fields = line.split(" ");
    if (fields.length < 6) continue;
    mounts.push({ root: decodeMountField(fields[3]), mountpoint: decodeMountField(fields[4]) });
  }
  return mounts;
}

function segments(p: string): string[] {
  return p.split("/").filter(Boolean);
}

/** True when one path is a suffix of the other at a segment boundary, with
 * at least two segments in the shorter path. A bind root inside a guest can
 * drop the host prefix that mounted the source filesystem, so the root for
 * the bot home can read a tail without the leading home segment while the
 * host path reads the full home path. The longer tail still names the
 * same directory. A one segment tail such as /superbot is too weak to trust. */
function sameBotHomeTail(a: string, b: string): boolean {
  const as = segments(a);
  const bs = segments(b);
  const pair = as.length <= bs.length ? [as, bs] : [bs, as];
  const short = pair[0];
  const long = pair[1];
  if (short.length < 2) return false;
  return long.slice(long.length - short.length).join("/") === short.join("/");
}

/** Resolve a cwd under the guest workspace mount back to its bind source.
 * A Pi process inside a bound guest reports /workspace, and the host bot home
 * path never appears there as a string. The mountinfo root for /workspace
 * names the source directory, so a Superbot home resolves to the bot home
 * and a worker workspace resolves to the worker directory. A cwd outside
 * /workspace resolves to itself. A cwd under /workspace with no matching
 * mount resolves to itself and then fails the bot home comparison. */
function resolveGuestCwd(cwd: string): string {
  const absolute = path.resolve(cwd);
  if (absolute !== GUEST_WORKSPACE && !absolute.startsWith(GUEST_WORKSPACE + "/")) return absolute;
  let best: MountEntry | null = null;
  for (const mount of readMounts()) {
    const mp = mount.mountpoint;
    if ((absolute === mp || absolute.startsWith(mp + "/")) && (!best || mp.length > best.mountpoint.length)) {
      best = mount;
    }
  }
  if (!best) return absolute;
  const rel = path.relative(best.mountpoint, absolute);
  return rel ? path.join(best.root, rel) : best.root;
}

/** The session identity decision. One function owns the label, the cwd match,
 * and the jail or passthrough outcome, so /jail and startup cannot drift.
 * Passthrough needs the bot home (resolved through /workspace first) plus a
 * token identity. The configured launch token and ORCA_BOT_TOOLS_TOKEN
 * classify as passthrough there, and only that kind runs with no jail. The
 * bot id env alone at the bot home classifies as bot and runs jailed under
 * the bot profile. Every other session, including one with bot identity in
 * a worker workspace and one with no identity at the bot home, is a jailed
 * worker. Env values never leave this function. Only the name of a present
 * var is reported. */
export interface SessionIdentity {
  kind: IdentityKind;
  cwdMatch: boolean;
  resolvedCwd: string;
  identityEnvVar: string | null;
}

const IDENTITY_LABELS: Record<IdentityKind, string> = {
  passthrough: "superbot passthrough (no jail)",
  bot: "bot (jailed)",
  worker: "worker (jailed)",
};

export function identityLabel(kind: IdentityKind): string {
  return IDENTITY_LABELS[kind];
}

export function isNoJailIdentity(identity: SessionIdentity): boolean {
  return identity.kind === "passthrough";
}

function presentEnvVar(names: readonly string[]): string | null {
  for (const name of names) {
    if ((process.env[name] || "").trim().length > 0) return name;
  }
  return null;
}

export function classifyIdentity(cwd: string): SessionIdentity {
  const resolvedCwd = resolveGuestCwd(cwd);
  const botHome = canonical(PASSTHROUGH_CWD);
  const cwdMatch = canonical(resolvedCwd) === botHome || sameBotHomeTail(resolvedCwd, PASSTHROUGH_CWD);
  const tokenEnvVar = presentEnvVar([BOT_TOKEN_ENV, ORCA_BOT_TOOLS_TOKEN_ENV]);
  const botIdEnvVar = presentEnvVar([BOT_ID_ENV]);
  let kind: IdentityKind = "worker";
  if (cwdMatch && tokenEnvVar) kind = "passthrough";
  else if (cwdMatch && botIdEnvVar) kind = "bot";
  return {
    kind,
    cwdMatch,
    resolvedCwd,
    identityEnvVar: cwdMatch ? tokenEnvVar ?? botIdEnvVar : null,
  };
}

export function isPassthrough(cwd: string): boolean {
  return isNoJailIdentity(classifyIdentity(cwd));
}

/** Git validation from host.ts, run when git-rw is in a selection. The
 * linked-worktree resolver throws a policy error for a crafted gitfile. */
export function validateGitBinds(localCwd: string): void {
  linkedGitBinds(localCwd);
}

/** One host path bound at one guest path. The bwrap argv and the path
 * mapper both consume this shape, for bound files, git dirs, and skills. */
interface BindPair {
  host: string;
  guest: string;
}

/** The workspace .git entry, at the workspace root only. The jail binds
 * localCwd at /workspace, so a .git entry in an ancestor directory sits
 * outside the jail entirely. Binding its git dirs read-write would widen
 * confinement without making git work inside. The lstat result travels
 * with the path, so callers do not stat the same entry twice. */
function findGitEntry(cwd: string): { entry: string; st: fs.Stats } | null {
  const entry = path.join(cwd, ".git");
  try {
    return { entry, st: fs.lstatSync(entry) };
  } catch {
    return null;
  }
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function hasCommonDir(dir: string): boolean {
  return fs.existsSync(path.join(dir, "commondir"));
}

/** Validate one git dir. A gitfile can name any host directory, so a bare
 * directory check would let a crafted workspace bind a private dir such as
 * an ssh dir read-write. A real git dir carries a HEAD file, plus either its
 * own objects dir or a commondir file for a per-worktree git dir. The common
 * dir must carry objects and refs, which only a real common dir does. */
function assertGitDir(dir: string, label: string): void {
  if (!isDir(dir)) throw policyError(`${label} ${dir} is missing or is not a directory`);
  if (!fs.existsSync(path.join(dir, "HEAD"))) {
    throw policyError(`${label} ${dir} is not a git directory (no HEAD file)`);
  }
  if (!isDir(path.join(dir, "objects")) && !hasCommonDir(dir)) {
    throw policyError(`${label} ${dir} is not a git directory (no objects dir or commondir file)`);
  }
}

function assertCommonDir(dir: string, label: string): void {
  assertGitDir(dir, label);
  if (!isDir(path.join(dir, "objects")) || !isDir(path.join(dir, "refs"))) {
    throw policyError(`${label} ${dir} is not a common git directory (no objects and refs dirs)`);
  }
}

/** Resolve the commondir file inside one concrete git dir, if it has one.
 * Returns the raw file content and the host common dir it points to. */
function resolveCommonDir(gitDir: string, label: string): { raw: string; commonDir: string } | null {
  if (!hasCommonDir(gitDir)) return null;
  const commonFile = path.join(gitDir, "commondir");
  let common: string;
  try {
    common = fs.readFileSync(commonFile, "utf8").trim();
  } catch {
    throw policyError(`cannot read commondir ${commonFile}`);
  }
  if (!common) throw policyError(`commondir ${commonFile} is empty`);
  const commonDir = path.isAbsolute(common) ? common : path.resolve(gitDir, common);
  assertCommonDir(commonDir, `${label} commondir ${commonFile} points to`);
  return { raw: common, commonDir };
}

/** Provenance for a per-worktree git dir. A real per-worktree git dir holds
 * a gitdir file that points back at its worktree .git entry. A crafted
 * gitfile that names another worktree's git dir fails this check, so the
 * jail binds only the git dir that belongs to this workspace. A git dir
 * with no commondir file (a main repo .git, or a submodule git dir reached
 * the same way) has no back-pointer to check. The README states the limit
 * that remains for that case. */
function assertGitdirBackPointer(gitDir: string, gitEntry: string): void {
  if (!hasCommonDir(gitDir)) return;
  const backFile = path.join(gitDir, "gitdir");
  let back: string;
  try {
    back = fs.readFileSync(backFile, "utf8").trim();
  } catch {
    throw policyError(`per-worktree git dir ${gitDir} has no readable gitdir back-pointer`);
  }
  if (!back) throw policyError(`per-worktree git dir ${gitDir} has an empty gitdir back-pointer`);
  const resolved = path.isAbsolute(back) ? back : path.resolve(gitDir, back);
  if (!sameEntryPath(resolved, gitEntry)) {
    throw policyError(`gitfile ${gitEntry} points to per-worktree git dir ${gitDir} that belongs to ${resolved}`);
  }
}

/** Compare two paths to a .git entry without following the entry itself.
 * Canonicalizing the full path follows a symlinked .git to its git dir on
 * both sides, which would make any per-worktree dir pass for a symlinked
 * entry. Canonicalizing only the parent directory resolves symlinked
 * components above the entry and leaves the entry name in place. */
function sameEntryPath(a: string, b: string): boolean {
  const norm = (p: string) => path.join(canonical(path.dirname(p)), path.basename(p));
  return norm(a) === norm(b);
}

/** Raw core.worktree from a git dir config, or null. A submodule git dir
 * sets it to the submodule checkout, relative to the git dir. On the host
 * that resolves to the submodule workspace, but inside the jail the git
 * dir sits at a different guest path, so the same relative target does
 * not land on /workspace and git fails with a raw chdir error. The caller
 * resolves the raw value from the guest git dir and fails closed when it
 * does not land on /workspace. A per-worktree git dir has no config file,
 * so it returns null here. */
function readCoreWorktree(gitDir: string): string | null {
  if (hasCommonDir(gitDir)) return null;
  const git = realBin("git") || "git";
  try {
    const out = execFileSync(git, ["config", "--file", path.join(gitDir, "config"), "--get", "core.worktree"], {
      encoding: "utf8",
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

/** Parse a .git file the way git does. Git requires the literal prefix
 * "gitdir: " (one space), then the path, and strips every trailing CR or
 * LF. Trailing spaces and tabs stay part of the path in git, so git
 * rejects them only when that path does not exist. This parser rejects
 * them outright, which stays fail closed. Anything looser (a tab after
 * the colon, a second space, an extra nonblank line) makes a path git
 * rejects, so the host must fail closed with a policy error instead of
 * binding dirs and letting git fail raw inside the jail. */
function parseGitfile(contents: string, gitEntry: string): string {
  if (!contents.startsWith("gitdir: ")) throw policyError(`gitfile ${gitEntry} has no gitdir line`);
  const line = contents.slice("gitdir: ".length).replace(/[\r\n]+$/, "");
  if (/[\r\n]/.test(line)) throw policyError(`gitfile ${gitEntry} has extra lines after its gitdir line`);
  if (/[ \t]$/.test(line)) throw policyError(`gitfile ${gitEntry} has trailing whitespace in its gitdir line`);
  if (!line) throw policyError(`gitfile ${gitEntry} has an empty gitdir line`);
  return line;
}

/** Resolve a linked worktree's .git entry to the bind pairs git needs
 * inside the jail, for both entry kinds. A .git file (gitfile) names its
 * git dir in a gitdir line. A symlinked .git names it by its link target.
 * Both resolve to one concrete git dir, then share the commondir
 * resolution above, so neither kind skips the common dir. A normal
 * checkout has a .git directory and needs no bind. Anything that cannot
 * be resolved to a real git dir gets a policy error, never a raw git
 * error. */
function linkedGitBinds(localCwd: string): BindPair[] {
  const found = findGitEntry(localCwd);
  if (!found) return [];
  const { entry: gitEntry, st } = found;
  if (st.isDirectory()) return [];

  let gitDir: string;
  let rawTarget: string | null = null;
  if (st.isSymbolicLink()) {
    try {
      rawTarget = fs.readlinkSync(gitEntry);
    } catch {
      throw policyError(`cannot read symlink target of ${gitEntry}`);
    }
    gitDir = canonical(gitEntry);
    assertGitDir(gitDir, `gitfile symlink ${gitEntry} points to`);
  } else {
    let contents: string;
    try {
      contents = fs.readFileSync(gitEntry, "utf8");
    } catch {
      throw policyError(`cannot read gitfile ${gitEntry}`);
    }
    rawTarget = parseGitfile(contents, gitEntry);
    gitDir = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(path.dirname(gitEntry), rawTarget);
    assertGitDir(gitDir, `gitfile ${gitEntry} points to`);
  }
  assertGitdirBackPointer(gitDir, gitEntry);

  const resolved = resolveCommonDir(gitDir, `gitfile ${gitEntry}`);
  const commonDir = resolved ? resolved.commonDir : gitDir;
  if (!resolved) assertCommonDir(commonDir, `gitfile ${gitEntry} points to`);

  // Bind pairs. Every dir is bound at its exact host path and at its resolved
  // form, for targets written through symlinked components. Git inside the
  // jail also resolves a relative target from the guest .git path at
  // /workspace/.git, and an absolute symlink target verbatim, so both
  // entry kinds need that guest-resolved pair too. The commondir guest
  // path follows from the guest git dir the same way.
  const pairs: BindPair[] = [];
  const add = (host: string, guest: string) => {
    if (guest === "/") return;
    if (!pairs.some((b) => b.host === host && b.guest === guest)) pairs.push({ host, guest });
  };
  add(commonDir, commonDir);
  add(gitDir, gitDir);
  add(canonical(commonDir), canonical(commonDir));
  add(canonical(gitDir), canonical(gitDir));
  const guestEntry = path.join(GUEST_WORKSPACE, ".git");
  let guestGitDir: string | null = null;
  if (rawTarget) {
    guestGitDir = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(path.dirname(guestEntry), rawTarget);
    add(gitDir, guestGitDir);
  }
  if (guestGitDir && resolved && !path.isAbsolute(resolved.raw)) {
    add(commonDir, path.resolve(guestGitDir, resolved.raw));
  }
  const coreWorktree = readCoreWorktree(gitDir);
  if (coreWorktree && guestGitDir) {
    const guestWorktree = path.isAbsolute(coreWorktree) ? coreWorktree : path.resolve(guestGitDir, coreWorktree);
    if (guestWorktree !== GUEST_WORKSPACE) {
      throw policyError(
        `git dir ${gitDir} sets core.worktree to ${guestWorktree} inside the jail, not ${GUEST_WORKSPACE}; submodule workspaces are not supported, use a standalone checkout or disable jail-tools`,
      );
    }
  }
  // Shallow guest paths first, so a common dir bound at a parent guest path
  // does not hide a per-worktree git dir bound below it.
  pairs.sort((a, b) => a.guest.split("/").length - b.guest.split("/").length);
  return pairs;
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
      if (ownedOnly && (st.uid !== process.getuid() || (st.mode & 0o022) !== 0)) return;
      files.push({ host, guest });
    } catch {
      /* not present on this host */
    }
  };
  add(path.join(HOST_HOME, ".config", "git", "config"), path.join(GUEST_HOME, ".config", "git", "config"));
  add(path.join(HOST_HOME, ".ssh", "config"), path.join(GUEST_HOME, ".ssh", "config"), true);
  add(path.join(HOST_HOME, ".ssh", "known_hosts"), path.join(GUEST_HOME, ".ssh", "known_hosts"));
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
 * dummy file. A missing host file skips the bind instead of failing startup. */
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
  return binds;
}

/** Facts for resolveUnits. Each callback runs at most once per resolve. */
export function resolveFacts(localCwd: string, runtimeDir: string) {
  return {
    localCwd: canonical(localCwd),
    runtimeDir,
    daemonFile: DAEMON,
    daemonSiblingFile: path.join(path.dirname(DAEMON), "jail-path.ts"),
    sharedAgentSocket: SHARED_AGENT,
    boundFiles: () => boundFiles(),
    fixedBinds: () => fixedBinds(),
    skillsBinds: () => skillsBinds(),
    linkedGitBinds: () => linkedGitBinds(localCwd),
  };
}

export function resolveForSelection(
  localCwd: string,
  runtimeDir: string,
  selection: readonly string[],
  source: SelectionSource = "default",
): ResolvedPermissions {
  return resolveUnits(selection, resolveFacts(localCwd, runtimeDir), source);
}

interface AgentSetup {
  socket: string;
  guestSocket: string;
  mode: "dedicated" | "shared" | "shared-fallback" | "off";
  warning: string | null;
  child: ChildProcess | null;
}

function sharedAgent(mode: "shared" | "shared-fallback", warning: string | null): AgentSetup {
  if (!fs.existsSync(SHARED_AGENT)) {
    throw policyError(`shared ssh-agent socket ${SHARED_AGENT} is missing; cannot supply credentials without a fallback`);
  }
  return { socket: SHARED_AGENT, guestSocket: SHARED_AGENT, mode, warning, child: null };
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

/** Start a dedicated per-session ssh-agent holding only the configured keys.
 * ssh-add loads the keys host-side, so no key contents pass through this process.
 * A passphrase-protected key cannot load without a prompt, so the exact limit
 * is reported. The caller decides whether a shared fallback is allowed. */
async function tryDedicatedAgent(runtimeDir: string): Promise<AgentSetup> {
  const keys = configuredKeys().filter((key) => fs.existsSync(key));
  const protectedKeys = keys.filter((key) => exitStatus("ssh-keygen", ["-y", "-P", "", "-f", key]) !== 0);
  if (keys.length === 0 || protectedKeys.length > 0) {
    const reason = protectedKeys.length
      ? `a dedicated agent cannot load the passphrase-protected key ${path.basename(protectedKeys[0])} without a prompt (ssh-keygen -y -P '' was refused)`
      : "no private key is available for a dedicated agent";
    throw new DedicatedAgentError(reason);
  }
  const socket = path.join(runtimeDir, AGENT_SOCKET_NAME);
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
      mode: "dedicated",
      warning: null,
      child,
    };
  } catch (error) {
    child.kill("SIGKILL");
    try {
      fs.rmSync(socket, { force: true });
    } catch {
      /* already gone */
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new DedicatedAgentError(`a dedicated agent could not load the keys (${reason})`);
  }
}

/** Set up the ssh-agent the selection asked for. No silent fallback: the
 * shared socket runs only when ssh-agent-shared is in the selection. */
async function setupAgent(runtimeDir: string, requested: AgentChoice): Promise<AgentSetup> {
  if (requested === "off") {
    return { socket: "", guestSocket: "", mode: "off", warning: null, child: null };
  }
  if (requested === "shared") return sharedAgent("shared", null);
  try {
    return await tryDedicatedAgent(runtimeDir);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (requested === "dedicated") {
      throw policyError(`${reason}; ssh-agent-dedicated only selection forbids the shared ssh-agent socket`);
    }
    return sharedFallback(reason);
  }
}

type GuestMapper = (p: unknown) => string;

/** True when child is parent itself or sits below it. */
function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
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

export class Jail {
  seq = 0;
  socketPath: string;
  child: ChildProcess;
  runtimeDir: string;
  agent: AgentSetup;
  mapPath: GuestMapper;
  permissions: ResolvedPermissions;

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

  send(id: number, op: string, args: Record<string, unknown>, onData?: (chunk: Buffer) => void): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ path: this.socketPath });
      let buf = "";
      let settled = false;
      const done = (fn: (value: unknown) => void, value: unknown) => {
        if (settled) return;
        settled = true;
        sock.destroy();
        fn(value);
      };
      sock.on("connect", () => sock.write(JSON.stringify({ id, op, args }) + "\n"));
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          let msg: any;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.id !== id) continue;
          if (msg.type === "data") onData?.(Buffer.from(msg.text, "utf8"));
          else if (msg.type === "result") done(resolve, msg.value);
          else if (msg.type === "error") done(reject, new Error(msg.message));
        }
      });
      sock.on("error", (error) => done(reject, error));
      sock.on("close", () => {
        if (!settled) done(reject, new Error("jail daemon closed the connection"));
      });
    });
  }

  request(op: string, args: Record<string, unknown> = {}): Promise<unknown> {
    return this.send(this.nextId(), op, args);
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
    try {
      fs.rmSync(this.runtimeDir, { recursive: true, force: true });
    } catch {
      /* already gone */
    }
  }
}

export interface StartJailOptions {
  resolved?: ResolvedPermissions;
  runtimeDir?: string;
  selection?: readonly string[];
  source?: SelectionSource;
}

/** Start one jail from one frozen ResolvedPermissions. Every failure removes
 * the runtime dir and stops the agent. The same bind list feeds bwrap argv,
 * the path mapper, and the daemon JAIL_BIND_ROOTS guard roots. */
export async function startJail(
  localCwd: string,
  ctx?: ExtensionContext,
  forced = false,
  options: StartJailOptions = {},
): Promise<Jail> {
  if (forced) throw new Error(`jail startup failed: forced by JAIL_TOOLS_FORCE_START_FAILURE in ${JAIL_NAME}`);
  const requested = options.resolved?.selection ?? options.selection;
  if (requested && isNoJailSelection(requested) && !isPassthrough(localCwd)) {
    throw policyError(
      `unit ${NO_JAIL_UNIT} needs a Superbot home cwd with passthrough identity; this session is jailed`,
    );
  }
  const runtimeDir = options.runtimeDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "jail-tools-"));
  let resolved: ResolvedPermissions;
  try {
    if (options.resolved) {
      resolved = options.resolved;
    } else if (options.selection) {
      resolved = resolveForSelection(localCwd, runtimeDir, options.selection, options.source ?? "default");
    } else {
      const envSelection = consumeEnvSelection();
      const identitySelection =
        classifyIdentity(localCwd).kind === "bot" ? profileForIdentity("bot") : profileForIdentity("worker");
      resolved = resolveForSelection(
        localCwd,
        runtimeDir,
        envSelection ?? identitySelection,
        envSelection ? "env" : "default",
      );
    }
  } catch (error) {
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    throw error;
  }
  let agent: AgentSetup;
  try {
    agent = await setupAgent(runtimeDir, resolved.agentRequested);
  } catch (error) {
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    throw error;
  }
  // The resolved list holds the requested agent binds. The bind that runs
  // follows the agent setup outcome: a dedicated bind whose socket never
  // started must not reach bwrap, and a shared fallback bind replaces it.
  const agentUnit = agent.mode === "dedicated" ? "ssh-agent-dedicated" : agent.mode === "off" ? null : "ssh-agent-shared";
  const agentBinds = resolved.binds.filter((bind) => bind.unit === "ssh-agent-dedicated" || bind.unit === "ssh-agent-shared");
  const finalBinds: ResolvedBind[] = resolved.binds.filter(
    (bind) => bind.unit !== "ssh-agent-dedicated" && bind.unit !== "ssh-agent-shared",
  );
  let finalAgentBind: ResolvedBind | null = null;
  if (agentUnit && agent.socket) {
    const at = agentBinds.length > 0 ? Math.max(0, resolved.binds.indexOf(agentBinds[0])) : finalBinds.length;
    const bind: ResolvedBind = { host: agent.socket, guest: agent.guestSocket, mode: "rw", unit: agentUnit };
    finalAgentBind = Object.freeze(bind);
    finalBinds.splice(at, 0, finalAgentBind);
  }
  // The resolved argv holds the requested agent binds at the positions
  // recorded during resolution. Remove exactly those triples and put the
  // bind that runs at the first recorded spot. A dedicated bind whose
  // socket never started must not reach bwrap, and a shared fallback bind
  // replaces it there.
  const replaced = replaceBindTriples(resolved.argv, resolved.agentBindArgvIndices, finalAgentBind);
  const finalResolved: ResolvedPermissions = Object.freeze({
    ...resolved,
    binds: Object.freeze(finalBinds),
    argv: Object.freeze(replaced.argv),
    agentBindArgvIndices: Object.freeze(finalAgentBind && replaced.bindIndex >= 0 ? [replaced.bindIndex] : []),
  });
  let child: ChildProcess | null = null;
  try {
    const socketHost = path.join(runtimeDir, SOCKET_NAME);
    const args: string[] = [...replaced.argv];
    args.push(
      "--setenv", "HOME", GUEST_HOME,
      "--setenv", "USER", hostUsername(),
      "--setenv", "PATH", jailPath(),
      "--setenv", "SSH_AUTH_SOCK", agent.guestSocket,
      "--setenv", "JAIL_BIND_ROOTS", daemonGuardRoots(finalResolved).join(":"),
      "--setenv", "TERM", "dumb",
      "--setenv", "JAIL_SHELL", realBin("bash") || "/bin/bash",
      "--chdir", GUEST_WORKSPACE,
      nodeBin(), "/jail-tools/daemon.ts", path.join(RUNTIME_GUEST, SOCKET_NAME),
    );

    let log = "";
    let spawnError: Error | null = null;
    child = spawn(bwrapBin(), args, { stdio: ["ignore", "pipe", "pipe"] });
    child.on("error", (error) => { spawnError = error; });
    child.stdout.on("data", (data: Buffer) => { log += data.toString("utf8"); });
    child.stderr.on("data", (data: Buffer) => { log += data.toString("utf8"); });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (fs.existsSync(socketHost)) break;
      if (child.exitCode !== null) throw new Error(`bwrap exited ${child.exitCode}: ${log.trim()}`);
      await new Promise((rest) => setTimeout(rest, 40));
    }
    if (!fs.existsSync(socketHost)) throw new Error(`socket never appeared: ${log.trim()}`);

    const created = new Jail(socketHost, child as ChildProcess, runtimeDir, agent, makeMapper(localCwd, finalResolved.binds), finalResolved);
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
    if (agent.warning) ctx?.ui?.notify?.(agent.warning, "warning");
    return created;
  } catch (error) {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    if (agent.child && agent.child.exitCode === null) agent.child.kill("SIGKILL");
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`jail startup failed: ${detail}`);
  }
}
