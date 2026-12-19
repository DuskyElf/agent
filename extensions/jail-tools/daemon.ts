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

async function opGrep(args: Record<string, any>) {
  const root = guard(args.path || ".");
  const rootStat = await fsp.stat(root);
  const rootIsDir = rootStat.isDirectory();
  const matcher = makeLineMatcher(args.pattern, !!args.literal, !!args.ignoreCase);
  const glob: string | undefined = args.glob;
  const context = args.context > 0 ? args.context : 0;
  const limit = Math.max(1, args.limit ?? 100);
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

function opBash(sock: net.Socket, id: number, args: Record<string, any>): void {
  pruneGroups();
  if (children.size + liveGroups.size >= MAX_JOBS) {
    send(sock, {
      id,
      type: "error",
      message: `jail-tools: job cap reached (${MAX_JOBS}); waiting for a running command to finish`,
    });
    return;
  }
  const cwd = guard(args.cwd || ".");
  const env: Record<string, string> = {
    PATH: process.env.PATH || "",
    HOME: process.env.HOME || derivedHome(),
    USER: process.env.USER || derivedUsername(),
    SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK || "",
    TERM: process.env.TERM || "dumb",
    LANG: process.env.LANG || "C.UTF-8",
  };
  const child = spawn(BASH, ["-c", args.command], {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.set(id, child);
  let timedOut = false;
  const timer =
    args.timeout > 0
      ? setTimeout(() => {
          timedOut = true;
          killTarget(id, "SIGKILL");
        }, args.timeout * 1000)
      : undefined;

  child.stdout.on("data", (chunk: Buffer) => send(sock, { id, type: "data", stream: "stdout", text: chunk.toString("utf8") }));
  child.stderr.on("data", (chunk: Buffer) => send(sock, { id, type: "data", stream: "stderr", text: chunk.toString("utf8") }));
  child.on("error", (error) => {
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
    if (timedOut) send(sock, { id, type: "error", message: `timeout:${args.timeout}` });
    else if (sig) send(sock, { id, type: "error", message: `aborted:${sig}` });
    else send(sock, { id, type: "result", value: { exitCode: code, signal: sig } });
  });
  child.unref();
}

const handlers: Record<string, (args: Record<string, any>) => Promise<unknown>> = {
  ping: async () => ({ ok: true }),
  readFile: async ({ path: p }) => {
    const full = guard(p);
    const st = await fsp.stat(full);
    if (st.size > MAX_READ_BYTES) {
      throw new Error(
        `jail-tools: readFile refused ${p}: file is ${st.size} bytes, over the ${MAX_READ_BYTES} byte cap for jailed reads`,
      );
    }
    return (await fsp.readFile(full)).toString("base64");
  },
  access: async ({ path: p }) => {
    await fsp.access(guard(p), fs.constants.R_OK);
    return true;
  },
  writeFile: async ({ path: p, content }) => {
    const full = guard(p);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, content, "utf8");
    return true;
  },
  mkdir: async ({ path: p }) => {
    await fsp.mkdir(guard(p), { recursive: true });
    return true;
  },
  stat: async ({ path: p }) => {
    const st = await fsp.stat(guard(p));
    return { isDirectory: st.isDirectory() };
  },
  readdir: async ({ path: p }) => fsp.readdir(guard(p)),
  exists: async ({ path: p }) => {
    try {
      await fsp.access(guard(p));
      return true;
    } catch {
      return false;
    }
  },
  glob: async ({ pattern, cwd, limit }) => {
    const root = guard(cwd || ".");
    const results: string[] = [];
    await walk(root, async (full, rel) => {
      if (results.length >= limit) return false;
      if (matchesToolGlob(rel, pattern)) results.push(full);
      return results.length < limit;
    });
    return results;
  },
  grep: opGrep,
  abort: async ({ target }) => ({ killed: killTarget(target, "SIGKILL") }),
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
      const args =
        "args" in msg && typeof msg.args === "object" && msg.args !== null
          ? (msg.args as Record<string, any>)
          : {};
      if (op === "bash") {
        try {
          opBash(sock, id, args);
        } catch (error) {
          fail(sock, id, error);
        }
        continue;
      }
      try {
        const handler = handlers[op];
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
