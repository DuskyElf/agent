import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolDef } from "./service.ts";

/**
 * bot-cli - one bot's Discord, addressed by readable channel names.
 *
 * Reached as `custom-tooling bot-cli BOT list-channels`,
 * `custom-tooling bot-cli BOT CHANNEL send [MSG|-] [--reply-to ID] [--file PATH]`,
 * `custom-tooling bot-cli BOT CHANNEL read [--limit N] [--before ID]`.
 * Byte-for-byte parity with bin/bot-cli: same argv, same stdout, same
 * stderr, same status. Speaks the discord service socket directly over
 * $DISCORD_STATE/ipc.sock; no Python involved.
 */

const PROG = "bot-cli";
const MAX_SEND_CHARS = 2000;
const MAX_SEND_FILES = 10;
const CONNECT_TIMEOUT_MS = 2000;
const REPLY_TIMEOUT_MS = 120000;
const SERVICE_DOWN =
  "discord: service is down, start it with `systemctl --user start discord-heartbeat-bridge`";

const USAGE_BLOCK = [
  "usage: bot-cli BOT list-channels",
  "       bot-cli BOT CHANNEL send [MSG|-] [--reply-to ID] [--file PATH]",
  "       bot-cli BOT CHANNEL read [--limit N] [--before ID]",
].join("\n");

class ServiceDown extends Error {}
class ReplyUnsupported extends Error {}

function oneLine(text: unknown): string {
  return String(text ?? "")
    .split(/\s+/)
    .filter((part) => part.length > 0)
    .join(" ");
}

/** Python repr for a short string: single quotes, backslash escapes. */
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

function backendError(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error ?? "");
  return oneLine(detail || `${PROG}: the backend refused the request`).slice(0, 300);
}

function refused(answer: Record<string, unknown>, what: string): string {
  const line = answer.error;
  if (typeof line === "string" && line) return line;
  if (line !== undefined && line !== null && String(line)) return String(line);
  return `discord: the service refused the ${what}`;
}

/* Readable channel names, the same rules as tooling/channels.py. */

const CHANNEL_NAMES: Record<string, string> = { bots: "bot-manager" };

function slugify(name: string): string {
  return ((name || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-") || "").replace(
    /^-+|-+$/g,
    "",
  );
}

function storedName(entry: unknown): string | null {
  if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
    const name = (entry as Record<string, unknown>).name;
    if (typeof name === "string" && name.trim()) return name.trim();
  }
  return null;
}

function channelName(cid: string, entry: unknown): string {
  const stored = storedName(entry);
  if (stored) return stored;
  let members: string[] = [];
  if (Array.isArray(entry)) {
    members = entry.filter((n): n is string => typeof n === "string" && !!n.trim()).map((n) => n.trim());
  } else if (entry !== null && typeof entry === "object") {
    const raw = (entry as Record<string, unknown>).bots;
    if (Array.isArray(raw)) {
      members = raw.filter((n): n is string => typeof n === "string" && !!n.trim()).map((n) => (n as string).trim());
    }
  }
  let kind = "bot";
  if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
    const raw = (entry as Record<string, unknown>).kind;
    if (raw === "bot" || raw === "group") kind = raw;
  }
  if (kind === "bot" && members.length > 0) return CHANNEL_NAMES[members[0]!] || members[0]!;
  if (kind === "group" && members.length > 0) return members.join("-");
  return String(cid);
}

function orderKey(cid: string): [number, string] {
  if (/^[0-9]+$/.test(cid)) {
    const digits = cid.replace(/^0+/, "") || "0";
    return [0, `00000000000000000000${digits.length}`.slice(-20) + digits];
  }
  return [1, cid];
}

function compareOrder(a: string, b: string): number {
  const [ka, va] = orderKey(a);
  const [kb, vb] = orderKey(b);
  if (ka !== kb) return ka - kb;
  if (va < vb) return -1;
  if (va > vb) return 1;
  return 0;
}

type Channels = Record<string, unknown>;

