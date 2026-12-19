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

export const JAIL_NAME = "jail-tools";
export const GUEST_WORKSPACE = "/workspace";
const GUEST_HOME = "/home/duskyelf";
const RUNTIME_GUEST = "/run/jail-tools";
const SOCKET_NAME = "jail.sock";
const AGENT_SOCKET_NAME = "agent.sock";
const HOST_HOME = "/home/duskyelf";
const DEFAULT_PASSTHROUGH_CWD = "/home/duskyelf/.orca/bots/superbot";
const DEFAULT_BOT_TOKEN_ENV = "ORCA_AGENT_LAUNCH_TOKEN";
const DEFAULT_SHARED_AGENT = "/run/user/1000/gcr/ssh";

function realBin(cmd: string): string | null {
  try {
    const found = execFileSync("/bin/sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" }).trim();
    if (!found) return null;
    return execFileSync("/bin/sh", ["-c", `readlink -f ${JSON.stringify(found)}`], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

const BWRAP =
  process.env.JAIL_TOOLS_BWRAP ||
  realBin("bwrap") ||
  "/nix/store/6ilvnj7fp3gpgsigkxa23bnvxnxbl0d9-bubblewrap-0.13.1/bin/bwrap";
const NODE =
  process.env.JAIL_TOOLS_NODE ||
  realBin("node") ||
  "/nix/store/7phivgbpbdd1dd1ckg21gyyxqy6dyjgq-nodejs-slim-24.22.3/bin/node";
const DAEMON = path.join(path.dirname(fileURLToPath(import.meta.url)), "daemon.ts");
const PASSTHROUGH_CWD = process.env.JAIL_TOOLS_PASSTHROUGH_CWD || DEFAULT_PASSTHROUGH_CWD;
const BOT_TOKEN_ENV = process.env.JAIL_TOOLS_BOT_TOKEN_ENV || DEFAULT_BOT_TOKEN_ENV;
const SHARED_AGENT = process.env.JAIL_TOOLS_SHARED_AGENT_SOCKET || DEFAULT_SHARED_AGENT;

function jailPath(): string {
  const cmds = [
    "bash", "git", "ssh", "ssh-add", "ssh-keygen", "cat", "ls", "mkdir", "sleep",
    "sed", "grep", "find", "node", "cp", "mv", "rm", "touch", "head", "tail",
    "tr", "sort", "uniq", "awk", "stat", "printf", "env", "kill", "wc",
  ];
  const dirs: string[] = [];
  for (const cmd of cmds) {
    const bin = realBin(cmd);
    if (!bin) continue;
    const dir = path.dirname(bin);
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  return dirs.join(":");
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

export function isPassthrough(cwd: string): boolean {
  const token = (process.env[BOT_TOKEN_ENV] || "").trim();
  return canonical(cwd) === canonical(PASSTHROUGH_CWD) && token.length > 0;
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

/** Guest paths the tools may name through the roots loop: the workspace,
 * the bound files, and the fixed read-only mounts. Git dirs and skills
 * travel through the bind list instead and match in the loops above. */
function allowedRoots(): string[] {
  return [
    GUEST_WORKSPACE,
    RUNTIME_GUEST,
    ...fixedBinds().map((bind) => bind.guest),
    ...boundFiles().map((file) => file.guest),
  ];
}

interface AgentSetup {
  socket: string;
  guestSocket: string;
  mode: "dedicated" | "shared-fallback";
  warning: string | null;
  child: ChildProcess | null;
}

function sharedFallback(reason: string): AgentSetup {
  if (!fs.existsSync(SHARED_AGENT)) {
    throw policyError(`shared ssh-agent socket ${SHARED_AGENT} is missing; cannot supply credentials without a fallback`);
  }
  return {
    socket: SHARED_AGENT,
    guestSocket: SHARED_AGENT,
    mode: "shared-fallback",
    warning: `jail-tools: ${reason}; fell back to the shared ssh-agent at ${SHARED_AGENT}`,
    child: null,
  };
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

/** Start a dedicated per-session ssh-agent holding only the configured keys.
 * ssh-add loads the keys host-side, so no key contents pass through this process.
 * A passphrase-protected key cannot load without a prompt, so the exact limit
 * is reported and the shared socket is used with a warning. */
async function setupAgent(runtimeDir: string): Promise<AgentSetup> {
  const keys = configuredKeys().filter((key) => fs.existsSync(key));
  const protectedKeys = keys.filter((key) => exitStatus("ssh-keygen", ["-y", "-P", "", "-f", key]) !== 0);

  if (keys.length > 0 && protectedKeys.length === 0) {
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
      return sharedFallback(`a dedicated agent could not load the keys (${reason})`);
    }
  }

  const reason = protectedKeys.length
    ? `a dedicated agent cannot load the passphrase-protected key ${path.basename(protectedKeys[0])} without a prompt (ssh-keygen -y -P '' was refused)`
    : "no private key is available for a dedicated agent";
  return sharedFallback(reason);
}

/** Parent directories needed to bind an agent socket at its guest path. A
 * dedicated socket already sits inside the runtime dir bind. */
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

type GuestMapper = (p: unknown) => string;

/** True when child is parent itself or sits below it. */
function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function makeMapper(localCwd: string, bindList: BindPair[]): GuestMapper {
  const workspace = canonical(localCwd);
  const roots = allowedRoots().map(canonical);
  const binds = [...bindList].sort((a, b) => {
    if (b.host.length !== a.host.length) return b.host.length - a.host.length;
    const aExact = a.guest === a.host ? 0 : 1;
    const bExact = b.guest === b.host ? 0 : 1;
    return aExact - bExact || a.guest.length - b.guest.length;
  });
  const files = boundFiles();
  const guestBinds = binds
    .filter((bind) => bind.guest !== "/")
    .sort((a, b) => b.guest.length - a.guest.length);
  return function mapPath(p: unknown): string {
    const trimmed = String(p ?? "").trim().replace(/^@/, "");
    if (!trimmed) return GUEST_WORKSPACE;
    const absolute = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(workspace, trimmed);
    const bound = files.find((file) => file.host === absolute);
    if (bound) return bound.guest;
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

  constructor(socketPath: string, child: ChildProcess, runtimeDir: string, agent: AgentSetup, mapPath: GuestMapper) {
    this.socketPath = socketPath;
    this.child = child;
    this.runtimeDir = runtimeDir;
    this.agent = agent;
    this.mapPath = mapPath;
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

/** Start one jail. Every failure removes the runtime dir and stops the agent. */
export async function startJail(localCwd: string, ctx?: ExtensionContext, forced = false): Promise<Jail> {
  if (forced) throw new Error(`jail startup failed: forced by JAIL_TOOLS_FORCE_START_FAILURE in ${JAIL_NAME}`);
  const binds = linkedGitBinds(localCwd);
  const skills = skillsBinds();
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "jail-tools-"));
  let agent: AgentSetup;
  try {
    agent = await setupAgent(runtimeDir);
  } catch (error) {
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    throw error;
  }
  try {
    const socketHost = path.join(runtimeDir, SOCKET_NAME);
    const args: string[] = [
      "--unshare-all", "--share-net", "--clearenv", "--die-with-parent",
      ...fixedBinds().flatMap((bind) => ["--ro-bind", bind.host, bind.guest]),
      "--tmpfs", "/tmp", "--dev", "/dev", "--proc", "/proc",
      "--tmpfs", GUEST_HOME,
      "--dir", path.join(GUEST_HOME, ".ssh"),
      "--dir", path.join(GUEST_HOME, ".config"),
      "--dir", path.join(GUEST_HOME, ".config", "git"),
      "--dir", "/run",
      "--dir", RUNTIME_GUEST,
      "--bind", runtimeDir, RUNTIME_GUEST,
    ];
    for (const file of boundFiles()) args.push("--ro-bind", file.host, file.guest);
    for (const bind of skills) args.push("--ro-bind", bind.host, bind.guest);
    args.push(...agentParentArgs(agent.guestSocket));
    args.push("--bind", agent.socket, agent.guestSocket);
    args.push(
      "--dir", "/jail-tools",
      "--ro-bind", DAEMON, "/jail-tools/daemon.ts",
      "--ro-bind", path.join(path.dirname(DAEMON), "jail-path.ts"), "/jail-tools/jail-path.ts",
      "--dir", GUEST_WORKSPACE,
      "--bind", localCwd, GUEST_WORKSPACE,
    );
    for (const bind of binds) args.push("--bind", bind.host, bind.guest);
    args.push(
      "--setenv", "HOME", GUEST_HOME,
      "--setenv", "USER", "duskyelf",
      "--setenv", "PATH", jailPath(),
      "--setenv", "SSH_AUTH_SOCK", agent.guestSocket,
      "--setenv", "JAIL_BIND_ROOTS", [...binds, ...skills].map((bind) => bind.guest).join(":"),
      "--setenv", "TERM", "dumb",
      "--setenv", "JAIL_SHELL", realBin("bash") || "/bin/bash",
      "--chdir", GUEST_WORKSPACE,
      NODE, "/jail-tools/daemon.ts", path.join(RUNTIME_GUEST, SOCKET_NAME),
    );

    let log = "";
    let spawnError: Error | null = null;
    const child = spawn(BWRAP, args, { stdio: ["ignore", "pipe", "pipe"] });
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

    const created = new Jail(socketHost, child, runtimeDir, agent, makeMapper(localCwd, [...binds, ...skills, ...fixedBinds()]));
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
    if (agent.child && agent.child.exitCode === null) agent.child.kill("SIGKILL");
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`jail startup failed: ${detail}`);
  }
}
