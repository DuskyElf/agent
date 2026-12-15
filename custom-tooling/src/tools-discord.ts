import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolContext, ToolDef, ToolReply } from "./service.ts";
import { formatUsage, formatWidth, helpScreen } from "./tools-bot-cli.ts";
import { clip, oneLine, osErrorText } from "./discord-api.ts";

/**
 * discord - send to and read a channel by id, and manage the fan-out registry.
 *
 * Reached as `custom-tooling discord send ...`, `custom-tooling discord read
 * ...`, the four register/unregister verbs, and `registrations`. Argv,
 * help, refusals, streams and status are fixed for callers. It is a thin
 * client over the service's ipc.sock, so the local checks repeat the
 * service's words.
 */

const PROG = "discord";
const MAX_SEND_CHARS = 2000;
const MAX_SEND_FILES = 10;
const CONNECT_TIMEOUT_MS = 2000;
const REPLY_TIMEOUT_MS = 120000;
const SERVICE_DOWN =
  "discord: service is down, start it with `systemctl --user start custom-tooling.service`";

class ServiceDown extends Error {}

/** Quoted short string for a refusal line: single quotes, backslash escapes. */
function pyRepr(text: string): string {
  return (
    "'" +
    text
      .replace(/\\/g, "\\\\")
      .replace(/'/g, "\\'")
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t") +
    "'"
  );
}

/* One table for the verbs: argparse's usage parts, its help screen, the long
 * options it reads, and the ipc request a registry verb sends. */
interface Verb {
  summary: string;
  optParts: string[];
  posParts: string[];
  positionals: Array<[string, string]>;
  optionals: Array<[string, string]>;
  /** Long option names, for argparse's abbreviation matching. */
  options: string[];
  /** The request field and op a registry verb sends, when it is one. */
  registry?: { field: "channel" | "name"; op: string; command: boolean };
}

const HELP_OPTION: [string, string] = ["-h, --help", "show this help message and exit"];
const COMMAND_HELP = "the bash command for channel messages";
const MENTION_COMMAND_HELP = "the bash command for @name mentions";
const USAGE_PLACEHOLDER = "[COMMAND ...]";

const VERBS: Record<string, Verb> = {
  send: {
    summary: "post a message to the channel",
    optParts: [
      "[-h]",
      "[--reply-to REPLY_TO]",
      "[--channel CHANNEL]",
      "[--as AS_BOT]",
      "[--file PATH]",
    ],
    posParts: ["[msg]"],
    positionals: [["msg", "the message text, may be left out when --file is given"]],
    optionals: [
      HELP_OPTION,
      ["--reply-to REPLY_TO", "a Discord message id to reply to, quoted with a jump link on webhook channels"],
      ["--channel CHANNEL", "a channel id to post to"],
      ["--as AS_BOT", "the bot name to post as with --channel"],
      ["--file PATH", `a file to upload with the message, repeatable, ${MAX_SEND_FILES} at most`],
    ],
    options: ["reply-to", "channel", "as", "file"],
  },
  read: {
    summary: "print recent channel messages",
    optParts: ["[-h]", "[--limit LIMIT]", "[--before BEFORE]", "[--channel CHANNEL]"],
    posParts: [],
    positionals: [],
    optionals: [
      HELP_OPTION,
      ["--limit LIMIT", "messages wanted, 1 or more (default 10)"],
      ["--before BEFORE", "a Discord message id to read before"],
      ["--channel CHANNEL", "a channel id to read"],
    ],
    options: ["limit", "before", "channel"],
  },
  "register-channel": {
    summary: "run one channel with a bash command",
    optParts: ["[-h]"],
    posParts: ["channel", "COMMAND", USAGE_PLACEHOLDER],
    positionals: [
      ["channel", "a channel id to run"],
      ["COMMAND", COMMAND_HELP],
    ],
    optionals: [HELP_OPTION],
    options: [],
    registry: { field: "channel", op: "registry.register_channel", command: true },
  },
  "unregister-channel": {
    summary: "stop running one channel",
    optParts: ["[-h]"],
    posParts: ["channel"],
    positionals: [["channel", "a channel id to stop running"]],
    optionals: [HELP_OPTION],
    options: [],
    registry: { field: "channel", op: "registry.unregister_channel", command: false },
  },
  "register-mention": {
    summary: "run one @name with a bash command",
    optParts: ["[-h]"],
    posParts: ["name", "COMMAND", USAGE_PLACEHOLDER],
    positionals: [
      ["name", "the mention name to run"],
      ["COMMAND", MENTION_COMMAND_HELP],
    ],
    optionals: [HELP_OPTION],
    options: [],
    registry: { field: "name", op: "registry.register_mention", command: true },
  },
  "unregister-mention": {
    summary: "stop running one @name",
    optParts: ["[-h]"],
    posParts: ["name"],
    positionals: [["name", "the mention name to stop running"]],
    optionals: [HELP_OPTION],
    options: [],
    registry: { field: "name", op: "registry.unregister_mention", command: false },
  },
  registrations: {
    summary: "print channel then mention commands",
    optParts: ["[-h]"],
    posParts: [],
    positionals: [],
    optionals: [HELP_OPTION],
    options: [],
  },
};

const SUBCOMMANDS = Object.keys(VERBS);
const MAIN_CHOICES = `{${SUBCOMMANDS.join(",")}}`;

function mainUsage(wide: number): string {
  return formatUsage(PROG, ["[-h]"], [`${MAIN_CHOICES} ...`], wide);
}

function mainHelp(wide: number): string {
  const subactions = SUBCOMMANDS.map(
    (name) => `    ${name.padEnd(20)}${VERBS[name]!.summary}`,
  ).join("\n");
  return [
    mainUsage(wide),
    "Send to and read a channel.",
    ["positional arguments:", `  ${MAIN_CHOICES}`, subactions].join("\n"),
    ["options:", "  -h, --help            show this help message and exit"].join("\n"),
  ].join("\n\n") + "\n";
}

function usageFor(name: string, wide: number): string {
  const verb = VERBS[name]!;
  return formatUsage(`${PROG} ${name}`, verb.optParts, verb.posParts, wide);
}

function helpFor(name: string, wide: number): string {
  const verb = VERBS[name]!;
  return helpScreen(
    `${PROG} ${name}`,
    "",
    verb.optParts,
    verb.posParts,
    verb.positionals,
    verb.optionals,
    wide,
  );
}

/* The discord service socket. */

function ipcPath(): string {
  const override = process.env.DISCORD_STATE || "";
  if (override) return path.join(override, "ipc.sock");
  return path.join(os.homedir(), ".pi", "agent", ".tmp", "discord", "ipc.sock");
}

function exchange(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let connected = false;
    let replyTimer: ReturnType<typeof setTimeout> | null = null;
    let buffer = "";
    const sock = net.createConnection(ipcPath());

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      if (replyTimer) clearTimeout(replyTimer);
      try {
        sock.destroy();
      } catch {
        // Already gone.
      }
      reject(error);
    };
    const answer = () => {
      if (settled) return;
      settled = true;
      if (replyTimer) clearTimeout(replyTimer);
      sock.end();
      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer);
      } catch {
        reject(new ServiceDown("discord: the service answered with something that is not JSON"));
        return;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        reject(new ServiceDown("discord: the service answered with something that is not JSON"));
        return;
      }
      resolve(parsed as Record<string, unknown>);
    };

    const connectTimer = setTimeout(() => fail(new ServiceDown(SERVICE_DOWN)), CONNECT_TIMEOUT_MS);
    sock.on("connect", () => {
      connected = true;
      clearTimeout(connectTimer);
      replyTimer = setTimeout(
        () => fail(new ServiceDown("discord: the service stopped: timed out")),
        REPLY_TIMEOUT_MS,
      );
      try {
        sock.write(JSON.stringify(request) + "\n");
      } catch (error) {
        fail(
          new ServiceDown(
            clip(
              `discord: the service stopped: ${oneLine(error instanceof Error ? error.message : String(error))}`,
            ),
          ),
        );
      }
    });
    sock.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf-8");
      if (buffer.endsWith("\n")) answer();
    });
    sock.on("error", (error: Error) => {
      if (!connected) {
        fail(new ServiceDown(SERVICE_DOWN));
        return;
      }
      fail(new ServiceDown(clip(`discord: the service stopped: ${oneLine(error.message)}`)));
    });
    sock.on("close", () => {
      if (settled) return;
      // A closed socket with no line at all is the answer, empty.
      if (buffer.length === 0) {
        fail(new ServiceDown("discord: the service stopped: EOF"));
        return;
      }
      answer();
    });
  });
}