function channelEntry(channels: unknown, text: unknown): [string, unknown] | null {
  if (typeof text !== "string") return null;
  const wanted = text.trim().replace(/^#+/, "").trim();
  if (!wanted || /\s/.test(wanted)) return null;
  if (channels === null || typeof channels !== "object" || Array.isArray(channels)) return null;
  const map = channels as Channels;
  if (/^[0-9]+$/.test(wanted)) {
    const entry = map[wanted];
    return entry === undefined ? null : [wanted, entry];
  }
  const folded = wanted.toLowerCase();
  const recorded: Array<[string, unknown]> = [];
  const derived: Array<[string, unknown]> = [];
  for (const [cid, entry] of Object.entries(map)) {
    if ((storedName(entry) || "").toLowerCase() === folded) recorded.push([cid, entry]);
    else if (channelName(cid, entry).toLowerCase() === folded) derived.push([cid, entry]);
  }
  for (const group of [recorded, derived]) {
    if (group.length > 0) {
      group.sort((a, b) => compareOrder(a[0], b[0]));
      return group[0]!;
    }
  }
  return null;
}

/* Handles: base36 channel id, a dot, then the webhook name. */

const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";

function base36Encode(value: number): string {
  if (!Number.isInteger(value) || value <= 0) throw new Error("base36 needs a positive number");
  let digits = "";
  let rest = value;
  while (rest > 0) {
    digits = BASE36[rest % 36]! + digits;
    rest = Math.floor(rest / 36);
  }
  return digits;
}

function base36Decode(text: string): number {
  if (!text) throw new Error("empty base36");
  let value = 0;
  for (const char of text.toLowerCase()) {
    const index = BASE36.indexOf(char);
    if (index < 0) throw new Error(`bad base36 ${JSON.stringify(text)}`);
    value = value * 36 + index;
  }
  return value;
}

function badHandle(handle: unknown): never {
  throw new Error(`discord: bad handle ${pyRepr(String(handle))}`.slice(0, 300));
}

function encodeHandle(channel: unknown, name: unknown): string {
  const cid = String(channel ?? "").trim();
  if (!/^[0-9]+$/.test(cid) || Number(cid) <= 0) {
    throw new Error(`discord: bad channel id ${pyRepr(String(channel))}`.slice(0, 300));
  }
  const webhook = String(name ?? "").trim();
  if (!webhook || /\s/.test(webhook)) {
    throw new Error(`discord: bad webhook name ${pyRepr(String(name))}`.slice(0, 300));
  }
  return `${base36Encode(Number(cid))}.${webhook}`;
}

function splitHandle(handle: unknown): [string, string | null] {
  if (typeof handle !== "string" || !handle.trim()) badHandle(handle);
  const text = (handle as string).trim();
  if (/\s/.test(text)) badHandle(handle);
  if (/^[0-9]+$/.test(text)) return [text, null];
  if (text.includes(".")) {
    const at = text.indexOf(".");
    const prefix = text.slice(0, at);
    const name = text.slice(at + 1);
    let cid = 0;
    try {
      cid = base36Decode(prefix);
    } catch {
      cid = 0;
    }
    if (cid <= 0 || !name) badHandle(handle);
    return [String(cid), name];
  }
  if (!text.includes(":") && !text.includes("/")) {
    try {
      const padded = text + "=".repeat((-text.length % 4 + 4) % 4);
      const [cid, name] = JSON.parse(Buffer.from(padded, "base64url").toString("utf-8"));
      if (typeof cid === "string" && typeof name === "string") {
        if (/^[0-9]+$/.test(cid.trim()) && name.trim()) return [cid.trim(), name.trim()];
      }
    } catch {
      // Fall through to the refusal below.
    }
  }
  badHandle(handle);
  throw new Error("unreachable");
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
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(replyTimer);
      try {
        sock.destroy();
      } catch {
        // Already gone.
      }
      reject(error);
    };
    const sock = net.createConnection(ipcPath());
    const connectTimer = setTimeout(() => fail(new ServiceDown(SERVICE_DOWN)), CONNECT_TIMEOUT_MS);
    const replyTimer = setTimeout(() => {}, 0);
    clearTimeout(replyTimer);
    let replyTimeout: ReturnType<typeof setTimeout> | null = null;
    const armReply = () => {
      if (replyTimeout) clearTimeout(replyTimeout);
      replyTimeout = setTimeout(
        () => fail(new ServiceDown("discord: the service stopped: timed out")),
        REPLY_TIMEOUT_MS,
      );
    };
    const disarm = () => {
      clearTimeout(connectTimer);
      if (replyTimeout) clearTimeout(replyTimeout);
    };
    let buffer = "";
    sock.on("connect", () => {
      connected = true;
      clearTimeout(connectTimer);
      armReply();
      try {
        sock.write(JSON.stringify(request) + "\n");
      } catch (error) {
        fail(
          new ServiceDown(
            `discord: the service stopped: ${oneLine(error instanceof Error ? error.message : String(error))}`.slice(
              0,
              300,
            ),
          ),
        );
      }
    });
    sock.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf-8");
      const at = buffer.indexOf("\n");
      if (at < 0) return;
      const line = buffer.slice(0, at);
      disarm();
      if (settled) return;
      settled = true;
      sock.end();
      let answer: unknown;
      try {
        answer = JSON.parse(line);
      } catch {
        reject(new ServiceDown("discord: the service answered with something that is not JSON"));
        return;
      }
      if (typeof answer !== "object" || answer === null || Array.isArray(answer)) {
        reject(new ServiceDown("discord: the service answered with something that is not JSON"));
        return;
      }
      resolve(answer as Record<string, unknown>);
    });
    sock.on("error", (error: Error) => {
      if (!connected) fail(new ServiceDown(SERVICE_DOWN));
      else
        fail(
          new ServiceDown(
            `discord: the service stopped: ${oneLine(error.message)}`.slice(0, 300),
          ),
        );
    });
  });
}

