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

/** Find the nearest .git entry, so a linked worktree is caught from any
 * subdirectory, not only from its root. */
function findGitEntry(cwd: string): string | null {
  let dir = cwd;
  for (;;) {
    const entry = path.join(dir, ".git");
    if (fs.existsSync(entry)) return entry;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Reject a linked git worktree. Its .git gitfile points at the per-worktree
 * git dir, whose commondir file names the common git dir outside the single
 * workspace bind, so a stale gitfile error would leak.
 * This extension refuses with a clear policy error instead. */
function assertNoLinkedWorktree(cwd: string): void {
  const gitEntry = findGitEntry(cwd);
  if (!gitEntry) return;
  let st: fs.Stats;
  try {
    st = fs.lstatSync(gitEntry);
  } catch {
    return;
  }
  if (st.isDirectory()) return;
  let contents = "";
  try {
    contents = fs.readFileSync(gitEntry, "utf8");
  } catch {
    return;
  }
  const match = /^gitdir:\s*(.+)\s*$/m.exec(contents);
  if (!match) return;
  const gitDirRaw = match[1].trim();
  const gitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.resolve(path.dirname(gitEntry), gitDirRaw);
  let commonDir = gitDir;
  try {
    const common = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
    if (common) commonDir = path.isAbsolute(common) ? common : path.resolve(gitDir, common);
  } catch {
    /* no commondir file, so the gitfile target is the dir to name */
  }
  throw policyError(
    `linked git worktree at ${cwd} needs common git dir ${commonDir} outside the jail; use a standalone checkout or disable jail-tools`,
  );
}

function configuredKeys(): string[] {
  const raw = process.env.JAIL_TOOLS_SSH_KEYS || path.join(HOST_HOME, ".ssh", "id_ed25519_signing");
  return raw.split(":").map((entry) => entry.trim()).filter(Boolean);
}

interface BoundFile {
  host: string;
  guest: string;
}

/** The optional host files the jail binds, and where each lands in the guest.
 * Both the bwrap argv and the path mapper use this one list. */
function boundFiles(): BoundFile[] {
  const files: BoundFile[] = [];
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

/** Fixed read-only mounts, shared by the bwrap argv and the path mapper. */
function fixedBinds(): Array<[string, string]> {
  return [
    ["/nix/store", "/nix/store"],
    ["/etc/passwd", "/etc/passwd"],
    ["/etc/group", "/etc/group"],
    ["/etc/nsswitch.conf", "/etc/nsswitch.conf"],
    ["/etc/hosts", "/etc/hosts"],
  ];
}

/** Guest paths the tools may name: the workspace, the bound files, and the
 * fixed read-only mounts. */
function allowedRoots(): string[] {
  return [
    GUEST_WORKSPACE,
    RUNTIME_GUEST,
    ...fixedBinds().map((pair) => pair[1]),
    ...boundFiles().map((file) => file.guest),
  ];
}

interface AgentSetup {
  socket: string;
  guestSocket: string;
  mode: "dedicated" | "shared-fallback";
  warning: string | null;
  child: ChildProcess | null;
  pubKeys: string[];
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
    pubKeys: [],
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
        pubKeys: keys.map((key) => `${key}.pub`),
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

function makeMapper(localCwd: string): GuestMapper {
  const workspace = canonical(localCwd);
  const roots = allowedRoots().map(canonical);
  const files = boundFiles();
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
    const effective = resolveChain(workspace, candidate);
    const rel = path.relative(workspace, effective);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return rel ? path.posix.join(GUEST_WORKSPACE, rel.split(path.sep).join("/")) : GUEST_WORKSPACE;
    }
    for (const root of roots) {
      const part = path.relative(root, effective);
      if (part === "" || (!part.startsWith("..") && !path.isAbsolute(part))) {
        return effective.split(path.sep).join("/");
      }
    }
    throw policyError(`${absolute} is not bound into the jail; only the workspace and bound system files are visible`);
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
  assertNoLinkedWorktree(localCwd);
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
      ...fixedBinds().flatMap(([hostPath, guestPath]) => ["--ro-bind", hostPath, guestPath]),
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
    args.push(...agentParentArgs(agent.guestSocket));
    args.push("--bind", agent.socket, agent.guestSocket);
    args.push(
      "--dir", "/jail-tools",
      "--ro-bind", DAEMON, "/jail-tools/daemon.ts",
      "--ro-bind", path.join(path.dirname(DAEMON), "jail-path.ts"), "/jail-tools/jail-path.ts",
      "--dir", GUEST_WORKSPACE,
      "--bind", localCwd, GUEST_WORKSPACE,
      "--setenv", "HOME", GUEST_HOME,
      "--setenv", "USER", "duskyelf",
      "--setenv", "PATH", jailPath(),
      "--setenv", "SSH_AUTH_SOCK", agent.guestSocket,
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

    const created = new Jail(socketHost, child, runtimeDir, agent, makeMapper(localCwd));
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