function refused(answer: Record<string, unknown>, what: string): string {
  const error = answer.error;
  if (typeof error === "string" && error.length > 0) return error;
  return `discord: the service refused the ${what}`;
}

async function provision(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const answer = await exchange(request);
  if (answer.ok !== true) throw new Error(refused(answer, String(request.op ?? "request")));
  return answer;
}

/* The local checks, in the same words as the service. */

function sendProblem(text: string, paths: string[], channel?: string, bot?: string): string {
  if (channel !== undefined) {
    if (!channel.trim()) return "discord: channel needs an id";
    if (!/^[0-9]+$/.test(channel.trim())) return "discord: channel must be a channel id";
  }
  if (bot !== undefined) {
    if (!bot.trim()) return "discord: --as needs a bot name";
  }
  if (bot !== undefined && channel === undefined) return "discord: --as needs --channel";
  if (!text.trim() && paths.length === 0) return "discord: send needs a message or a file";
  // Discord counts UTF-16 units; the refusal reports characters, so it
  // counts code points, not text.length.
  if (text.length > MAX_SEND_CHARS) {
    return `discord: message is ${[...text].length} characters, Discord takes ${MAX_SEND_CHARS}`;
  }
  if (paths.length > MAX_SEND_FILES) {
    return `discord: ${paths.length} files, Discord takes ${MAX_SEND_FILES} with one message`;
  }
  return "";
}