async function channelList(): Promise<Channels> {
  const answer = await exchange({ op: "routes.channels" });
  if (!answer.ok) throw new Error(refused(answer, "channels"));
  const channels = answer.channels;
  if (channels === null || typeof channels !== "object" || Array.isArray(channels)) {
    throw new Error("discord: the channels answer was malformed");
  }
  return channels as Channels;
}

async function channelSend(
  handle: string,
  text: string,
  replyTo: string | null,
  filePaths: string[],
): Promise<Record<string, unknown>> {
  if (typeof handle !== "string" || !handle.trim()) {
    throw new Error("discord: channel needs an id");
  }
  const [cid, name] = splitHandle(handle);
  const files = (filePaths || []).map((entry) => path.resolve(entry));
  const answer = await exchange({
    op: "send",
    text,
    reply_to: replyTo,
    files,
    channel: cid,
    bot: name,
  });
  if (!answer.ok) {
    if ((answer as Record<string, unknown>).code === "reply_unsupported") {
      throw new ReplyUnsupported(refused(answer, "send"));
    }
    throw new Error(refused(answer, "send"));
  }
  return answer;
}

async function channelRead(
  handle: string,
  limit: number,
  before: string | null,
): Promise<Record<string, unknown>> {
  if (typeof handle !== "string" || !handle.trim()) {
    throw new Error("discord: channel needs an id");
  }
  const [cid] = splitHandle(handle);
  const answer = await exchange({ op: "read", limit, before, channel: cid });
  if (!answer.ok) throw new Error(refused(answer, "read"));
  return answer;
}

async function channelReplyContext(handle: string, replyTo: string): Promise<[string, string]> {
  if (typeof handle !== "string" || !handle.trim()) {
    throw new Error("discord: channel needs an id");
  }
  const problem = replyProblem(replyTo);
  if (problem) throw new Error(problem);
  const [cid] = splitHandle(handle);
  const answer = await exchange({ op: "reply.context", channel: cid, reply_to: replyTo.trim() });
  if (!answer.ok) throw new Error(refused(answer, "reply context"));
  if (typeof answer.text !== "string" || typeof answer.url !== "string") {
    throw new Error("discord: the reply context answer was malformed");
  }
  return [answer.text, (answer.url as string).trim()];
}

/* Local checks, in the same words as the discord CLI. */

function sendProblem(
  text: string,
  paths: string[],
  channel?: unknown,
  bot?: unknown,
): string {
  if (channel !== undefined) {
    if (typeof channel !== "string" || !channel.trim()) return "discord: channel needs an id";
    if (!/^[0-9]+$/.test(channel.trim())) return "discord: channel must be a channel id";
  }
  if (bot !== undefined) {
    if (typeof bot !== "string" || !bot.trim()) return "discord: --as needs a bot name";
  }
  if (bot !== undefined && channel === undefined) return "discord: --as needs --channel";
  if (!text.trim() && paths.length === 0) return "discord: send needs a message or a file";
  if (text.length > MAX_SEND_CHARS) {
    return `discord: message is ${[...text].length} characters, Discord takes ${MAX_SEND_CHARS}`;
  }
  if (paths.length > MAX_SEND_FILES) {
    return `discord: ${paths.length} files, Discord takes ${MAX_SEND_FILES} with one message`;
  }
  return "";
}

