/**
 * telegram - text, photo and document DMs with one bot, through the
 * Telegram Bot API.
 *
 * Reached as `custom-tooling telegram validate`,
 * `custom-tooling telegram updates [--limit N] [--offset N]`,
 * `custom-tooling telegram send <chat_id|@username> <text>`,
 * `custom-tooling telegram send-photo <chat_id|@username> <file>
 * [--caption TEXT]`, and `custom-tooling telegram send-document
 * <chat_id|@username> <file> [--caption TEXT]`. The optional
 * listener, started by the service when CUSTOM_TOOLING_TELEGRAM=1, long
 * polls getUpdates, delivers allowed messages to bot prahlad's thread,
 * mirrors them to Discord, and persists its offset in telegram-offset.json
 * beside routes.json. `updates` peeks at pending messages, and
 * mirrors them to Discord only when the caller passes --offset and so
 * owns the advance. Chats outside TELEGRAM_ALLOWED_CHAT_IDS are refused
 * before their text is printed or mirrored, and `send`, `send-photo` and
 * `send-document` refuse them before any network call.
 *
 * An incoming photo from an allowed chat is downloaded through getFile
 * and saved under telegram-media in the state dir, beside the cursor.
 * The delivery line names that saved path, so the bot can read the image.
 * A photo from a refused chat is never downloaded and its caption is
 * never printed, delivered or mirrored.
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
const MAX_CAPTION_CHARS = 1024;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const MIRROR_BOT = "prahlad";
const DEFAULT_MIRROR_CHANNEL = "prahlad";
const CALL_TIMEOUT_MS = 30_000;
// Matches EXCERPT_CHARS in tools-bots.ts, which shapes the Discord reply excerpt.
const REPLY_EXCERPT_CHARS = 60;

const HELP = [
  "usage: telegram [-h] {validate,updates,send,send-photo,send-document} ...",
  "",
  "Text, photo and document DMs with one Telegram bot. Optional listener gated by CUSTOM_TOOLING_TELEGRAM=1.",
  "",
  "positional arguments:",
  "  {validate,updates,send,send-photo,send-document}",
  "    validate      call getMe and print the bot, allowlist count and mirror channel",
  "    updates       print pending messages; with --offset, mirror allowed ones to Discord",
  "    send          send a text message to an allowlisted chat and mirror it to Discord",
  "    send-photo    send a photo file to an allowlisted chat, caption optional, and mirror it to Discord",
  "    send-document send a file to an allowlisted chat, caption optional, and mirror it to Discord",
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
  "before returning, and print next_offset for the caller to keep. An",
  "allowed photo is downloaded into telegram-media in the state dir and",
  "its line names the saved path and caption. A refused photo is not",
  "downloaded.",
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

const SEND_PHOTO_HELP = [
  "usage: telegram send-photo [-h] TARGET FILE [--caption TEXT]",
  "",
  "Send a photo file to an allowlisted chat, then mirror it to Discord",
  "with the file attached. TARGET is a numeric chat id or a known",
  "@username learned from an incoming message, resolved here to its",
  "numeric chat id. The caption is optional and takes at most 1024",
  "characters. The file takes at most 10 MB and must be a jpeg, png,",
  "gif or webp photo, judged by its bytes.",
  "Refuses a chat outside the allowlist before any network call.",
  "",
  "positional arguments:",
  "  TARGET  a numeric chat id in TELEGRAM_ALLOWED_CHAT_IDS, or a known @username from an incoming message",
  "  FILE    the photo file to send",
  "",
  "options:",
  "  --caption TEXT  a caption for the photo",
  "  -h, --help      show this help message and exit",
].join("\n");

const SEND_DOCUMENT_HELP = [
  "usage: telegram send-document [-h] TARGET FILE [--caption TEXT]",
  "",
  "Send a file to an allowlisted chat, then mirror it to Discord",
  "with the file attached. TARGET is a numeric chat id or a known",
  "@username or bare username learned from an incoming message,",
  "resolved here to its numeric chat id. The caption is optional",
  "and takes at most 1024 characters. The file takes at most",
  "50 MB (52,428,800 bytes).",
  "Refuses a chat outside the allowlist before any network call.",
  "",
  "positional arguments:",
  "  TARGET  a numeric chat id in TELEGRAM_ALLOWED_CHAT_IDS, or a known @username or bare username from an incoming message",
  "  FILE    the file to send",
  "",
  "options:",
  "  --caption TEXT  a caption for the document",
  "  -h, --help      show this help message and exit",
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

/** One Bot API request, answered as the parsed result. The token travels in
 * the path on the wire and never into a refusal, a log or the output. */
