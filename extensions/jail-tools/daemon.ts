/**
 * In-jail daemon for the jail-tools Pi extension.
 *
 * Runs as PID 1 inside one bubblewrap jail per Pi session. It speaks
 * newline-delimited JSON over a unix socket that the host extension reaches
 * through a runtime dir bound into the jail. The daemon only sees guest paths;
 * the host extension maps host paths and enforces confinement before sending.
 *
 * Requests:  { id, op, args }
 * Responses: { id, type: "data"|"result"|"error", ... }
 */
import net from "node:net";
import os from "node:os";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { resolveChain } from "./jail-path.ts";

const socketPath = process.argv[2];
if (!socketPath) {
  process.stderr.write("jail-daemon: missing socket path\n");
  process.exit(2);
}

const BASH = process.env.JAIL_SHELL || "/bin/sh";

/** Derived fallbacks for when the host did not set the env var. Host sets
 * HOME and USER into the guest at jail start, so these run only if that
 * setenv ever stops. */
function derivedHome(): string {
  try {
    return os.userInfo().homedir;
  } catch {
    return os.homedir();
  }
}

function derivedUsername(): string {
  try {
    return os.userInfo().username;
  } catch {
    return "jail";
  }
}
const SKIP_DIRS = new Set([".git", "node_modules"]);
const MAX_JOBS = 16;
/** Cap for one daemon readFile, 10 MiB. Normal source files sit far below
 * it, so Pi read and edit flows keep working, and one huge file cannot
 * make the daemon buffer unbounded content for a single tool call. */
const MAX_READ_BYTES = 10 * 1024 * 1024;
const children = new Map<number, import("node:child_process").ChildProcess>();
// A detached bash can exit while its background jobs keep running. Keep those
// process groups tracked so they count against the cap and die at shutdown.
const liveGroups = new Set<number>();

function send(sock: net.Socket, msg: Record<string, unknown>): void {
  if (sock.destroyed) return;
  sock.write(JSON.stringify(msg) + "\n");
}

function fail(sock: net.Socket, id: number, error: unknown): void {
  send(sock, { id, type: "error", message: error instanceof Error ? error.message : String(error) });
}

function abs(p: string): string {
  return path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
}

// Guard roots come from one source. host.ts writes JAIL_BIND_ROOTS from
// daemonGuardRoots in permissions.ts, which is the exact guest bind paths
// from the frozen resolved list plus the base roots /tmp, /dev, and /proc.
// No broad /etc, home, or /run prefixes. Bash children are
// unaffected because they see bwrap mounts directly.
const JAIL_ROOTS = (process.env.JAIL_BIND_ROOTS || "").split(":").filter(Boolean);

/** Refuse paths that leave the jail through a symlink. A missing path stays
 * lexical, so a write to a new file under the workspace still works. */
function guard(p: string): string {
  const target = abs(p);
  const effective = resolveChain(process.cwd(), target);
  if (!JAIL_ROOTS.some((root) => effective === root || effective.startsWith(root + "/"))) {
    throw new Error(`jail-tools: confinement error in jail "jail-tools": ${p} resolves outside the jail`);
  }
  return target;
}