function limitOf(value: string): string | null {
  // Integer check behind argparse's type check: sign, digits, underscores.
  const text = value.trim().replace(/_/g, "");
  if (!/^[+-]?[0-9]+$/.test(text)) return "must be a whole number";
  if (Number.parseInt(text.replace(/^\+/, ""), 10) < 1) return "must be 1 or more";
  return null;
}

/* Argparse: one subcommand's argv, then its refusals. */

interface Parsed {
  help?: boolean;
  /** One refusal block, already shaped: usage line then error line. */
  error?: string;
  /** Tokens argparse could not place: reported by the caller as unrecognized. */
  extras?: string[];
  msg?: string;
  replyTo?: string;
  channel?: string;
  asBot?: string;
  files?: string[];
  limit?: number;
  before?: string;
  positionals?: string[];
}

function matchOption(token: string, options: readonly string[]): string | null {
  const body = token.startsWith("--") ? token.slice(2).split("=")[0]! : "";
  const exact = options.find((name) => name === body);
  if (exact) return exact;
  const prefixed = options.filter((name) => name.startsWith(body));
  if (prefixed.length === 1) return prefixed[0]!;
  return null;
}

function parseSubcommand(name: string, tail: string[], wide: number): Parsed {
  const verb = VERBS[name]!;
  const parserError = (message: string): Parsed => ({
    error: `${usageFor(name, wide)}\n${PROG} ${name}: error: ${message}`,
  });
  const values: Record<string, string[]> = {};
  const positionals: string[] = [];
  const extras: string[] = [];
  const takesValue = new Set(verb.options);
  let i = 0;
  while (i < tail.length) {
    const token = tail[i]!;
    if (token === "-h" || token === "--help") return { help: true };
    if (token === "--") {
      // argparse stops reading options here; everything left is positional.
      positionals.push(...tail.slice(i + 1));
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      positionals.push(token);
      i += 1;
      continue;
    }
    if (!token.startsWith("--")) {
      // This verb keeps only long options; a short one it does not know is
      // an extra, and the caller reports it as unrecognized.
      extras.push(token);
      i += 1;
      continue;
    }
    const plain = token.slice(2).split("=")[0]!;
    const matched = matchOption(token, verb.options);
    if (matched === null || !takesValue.has(matched)) {
      extras.push(token);
      i += 1;
      continue;
    }
    const inline = token.includes("=") ? token.slice(token.indexOf("=") + 1) : null;
    let value: string;
    if (inline !== null) {
      value = inline;
      i += 1;
    } else {
      const next = tail[i + 1];
      if (next === undefined || (next.startsWith("-") && !/^-?[0-9]/.test(next) && next !== "-")) {
        return parserError(`argument --${plain}: expected one argument`);
      }
      value = next;
      i += 2;
    }
    if (matched === "limit") {
      const problem = limitOf(value);
      if (problem !== null) return parserError(`argument --limit: ${problem}`);
    }
    (values[matched] ??= []).push(value);
  }

  // argparse stores the last value it sees for a plain option and collects
  // every --file, so a repeated --channel lands on the later one.
  const last = (key: string): string | undefined => {
    const found = values[key];
    return found === undefined || found.length === 0 ? undefined : found[found.length - 1];
  };

  if (name === "send") {
    if (positionals.length > 1) extras.push(...positionals.slice(1));
    return {
      extras,
      msg: positionals[0] ?? "",
      replyTo: last("reply-to"),
      channel: last("channel"),
      asBot: last("as"),
      files: values.file ?? [],
    };
  }
  if (name === "read") {
    extras.push(...positionals);
    const raw = last("limit");
    return {
      extras,
      limit: raw === undefined ? 10 : Number.parseInt(raw.trim().replace(/^\+/, ""), 10),
      before: last("before"),
      channel: last("channel"),
    };
  }
  if (verb.registry === undefined) {
    extras.push(...positionals);
    return { extras };
  }
  // A registry verb wants its first positional and, when it registers, the
  // rest of the line as one command.
  const wanted = verb.registry.command ? 2 : 1;
  const field = verb.registry.field === "channel" ? "channel" : "name";
  const missing = (verb.registry.command ? [field, "COMMAND"] : [field]).filter(
    (_, index) => positionals.length < index + 1,
  );
  if (missing.length > 0) {
    return parserError(`the following arguments are required: ${missing.join(", ")}`);
  }
  return { extras, positionals };
}

