/**
 * telegram - text DMs with one bot, through the Telegram Bot API.
 *
 * Reached as `custom-tooling telegram validate`,
 * `custom-tooling telegram updates [--limit N] [--offset N]`, and
 * `custom-tooling telegram send <chat_id|@username> <text>`. The optional
 * listener, started by the service when CUSTOM_TOOLING_TELEGRAM=1, long
 * polls getUpdates, delivers allowed messages to bot prahlad's thread,
 * mirrors them to Discord, and persists its offset in telegram-offset.json
 * beside routes.json. `updates` peeks at pending messages, and
 * mirrors them to Discord only when the caller passes --offset and so
 * owns the advance. Chats outside TELEGRAM_ALLOWED_CHAT_IDS are refused
 * before their text is printed or mirrored, and `send` refuses them
 * before any network call.
 *
 * The token, allowlist and mirror channel come from TELEGRAM_KEYS or
 * ~/.pi/user/telegram/keys.env, read on every call and never cached,
 * printed or logged. Mirroring goes through the bot-cli tool: bot
 * prahlad, channel from TELEGRAM_MIRROR_CHANNEL or prahlad.
 * CUSTOM_TOOLING_TELEGRAM_API points the endpoint at a stub for tests.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolDef, ToolReply } from "./service.ts";
import { stateDir } from "./discord-ipc.ts";
import { acquireForwarderLock } from "./discord-service.ts";
import { sendToBotThread, stampAt } from "./tools-bots.ts";
import { botCliTool } from "./tools-bot-cli.ts";
import { oneLine } from "./py-text.ts";

const PROG = "telegram";
const DEFAULT_API = "https://api.telegram.org";
const MAX_SEND_CHARS = 2000;
const MIRROR_BOT = "prahlad";
const DEFAULT_MIRROR_CHANNEL = "prahlad";
const CALL_TIMEOUT_MS = 30_000;
// Matches EXCERPT_CHARS in tools-bots.ts, which shapes the Discord reply excerpt.
const REPLY_EXCERPT_CHARS = 60;

const HELP = [
  "usage: telegram [-h] {validate,updates,send} ...",
  "",
  "Text DMs with one Telegram bot. Optional listener gated by CUSTOM_TOOLING_TELEGRAM=1.",
  "",
  "positional arguments:",
  "  {validate,updates,send}",
  "    validate      call getMe and print the bot, allowlist count and mirror channel",
  "    updates       print pending messages; with --offset, mirror allowed ones to Discord",
  "    send          send a text message to an allowlisted chat and mirror it to Discord",
  "",
  "options:",
  "  -h, --help      show this help message and exit",
].join("\n");

const VALIDATE_HELP = [
  "usage: telegram validate [-h]",
  "",
  "Call getMe only. Prints bot_id, username, name, allowed_chats and mirror.",
  "",
  "options:",
  "  -h, --help  show this help message and exit",
].join("\n");

const UPDATES_HELP = [
  "usage: telegram updates [-h] [--limit LIMIT] [--offset OFFSET]",
  "",
  "Call getUpdates with timeout 0. Without --offset this is a peek and",
  "mirrors nothing. With --offset, mirror each allowed message to Discord",
  "before returning, and print next_offset for the caller to keep.",
  "",
  "options:",
  "  -h, --help            show this help message and exit",
  "  --limit LIMIT         updates wanted, 1 or more",
  "  --offset OFFSET       update id to start from; also turns mirroring on",
].join("\n");

const SEND_HELP = [
  "usage: telegram send [-h] TARGET TEXT",
  "",
  "Send a text message to an allowlisted chat, then mirror the same text",
  "to Discord. TARGET may be a numeric chat id or a known @username",
  "learned from an incoming message. Resolves a username to its numeric",
  "chat id here and never passes the username to Telegram. Refuses a chat",
  "outside the allowlist and text over 2000 characters before any network",
  "call.",
  "",
  "positional arguments:",
  "  TARGET  a numeric chat id in TELEGRAM_ALLOWED_CHAT_IDS, or a known @username from an incoming message",
  "  TEXT     the message text",
  "",
  "options:",
  "  -h, --help  show this help message and exit",
].join("\n");

class TelegramFailed extends Error {
  status?: number;
  retryAfterMs?: number;
  constructor(message: string, fields?: { status?: number; retryAfterMs?: number }) {
    super(message);
    if (fields?.status !== undefined) this.status = fields.status;
    if (fields?.retryAfterMs !== undefined) this.retryAfterMs = fields.retryAfterMs;
  }
}

interface CallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

function keysFile(): string {
  return expandHome(process.env.TELEGRAM_KEYS || "~/.pi/user/telegram/keys.env");
}

interface Keys {
  token: string;
  allowedChats: string[];
  mirrorChannel: string;
  file: string;
}

/** (token, allowlist, mirror channel) or raise naming the file. Never logs a value. */
function readKeys(): Keys {
  const file = keysFile();
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch {
    throw new TelegramFailed(`telegram: no secrets at ${file}`);
  }
  const values: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const at = line.indexOf("=");
    const name = line.slice(0, at).trim().replace(/^export /, "");
    values[name] = line
      .slice(at + 1)
      .trim()
      .replace(/^['"]+|['"]+$/g, "");
  }
  const allowedRaw =
    values.TELEGRAM_ALLOWED_CHAT_IDS || process.env.TELEGRAM_ALLOWED_CHAT_IDS || "";
  return {
    token: values.TELEGRAM_BOT_TOKEN || "",
    allowedChats: allowedRaw
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0),
    mirrorChannel:
      values.TELEGRAM_MIRROR_CHANNEL ||
      process.env.TELEGRAM_MIRROR_CHANNEL ||
      DEFAULT_MIRROR_CHANNEL,
    file,
  };
}

