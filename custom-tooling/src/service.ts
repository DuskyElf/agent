/** The custom-tooling service: the tool registry, dispatch, and the socket
 * serve() listens on. Exports ToolReply, ToolContext, ToolDef, splitCommand,
 * dispatch, dispatchArgv, sendCommand, indexText and serve. ToolDef.run
 * answers in a ToolReply (text, error, exitCode); serve also starts the
 * discord and notify components.
 */
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { zkTool } from "./tools-zk.ts";
import { openpencilTool } from "./tools-openpencil.ts";
import { seeTool } from "./tools-see.ts";
import { searchTool } from "./tools-search.ts";
import { botCliTool } from "./tools-bot-cli.ts";
import { machineFinalMessage, machineSnapshots, threadsTool } from "./tools-threads.ts";
import { botsTool } from "./tools-bots.ts";
import { routesPath } from "./discord-ipc.ts";
import { lifeTool } from "./tools-life.ts";
import { discordTool } from "./tools-discord.ts";
import { runWithEnv } from "./env-scope.ts";
import { startDiscordService } from "./discord-service.ts";
import { notifyServiceTool, startNotify, stopNotify } from "./notify.ts";
import { fetchTool } from "./tools-fetch.ts";
import { webhookTool } from "./tools-webhook.ts";
import { startTelegramListener, telegramTool } from "./tools-telegram.ts";
import { startGhNotificationsPoller } from "./gh-notifications.ts";

export interface ToolReply {
  ok: boolean;
  /** What the tool writes to stdout. */
  text?: string;
  /** What the tool writes to stderr. */
  error?: string;
  /** What the tool exits with. 0 when omitted and ok is true. */
  exitCode?: number;
  /** An image payload for the caller, base64 data with its mime type.
   * The Pi extension turns this into an image content block beside the
   * text, so the model sees the pixels in the same call. The see tool
   * sets it on success. Refusals carry no image. */
  image?: { data: string; mimeType: string };
}

export interface ToolContext {
  /** Carried stdin: a command whose argv names `-`, or `bots notify`, which
   * reads its text from stdin. Absent on Pi
   * tool calls, which carry none. */
  stdin?: string;
  /** Terminal columns the human CLI sees; absent means the 80-column default. */
  width?: number;
  /** The caller's working directory, for verbs that resolve a relative path. */
  cwd?: string;
}

export interface ToolDef {
  name: string;
  description: string;
  usage: string;
  /** Return true to let `tool --help` flow through run, for tools whose
   * `--help` alone is a usage refusal rather than help text. */
  helpThroughRun?: boolean;
  help: () => string | Promise<string>;
  run: (args: string[], ctx?: ToolContext) => Promise<ToolReply>;
}

const MAX_LINE_BYTES = 256 * 1024;

function stateDir(): string {
  return (
    process.env.CUSTOM_TOOLING_STATE_DIR ||
    path.join(os.homedir(), ".pi", "agent", ".tmp", "custom-tooling")
  );
}

function socketPath(): string {
  return path.join(stateDir(), "custom-tooling.sock");
}

/** Split a command line the way a shell would, with no shell involved.
 * No expansion, no globbing, no substitution. Single quotes hold literally,
 * double quotes hold with backslash escapes, backslash escapes the next char.
 */
export function splitCommand(line: string): string[] {
  const argv: string[] = [];
  let current = "";
  let hasCurrent = false;
  let quote: "'" | '"' | null = null;
  let i = 0;
  const push = () => {
    if (hasCurrent) {
      argv.push(current);
      current = "";
      hasCurrent = false;
    }
  };
  while (i < line.length) {
    const ch = line[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else {
        current += ch;
        hasCurrent = true;
      }
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        i++;
        continue;
      }
      if (ch === "\\" && i + 1 < line.length) {
        const next = line[i + 1]!;
        if (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n") {
          current += next;
          hasCurrent = true;
          i += 2;
          continue;
        }
      }
      current += ch;
      hasCurrent = true;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasCurrent = true;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < line.length) {
      const next = line[i + 1]!;
      if (next === "\n") {
        i += 2;
        continue;
      }
      current += next;
      hasCurrent = true;
      i += 2;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      push();
      i++;
      continue;
    }
    current += ch;
    hasCurrent = true;
    i++;
  }
  if (quote !== null) throw new Error("unbalanced quote in command");
  push();
  return argv;
}

const TOOLS: ToolDef[] = [zkTool, openpencilTool, seeTool, searchTool, botCliTool, threadsTool, botsTool, discordTool, notifyServiceTool, lifeTool, fetchTool, telegramTool, webhookTool];

export function indexText(): string {
  const rows = TOOLS.map((tool) => `${tool.name} - ${tool.description}\n  usage: ${tool.usage}`);
  return `custom-tooling tools:\n${rows.join("\n")}\ncustom-tooling <tool> --help shows one tool's flags.`;
}