function replyProblem(replyTo: string | null | undefined): string {
  if (replyTo === null || replyTo === undefined) return "";
  if (typeof replyTo !== "string") return "discord: reply_to must be a message id";
  const trimmed = replyTo.trim();
  if (!/^[0-9]+$/.test(trimmed) || Number(trimmed) < 1) {
    return "discord: reply_to must be a message id";
  }
  return "";
}

function parseLimit(value: string): number {
  const trimmed = value.trim();
  if (!/^[+-]?[0-9]([0-9_]*[0-9])?$/.test(trimmed)) throw new Error("must be a whole number");
  const number = Number(trimmed.replace(/_/g, ""));
  if (!Number.isFinite(number)) throw new Error("must be a whole number");
  if (number < 1) throw new Error("must be 1 or more");
  return number;
}

/* Quote trimming for the webhook fallback, within the same limit. */

function trimToUnits(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const chars = [...text];
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (chars.slice(0, mid).join("").length <= limit) lo = mid;
    else hi = mid - 1;
  }
  return chars.slice(0, lo).join("");
}

function replyQuote(source: unknown, url: unknown, reply: string): [string, boolean] {
  const text = typeof source === "string" ? source : "";
  let link = typeof url === "string" ? url.trim() : "";
  if (/\s/.test(link)) link = "";
  const compose = (quoted: string, answer: string): string => {
    const blocks: string[] = [];
    if (quoted.trim()) {
      for (const line of quoted.split("\n")) blocks.push(`> ${line}`);
    }
    if (link) blocks.push(`^ ${link}`);
    if (blocks.length === 0) return answer;
    return blocks.join("\n") + "\n\n" + answer;
  };
  const full = compose(text, reply);
  if (full.length <= MAX_SEND_CHARS) return [full, false];
  const chars = [...text];
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (compose(chars.slice(0, mid).join(""), reply).length <= MAX_SEND_CHARS) lo = mid;
    else hi = mid - 1;
  }
  const cut = compose(chars.slice(0, lo).join(""), reply);
  if (cut.length <= MAX_SEND_CHARS) return [cut, true];
  const fixed = compose("", "");
  return [fixed + trimToUnits(reply, Math.max(MAX_SEND_CHARS - fixed.length, 0)), true];
}

/* Argparse in TypeScript: the same usage, help and error lines. Width
 * follows the terminal the human CLI sees, the way shutil does for the
 * Python CLIs; the service default of 80 matches a width-less Pi tool call. */

export function formatWidth(width: number | undefined): number {
  if (typeof width === "number" && Number.isInteger(width) && width > 0) return width - 2;
  return 78;
}

function wrapGreedy(text: string, width: number): string[] {
  const words = text.split(/\s+/).filter((word) => word.length > 0);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    if (line.length === 0) {
      if (word.length <= width) line = word;
      else {
        for (let at = 0; at < word.length; at += width) lines.push(word.slice(at, at + width));
        line = "";
      }
      continue;
    }
    if (line.length + 1 + word.length <= width) {
      line += " " + word;
      continue;
    }
    lines.push(line);
    if (word.length <= width) line = word;
    else {
      for (let at = 0; at < word.length; at += width) lines.push(word.slice(at, at + width));
      line = "";
    }
  }
  if (line.length > 0) lines.push(line);
  return lines.length > 0 ? lines : [""];
}

function collapseWhitespace(text: string): string {
  return text.split(/\s+/).filter((part) => part.length > 0).join(" ");
}

function getUsageLines(
  parts: string[],
  indent: string,
  prefix: string | null,
  textWidth: number,
): string[] {
  const lines: string[] = [];
  let line: string[] = [];
  const indentLen = indent.length;
  let lineLen = prefix !== null ? prefix.length - 1 : indentLen - 1;
  for (const part of parts) {
    if (lineLen + 1 + part.length > textWidth && line.length > 0) {
      lines.push(indent + line.join(" "));
      line = [];
      lineLen = indentLen - 1;
    }
    line.push(part);
    lineLen += part.length + 1;
  }
  if (line.length > 0) lines.push(indent + line.join(" "));
  if (prefix !== null && lines.length > 0) lines[0] = lines[0]!.slice(indentLen);
  return lines;
}