/** The keys, plus the token check the network verbs need. */
function readToken(): Keys {
  const keys = readKeys();
  if (!keys.token) {
    throw new TelegramFailed(`telegram: TELEGRAM_BOT_TOKEN missing in ${keys.file}`);
  }
  return keys;
}

function apiBase(): string {
  return (process.env.CUSTOM_TOOLING_TELEGRAM_API || DEFAULT_API).replace(/\/+$/, "");
}

function scrub(text: string, token: string): string {
  return token ? text.split(token).join("[redacted]") : text;
}

/** One Bot API call, answered as the parsed result. The token travels in
 * the path on the wire and never into a refusal, a log or the output. */
async function callApi(
  keys: Keys,
  method: string,
  params: Record<string, string>,
  options?: CallOptions,
): Promise<unknown> {
  const query = new URLSearchParams(params);
  const url = `${apiBase()}/bot${keys.token}/${method}?${query.toString()}`;
  const timeoutMs = options?.timeoutMs ?? CALL_TIMEOUT_MS;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (options?.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(url, { signal: controller.signal });
  } catch (error) {
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      throw new TelegramFailed("telegram: Telegram timed out");
    }
    const detail = error instanceof Error ? error.message : String(error ?? "");
    throw new TelegramFailed(
      oneLine(scrub(`telegram: the request failed: ${detail}`, keys.token)).slice(0, 300),
    );
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onAbort);
  }
  const body = await response.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    const value: unknown = JSON.parse(body);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }
  if (!response.ok || parsed === null || parsed.ok !== true) {
    const description =
      parsed && typeof parsed.description === "string" ? oneLine(parsed.description) : "";
    const status =
      parsed && typeof parsed.error_code === "number" ? parsed.error_code : response.status;
    const detail = description || oneLine(body).slice(0, 200);
    const parameters = parsed === null ? null : asRecord(parsed.parameters);
    const retryRaw = parameters === null ? undefined : parameters.retry_after;
    let retryAfterMs: number | undefined;
    if (typeof retryRaw === "number" && Number.isFinite(retryRaw)) {
      retryAfterMs = Math.min(60_000, Math.max(0, retryRaw * 1000));
    } else if (typeof retryRaw === "string" && /^[0-9]+(\.[0-9]+)?$/.test(retryRaw.trim())) {
      retryAfterMs = Math.min(60_000, Math.max(0, Number.parseFloat(retryRaw) * 1000));
    }
    throw new TelegramFailed(
      oneLine(scrub(`telegram: HTTP ${status} ${detail}`.trim(), keys.token)).slice(0, 300),
      { status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) },
    );
  }
  return parsed.result;
}