async function fetchApi(
  url: string,
  init: RequestInit,
  token: string,
  options?: CallOptions,
): Promise<unknown> {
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
    response = await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      throw new TelegramFailed("telegram: Telegram timed out");
    }
    const detail = error instanceof Error ? error.message : String(error ?? "");
    throw new TelegramFailed(
      oneLine(scrub(`telegram: the request failed: ${detail}`, token)).slice(0, 300),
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
      oneLine(scrub(`telegram: HTTP ${status} ${detail}`.trim(), token)).slice(0, 300),
      { status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) },
    );
  }
  return parsed.result;
}

async function callApi(
  keys: Keys,
  method: string,
  params: Record<string, string>,
  options?: CallOptions,
): Promise<unknown> {
  const query = new URLSearchParams(params);
  const url = `${apiBase()}/bot${keys.token}/${method}?${query.toString()}`;
  return fetchApi(url, { method: "GET" }, keys.token, options);
}

/** One multipart Bot API call, for sendPhoto and sendDocument. */
async function callApiMultipart(
  keys: Keys,
  method: string,
  form: FormData,
  options?: CallOptions,
): Promise<unknown> {
  const url = `${apiBase()}/bot${keys.token}/${method}`;
  return fetchApi(url, { method: "POST", body: form }, keys.token, options);
}

/** Post one mirror text through bot-cli, with a file attached when given.
 * Returns the Discord message id. */
async function mirrorToDiscord(channel: string, text: string, file?: string): Promise<string> {
  const reply = await botCliTool.run(
    file === undefined
      ? [MIRROR_BOT, channel, "send", text]
      : [MIRROR_BOT, channel, "send", "--file", file, text],
  );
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
  messageId: string;
  chatId: string;
  fromId: string;
  username: string;
  name: string;
  text: string;
  caption: string;
  photoFileId: string;
  replyExcerpt: string | null;
  date: number;
}

/** The file_id of the largest photo in a message, or "" when it has none.
 * Telegram sends several sizes. Area decides, then file size, then the
 * later entry, which is the last size Telegram lists. */
function largestPhotoFileId(message: Record<string, unknown>): string {
  const raw = message.photo;
  if (!Array.isArray(raw)) return "";
  let bestId = "";
  let bestArea = -1;
  let bestSize = -1;
  for (const entry of raw) {
    const photo = asRecord(entry);
    if (photo === null) continue;
    const fileId = strOf(photo.file_id);
    if (!fileId) continue;
    const width = typeof photo.width === "number" && Number.isFinite(photo.width) ? photo.width : 0;
    const height =
      typeof photo.height === "number" && Number.isFinite(photo.height) ? photo.height : 0;
    const size =
      typeof photo.file_size === "number" && Number.isFinite(photo.file_size) ? photo.file_size : 0;
    const area = width * height;
    if (area > bestArea || (area === bestArea && size >= bestSize)) {
      bestId = fileId;
      bestArea = area;
      bestSize = size;
    }
  }
  return bestId;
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
  const caption = typeof message.caption === "string" ? message.caption : "";
  const photoFileId = largestPhotoFileId(message);
  if (!text && !photoFileId) return null;
  const chat = asRecord(message.chat);
  const from = asRecord(message.from);
  const repliedTo = asRecord(message.reply_to_message);
  return {
    updateId: strOf(update.update_id),
    messageId: strOf(message.message_id),
    chatId: chat === null ? "" : strOf(chat.id),
    fromId: from === null ? "" : strOf(from.id),
    username: from === null ? "" : strOf(from.username),
    name: nameOf(from),
    text,
    caption,
    photoFileId,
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
  writeBytesAtomic(target, Buffer.from(JSON.stringify(value) + "\n", "utf-8"));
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

/** The photo type from magic bytes, or null when the bytes are not a
 * jpeg, png, gif or webp. A renamed text file does not pass on its name. */
function photoType(bytes: Buffer): { mime: string; ext: string } | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", ext: ".jpg" };
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return { mime: "image/png", ext: ".png" };
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return { mime: "image/gif", ext: ".gif" };
  }
  if (
    bytes.length >= 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  ) {
    return { mime: "image/webp", ext: ".webp" };
  }
  return null;
}