export function formatUsage(prog: string, optParts: string[], posParts: string[], wide: number): string {
  const prefix = "usage: ";
  const full = [prog, ...optParts, ...posParts].join(" ");
  if (prefix.length + full.length <= wide) return prefix + full;
  let lines: string[];
  if (prefix.length + prog.length <= 0.75 * wide) {
    const indent = " ".repeat(prefix.length + prog.length + 1);
    lines = getUsageLines([prog, ...optParts], indent, prefix, wide);
    lines.push(...getUsageLines(posParts, indent, null, wide));
  } else {
    const indent = " ".repeat(prefix.length);
    lines = getUsageLines([...optParts, ...posParts], indent, null, wide);
    if (lines.length > 1) {
      lines = [
        ...getUsageLines(optParts, indent, null, wide),
        ...getUsageLines(posParts, indent, null, wide),
      ];
    }
    lines = [prog, ...lines];
  }
  return prefix + lines.join("\n");
}

function formatAction(
  invocation: string,
  help: string,
  actionMaxLength: number,
  wide: number,
): string {
  const maxHelpPosition = Math.min(24, Math.max(wide - 20, 4));
  const helpPosition = Math.min(actionMaxLength + 2, maxHelpPosition);
  const helpWidth = Math.max(wide - helpPosition, 11);
  const actionWidth = helpPosition - 2 - 2;
  const wrapped = wrapGreedy(collapseWhitespace(help), helpWidth);
  let out: string;
  if (invocation.length <= actionWidth) {
    out = "  " + invocation.padEnd(actionWidth) + "  " + wrapped[0]! + "\n";
  } else {
    out = "  " + invocation + "\n" + " ".repeat(helpPosition) + wrapped[0]! + "\n";
  }
  for (const line of wrapped.slice(1)) out += " ".repeat(helpPosition) + line + "\n";
  return out;
}

const SEND_OPT_PARTS = ["[-h]", "[--reply-to REPLY_TO]", "[--file PATH]"];
const SEND_POS_PARTS = ["[msg]"];
const READ_OPT_PARTS = ["[-h]", "[--limit LIMIT]", "[--before BEFORE]"];
const READ_POS_PARTS: string[] = [];

export function helpScreen(
  prog: string,
  description: string,
  optParts: string[],
  posParts: string[],
  positionals: Array<[string, string]>,
  optionals: Array<[string, string]>,
  wide: number,
): string {
  const usage = formatUsage(prog, optParts, posParts, wide);
  const desc = wrapGreedy(collapseWhitespace(description), wide).join("\n");
  const invocations = [...positionals, ...optionals].map(([inv]) => inv);
  const actionMaxLength = Math.max(...invocations.map((inv) => inv.length)) + 2;
  const blocks = [usage, desc];
  if (positionals.length > 0) {
    blocks.push(
      "positional arguments:\n" +
        positionals.map(([inv, text]) => formatAction(inv, text, actionMaxLength, wide)).join(""),
    );
  }
  blocks.push(
    "options:\n" +
      optionals.map(([inv, text]) => formatAction(inv, text, actionMaxLength, wide)).join(""),
  );
  return blocks.join("\n\n").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "") + "\n";
}

function sendUsageLine(actor: string, channel: string, wide: number): string {
  return formatUsage(`${PROG} ${actor} ${channel} send`, SEND_OPT_PARTS, SEND_POS_PARTS, wide);
}

function readUsageLine(actor: string, channel: string, wide: number): string {
  return formatUsage(`${PROG} ${actor} ${channel} read`, READ_OPT_PARTS, READ_POS_PARTS, wide);
}

function sendHelp(actor: string, channel: string, wide: number): string {
  return helpScreen(
    `${PROG} ${actor} ${channel} send`,
    `post a message to #${channel} as ${actor}`,
    SEND_OPT_PARTS,
    SEND_POS_PARTS,
    [
      [
        "msg",
        "the message text, or - to read it from stdin minus one trailing newline; may be left out when --file is given",
      ],
    ],
    [
      ["-h, --help", "show this help message and exit"],
      ["--reply-to REPLY_TO", "a message id to reply to, quoted with a jump link on webhook channels"],
      ["--file PATH", "a file to upload with the message, repeatable"],
    ],
    wide,
  );
}

function readHelp(actor: string, channel: string, wide: number): string {
  return helpScreen(
    `${PROG} ${actor} ${channel} read`,
    `print recent messages in #${channel}`,
    READ_OPT_PARTS,
    READ_POS_PARTS,
    [],
    [
      ["-h, --help", "show this help message and exit"],
      ["--limit LIMIT", "messages wanted, 1 or more (default 10)"],
      ["--before BEFORE", "a message id to read before"],
    ],
    wide,
  );
}