/** Post one mirror text through bot-cli. Returns the Discord message id. */
async function mirrorToDiscord(channel: string, text: string): Promise<string> {
  const reply = await botCliTool.run([MIRROR_BOT, channel, "send", text]);
  if (!reply.ok) {
    throw new TelegramFailed(
      oneLine(reply.error || reply.text || "discord mirror refused"),
    );
  }
  return (reply.text ?? "").trim();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function strOf(value: unknown): string {
  return value === undefined || value === null ? "" : String(value);
}

function nameOf(person: Record<string, unknown> | null): string {
  if (person === null) return "";
  const parts = [strOf(person.first_name), strOf(person.last_name)]
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length > 0) return parts.join(" ");
  return strOf(person.username);
}

/** A non-negative whole number option, or a refusal naming the flag. */
function intOption(name: string, value: string, min: number): number {
  const text = value.trim().replace(/_/g, "");
  if (!/^[+-]?[0-9]+$/.test(text)) {
    throw new TelegramFailed(`telegram: argument --${name}: must be a whole number`);
  }
  const number = Number.parseInt(text.replace(/^\+/, ""), 10);
  if (number < min) {
    throw new TelegramFailed(`telegram: argument --${name}: must be ${min} or more`);
  }
  return number;
}

interface TelegramMessage {
  updateId: string;
  chatId: string;
  fromId: string;
  username: string;
  name: string;
  text: string;
  replyExcerpt: string | null;
  date: number;
}

/** Discord-style reply excerpt: one line, cut at 60 chars on a word boundary, quotes escaped. */
function replyExcerpt(text: unknown): string | null {
  let flat = typeof text === "string" ? oneLine(text) : "";
  if (!flat) return null;
  if (flat.length > REPLY_EXCERPT_CHARS) {
    let cut = flat.slice(0, REPLY_EXCERPT_CHARS);
    if (cut.includes(" ")) cut = cut.slice(0, cut.lastIndexOf(" "));
    flat = cut + "...";
  }
  return flat.replace(/"/g, '\\"');
}

function messageOf(update: Record<string, unknown>): TelegramMessage | null {
  const message = asRecord(update.message);
  if (message === null) return null;
  const text = typeof message.text === "string" ? message.text : "";
  if (!text) return null;
  const chat = asRecord(message.chat);
  const from = asRecord(message.from);
  const repliedTo = asRecord(message.reply_to_message);
  return {
    updateId: strOf(update.update_id),
    chatId: chat === null ? "" : strOf(chat.id),
    fromId: from === null ? "" : strOf(from.id),
    username: from === null ? "" : strOf(from.username),
    name: nameOf(from),
    text,
    replyExcerpt: repliedTo === null ? null : replyExcerpt(repliedTo.text),
    date: typeof message.date === "number" && Number.isFinite(message.date) ? message.date : 0,
  };
}

function cursorPath(): string {
  return path.join(stateDir(), "telegram-offset.json");
}

/** The persisted listener offset, or null when the cursor file is missing or corrupt. */
function loadCursor(): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(cursorPath(), "utf-8"));
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  const raw = record === null ? undefined : record.offset;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  return Math.trunc(raw);
}