async function whoami(args: string[]): Promise<ToolReply> {
  let threadId = "";
  const flagAt = args.indexOf("--thread-id");
  if (flagAt >= 0) threadId = (args[flagAt + 1] || "").trim();
  else if (args.length === 1) threadId = (args[0] || "").trim();
  if (!threadId) return { ok: false, error: "whoami needs a thread id" };
  let bot: string | null = null;
  try {
    const raw = fs.readFileSync(routesPath(), "utf-8");
    const routes = JSON.parse(raw);
    const bots = (routes && routes.bots) || {};
    for (const name of Object.keys(bots)) {
      const entry = bots[name];
      if (entry && entry.thread_id === threadId) {
        bot = name;
        break;
      }
    }
  } catch {
    bot = null;
  }
  return { ok: true, text: JSON.stringify({ threadId, bot }, null, 1) };
}

function isHelpFlag(args: string[]): boolean {
  return args.length === 1 && (args[0] === "--help" || args[0] === "-h");
}

/** Run one command line already split into words. The Pi tool and the socket
 * take this shape, so no quoting rule stands between a caller and the tool.
 */
export async function dispatchArgv(
  argv: string[],
  stdin?: string,
  width?: number,
  cwd?: string,
): Promise<ToolReply> {
  if (argv.length === 0 || argv[0] !== "custom-tooling") {
    return { ok: false, error: "start the command with custom-tooling" };
  }
  const rest = argv.slice(1);
  if (rest.length === 0 || (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h"))) {
    return { ok: true, text: indexText() };
  }
  const [toolName, ...toolArgs] = rest as [string, ...string[]];
  if (toolName === "whoami") return whoami(toolArgs);
  const tool = TOOLS.find((entry) => entry.name === toolName);
  if (!tool) {
    return { ok: false, error: `unknown tool ${toolName}; custom-tooling lists: ${TOOLS.map((entry) => entry.name).join(", ")}` };
  }
  if (isHelpFlag(toolArgs) && !tool.helpThroughRun) {
    try {
      return { ok: true, text: await tool.help() };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  try {
    const reply = await tool.run(toolArgs, { stdin, width, cwd });
    if (reply.ok) {
      return {
        ok: true,
        text: reply.text ?? "",
        // A warning line travels beside stdout, the way read warnings do.
        ...(reply.error === undefined ? {} : { error: reply.error }),
        exitCode: reply.exitCode ?? 0,
        // An image payload travels beside the text, for the extension to
        // show the caller. Dropping it here would leave only the text.
        ...(reply.image === undefined ? {} : { image: reply.image }),
      };
    }
    return { ok: false, text: reply.text, error: reply.error, exitCode: reply.exitCode ?? 1 };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), exitCode: 1 };
  }
}

/** The command line as one string, for the CLI on the path: split it here. */
export async function dispatch(
  command: string,
  stdin?: string,
  width?: number,
  cwd?: string,
): Promise<ToolReply> {
  let argv: string[];
  try {
    argv = splitCommand(command);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  return dispatchArgv(argv, stdin, width, cwd);
}

/** Send one command to a running service and read its one-line reply. */
export function sendCommand(
  command: string,
  stdin?: string,
  width?: number,
  timeoutMs = 45000,
): Promise<ToolReply> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath());
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("timed out waiting for the service"));
    }, timeoutMs);
    let buffer = "";
    sock.on("connect", () => {
      sock.write(JSON.stringify({ command, ...(stdin === undefined ? {} : { stdin }), ...(width === undefined ? {} : { width }) }) + "\n");
    });
    sock.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf-8");
      const at = buffer.indexOf("\n");
      if (at < 0) {
        if (buffer.length > MAX_LINE_BYTES) {
          clearTimeout(timer);
          sock.destroy();
          reject(new Error("the service sent a reply past the size cap"));
        }
        return;
      }
      clearTimeout(timer);
      sock.end();
      try {
        const reply = JSON.parse(buffer.slice(0, at));
        if (typeof reply !== "object" || reply === null || typeof reply.ok !== "boolean") {
          reject(new Error("the service sent a bad reply"));
          return;
        }
        resolve(reply as ToolReply);
      } catch {
        reject(new Error("the service sent a bad reply"));
      }
    });
    sock.on("error", (error: Error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function log(message: string): void {
  process.stderr.write(`custom-tooling: ${message}\n`);
}

async function handleLine(line: string): Promise<ToolReply> {
  let request: unknown;
  try {
    request = JSON.parse(line);
  } catch {
    return { ok: false, error: "request is not JSON" };
  }
  if (typeof request !== "object" || request === null) {
    return { ok: false, error: "request is not an object" };
  }
  const stdin = (request as Record<string, unknown>).stdin;
  /* The route's own environment travels with the request: a channel command
     runs as a client, and the names the service set for that one command
     would not otherwise reach it. Names only, and scoped to this dispatch. */
  const carried = (request as Record<string, unknown>).env;
  const env: Record<string, string> = {};
  if (carried !== undefined && carried !== null) {
    if (typeof carried !== "object" || Array.isArray(carried)) {
      return { ok: false, error: "request env must be an object of strings" };
    }
    for (const [name, value] of Object.entries(carried as Record<string, unknown>)) {
      if (typeof value !== "string") {
        return { ok: false, error: "request env must be an object of strings" };
      }
      env[name] = value;
    }
  }
  const width = (request as Record<string, unknown>).width;
  const sized = {
    stdin: typeof stdin === "string" ? stdin : undefined,
    width: typeof width === "number" ? width : undefined,
    cwd: typeof (request as Record<string, unknown>).cwd === "string" ? ((request as Record<string, unknown>).cwd as string) : undefined,
  };

  /* The array comes first: a caller that hands over its arguments needs no
     quoting rule, and every word arrives as sent. A string is still accepted
     for the client CLI and anything that already speaks that shape. */
  const args = (request as Record<string, unknown>).args;
  if (Array.isArray(args)) {
    if (!args.every((word) => typeof word === "string")) {
      return { ok: false, error: "request args must all be strings" };
    }
    const argv = ["custom-tooling", ...(args as string[])];
    const reply = await runWithEnv(env, () => dispatchArgv(argv, sized.stdin, sized.width, sized.cwd));
    log(`${argv.slice(1, 3).join(" ") || "(index)"} -> ${reply.ok ? "ok" : "refusal"}`);
    return reply;
  }

  const command = (request as Record<string, unknown>).command;
  if (typeof command !== "string") {
    return { ok: false, error: "request needs args, an array of words, or a command string" };
  }
  const reply = await runWithEnv(env, () => dispatch(command, sized.stdin, sized.width, sized.cwd));
  const label = command.trim().split(/\s+/, 2).slice(0, 2).join(" ");
  log(`${label || "(index)"} -> ${reply.ok ? "ok" : "refusal"}`);
  return reply;
}

const shutdownHooks: Array<() => Promise<void>> = [];

export function serve(): net.Server {
  const dir = stateDir();
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // The directory already exists with its own mode; leave it alone.
  }
  const sock = socketPath();
  try {
    if (fs.existsSync(sock)) fs.unlinkSync(sock);
  } catch {
    // A live service owns it; the bind below fails and says so.
  }
  const server = net.createServer((conn) => {
    let buffer = "";
    let answered = false;
    const answer = (reply: ToolReply) => {
      if (answered) return;
      answered = true;
      try {
        conn.write(JSON.stringify(reply) + "\n");
      } catch {
        // The caller went away; nothing left to do.
      }
      conn.end();
    };
    conn.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf-8");
      const at = buffer.indexOf("\n");
      if (at < 0) {
        if (buffer.length > MAX_LINE_BYTES) answer({ ok: false, error: "request is past the size cap" });
        return;
      }
      const line = buffer.slice(0, at);
      buffer = "";
      handleLine(line).then(answer, (error: unknown) =>
        answer({ ok: false, error: error instanceof Error ? error.message : String(error) }),
      );
    });
    conn.on("error", () => undefined);
  });
  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      log(`already running at ${sock}`);
      process.exit(1);
    }
    throw error;
  });
  server.listen(sock, () => {
    try {
      fs.chmodSync(sock, 0o600);
    } catch (error) {
      log(`cannot chmod the socket: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    log(`listening at ${sock}`);
    // The Discord component takes its own forwarder lock before it binds
    // anything: when another forwarder holds it, this one stays out.
    void startDiscordService().then(
      (component) => {
        if (component) shutdownHooks.push(component.close);
      },
      (error: unknown) => log(`discord: ${error instanceof Error ? error.message : String(error)}`),
    );
    void startTelegramListener().then(
      (component) => {
        if (component) shutdownHooks.push(component.close);
      },
      (error: unknown) => log(`telegram: ${error instanceof Error ? error.message : String(error)}`),
    );
    // The GitHub notifications poller posts new batches into the evt
    // channel and wakes gitbot. CUSTOM_TOOLING_GH_POLL=0 turns it off.
    const ghPoller = startGhNotificationsPoller();
    if (ghPoller) shutdownHooks.push(ghPoller.close);
    // The completion daemon is the second half of this service: one process
    // owns the tool socket and the watcher's socket, so a bot's tools and its
    // pending notification share one lifetime. It declines to bind where
    // another daemon answers, and when this instance runs out of a
    // scratch state dir without THREADS_NOTIFY_STATE_DIR.
    void startNotify({ snapshots: machineSnapshots, finalMessage: machineFinalMessage }).catch(
      (error: unknown) => log(`notify: ${error instanceof Error ? error.message : String(error)}`),
    );
  });
  const shutdown = async () => {
    // The watcher's socket goes first: its close is synchronous, and a
    // restart must not find a stale notify.sock behind a stopped daemon.
    stopNotify();
    // Let a component give back what it holds (a socket, a lock) before the
    // process goes; the timer keeps a stuck one from holding the exit open.
    for (const hook of shutdownHooks.splice(0)) {
      await hook().catch(() => undefined);
    }
    server.close(() => {
      try {
        fs.unlinkSync(sock);
      } catch {
        // Another start already replaced it, or it never bound.
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  return server;
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (invokedDirectly) {
  if (process.argv.length > 2) {
    process.stderr.write("custom-tooling-service takes no arguments\n");
    process.exit(2);
  }
  serve();
}
