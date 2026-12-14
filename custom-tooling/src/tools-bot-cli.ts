import fs from "node:fs";
import path from "node:path";
import type { ToolDef } from "./service.ts";
import { channelEntry, channelName } from "./channels.ts";
import { asRecord } from "./json-order.ts";
import { exchange, ServiceDown } from "./discord-ipc.ts";
import { oneLine, pyRepr } from "./py-text.ts";

/**
 * bot-cli - one bot's Discord, addressed by readable channel names.
 *
 * Reached as `custom-tooling bot-cli BOT list-channels`,
 * `custom-tooling bot-cli BOT CHANNEL send [MSG|-] [--reply-to ID] [--file PATH]`,
 * `custom-tooling bot-cli BOT CHANNEL read [--limit N] [--before ID] [--since ID] [--mention NAME] [--ids]`.
 * Argv, stdout, stderr and status are fixed for callers. Speaks the
 * discord service socket directly over $DISCORD_STATE/ipc.sock.
 */

const PROG = "bot-cli";
const MAX_SEND_CHARS = 2000;
const MAX_SEND_FILES = 10;

const USAGE_BLOCK = [
  "usage: bot-cli BOT list-channels",
  "       bot-cli BOT CHANNEL send [MSG|-] [--reply-to ID] [--file PATH]",
  "       bot-cli BOT CHANNEL read [--limit N] [--before ID] [--since ID] [--mention NAME] [--ids]",
].join("\n");

class ReplyUnsupported extends Error {}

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

type Channels = Record<string, unknown>;

/* Handles: base36 channel id, a dot, then the webhook name. */

const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";

/* A Discord snowflake is past 2^53, so base36 runs on BigInt: a Number loses
   the low digits and the handle decodes back to a channel nobody configured. */
function base36Encode(value: bigint): string {
  if (value <= 0n) throw new Error("base36 needs a positive integer");
  let digits = "";
  let rest = value;
  while (rest > 0n) {
    digits = BASE36[Number(rest % 36n)]! + digits;
    rest = rest / 36n;
  }
  return digits;
}

function base36Decode(text: string): bigint {
  if (!text) throw new Error("empty base36");
  let value = 0n;
  for (const char of text.toLowerCase()) {
    const index = BASE36.indexOf(char);
    if (index < 0) throw new Error(`bad base36 ${JSON.stringify(text)}`);
    value = value * 36n + BigInt(index);
  }
  return value;
}

function badHandle(handle: unknown): never {
  throw new Error(`discord: bad handle ${pyRepr(String(handle))}`.slice(0, 300));
}