function writeJsonAtomic(target: string, value: unknown): void {
  fs.mkdirSync(path.dirname(target) || ".", { recursive: true, mode: 0o700 });
  const tmp = `${target}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value) + "\n", "utf-8");
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Nothing was written, or the rename already moved it.
    }
    throw error;
  }
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    // A mode that cannot be set is not worth failing a write for.
  }
}

function saveCursor(offset: number): void {
  writeJsonAtomic(cursorPath(), { offset });
}

function usersPath(): string {
  return path.join(stateDir(), "telegram-users.json");
}

/** Chat id to username without @, lowercased. Missing or corrupt loads empty. */
function loadUsers(): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(usersPath(), "utf-8"));
  } catch {
    return {};
  }
  const record = asRecord(parsed);
  if (record === null) return {};
  const users: Record<string, string> = {};
  for (const [chatId, username] of Object.entries(record)) {
    if (!chatId || typeof username !== "string") continue;
    const clean = username.replace(/^@/, "").trim().toLowerCase();
    if (clean) users[chatId] = clean;
  }
  return users;
}

/** Best effort: recording a username must never break updates or delivery. */
function rememberUser(chatId: string, username: string): void {
  try {
    const clean = username.replace(/^@/, "").trim().toLowerCase();
    if (!chatId || !clean) return;
    const users = loadUsers();
    if (users[chatId] === clean) return;
    users[chatId] = clean;
    writeJsonAtomic(usersPath(), users);
  } catch {
    // A cache write failure is not worth failing updates or delivery for.
  }
}

function chatIdForUsername(username: string): string | null {
  const clean = username.trim().toLowerCase();
  if (!clean) return null;
  for (const [chatId, known] of Object.entries(loadUsers())) {
    if (known === clean) return chatId;
  }
  return null;
}

function usernameForChat(chatId: string): string {
  return loadUsers()[chatId] ?? "";
}

async function commandValidate(): Promise<ToolReply> {
  const keys = readToken();
  const result = asRecord(await callApi(keys, "getMe", {}));
  if (result === null) throw new TelegramFailed("telegram: getMe answered with a bad body");
  const lines = [
    `bot_id=${strOf(result.id)}`,
    `username=${strOf(result.username)}`,
    `name=${nameOf(result)}`,
    `allowed_chats=${keys.allowedChats.length}`,
    `mirror=${keys.mirrorChannel}`,
  ];
  return { ok: true, text: lines.join("\n") };
}

async function commandUpdates(rest: string[]): Promise<ToolReply> {
  let limit: number | undefined;
  let offset: number | undefined;
  for (let at = 0; at < rest.length; at += 1) {
    const token = rest[at]!;
    const eq = token.indexOf("=");
    const name = (eq >= 0 ? token.slice(0, eq) : token).replace(/^--/, "");
    if (!token.startsWith("--") || (name !== "limit" && name !== "offset")) {
      return refusal(`telegram updates: error: unrecognized arguments: ${token}`, 2);
    }
    const value = eq >= 0 ? token.slice(eq + 1) : rest[at + 1];
    if (value === undefined) {
      return refusal(`telegram updates: error: argument --${name}: expected one argument`, 2);
    }
    if (eq < 0) at += 1;
    if (name === "limit") limit = intOption("limit", value, 1);
    else offset = intOption("offset", value, 0);
  }
  const keys = readToken();
  const params: Record<string, string> = {
    timeout: "0",
    allowed_updates: JSON.stringify(["message"]),
  };
  if (limit !== undefined) params.limit = String(limit);
  if (offset !== undefined) params.offset = String(offset);
  const result = await callApi(keys, "getUpdates", params);
  if (!Array.isArray(result)) {
    throw new TelegramFailed("telegram: getUpdates answered with a bad body");
  }
  const allowed = new Set(keys.allowedChats);
  const lines: string[] = [];
  const warnings: string[] = [];
  if (offset !== undefined && fs.existsSync(cursorPath())) {
    warnings.push(
      "telegram: listener cursor present; --offset confirms updates for every consumer and skips thread delivery",
    );
  }
  let nextOffset = offset ?? 0;
  let mirrorStoppedAt: string | null = null;
  for (const raw of result) {
    const update = asRecord(raw);
    if (update === null) continue;
    const updateId = Number(strOf(update.update_id));
    if (Number.isFinite(updateId)) {
      nextOffset = updateId + 1;
    }
    const message = messageOf(update);
    if (message === null) continue;
    rememberUser(message.chatId, message.username);
    const who = `username=${message.username || "-"} name=${message.name || "-"}`;
    if (!allowed.has(message.chatId)) {
      lines.push(
        `refused update_id=${message.updateId} chat_id=${message.chatId} ${who} (not in TELEGRAM_ALLOWED_CHAT_IDS)`,
      );
      continue;
    }
    lines.push(
      `update_id=${message.updateId} chat_id=${message.chatId} from_id=${message.fromId} ${who} text=${message.text}`,
    );
    if (offset === undefined || mirrorStoppedAt !== null) continue;
    try {
      await mirrorToDiscord(
        keys.mirrorChannel,
        `telegram: ${message.username ? `@${message.username}` : message.name || message.fromId}: ${message.text}`,
      );
    } catch (error) {
      mirrorStoppedAt = message.updateId;
      nextOffset = updateId;
      warnings.push(
        `telegram: mirror to ${keys.mirrorChannel} failed for update ${message.updateId}: ${
          error instanceof Error ? error.message : String(error ?? "")
        }`,
      );
    }
  }
  if (mirrorStoppedAt !== null) nextOffset = Number(mirrorStoppedAt);
  lines.push(`next_offset=${nextOffset}`);
  return {
    ok: true,
    text: lines.join("\n"),
    ...(warnings.length > 0 ? { error: warnings.join("\n") } : {}),
  };
}

async function commandSend(rest: string[]): Promise<ToolReply> {
  if (rest.length < 1) {
    return refusal(
      "usage: telegram send TARGET TEXT\ntelegram send: error: the following arguments are required: TARGET, TEXT",
      2,
    );
  }
  const target = rest[0]!;
  const text = rest.slice(1).join(" ");
  let chatId: string;
  let displayUsername = "";
  if (/^-?[0-9]+$/.test(target)) {
    chatId = target;
    displayUsername = usernameForChat(chatId);
  } else {
    const username = target.startsWith("@") ? target.slice(1) : target;
    const resolved = chatIdForUsername(username);
    if (resolved === null) {
      return refusal(
        `telegram: username @${username} is not known yet; use the numeric chat id, or have that user message the bot first`,
      );
    }
    chatId = resolved;
    displayUsername = username.trim().toLowerCase();
  }
  if (!text) return refusal("telegram: send needs text");
  const keys = readKeys();
  if (!keys.allowedChats.includes(chatId)) {
    return refusal(
      `telegram: chat ${chatId} is not in TELEGRAM_ALLOWED_CHAT_IDS in ${keys.file}`,
    );
  }
  const chars = [...text].length;
  if (chars > MAX_SEND_CHARS) {
    return refusal(
      `telegram: message is ${chars} characters, Telegram takes ${MAX_SEND_CHARS} here`,
    );
  }
  if (!keys.token) {
    throw new TelegramFailed(`telegram: TELEGRAM_BOT_TOKEN missing in ${keys.file}`);
  }
  const result = asRecord(
    await callApi(keys, "sendMessage", { chat_id: chatId, text }),
  );
  const messageId = result === null ? "" : strOf(result.message_id);
  if (!messageId) throw new TelegramFailed("telegram: sendMessage answered with a bad body");
  const lines = [`telegram_message_id=${messageId}`];
  let warning: string | undefined;
  try {
    const label = displayUsername ? `@${displayUsername}` : chatId;
    const discordId = await mirrorToDiscord(
      keys.mirrorChannel,
      `Telegram to chat ${label}: ${text}`,
    );
    if (discordId) lines.push(`discord_message_id=${discordId}`);
  } catch (error) {
    warning =
      `telegram: sent to chat ${chatId} as message ${messageId}, but the discord ` +
      `mirror to ${keys.mirrorChannel} failed: ${
        error instanceof Error ? error.message : String(error ?? "")
      }`;
  }
  lines.push(`mirror=${keys.mirrorChannel}`);
  return {
    ok: true,
    text: lines.join("\n"),
    ...(warning === undefined ? {} : { error: warning }),
  };
}

function tgLog(line: string): void {
  process.stderr.write(`custom-tooling: ${line}\n`);
}

/** The gated listener the service starts beside Discord. Returns null
 * when CUSTOM_TOOLING_TELEGRAM is not "1", or when another listener
 * already holds telegram.lock in the discord state dir. */
export async function startTelegramListener(): Promise<{ close: () => Promise<void> } | null> {
  if (process.env.CUSTOM_TOOLING_TELEGRAM !== "1") return null;
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const lockFile = path.join(stateDir(), "telegram.lock");
  const lock = await acquireForwarderLock(lockFile);
  if (lock === null) {
    tgLog(`telegram: another listener holds ${lockFile}`);
    return null;
  }
  let stopped = false;
  let inFlight: AbortController | null = null;
  const sleep = async (ms: number) => {
    const until = Date.now() + ms;
    while (!stopped && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(250, until - Date.now())));
    }
  };
  const loop = async () => {
    let offset = loadCursor();
    let keysLogged = false;
    let streak: string | null = null;
    const noteSuccess = () => {
      if (streak !== null) {
        tgLog("telegram: recovered");
        streak = null;
      }
    };
    while (!stopped) {
      let keys: Keys;
      try {
        keys = readToken();
        keysLogged = false;
      } catch (error) {
        if (!keysLogged) {
          keysLogged = true;
          tgLog(
            `telegram: listener waits for keys: ${oneLine(error instanceof Error ? error.message : String(error ?? "")).slice(0, 200)}`,
          );
        }
        await sleep(15_000);
        continue;
      }
      try {
        const controller = new AbortController();
        inFlight = controller;
        let result: unknown;
        try {
          if (offset === null) {
            result = await callApi(
              keys,
              "getUpdates",
              { timeout: "0", allowed_updates: JSON.stringify(["message"]) },
              { timeoutMs: CALL_TIMEOUT_MS, signal: controller.signal },
            );
            if (!Array.isArray(result)) {
              throw new TelegramFailed("telegram: getUpdates answered with a bad body");
            }
            if (stopped) break;
            let max = -1;
            for (const raw of result) {
              const update = asRecord(raw);
              const seen = update === null ? null : messageOf(update);
              if (seen !== null) rememberUser(seen.chatId, seen.username);
              const id = update === null ? NaN : Number(strOf(update.update_id));
              if (Number.isFinite(id) && id > max) max = id;
            }
            offset = max + 1;
            saveCursor(offset);
            tgLog(`telegram: bootstrap discarded ${result.length} pending update(s); offset=${offset}`);
            noteSuccess();
            continue;
          }
          result = await callApi(
            keys,
            "getUpdates",
            {
              timeout: "25",
              offset: String(offset),
              allowed_updates: JSON.stringify(["message"]),
            },
            { timeoutMs: 35_000, signal: controller.signal },
          );
        } finally {
          if (inFlight === controller) inFlight = null;
        }
        if (!Array.isArray(result)) {
          throw new TelegramFailed("telegram: getUpdates answered with a bad body");
        }
        noteSuccess();
        const allowed = new Set(keys.allowedChats);
        for (const raw of result) {
          if (stopped) break;
          const update = asRecord(raw);
          if (update === null) continue;
          const updateId = Number(strOf(update.update_id));
          if (!Number.isFinite(updateId)) continue;
          const message = messageOf(update);
          if (message === null) {
            offset = updateId + 1;
            saveCursor(offset);
            continue;
          }
          rememberUser(message.chatId, message.username);
          const who = `@${message.username || message.name || message.fromId}`;
          if (!allowed.has(message.chatId)) {
            try {
              await mirrorToDiscord(
                keys.mirrorChannel,
                `telegram: refused chat_id=${message.chatId} username=${who} (not in TELEGRAM_ALLOWED_CHAT_IDS)`,
              );
            } catch {
              tgLog(`telegram: refused mirror failed for update ${updateId}`);
            }
            offset = updateId + 1;
            saveCursor(offset);
            continue;
          }
          // message.date is the stamp; a message without one falls back to receive now.
          const when = message.date ? new Date(message.date * 1000) : new Date();
          const replySegment = message.replyExcerpt ? ` (reply to "${message.replyExcerpt}")` : "";
          const line = `<from:telegram> ${who} at ${stampAt(when)}${replySegment}: ${message.text}`;
          let delivered = false;
          while (!delivered && !stopped) {
            try {
              await sendToBotThread("prahlad", line);
              delivered = true;
            } catch (error) {
              tgLog(
                `telegram: delivery failed for update ${updateId}: ${oneLine(error instanceof Error ? error.message : String(error ?? "")).slice(0, 200)}; retrying in 5s`,
              );
              await sleep(5_000);
            }
          }
          if (!delivered) break;
          try {
            await mirrorToDiscord(
              keys.mirrorChannel,
              `telegram: ${message.username ? `@${message.username}` : message.name || message.fromId}: ${message.text}`,
            );
          } catch {
            tgLog(`telegram: mirror failed for update ${updateId}`);
          }
          offset = updateId + 1;
          saveCursor(offset);
        }
      } catch (error) {
        if (stopped) break;
        const status = error instanceof TelegramFailed ? error.status : undefined;
        const retryAfterMs = error instanceof TelegramFailed ? error.retryAfterMs : undefined;
        let category = "transient";
        let waitMs = 5_000;
        let message: string;
        if (status === 429) {
          category = "429";
          waitMs = retryAfterMs ?? 5_000;
          message = `telegram: rate limited (429), waiting ${waitMs}ms`;
        } else if (status === 401) {
          category = "401";
          waitMs = 60_000;
          message = "telegram: unauthorized (401), waiting 60s";
        } else if (status !== undefined && status >= 400 && status < 500 && status !== 409) {
          category = "4xx";
          waitMs = 60_000;
          message = `telegram: refused (HTTP ${status}), waiting 60s`;
        } else if (status === 409) {
          message = `telegram: poll failed (HTTP 409), waiting 5s`;
        } else if (status !== undefined && status >= 500) {
          message = `telegram: poll failed (HTTP ${status}), waiting 5s`;
        } else {
          message = `telegram: poll failed: ${oneLine(error instanceof Error ? error.message : String(error ?? "")).slice(0, 200)}, waiting 5s`;
        }
        if (streak !== category) {
          tgLog(message);
          streak = category;
        }
        await sleep(waitMs);
      }
    }
  };
  void loop().catch((error: unknown) => {
    if (!stopped) {
      tgLog(`telegram: listener stopped: ${oneLine(error instanceof Error ? error.message : String(error ?? "")).slice(0, 200)}`);
    }
  });
  return {
    close: async () => {
      stopped = true;
      try {
        inFlight?.abort();
      } catch {
        // Already gone.
      }
      lock.release();
    },
  };
}

function refusal(line: string, exitCode = 1): ToolReply {
  return { ok: false, error: line, exitCode };
}

const HELP_BY_VERB: Record<string, string> = {
  validate: VALIDATE_HELP,
  updates: UPDATES_HELP,
  send: SEND_HELP,
};

export const telegramTool: ToolDef = {
  name: PROG,
  description: "Text DMs with one Telegram bot, mirrored to Discord.",
  usage: "telegram {validate,updates,send} ...",
  help: () => HELP,
  run: async (args: string[]) => {
    if (args.includes("-h") || args.includes("--help")) {
      const verb = args.find((arg) => arg in HELP_BY_VERB);
      return { ok: true, text: verb === undefined ? HELP : HELP_BY_VERB[verb]! };
    }
    const verb = args[0];
    if (verb === undefined) {
      return refusal(
        "usage: telegram {validate,updates,send} ...\ntelegram: error: the following arguments are required: command",
        2,
      );
    }
    if (verb !== "validate" && verb !== "updates" && verb !== "send") {
      return refusal(
        `usage: telegram {validate,updates,send} ...\ntelegram: error: argument command: invalid choice: '${verb}' (choose from 'validate', 'updates', 'send')`,
        2,
      );
    }
    try {
      if (verb === "validate") {
        if (args.length > 1) {
          return refusal(
            `usage: telegram validate\ntelegram validate: error: unrecognized arguments: ${args.slice(1).join(" ")}`,
            2,
          );
        }
        return await commandValidate();
      }
      if (verb === "updates") return await commandUpdates(args.slice(1));
      return await commandSend(args.slice(1));
    } catch (error) {
      if (error instanceof TelegramFailed) return refusal(error.message);
      return refusal(
        oneLine(error instanceof Error ? error.message : String(error ?? "")).slice(0, 300),
      );
    }
  },
};