function refusal(line: string, exitCode = 1): ToolReply {
  return { ok: false, error: line, exitCode };
}

function errorLine(error: unknown): string {
  return clip(oneLine(error instanceof Error ? error.message : String(error ?? "")));
}

/* The verbs. */

async function commandSend(parsed: Parsed): Promise<string> {
  const channel = parsed.channel;
  const bot = parsed.asBot;
  if (channel === undefined && bot === undefined) throw new Error("discord: channel needs an id");
  const problem = sendProblem(parsed.msg ?? "", parsed.files ?? [], channel, bot);
  if (problem) throw new Error(problem);
  for (const file of parsed.files ?? []) {
    // Open and close each --file here, so a directory or a missing path
    // refuses before the service is asked.
    try {
      fs.closeSync(fs.openSync(file, "r"));
      if (fs.statSync(file).isDirectory()) {
        // Opening a directory succeeds in Node, so refuse it here.
        throw Object.assign(new Error("EISDIR"), { code: "EISDIR", path: file });
      }
    } catch (error) {
      throw new Error(clip(`discord: cannot read ${file}: ${osErrorText(error)}`));
    }
  }
  const files = (parsed.files ?? []).map((file) => path.resolve(file));
  const request: Record<string, unknown> = {
    op: "send",
    text: parsed.msg ?? "",
    reply_to: parsed.replyTo ?? null,
    files,
    channel: channel === undefined ? null : channel,
  };
  if (bot !== undefined) request.bot = bot;
  const answer = await exchange(request);
  if (answer.ok !== true) throw new Error(refused(answer, "send"));
  return typeof answer.id === "string" ? answer.id : "";
}

async function commandRead(parsed: Parsed): Promise<{ lines: string[]; warnings: string[] }> {
  const channel = parsed.channel;
  if (channel === undefined || !channel.trim()) throw new Error("discord: channel needs an id");
  if (!/^[0-9]+$/.test(channel.trim())) throw new Error("discord: channel must be a channel id");
  const answer = await exchange({
    op: "read",
    limit: parsed.limit ?? 10,
    before: parsed.before ?? null,
    channel,
  });
  if (answer.ok !== true) throw new Error(refused(answer, "read"));
  const warnings = Array.isArray(answer.warnings) ? answer.warnings.map(String) : [];
  const lines = Array.isArray(answer.lines) ? answer.lines.map(String) : [];
  return { lines, warnings };
}

/** Sort key: a numeric channel id before a named one, numbers as numbers. */
function channelKey(cid: string): [number, string, number] {
  if (/^[0-9]+$/.test(cid)) return [0, "", Number(cid)];
  return [1, cid, 0];
}