function globToRegExp(pattern: string): RegExp {
  let out = "^";
  for (const ch of pattern) {
    if (ch === "*") out += ".*";
    else if (ch === "?") out += ".";
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(out + "$");
}

function matchesToolGlob(relativePath: string, pattern: string): boolean {
  const normalized = pattern.replace(/^(?:\.\/)+/, "");
  if (normalized.includes("/")) return globToRegExp(normalized).test(relativePath);
  return globToRegExp(normalized).test(path.basename(relativePath));
}

type Visitor = (full: string, rel: string) => Promise<boolean> | boolean;

async function walk(root: string, visit: Visitor): Promise<void> {
  const rootStat = await fsp.stat(root);
  if (!rootStat.isDirectory()) {
    await visit(root, path.basename(root));
    return;
  }
  // Track visited canonical directory paths so a symlinked directory cycle
  // terminates instead of recursing forever. A repeat visit is skipped.
  const visited = new Set<string>();
  const walkDir = async (dir: string, relDir: string): Promise<boolean> => {
    let canonicalDir = dir;
    try {
      canonicalDir = await fsp.realpath(dir);
    } catch {
      /* keep the lexical path */
    }
    if (visited.has(canonicalDir)) return true;
    visited.add(canonicalDir);
    for (const entry of await fsp.readdir(dir)) {
      if (SKIP_DIRS.has(entry)) continue;
      const full = path.join(dir, entry);
      const rel = relDir ? path.join(relDir, entry) : entry;
      let st: fs.Stats;
      try {
        st = await fsp.stat(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (!(await walkDir(full, rel))) return false;
      } else if (!(await visit(full, rel))) {
        return false;
      }
    }
    return true;
  };
  await walkDir(root, "");
}

function makeLineMatcher(pattern: string, literal: boolean, ignoreCase: boolean): (line: string) => boolean {
  if (literal) {
    const needle = ignoreCase ? pattern.toLowerCase() : pattern;
    return (line) => (ignoreCase ? line.toLowerCase() : line).includes(needle);
  }
  const re = new RegExp(pattern, ignoreCase ? "i" : undefined);
  return (line) => re.test(line);
}

/** Boundary checks for daemon RPC args. Args arrive as unknown JSON
 * and each op narrows the fields it reads before it uses them. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(args: Record<string, unknown>, name: string, fallback?: string): string {
  const value = args[name];
  if (typeof value === "string") return value;
  if (value === undefined && fallback !== undefined) return fallback;
  throw new Error(`jail-tools: daemon argument ${name} must be a string`);
}

function numberField(args: Record<string, unknown>, name: string, fallback?: number): number {
  const value = args[name];
  if (typeof value === "number") return value;
  if (value === undefined && fallback !== undefined) return fallback;
  throw new Error(`jail-tools: daemon argument ${name} must be a number`);
}

function boolField(args: Record<string, unknown>, name: string): boolean {
  const value = args[name];
  if (typeof value === "boolean") return value;
  if (value === undefined) return false;
  throw new Error(`jail-tools: daemon argument ${name} must be a boolean`);
}

function optionalStringField(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value === "string") return value;
  throw new Error(`jail-tools: daemon argument ${name} must be a string`);
}

async function opGrep(args: Record<string, unknown>) {
  const root = guard(stringField(args, "path", "."));
  const rootStat = await fsp.stat(root);
  const rootIsDir = rootStat.isDirectory();
  const matcher = makeLineMatcher(stringField(args, "pattern"), boolField(args, "literal"), boolField(args, "ignoreCase"));
  const glob: string | undefined = optionalStringField(args, "glob");
  const rawContext = numberField(args, "context", 0);
  const context = rawContext > 0 ? rawContext : 0;
  const limit = Math.max(1, numberField(args, "limit", 100));
  const lines: string[] = [];
  let matchCount = 0;
  let matchLimitReached = false;
  let linesTruncated = false;

  await walk(root, async (full, rel) => {
    if (matchCount >= limit) return false;
    if (glob && !matchesToolGlob(rel, glob)) return true;
    let content: string;
    try {
      const st = await fsp.stat(full);
      if (st.size > 2_000_000) return true;
      const bytes = await fsp.readFile(full);
      if (bytes.includes(0)) return true;
      content = bytes.toString("utf8");
    } catch {
      return true;
    }
    const allLines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    const display = rootIsDir ? rel : path.basename(full);
    for (let i = 0; i < allLines.length; i++) {
      if (!matcher(allLines[i])) continue;
      matchCount++;
      const start = context > 0 ? Math.max(0, i - context) : i;
      const end = context > 0 ? Math.min(allLines.length - 1, i + context) : i;
      for (let j = start; j <= end; j++) {
        let text = allLines[j];
        if (text.length > 500) {
          text = text.slice(0, 500);
          linesTruncated = true;
        }
        lines.push(`${display}${j === i ? ":" : "-"}${j + 1}${j === i ? ":" : "-"} ${text}`);
      }
      if (matchCount >= limit) {
        matchLimitReached = true;
        return false;
      }
    }
    return true;
  });

  return { lines, matchCount, matchLimitReached, linesTruncated, limit };
}

function killTarget(target: number, signal: NodeJS.Signals = "SIGTERM"): boolean {
  const child = children.get(target);
  if (!child || child.exitCode !== null) return false;
  const pid = child.pid;
  if (pid === undefined) return false;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      return false;
    }
  }
  return true;
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function pruneGroups(): void {
  for (const pgid of liveGroups) {
    if (!groupAlive(pgid)) liveGroups.delete(pgid);
  }
}

function opBash(sock: net.Socket, id: number, args: Record<string, unknown>): void {
  pruneGroups();
  if (children.size + liveGroups.size >= MAX_JOBS) {
    send(sock, {
      id,
      type: "error",
      message: `jail-tools: job cap reached (${MAX_JOBS}); waiting for a running command to finish`,
    });
    return;
  }
  const command = stringField(args, "command");
  const cwd = guard(stringField(args, "cwd", "."));
  const timeout = numberField(args, "timeout", 0);
  const env: Record<string, string> = {
    PATH: process.env.PATH || "",
    HOME: process.env.HOME || derivedHome(),
    USER: process.env.USER || derivedUsername(),
    SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK || "",
    TERM: process.env.TERM || "dumb",
    LANG: process.env.LANG || "C.UTF-8",
    ...(process.env.ORCA_USER_DATA_PATH ? { ORCA_USER_DATA_PATH: process.env.ORCA_USER_DATA_PATH } : {}),
    ...(process.env.ARDIA_DATA_DIR ? { ARDIA_DATA_DIR: process.env.ARDIA_DATA_DIR } : {}),
    ...(process.env.ARDIA_WS ? { ARDIA_WS: process.env.ARDIA_WS } : {}),
  };
  const child = spawn(BASH, ["-c", command], {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.set(id, child);
  let timedOut = false;
  const timer =
    timeout > 0
      ? setTimeout(() => {
          timedOut = true;
          killTarget(id, "SIGKILL");
        }, timeout * 1000)
      : undefined;

  // Answer only once the child has exited and both output streams have
  // drained, so buffered stdout cannot be lost to an exit-before-flush
  // race. A detached bash can exit while background jobs still hold its
  // pipes open, so a short grace answers anyway instead of hanging.
  let settled = false;
  let exited = false;
  let openStreams = 2;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  const finish = () => {
    if (settled || !exited || openStreams > 0) return;
    settled = true;
    if (timedOut) send(sock, { id, type: "error", message: `timeout:${timeout}` });
    else if (exitSignal) send(sock, { id, type: "error", message: `aborted:${exitSignal}` });
    else send(sock, { id, type: "result", value: { exitCode, signal: exitSignal } });
  };
  child.stdout.on("data", (chunk: Buffer) => send(sock, { id, type: "data", stream: "stdout", text: chunk.toString("utf8") }));
  child.stderr.on("data", (chunk: Buffer) => send(sock, { id, type: "data", stream: "stderr", text: chunk.toString("utf8") }));
  child.stdout.on("end", () => { openStreams -= 1; finish(); });
  child.stderr.on("end", () => { openStreams -= 1; finish(); });
  child.on("error", (error) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    children.delete(id);
    fail(sock, id, error);
  });
  child.on("exit", (code, sig) => {
    if (timer) clearTimeout(timer);
    children.delete(id);
    const pid = child.pid;
    if (pid !== undefined && groupAlive(pid)) liveGroups.add(pid);
    else if (pid !== undefined) liveGroups.delete(pid);
    exitCode = code;
    exitSignal = sig;
    exited = true;
    const grace = setTimeout(() => { openStreams = 0; finish(); }, 250);
    grace.unref?.();
    finish();
  });
  child.unref();
}

type DaemonHandler = (args: Record<string, unknown>) => Promise<unknown>;

const handlers: Record<string, DaemonHandler> = {
  ping: async () => ({ ok: true }),
  // Relay the host-maintained shared Ardia endpoint to the guest
  // launcher shim at CLI invocation time. The host file lives
  // outside every guest bind and ro-binds over this fixed name in
  // the runtime dir, so the guest can read it but never write it;
  // the host updates that one inode in place only from a control
  // file it validated itself (regular non-symlink, user-owned,
  // 0600, live pid) and truncates it when validation fails. This op
  // only caps, shape-checks (including the port range), and relays.
  // It triggers no host refresh: revocation and the bounded
  // host-side cold start are refresh-driven by host requests ahead
  // of tool calls, so a stale endpoint can be served briefly after
  // the app dies, and a guest querying only this op between host
  // requests reads the last refreshed value. A guest reading a token its own CLI invocation
  // would receive anyway is accepted exposure; writing the endpoint
  // is not possible through the ro bind. The file name mirrors
  // ARDIA_WS_FILE_NAME in permissions.ts; the daemon imports no
  // host modules, so the literal lives in both.
  ardiaWs: async () => {
    try {
      const buf = await fsp.readFile(path.join(path.dirname(socketPath), "ardia-ws"));
      if (buf.length > 4096) return "";
      const url = buf.toString("utf8").trim();
      const m = /^ws:\/\/127\.0\.0\.1:(\d{1,5})\/devtools\/browser\/[0-9A-Za-z-]{1,128}\?token=[!-~]+$/.exec(url);
      if (!m || Number(m[1]) > 65535) return "";
      return url;
    } catch {
      return "";
    }
  },
  readFile: async (args) => {
    const p = stringField(args, "path");
    const full = guard(p);
    const st = await fsp.stat(full);
    if (st.size > MAX_READ_BYTES) {
      throw new Error(
        `jail-tools: readFile refused ${p}: file is ${st.size} bytes, over the ${MAX_READ_BYTES} byte cap for jailed reads`,
      );
    }
    return (await fsp.readFile(full)).toString("base64");
  },
  access: async (args) => {
    await fsp.access(guard(stringField(args, "path")), fs.constants.R_OK);
    return true;
  },
  writeFile: async (args) => {
    const p = stringField(args, "path");
    const content = stringField(args, "content");
    const full = guard(p);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, content, "utf8");
    return true;
  },
  mkdir: async (args) => {
    await fsp.mkdir(guard(stringField(args, "path")), { recursive: true });
    return true;
  },
  stat: async (args) => {
    const st = await fsp.stat(guard(stringField(args, "path")));
    return { isDirectory: st.isDirectory() };
  },
  readdir: async (args) => fsp.readdir(guard(stringField(args, "path"))),
  exists: async (args) => {
    try {
      await fsp.access(guard(stringField(args, "path")));
      return true;
    } catch {
      return false;
    }
  },
  glob: async (args) => {
    const pattern = stringField(args, "pattern");
    const limit = numberField(args, "limit", Number.POSITIVE_INFINITY);
    const root = guard(stringField(args, "cwd", "."));
    const results: string[] = [];
    await walk(root, async (full, rel) => {
      if (results.length >= limit) return false;
      if (matchesToolGlob(rel, pattern)) results.push(full);
      return results.length < limit;
    });
    return results;
  },
  grep: opGrep,
  abort: async (args) => ({ killed: killTarget(numberField(args, "target"), "SIGKILL") }),
  shutdown: async () => {
    setTimeout(() => shutdown(), 25);
    return true;
  },
};

const server = net.createServer((sock) => {
  let buf = "";
  sock.on("data", async (chunk: Buffer) => {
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
      const id: unknown = "id" in msg ? msg.id : undefined;
      const op: unknown = "op" in msg ? msg.op : undefined;
      if (typeof id !== "number" || typeof op !== "string") continue;
      const rawArgs: unknown = "args" in msg ? msg.args : {};
      if (!isRecord(rawArgs)) {
        fail(sock, id, new Error("jail-tools: daemon args must be an object"));
        continue;
      }
      const args: Record<string, unknown> = rawArgs;
      if (op === "bash") {
        try {
          opBash(sock, id, args);
        } catch (error) {
          fail(sock, id, error);
        }
        continue;
      }
      try {
        const handler = Object.hasOwn(handlers, op) ? handlers[op] : undefined;
        if (!handler) throw new Error(`unknown op: ${op}`);
        const value = await handler(args);
        send(sock, { id, type: "result", value });
      } catch (error) {
        fail(sock, id, error);
      }
    }
  });
  sock.on("error", () => undefined);
});

try {
  fs.rmSync(socketPath, { force: true });
} catch {
  /* no stale socket */
}

// The Orca CLI requires both socket parent directories owned by the
// user with no group or other permission bits. Guest placeholder dirs
// from bwrap --dir come out 0755, so chmod the two parent dirs the host
// named to 0700. The daemon runs as the same user inside the guest, so
// the chmod holds on the guest dirs. Binding a host ancestor dir would
// also carry the host mode, but the ancestor holds other sessions.
for (const dir of (process.env.JAIL_SOCKET_PARENT_DIRS || "").split(":").filter(Boolean)) {
  try {
    if (fs.statSync(dir).isDirectory()) fs.chmodSync(dir, 0o700);
  } catch {
    /* a missing guest dir keeps its placeholder mode */
  }
}
server.listen(socketPath, () => {
  process.stdout.write(`jail-daemon ready pid=${process.pid} socket=${socketPath}\n`);
});

function shutdown(): void {
  for (const pgid of liveGroups) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  for (const id of children.keys()) killTarget(id, "SIGKILL");
  server.close();
  try {
    fs.rmSync(socketPath, { force: true });
  } catch {
    /* already gone */
  }
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