function mediaDir(): string {
  return path.join(stateDir(), "telegram-media");
}

function safeNamePart(value: string, fallback: string): string {
  const clean = value.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  return clean && clean !== "." && clean !== ".." ? clean : fallback;
}

/** A deterministic saved name for one incoming photo. The same update
 * saved twice lands on the same file, so a retry overwrites, not copies. */
function savedPhotoName(updateId: string, messageId: string, filePath: string, bytes: Buffer): string {
  let base = safeNamePart(path.basename(filePath), "photo.jpg");
  if (!path.extname(base)) {
    const type = photoType(bytes);
    base += type === null ? ".jpg" : type.ext;
  }
  if (base === "." || base === "..") base = "photo.jpg";
  return `${safeNamePart(updateId, "update")}-${safeNamePart(messageId, "message")}-${base}`;
}

function writeBytesAtomic(target: string, bytes: Buffer): void {
  fs.mkdirSync(path.dirname(target) || ".", { recursive: true, mode: 0o700 });
  const tmp = `${target}.tmp`;
  try {
    fs.writeFileSync(tmp, bytes);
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

/** The Discord mirror text for one incoming message, with its saved photo
 * named when it has one. Text mirrors keep their existing format. */
function incomingMirrorText(message: TelegramMessage, saved: SavedPhoto | null): string {
  const sender = message.username ? `@${message.username}` : message.name || message.fromId;
  if (saved === null) return `telegram: ${sender}: ${message.text}`;
  return `telegram: ${sender}: [photo: ${saved.filename}]${message.caption ? ` ${message.caption}` : ""}`;
}

interface SavedPhoto {
  filePath: string;
  filename: string;
}

/** Download one incoming photo through getFile and save it under the
 * telegram-media dir in the state dir. Returns the saved path and name.
 * The token stays in the download url only, and errors are scrubbed. */
async function downloadPhoto(keys: Keys, message: TelegramMessage): Promise<SavedPhoto> {
  const result = asRecord(await callApi(keys, "getFile", { file_id: message.photoFileId }));
  const remote = result === null ? "" : strOf(result.file_path);
  if (!remote) throw new TelegramFailed("telegram: getFile answered with a bad body");
  const encoded = remote.split("/").map((part) => encodeURIComponent(part)).join("/");
  const url = `${apiBase()}/file/bot${keys.token}/${encoded}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, { signal: controller.signal });
  } catch (error) {
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      throw new TelegramFailed("telegram: photo download timed out");
    }
    const detail = error instanceof Error ? error.message : String(error ?? "");
    throw new TelegramFailed(
      oneLine(scrub(`telegram: photo download failed: ${detail}`, keys.token)).slice(0, 300),
    );
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new TelegramFailed(`telegram: photo download failed: HTTP ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0) throw new TelegramFailed("telegram: photo download was empty");
  if (bytes.length > MAX_DOWNLOAD_BYTES) {
    throw new TelegramFailed(
      `telegram: photo download is ${bytes.length} bytes, this tool takes ${MAX_DOWNLOAD_BYTES} here`,
    );
  }
  const filename = savedPhotoName(message.updateId, message.messageId, remote, bytes);
  const dir = path.resolve(mediaDir());
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.resolve(dir, filename);
  if (path.dirname(target) !== dir) {
    throw new TelegramFailed("telegram: photo download had an unsafe file name");
  }
  writeBytesAtomic(target, bytes);
  return { filePath: target, filename };
}

/** Resolve a send target to its numeric chat id, or throw the refusal the
 * text verb has always given for an unknown username. */
function resolveChatTarget(target: string): { chatId: string; displayUsername: string } {
  if (/^-?[0-9]+$/.test(target)) {
    return { chatId: target, displayUsername: usernameForChat(target) };
  }
  const username = target.startsWith("@") ? target.slice(1) : target;
  const resolved = chatIdForUsername(username);
  if (resolved === null) {
    throw new TelegramFailed(
      `telegram: username @${username} is not known yet; use the numeric chat id, or have that user message the bot first`,
    );
  }
  return { chatId: resolved, displayUsername: username.trim().toLowerCase() };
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
    let savedPhoto: SavedPhoto | null = null;
    if (message.photoFileId) {
      try {
        savedPhoto = await downloadPhoto(keys, message);
      } catch (error) {
        warnings.push(
          `telegram: photo download failed for update ${message.updateId}: ${
            error instanceof Error ? error.message : String(error ?? "")
          }`,
        );
        if (offset !== undefined && mirrorStoppedAt === null) {
          mirrorStoppedAt = message.updateId;
          nextOffset = updateId;
        }
        lines.push(
          `update_id=${message.updateId} chat_id=${message.chatId} from_id=${message.fromId} ${who} photo_download=failed caption=${message.caption}`,
        );
        continue;
      }
    }
    const parts = [
      `update_id=${message.updateId} chat_id=${message.chatId} from_id=${message.fromId} ${who}`,
    ];
    if (message.text) parts.push(`text=${message.text}`);
    if (savedPhoto !== null) {
      parts.push(
        `photo_file=${savedPhoto.filename} photo_path=${savedPhoto.filePath} caption=${message.caption}`,
      );
    }
    lines.push(parts.join(" "));
    if (offset === undefined || mirrorStoppedAt !== null) continue;
    try {
      await mirrorToDiscord(
        keys.mirrorChannel,
        incomingMirrorText(message, savedPhoto),
        savedPhoto === null ? undefined : savedPhoto.filePath,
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
  const { chatId, displayUsername } = resolveChatTarget(target);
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

/** The content type for a document, by its filename extension. Telegram
 * hands the file to the client under its real name, so an unknown
 * extension is the generic binary type. */
function documentMime(filename: string): string {
  switch (path.extname(filename).toLowerCase()) {
    case ".pdf":
      return "application/pdf";
    case ".txt":
      return "text/plain";
    case ".md":
      return "text/markdown";
    case ".zip":
      return "application/zip";
    default:
      return "application/octet-stream";
  }
}

interface FileSendSpec {
  verb: string;
  noun: string;
  field: string;
  method: string;
  maxBytes: number;
  mimeType: (bytes: Buffer, filename: string) => string | null;
  badType: (fileArg: string) => string;
}

/** Send one file, photo or document, to an allowlisted chat and mirror it
 * to Discord with the file attached. Every refusal, unknown username,
 * non-allowlisted chat, caption over 1024 characters, missing file and
 * oversize file, lands before any network call. */
async function commandSendFile(rest: string[], spec: FileSendSpec): Promise<ToolReply> {
  const positionals: string[] = [];
  let captionText = "";
  for (let at = 0; at < rest.length; at += 1) {
    const token = rest[at]!;
    if (token === "--caption") {
      const value = rest[at + 1];
      if (value === undefined) {
        return refusal(
          `usage: telegram ${spec.verb} TARGET FILE [--caption TEXT]\ntelegram ${spec.verb}: error: argument --caption: expected one argument`,
          2,
        );
      }
      captionText = value;
      at += 1;
    } else if (token.startsWith("--caption=")) {
      captionText = token.slice("--caption=".length);
    } else if (token.startsWith("--")) {
      return refusal(
        `usage: telegram ${spec.verb} TARGET FILE [--caption TEXT]\ntelegram ${spec.verb}: error: unrecognized arguments: ${token}`,
        2,
      );
    } else {
      positionals.push(token);
    }
  }
  if (positionals.length < 2) {
    return refusal(
      `usage: telegram ${spec.verb} TARGET FILE [--caption TEXT]\ntelegram ${spec.verb}: error: the following arguments are required: TARGET, FILE`,
      2,
    );
  }
  if (positionals.length > 2) {
    return refusal(
      `usage: telegram ${spec.verb} TARGET FILE [--caption TEXT]\ntelegram ${spec.verb}: error: unrecognized arguments: ${positionals.slice(2).join(" ")}`,
      2,
    );
  }
  const target = positionals[0]!;
  const fileArg = positionals[1]!;
  const { chatId, displayUsername } = resolveChatTarget(target);
  const keys = readKeys();
  if (!keys.allowedChats.includes(chatId)) {
    return refusal(
      `telegram: chat ${chatId} is not in TELEGRAM_ALLOWED_CHAT_IDS in ${keys.file}`,
    );
  }
  const captionChars = [...captionText].length;
  if (captionChars > MAX_CAPTION_CHARS) {
    return refusal(
      `telegram: caption is ${captionChars} characters, Telegram takes ${MAX_CAPTION_CHARS} here`,
    );
  }
  const filePath = path.resolve(expandHome(fileArg));
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error ?? "");
    return refusal(
      oneLine(`telegram: cannot read ${spec.noun} ${fileArg}: ${detail}`).slice(0, 300),
    );
  }
  if (!stat.isFile()) {
    return refusal(`telegram: cannot read ${spec.noun} ${fileArg}: not a file`);
  }
  if (stat.size > spec.maxBytes) {
    return refusal(
      `telegram: ${spec.noun} ${fileArg} is ${stat.size} bytes, Telegram takes ${spec.maxBytes} here`,
    );
  }
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error ?? "");
    return refusal(
      oneLine(`telegram: cannot read ${spec.noun} ${fileArg}: ${detail}`).slice(0, 300),
    );
  }
  if (bytes.length === 0) return refusal(`telegram: ${spec.noun} ${fileArg} is empty`);
  if (bytes.length > spec.maxBytes) {
    return refusal(
      `telegram: ${spec.noun} ${fileArg} is ${bytes.length} bytes, Telegram takes ${spec.maxBytes} here`,
    );
  }
  const filename = path.basename(filePath);
  const mime = spec.mimeType(bytes, filename);
  if (mime === null) return refusal(spec.badType(fileArg));
  if (!keys.token) {
    throw new TelegramFailed(`telegram: TELEGRAM_BOT_TOKEN missing in ${keys.file}`);
  }
  const form = new FormData();
  form.append("chat_id", chatId);
  if (captionText) form.append("caption", captionText);
  form.append(spec.field, new Blob([bytes], { type: mime }), filename);
  const result = asRecord(await callApiMultipart(keys, spec.method, form));
  const messageId = result === null ? "" : strOf(result.message_id);
  if (!messageId) throw new TelegramFailed(`telegram: ${spec.method} answered with a bad body`);
  const lines = [`telegram_message_id=${messageId}`];
  let warning: string | undefined;
  try {
    const label = displayUsername ? `@${displayUsername}` : chatId;
    const mirrorText =
      `Telegram to chat ${label}: [${spec.noun}: ${filename}]` +
      (captionText ? ` ${captionText}` : "");
    const discordId = await mirrorToDiscord(keys.mirrorChannel, mirrorText, filePath);
    if (discordId) lines.push(`discord_message_id=${discordId}`);
  } catch (error) {
    warning =
      `telegram: sent ${spec.noun} to chat ${chatId} as message ${messageId}, but the discord ` +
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

async function commandSendPhoto(rest: string[]): Promise<ToolReply> {
  return commandSendFile(rest, {
    verb: "send-photo",
    noun: "photo",
    field: "photo",
    method: "sendPhoto",
    maxBytes: MAX_PHOTO_BYTES,
    mimeType: (bytes) => photoType(bytes)?.mime ?? null,
    badType: (fileArg) =>
      `telegram: photo ${fileArg} is not a recognised photo (jpeg, png, gif or webp)`,
  });
}

async function commandSendDocument(rest: string[]): Promise<ToolReply> {
  return commandSendFile(rest, {
    verb: "send-document",
    noun: "document",
    field: "document",
    method: "sendDocument",
    maxBytes: MAX_DOCUMENT_BYTES,
    mimeType: (_bytes, filename) => documentMime(filename),
    badType: (fileArg) => `telegram: document ${fileArg} cannot be sent`,
  });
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
          let savedPhoto: SavedPhoto | null = null;
          let delivered = false;
          while (!delivered && !stopped) {
            if (message.photoFileId && savedPhoto === null) {
              try {
                savedPhoto = await downloadPhoto(keys, message);
              } catch (error) {
                tgLog(
                  `telegram: photo download failed for update ${updateId}: ${oneLine(error instanceof Error ? error.message : String(error ?? "")).slice(0, 200)}; retrying in 5s`,
                );
                await sleep(5_000);
                continue;
              }
            }
            const body =
              savedPhoto === null
                ? message.text
                : `[photo file=${savedPhoto.filePath}]${message.caption ? ` ${message.caption}` : ""}`;
            const line = `<from:telegram> ${who} at ${stampAt(when)}${replySegment}: ${body}`;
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
              incomingMirrorText(message, savedPhoto),
              savedPhoto === null ? undefined : savedPhoto.filePath,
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
  "send-photo": SEND_PHOTO_HELP,
  "send-document": SEND_DOCUMENT_HELP,
};

export const telegramTool: ToolDef = {
  name: PROG,
  description: "Telegram DMs with one bot, text, photos and documents, mirrored to Discord.",
  usage: "telegram {validate,updates,send,send-photo,send-document} ...",
  help: () => HELP,
  run: async (args: string[]) => {
    if (args.includes("-h") || args.includes("--help")) {
      const verb = args.find((arg) => arg in HELP_BY_VERB);
      return { ok: true, text: verb === undefined ? HELP : HELP_BY_VERB[verb]! };
    }
    const verb = args[0];
    if (verb === undefined) {
      return refusal(
        "usage: telegram {validate,updates,send,send-photo,send-document} ...\ntelegram: error: the following arguments are required: command",
        2,
      );
    }
    if (
      verb !== "validate" &&
      verb !== "updates" &&
      verb !== "send" &&
      verb !== "send-photo" &&
      verb !== "send-document"
    ) {
      return refusal(
        `usage: telegram {validate,updates,send,send-photo,send-document} ...\ntelegram: error: argument command: invalid choice: '${verb}' (choose from 'validate', 'updates', 'send', 'send-photo', 'send-document')`,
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
      if (verb === "send") return await commandSend(args.slice(1));
      if (verb === "send-photo") return await commandSendPhoto(args.slice(1));
      return await commandSendDocument(args.slice(1));
    } catch (error) {
      if (error instanceof TelegramFailed) return refusal(error.message);
      return refusal(
        oneLine(error instanceof Error ? error.message : String(error ?? "")).slice(0, 300),
      );
    }
  },
};