function encodeHandle(channel: unknown, name: unknown): string {
  const cid = String(channel ?? "").trim();
  if (!/^[0-9]+$/.test(cid) || BigInt(cid) <= 0n) {
    throw new Error(`discord: bad channel id ${pyRepr(String(channel))}`.slice(0, 300));
  }
  const webhook = String(name ?? "").trim();
  if (!webhook || /\s/.test(webhook)) {
    throw new Error(`discord: bad webhook name ${pyRepr(String(name))}`.slice(0, 300));
  }
  return `${base36Encode(BigInt(cid))}.${webhook}`;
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
    let cid = 0n;
    try {
      cid = base36Decode(prefix);
    } catch {
      cid = 0n;
    }
    if (cid <= 0n || !name) badHandle(handle);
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

/* The newest message before id + 1 is that message, when the id belongs to
   this channel; the reply context route finds its target the same way. Only
   the id is read: a message with no content renders with empty text. */
const READ_LINE_ID = /^\[([0-9]+)\]/;

async function replyTargetInChannel(handle: string, replyTo: string): Promise<boolean> {
  const target = BigInt(replyTo);
  const answer = await channelRead(handle, 1, (target + 1n).toString());
  const lines = Array.isArray(answer.lines) ? answer.lines : [];
  const first = lines.length > 0 ? String(lines[0]) : "";
  const match = READ_LINE_ID.exec(first);
  return match !== null && BigInt(match[1]!) === target;
}

async function channelReplyContext(handle: string, replyTo: string): Promise<[string, string]> {
  if (typeof handle !== "string" || !handle.trim()) {
    throw new Error("discord: channel needs an id");
  }
  const problem = replyProblem(replyTo);
  if (problem) throw new Error(problem);
  const [cid] = splitHandle(handle);
  const target = replyTo.trim();
  const answer = await exchange({ op: "reply.context", channel: cid, reply_to: target });
  if (!answer.ok) throw new Error(refused(answer, "reply context"));
  if (typeof answer.text !== "string" || typeof answer.url !== "string") {
    throw new Error("discord: the reply context answer was malformed");
  }
  const text = answer.text;
  const url = (answer.url as string).trim();
  /* Empty text means either a message with no content or one from another
     channel, which this route answers alike: a dead jump link. Ask the
     channel which of the two it is before quoting anything. */
  if (text.trim() === "" && !(await replyTargetInChannel(handle, target))) {
    throw new Error(`discord: reply_to ${target} is not a message in this channel`);
  }
  return [text, url];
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
 * follows the terminal the human CLI sees; the service default of 80
 * matches a width-less Pi tool call. */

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
const READ_OPT_PARTS = ["[-h]", "[--limit LIMIT]", "[--before BEFORE]", "[--since SINCE]", "[--mention NAME]", "[--ids]"];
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
      ["--since SINCE", "only messages at or after this point. A message id works because snowflakes are time ordered, and the boundary message is included. An ISO timestamp works too"],
      ["--mention NAME", "only messages whose text contains @NAME"],
      ["--ids", "show the full message id, timestamp and reply chain on every line"],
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

type SinceBoundary = { kind: "id"; id: bigint } | { kind: "time"; at: number };

/* A --since boundary is a Discord snowflake, compared as a BigInt because
   snowflakes pass 2^53 and are time ordered, or an ISO timestamp. A
   timestamp with no zone is read as UTC, the zone the backend stamps use. */
function parseSinceBoundary(value: string): SinceBoundary {
  const trimmed = value.trim();
  if (/^[0-9]+$/.test(trimmed) && BigInt(trimmed) > 0n) return { kind: "id", id: BigInt(trimmed) };
  if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(trimmed)) {
    let text = trimmed.replace(" ", "T");
    if (!text.includes("T")) text += "T00:00:00Z";
    else if (!/(?:Z|[+-]\d{2}:?\d{2})$/.test(text)) text += "Z";
    const at = Date.parse(text);
    if (Number.isFinite(at)) return { kind: "time", at };
  }
  throw new Error("must be a message id or an ISO timestamp");
}

interface ParsedRead {
  help?: boolean;
  error?: string;
  limit?: number;
  before?: string;
  since?: SinceBoundary;
  mention?: string;
  ids?: boolean;
}

const SEND_OPTIONS = ["reply-to", "file", "help"] as const;
const READ_OPTIONS = ["limit", "before", "since", "mention", "help", "ids"] as const;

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
  let since: SinceBoundary | undefined;
  let mention: string | undefined;
  let ids = false;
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
      if (matched === "ids") {
        const value = eq < 0 ? "true" : token.slice(eq + 1);
        if (value !== "true" && value !== "false") {
          return fail(`argument --ids: expected true or false`);
        }
        ids = value === "true";
        i++;
        continue;
      }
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
      } else if (matched === "since") {
        try {
          since = parseSinceBoundary(taken);
        } catch (error) {
          return fail(`argument --since: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else if (matched === "mention") {
        const name = taken.trim().replace(/^@/, "");
        if (!name || /\s/.test(name)) return fail(`argument --mention: must be a bot name`);
        mention = name;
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
  return { limit, before, since, mention, ids };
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
  return { ok: true, text: listLines(actor, channels).join("\n"), exitCode: 0 };
}

function reportSend(answer: unknown): Reply {
  if (typeof answer !== "object" || answer === null || !(answer as Record<string, unknown>).ok) {
    if (typeof answer === "object" && answer !== null) {
      return refusal(refused(answer as Record<string, unknown>, "send"));
    }
    return refusal(`${PROG}: the backend answer was malformed`);
  }
  const id = (answer as Record<string, unknown>).id || "";
  return { ok: true, text: String(id), exitCode: 0 };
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
  } catch (error) {
    // A refused context is a refusal: posting without the quote would send
    // the answer with a dead link, or with no quote at all.
    return refusal(backendError(error));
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

/* Plain read lines. The backend composes `[id] author stamp (reply to X):
   text`, so the plain form parses that shape back apart and keeps only the
   short IST time, the author and the text. `--ids` skips this and prints the
   backend line as it arrived. Lines in any other shape, including the
   backend's indented image lines, pass through unchanged. */

const READ_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const READ_LINE_WITH_STAMP = /^\[\d+\] (.+?) (\d{4}-\d{2}-\d{2}T\S+) \(reply to [^)]*\): (.*)$/;
const READ_LINE_WITHOUT_STAMP = /^\[\d+\] (.+?) \(reply to [^)]*\): (.*)$/;
const QUOTED_FALLBACK = /^> .*? \^ https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+(?: (.*))?$/;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function istStamp(stamp: string): string | null {
  const when = Date.parse(stamp);
  if (!Number.isFinite(when)) return null;
  const ist = new Date(when + 330 * 60 * 1000);
  return `${READ_MONTHS[ist.getUTCMonth()]} ${pad2(ist.getUTCDate())} ${pad2(ist.getUTCHours())}:${pad2(ist.getUTCMinutes())}`;
}

/* A webhook reply fallback embeds the quoted message and its jump link in
   the text itself, ahead of the answer. The missing reply reference is why
   the backend line says reply to none for such a message. Drop that quoted
   block when its link token is present. Without the link, the backend's
   one-line flattening has already lost where the quote ends, so the text
   stays as it arrived. */
function dropQuotedFallback(text: string): string {
  if (!text.startsWith("> ")) return text;
  const quoted = text.match(QUOTED_FALLBACK);
  if (!quoted) return text;
  return quoted[1] ?? "";
}

function compactReadLine(line: string): string {
  const stamped = line.match(READ_LINE_WITH_STAMP);
  if (stamped) {
    const stamp = istStamp(stamped[2]!);
    if (stamp === null) return line;
    return `${stamp} ${stamped[1]}: ${dropQuotedFallback(stamped[3]!)}`;
  }
  const unstamped = line.match(READ_LINE_WITHOUT_STAMP);
  if (unstamped) return `${unstamped[1]}: ${dropQuotedFallback(unstamped[2]!)}`;
  return line;
}

/* Read filters, applied to the backend lines after the fetch. A message
   line carries its id and stamp and the text after the colon. The indented
   image lines the backend adds after a message stay or drop with the
   message they follow. --mention matches the text as plain read shows it,
   with any quoted fallback block already dropped, so plain and --ids keep
   the same lines. */

interface ReadLineParts {
  id: bigint;
  stamp: string | null;
  text: string;
}

const READ_LINE_ID_WITH_STAMP = /^\[(\d+)\] (.+?) (\d{4}-\d{2}-\d{2}T\S+) \(reply to [^)]*\): (.*)$/;
const READ_LINE_ID_WITHOUT_STAMP = /^\[(\d+)\] (.+?) \(reply to [^)]*\): (.*)$/;

function readLineParts(line: string): ReadLineParts | null {
  const stamped = line.match(READ_LINE_ID_WITH_STAMP);
  if (stamped) return { id: BigInt(stamped[1]!), stamp: stamped[3]!, text: dropQuotedFallback(stamped[4]!) };
  const unstamped = line.match(READ_LINE_ID_WITHOUT_STAMP);
  if (unstamped) return { id: BigInt(unstamped[1]!), stamp: null, text: dropQuotedFallback(unstamped[3]!) };
  return null;
}

function snowflakeTime(id: bigint): number {
  return Number((id >> 22n) + 1420070400000n);
}

function passesSince(parts: ReadLineParts, since: SinceBoundary): boolean {
  if (since.kind === "id") return parts.id >= since.id;
  const at = parts.stamp !== null ? Date.parse(parts.stamp) : snowflakeTime(parts.id);
  return Number.isFinite(at) && at >= since.at;
}

function filterReadLines(lines: string[], parsed: ParsedRead): string[] {
  if (parsed.since === undefined && parsed.mention === undefined) return lines;
  const kept: string[] = [];
  let currentKept = false;
  for (const line of lines) {
    const parts = readLineParts(line);
    if (parts !== null) {
      currentKept =
        (parsed.since === undefined || passesSince(parts, parsed.since)) &&
        (parsed.mention === undefined || parts.text.includes(`@${parsed.mention}`));
    }
    if (currentKept) kept.push(line);
  }
  return kept;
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
  const backendLines = Array.isArray(answer.lines) ? answer.lines.map((line) => String(line)) : [];
  const filtered = filterReadLines(backendLines, parsed);
  const lines = parsed.ids ? filtered : filtered.map(compactReadLine);
  const warnings = Array.isArray(answer.warnings)
    ? answer.warnings.map((line) => String(line))
    : [];
  // A final result with zero lines (an empty backend answer, or --since
  // and --mention filtering everything out) prints no messages, the same
  // shape as life's no tasks and no events. Empty output would read as a
  // refused call in the Pi client.
  const reply: Reply = {
    ok: true,
    text: lines.length > 0 ? lines.join("\n") : "no messages",
    exitCode: 0,
  };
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
  const isHelp = (token: string | undefined): boolean => token === "--help" || token === "-h";
  if (isHelp(rest[0]) || isHelp(rest[1]) || isHelp(rest[2])) {
    return { ok: true, text: USAGE_BLOCK, exitCode: 0 };
  }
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
    const entry = asRecord(rawEntry) ?? {};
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
    "bot-cli BOT list-channels | BOT CHANNEL send [MSG|-] [--reply-to ID] [--file PATH] | BOT CHANNEL read [--limit N] [--before ID] [--since ID] [--mention NAME] [--ids]",
  helpThroughRun: true,
  help: async () => USAGE_BLOCK,
  run: async (args: string[], ctx?: { stdin?: string; width?: number }) =>
    botCli(args, ctx?.stdin, ctx?.width),
};