async function commandRegistrations(): Promise<string[]> {
  const answer = await exchange({ op: "registry.list" });
  if (answer.ok !== true) throw new Error(refused(answer, "registrations"));
  const channels = answer.channels;
  const mentions = answer.mentions;
  if (
    typeof channels !== "object" || channels === null ||
    typeof mentions !== "object" || mentions === null
  ) {
    throw new Error("discord: the registrations answer was malformed");
  }
  const lines: string[] = [];
  const ordered = Object.keys(channels as Record<string, unknown>).sort((a, b) => {
    const left = channelKey(a);
    const right = channelKey(b);
    if (left[0] !== right[0]) return left[0] - right[0];
    if (left[0] === 0) return left[2] - right[2];
    return left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : 0;
  });
  for (const cid of ordered) {
    lines.push(`channel ${cid} ${String((channels as Record<string, unknown>)[cid])}`);
  }
  for (const name of Object.keys(mentions as Record<string, unknown>).sort()) {
    lines.push(`mention ${name} ${String((mentions as Record<string, unknown>)[name])}`);
  }
  return lines;
}

async function commandRegistry(name: string, parsed: Parsed): Promise<void> {
  const registry = VERBS[name]!.registry!;
  const [first, ...rest] = parsed.positionals ?? [];
  const request: Record<string, unknown> = { op: registry.op, [registry.field]: first };
  if (registry.command) request.command = rest.join(" ");
  await provision(request);
}

async function runDiscord(args: string[], width: number | undefined): Promise<ToolReply> {
  const wide = formatWidth(width);
  if (args.length === 0) {
    return refusal(`${mainUsage(wide)}\n${PROG}: error: the following arguments are required: command`, 2);
  }
  let name: string | null = null;
  const extras: string[] = [];
  let at = 0;
  while (at < args.length) {
    const token = args[at]!;
    if (name === null && (token === "-h" || token === "--help")) {
      return { ok: true, text: mainHelp(wide) };
    }
    if (name === null && SUBCOMMANDS.includes(token)) {
      name = token;
      at += 1;
      break;
    }
    if (name === null && token.startsWith("-")) {
      // argparse collects an unknown optional here and complains that the
      // required subcommand is missing, not that the option is unknown.
      extras.push(token);
      at += 1;
      continue;
    }
    const choices = SUBCOMMANDS.map((choice) => pyRepr(choice)).join(", ");
    return refusal(
      `${mainUsage(wide)}\n${PROG}: error: argument command: invalid choice: ${pyRepr(token)} (choose from ${choices})`,
      2,
    );
  }
  if (name === null) {
    return refusal(`${mainUsage(wide)}\n${PROG}: error: the following arguments are required: command`, 2);
  }
  const parsed = parseSubcommand(name, args.slice(at), wide);
  if (parsed.help) return { ok: true, text: helpFor(name, wide) };
  if (parsed.error) return refusal(parsed.error, 2);
  const left = [...extras, ...(parsed.extras ?? [])];
  if (left.length > 0) {
    return refusal(`${mainUsage(wide)}\n${PROG}: error: unrecognized arguments: ${left.join(" ")}`, 2);
  }
  try {
    if (name === "send") {
      return { ok: true, text: await commandSend(parsed) };
    }
    if (name === "read") {
      const { lines, warnings } = await commandRead(parsed);
      return {
        ok: true,
        // An empty channel prints no messages, the same shape bot-cli
        // read uses. Empty output would read as a refused call in the
        // Pi client, which is how an empty webhook evt channel looked
        // live: the read succeeded and returned zero lines.
        text: lines.length > 0 ? lines.join("\n") : "no messages",
        ...(warnings.length > 0 ? { error: warnings.join("\n") } : {}),
      };
    }
    if (name === "registrations") {
      return { ok: true, text: (await commandRegistrations()).join("\n") };
    }
    await commandRegistry(name, parsed);
    return { ok: true, text: "" };
  } catch (error) {
    if (error instanceof ServiceDown) return refusal(error.message);
    return refusal(errorLine(error));
  }
}

export const discordTool: ToolDef = {
  name: "discord",
  description: "Send to and read a channel by id, and manage the fan-out registry.",
  usage: `${PROG} {${SUBCOMMANDS.join(",")}} ...`,
  // `--help` alone is a usage screen that wraps at the caller's width, so it
  // goes through run() like every other verb rather than the fixed-width help().
  helpThroughRun: true,
  help: () => mainHelp(78),
  run: async (args: string[], ctx?: ToolContext) => runDiscord(args, ctx?.width),
};