interface ParsedSend {
  help?: boolean;
  error?: string;
  msg?: string;
  replyTo?: string;
  files?: string[];
}

interface ParsedRead {
  help?: boolean;
  error?: string;
  limit?: number;
  before?: string;
}

const SEND_OPTIONS = ["reply-to", "file", "help"] as const;
const READ_OPTIONS = ["limit", "before", "help"] as const;

function matchOption(token: string, options: readonly string[]): string | null {
  const body = token.slice(2);
  const exact = options.find((name) => name === body);
  if (exact) return exact;
  const prefixed = options.filter((name) => name.startsWith(body));
  if (prefixed.length === 1) return prefixed[0]!;
  return null;
}

function parseSendArgs(actor: string, channel: string, tail: string[], wide: number): ParsedSend {
  const prog = `${PROG} ${actor} ${channel} send`;
  const fail = (message: string): ParsedSend => ({
    error: `${sendUsageLine(actor, channel, wide)}\n${prog}: error: ${message}`,
  });
  let replyTo: string | undefined;
  const files: string[] = [];
  const positionals: string[] = [];
  const extras: string[] = [];
  let i = 0;
  while (i < tail.length) {
    const token = tail[i]!;
    if (token === "--") {
      for (let j = i + 1; j < tail.length; j++) positionals.push(tail[j]!);
      break;
    }
    if (token === "-h" || token === "--help") return { help: true };
    if (token.startsWith("--") && token.length > 2) {
      const eq = token.indexOf("=");
      const value = eq < 0 ? null : token.slice(eq + 1);
      const matched = matchOption(eq < 0 ? token : token.slice(0, eq), SEND_OPTIONS);
      if (matched === null) {
        // Unknown long option; a following value still parses as usual.
        extras.push(token);
        i++;
        continue;
      }
      if (matched === "help") return { help: true };
      let taken = value;
      if (taken === null) {
        const next = tail[i + 1];
        if (next === undefined || (next.startsWith("-") && next !== "-")) {
          return fail(`argument --${matched}: expected one argument`);
        }
        taken = next;
        i++;
      }
      if (matched === "reply-to") replyTo = taken;
      else files.push(taken);
      i++;
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      extras.push(token);
      i++;
      continue;
    }
    positionals.push(token);
    i++;
  }
  if (positionals.length > 1) extras.push(...positionals.slice(1));
  if (extras.length > 0) return fail(`unrecognized arguments: ${extras.join(" ")}`);
  return { msg: positionals.length > 0 ? positionals[0]! : "", replyTo, files };
}

function parseReadArgs(actor: string, channel: string, tail: string[], wide: number): ParsedRead {
  const prog = `${PROG} ${actor} ${channel} read`;
  const fail = (message: string): ParsedRead => ({
    error: `${readUsageLine(actor, channel, wide)}\n${prog}: error: ${message}`,
  });
  let limit = 10;
  let before: string | undefined;
  const positionals: string[] = [];
  const extras: string[] = [];
  let i = 0;
  while (i < tail.length) {
    const token = tail[i]!;
    if (token === "--") {
      for (let j = i + 1; j < tail.length; j++) positionals.push(tail[j]!);
      break;
    }
    if (token === "-h" || token === "--help") return { help: true };
    if (token.startsWith("--") && token.length > 2) {
      const eq = token.indexOf("=");
      const matched = matchOption(eq < 0 ? token : token.slice(0, eq), READ_OPTIONS);
      if (matched === null) {
        extras.push(token);
        i++;
        continue;
      }
      if (matched === "help") return { help: true };
      let taken = eq < 0 ? null : token.slice(eq + 1);
      if (taken === null) {
        const next = tail[i + 1];
        if (next === undefined || (next.startsWith("-") && next !== "-")) {
          return fail(`argument --${matched}: expected one argument`);
        }
        taken = next;
        i++;
      }
      if (matched === "limit") {
        try {
          limit = parseLimit(taken);
        } catch (error) {
          return fail(`argument --limit: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        before = taken;
      }
      i++;
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      extras.push(token);
      i++;
      continue;
    }
    positionals.push(token);
    i++;
  }
  if (positionals.length > 0) extras.push(...positionals);
  if (extras.length > 0) return fail(`unrecognized arguments: ${extras.join(" ")}`);
  return { limit, before };
}

/* Commands. */

interface Reply {
  ok: boolean;
  text?: string;
  error?: string;
  exitCode: number;
}

function refusal(line: string, exitCode = 1): Reply {
  return { ok: false, error: line, exitCode };
}

function errorOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "");
}

function listLines(actor: string, channels: Channels): string[] {
  const rows: Array<[number, string, string]> = [];
  for (const [cid, entry] of Object.entries(channels)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const raw = (entry as Record<string, unknown>).bots;
    const members = Array.isArray(raw) ? raw : [];
    if (!members.includes(actor)) continue;
    const name = channelName(cid, entry);
    const kind = ((entry as Record<string, unknown>).kind as string) || "bot";
    const flag = kind === "bot" ? 0 : 1;
    rows.push([flag, name, `#${name} ${kind} ${members.length > 0 ? members.join(",") : "-"}`]);
  }
  rows.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0));
  return rows.map((row) => row[2]);
}

async function commandListChannels(actor: string): Promise<Reply> {
  let channels: Channels;
  try {
    channels = await channelList();
  } catch (error) {
    if (error instanceof ServiceDown) return refusal(error.message);
    return refusal(backendError(error));
  }
  return { ok: true, text: listLines(actor, channels).join("\n") };
}

function reportSend(answer: unknown): Reply {
  if (typeof answer !== "object" || answer === null || !(answer as Record<string, unknown>).ok) {
    if (typeof answer === "object" && answer !== null) {
      return refusal(refused(answer as Record<string, unknown>, "send"));
    }
    return refusal(`${PROG}: the backend answer was malformed`);
  }
  const id = (answer as Record<string, unknown>).id || "";
  return { ok: true, text: String(id) };
}

async function postSend(
  handle: string,
  text: string,
  replyTo: string | null,
  paths: string[],
): Promise<{ answer?: Record<string, unknown>; error?: string; unsupported?: Error }> {
  try {
    return { answer: await channelSend(handle, text, replyTo, paths) };
  } catch (error) {
    if (error instanceof ReplyUnsupported) return { unsupported: error };
    if (error instanceof ServiceDown) return { error: error.message };
    return { error: backendError(error) };
  }
}

async function sendQuotedReply(
  handle: string,
  text: string,
  replyTo: string,
  paths: string[],
): Promise<Reply> {
  let source = "";
  let url = "";
  try {
    [source, url] = await channelReplyContext(handle, replyTo);
  } catch {
    source = "";
    url = "";
  }
  const [quoted, trimmed] = replyQuote(source, url, text);
  const warnings: string[] = [];
  if (trimmed) warnings.push(`${PROG}: trimmed the text to fit the quote and link`);
  const problem = sendProblem(quoted, paths);
  if (problem) {
    warnings.push(problem);
    return refusal(warnings.join("\n"));
  }
  const posted = await postSend(handle, quoted, null, paths);
  if (posted.error) {
    warnings.push(posted.error);
    return refusal(warnings.join("\n"));
  }
  const done = reportSend(posted.answer);
  if (!done.ok) {
    warnings.push(done.error || "");
    return refusal(warnings.join("\n"));
  }
  if (warnings.length > 0) done.error = warnings.join("\n");
  return done;
}

async function commandSend(
  handle: string,
  parsed: ParsedSend,
  stdin: string | undefined,
): Promise<Reply> {
  let text = parsed.msg ?? "";
  if (text === "-") {
    if (stdin === undefined) {
      // A Pi tool call has no stdin; say so in one line and stop.
      return refusal(
        `${PROG}: - reads stdin, but the tool call carries none; pass the message as an argument`,
      );
    }
    text = stdin.endsWith("\n") ? stdin.slice(0, -1) : stdin;
  }
  const paths = parsed.files || [];
  let problem = sendProblem(text, paths);
  if (problem) return refusal(problem);
  const replyTo = parsed.replyTo ?? null;
  if (replyTo !== null) {
    problem = replyProblem(replyTo);
    if (problem) return refusal(problem);
  }
  for (const filePath of paths) {
    try {
      fs.readFileSync(filePath);
    } catch (error) {
      const detail = error instanceof Error ? errorOf(error) : String(error ?? "");
      return refusal(`discord: cannot read ${filePath}: ${oneLine(detail)}`.slice(0, 300));
    }
  }
  const posted = await postSend(handle, text, replyTo, paths);
  if (posted.unsupported) {
    if (replyTo === null) return refusal(backendError(posted.unsupported));
    return sendQuotedReply(handle, text, replyTo, paths);
  }
  if (posted.error) return refusal(posted.error);
  return reportSend(posted.answer);
}

async function commandRead(handle: string, parsed: ParsedRead): Promise<Reply> {
  let answer: Record<string, unknown>;
  try {
    answer = await channelRead(handle, parsed.limit ?? 10, parsed.before ?? null);
  } catch (error) {
    if (error instanceof ServiceDown) return refusal(error.message);
    return refusal(backendError(error));
  }
  if (typeof answer !== "object" || answer === null || !answer.ok) {
    if (typeof answer === "object" && answer !== null) {
      return refusal(refused(answer, "read"));
    }
    return refusal(`${PROG}: the backend answer was malformed`);
  }
  const lines = Array.isArray(answer.lines) ? answer.lines.map((line) => String(line)) : [];
  const warnings = Array.isArray(answer.warnings)
    ? answer.warnings.map((line) => String(line))
    : [];
  const reply: Reply = { ok: true, text: lines.join("\n"), exitCode: 0 };
  if (warnings.length > 0) reply.error = warnings.join("\n");
  return reply;
}

function usageNote(actor?: string, channel?: string): Reply {
  let first: string;
  if (actor === undefined) first = `${PROG}: needs a bot name, then a channel and a verb`;
  else if (channel === undefined)
    first = `${PROG}: ${actor} needs list-channels, or a channel and a verb`;
  else first = `${PROG}: ${actor} ${channel} needs send or read`;
  return refusal(`${first}\n${USAGE_BLOCK}`, 2);
}

async function botCli(argv: string[], stdin: string | undefined, width: number | undefined): Promise<Reply> {
  const wide = formatWidth(width);
  const rest = [...argv];
  if (rest.length === 2 && rest[1] === "list-channels") {
    return commandListChannels(rest[0]!);
  }
  if (rest.length === 1) return usageNote(rest[0]);
  if (rest.length === 2) return usageNote(rest[0], rest[1]);
  if (rest.length < 3) return usageNote();
  const [actor, channel, verb, ...tail] = rest as [string, string, string, ...string[]];
  if (verb !== "send" && verb !== "read") return usageNote(actor, channel);
  if (verb === "send") {
    const parsed = parseSendArgs(actor, channel, tail, wide);
    if (parsed.help) return { ok: true, text: sendHelp(actor, channel, wide), exitCode: 0 };
    if (parsed.error) return refusal(parsed.error, 2);
    let channels: Channels;
    try {
      channels = await channelList();
    } catch (error) {
      if (error instanceof ServiceDown) return refusal(error.message);
      return refusal(backendError(error));
    }
    const found = channelEntry(channels, channel);
    if (!found) return refusal(`${PROG}: unknown channel ${pyRepr(channel)}`);
    const [cid, rawEntry] = found;
    const entry =
      rawEntry !== null && typeof rawEntry === "object" && !Array.isArray(rawEntry)
        ? (rawEntry as Record<string, unknown>)
        : {};
    const members = Array.isArray(entry.bots) ? entry.bots : [];
    if (!members.includes(actor)) {
      return refusal(`${PROG}: ${pyRepr(actor)} is not in ${pyRepr(channelName(cid, rawEntry))}`);
    }
    let handle: string;
    try {
      handle = encodeHandle(cid, actor);
    } catch (error) {
      return refusal(backendError(error));
    }
    return commandSend(handle, parsed, stdin);
  }
  const parsed = parseReadArgs(actor, channel, tail, wide);
  if (parsed.help) return { ok: true, text: readHelp(actor, channel, wide), exitCode: 0 };
  if (parsed.error) return refusal(parsed.error, 2);
  let channels: Channels;
  try {
    channels = await channelList();
  } catch (error) {
    if (error instanceof ServiceDown) return refusal(error.message);
    return refusal(backendError(error));
  }
  const found = channelEntry(channels, channel);
  if (!found) return refusal(`${PROG}: unknown channel ${pyRepr(channel)}`);
  return commandRead(found[0], parsed);
}

export const botCliTool: ToolDef = {
  name: "bot-cli",
  description: "One bot's Discord, addressed by readable channel names.",
  usage:
    "bot-cli BOT list-channels | BOT CHANNEL send [MSG|-] [--reply-to ID] [--file PATH] | BOT CHANNEL read [--limit N] [--before ID]",
  helpThroughRun: true,
  help: async () => USAGE_BLOCK,
  run: async (args: string[], ctx?: { stdin?: string; width?: number }) =>
    botCli(args, ctx?.stdin, ctx?.width),
};
