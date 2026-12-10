import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

/**
 * The Discord transport: the bot token and user id, the REST endpoint, and one
 * gateway connection.
 *
 * Everything above this file (the service's ipc ops and the fan-out) talks in
 * channel ids, webhook names and messages; only this module knows headers,
 * URLs, close codes and the heartbeat. Ported from tooling/discord-bot-service.py,
 * which borrowed the same ground from the discord.py library: the refusals here
 * are the ones that file printed, `discord: HTTP 403 Missing Permissions` and
 * `discord: Discord timed out` included.
 *
 * The token is read from DISCORD_KEYS on every request and never cached, never
 * printed, never logged. CUSTOM_TOOLING_DISCORD_API points the endpoint at a
 * stub for the self-test; DISCORD_GUILD_ID names the guild, as the unit's
 * drop-in does.
 */

export class DiscordFailed extends Error {}

/** A rejected token: the service retries this on a slower clock. */
export class LoginFailure extends Error {}

const CALL_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;
const DEFAULT_API = "https://discord.com/api/v10";
/** Webhook URLs are what Discord hands out, never the stub's base. */
const WEBHOOK_BASE = "https://discord.com/api/webhooks";

/** Discord snowflakes outrun a double, so ids compare as decimal strings. */
export function compareIds(left: string, right: string): number {
  const a = left.replace(/^0+(?=[0-9])/, "");
  const b = right.replace(/^0+(?=[0-9])/, "");
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** One past a decimal id, without a double in the middle. */
export function nextId(id: string): string {
  const digits = id.replace(/^0+(?=[0-9])/, "").split("");
  let at = digits.length - 1;
  while (at >= 0) {
    if (digits[at] !== "9") {
      digits[at] = String(Number(digits[at]) + 1);
      return digits.join("");
    }
    digits[at] = "0";
    at -= 1;
  }
  return "1" + digits.join("");
}

export function oneLine(text: unknown): string {
  return String(text ?? "")
    .split(/\s+/)
    .filter((part) => part.length > 0)
    .join(" ");
}

export function clip(text: string, limit = 300): string {
  return text.slice(0, limit);
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

export function stateDir(): string {
  return expandHome(process.env.DISCORD_STATE || "~/.pi/agent/.tmp/discord");
}

export function ipcPath(): string {
  return path.join(stateDir(), "ipc.sock");
}

export function keysFile(): string {
  return expandHome(process.env.DISCORD_KEYS || "~/.pi/user/discord/keys.env");
}

export interface Keys {
  token: string;
  userId: string;
}

/** (token, user id) or raise with one line naming the file. Never logs a value. */
export function readKeys(): Keys {
  const keys = keysFile();
  let text: string;
  try {
    text = fs.readFileSync(keys, "utf-8");
  } catch {
    throw new DiscordFailed(`discord: no secrets at ${keys}`);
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
  const token = values.DISCORD_BOT_TOKEN || "";
  const userId = values.DISCORD_USER_ID || "";
  if (!token || !userId) {
    throw new DiscordFailed(`discord: DISCORD_BOT_TOKEN or DISCORD_USER_ID missing in ${keys}`);
  }
  return { token, userId };
}

export function apiBase(): string {
  return (process.env.CUSTOM_TOOLING_DISCORD_API || DEFAULT_API).replace(/\/+$/, "");
}

/** Python's OSError line for a failed file call: `[Errno 2] ...: '/path'`.
 * Node says ENOENT in one breath; the refusals bots quote are the python ones. */
const OS_ERRORS: Record<string, [number, string]> = {
  EPERM: [1, "Operation not permitted"],
  ENOENT: [2, "No such file or directory"],
  EIO: [5, "Input/output error"],
  EACCES: [13, "Permission denied"],
  EBUSY: [16, "Device or resource busy"],
  EEXIST: [17, "File exists"],
  ENOTDIR: [20, "Not a directory"],
  EISDIR: [21, "Is a directory"],
  EINVAL: [22, "Invalid argument"],
  EMFILE: [24, "Too many open files"],
  ENOSPC: [28, "No space left on device"],
  EROFS: [30, "Read-only file system"],
  ENAMETOOLONG: [36, "File name too long"],
  ELOOP: [40, "Too many levels of symbolic links"],
};

export function osErrorText(error: unknown): string {
  const cause = error as NodeJS.ErrnoException;
  const mapped = cause && cause.code ? OS_ERRORS[cause.code] : undefined;
  if (mapped && cause.path) return `[Errno ${mapped[0]}] ${mapped[1]}: '${cause.path}'`;
  return oneLine(error instanceof Error ? error.message : String(error ?? ""));
}

/** Avatars live beside the API on the real CDN, and beside a stub's base. */
function cdnBase(): string {
  const base = apiBase();
  const url = new URL(base);
  if (url.hostname === "discord.com" || url.hostname.endsWith(".discord.com")) {
    return "https://cdn.discordapp.com";
  }
  return url.origin;
}

/* Refusals, in the words the python service printed. */

function nestedDetail(node: unknown): string {
  if (Array.isArray(node)) {
    for (const value of node) {
      const found = nestedDetail(value);
      if (found) return found;
    }
    return "";
  }
  if (node !== null && typeof node === "object") {
    const record = node as Record<string, unknown>;
    if (typeof record.message === "string") return oneLine(record.message);
    for (const value of Object.values(record)) {
      const found = nestedDetail(value);
      if (found) return found;
    }
  }
  return "";
}

/** The one-line refusal for an HTTP failure: status, first line, first detail. */
function httpRefusal(status: number, body: string): DiscordFailed {
  const lines = body.split("\n");
  const base = lines.length > 0 ? oneLine(lines[0]) : "";
  let detail = "";
  try {
    const parsed = JSON.parse(body);
    if (parsed !== null && typeof parsed === "object") {
      const errors = (parsed as Record<string, unknown>).errors;
      if (errors) detail = nestedDetail(errors);
    }
  } catch {
    detail = "";
  }
  if (!detail && lines.length > 1) detail = oneLine(lines.slice(1).join(" "));
  let combined = [base, detail].filter((part) => part.length > 0).join(" ");
  if (!combined) combined = oneLine(body);
  return new DiscordFailed(clip(`discord: HTTP ${status} ${combined}`.trim()));
}

/* REST. */

function isAbort(error: unknown): boolean {
  const name = error instanceof Error ? error.name : "";
  return name === "AbortError" || name === "TimeoutError";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function retryAfterMs(response: Response): Promise<number> {
  try {
    const body = (await response.clone().json()) as Record<string, unknown>;
    const seconds = Number(body.retry_after);
    if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 5000);
  } catch {
    // No usable body; fall through to the default wait.
  }
  return 1000;
}

async function fetchDiscord(url: string, init: RequestInit): Promise<Response> {
  let attempt = 0;
  for (;;) {
    attempt += 1;
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    } catch (error) {
      if (isAbort(error)) throw new DiscordFailed("discord: Discord timed out");
      const detail = error instanceof Error ? error.message : String(error ?? "");
      throw new DiscordFailed(clip(`discord: ${oneLine(detail)}`) || "discord: the request failed");
    }
    // The library retried a 429 on its own clock and a 5xx a few times; so
    // does this, and then it refuses in one line.
    if (response.status === 429 && attempt < MAX_ATTEMPTS) {
      await sleep(await retryAfterMs(response));
      continue;
    }
    if (response.status >= 500 && attempt < MAX_ATTEMPTS) {
      await sleep(250 * attempt);
      continue;
    }
    return response;
  }
}

export interface RestFile {
  name: string;
  data: Buffer;
}

export interface RestOptions {
  body?: unknown;
  files?: RestFile[];
  /** A full URL to fetch instead of an API path, with no bot authorization. */
  absolute?: string;
  /** Webhook execution carries its token in the path, never the bot header. */
  unauthenticated?: boolean;
}

/** One API call, answered as parsed JSON (or null for 204). */
export async function rest(method: string, endpoint: string, options: RestOptions = {}): Promise<unknown> {
  const url = options.absolute ?? `${apiBase()}${endpoint}`;
  const headers: Record<string, string> = {
    "User-Agent": "DiscordBot (https://github.com/duskyelf/agent, 1.0)",
  };
  let payload: string | FormData | undefined;
  if (options.files && options.files.length > 0) {
    const form = new FormData();
    form.append("payload_json", JSON.stringify(options.body ?? {}));
    options.files.forEach((file, index) => {
      form.append(`files[${index}]`, new Blob([file.data]), file.name);
    });
    payload = form;
  } else if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(options.body);
  }
  const bot = !options.absolute && !options.unauthenticated;
  if (bot) headers.Authorization = `Bot ${readKeys().token}`;
  const response = await fetchDiscord(url, { method, headers, body: payload });
  const text = await response.text();
  if (!response.ok) throw httpRefusal(response.status, text);
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new DiscordFailed("discord: the answer was not JSON");
  }
}

export interface WebhookPost {
  url: string;
  displayName: string;
  text: string;
  channel?: string;
  uploads?: RestFile[];
}

interface WebhookTarget {
  id: string;
  token: string;
}

function webhookTarget(url: string): WebhookTarget | null {
  const parts = url.split("/");
  const at = parts.lastIndexOf("webhooks");
  if (at < 0 || at + 2 >= parts.length) return null;
  const id = (parts[at + 1] || "").trim();
  const token = (parts[at + 2] || "").trim();
  if (!/^[0-9]+$/.test(id) || !token) return null;
  return { id, token };
}

/**
 * Post one message through a webhook, returning its id. Never logs the URL.
 *
 * A channel that can take a typing indicator gets one while the post runs; a
 * channel that cannot still gets the post, exactly like the python version.
 */
export async function postWebhook(post: WebhookPost): Promise<string> {
  const target = webhookTarget(post.url);
  if (target === null) throw new DiscordFailed("discord: bad webhook url");
  if (post.channel !== undefined) {
    try {
      await rest("POST", `/channels/${encodeURIComponent(post.channel)}/typing`);
    } catch {
      // A typing indicator is a courtesy, never a prerequisite.
    }
  }
  const body: Record<string, unknown> = { content: post.text };
  if (post.displayName) body.username = post.displayName;
  const answer = (await rest("POST", `/webhooks/${target.id}/${target.token}?wait=true`, {
    body,
    ...(post.uploads && post.uploads.length > 0 ? { files: post.uploads } : {}),
    unauthenticated: true,
  })) as Record<string, unknown> | null;
  const id = answer && answer.id;
  return id === undefined || id === null ? "" : String(id);
}

/* Webhook avatars: a PNG, checked before any call and read back as base64. */

const AVATAR_MAX_BYTES = 7 * 1024 * 1024;

function validPng(data: Buffer): boolean {
  if (data.length < 8 || data.subarray(0, 8).toString("latin1") !== "\x89PNG\r\n\x1a\n") return false;
  let offset = 8;
  let foundIhdr = false;
  let foundIend = false;
  const idat: Buffer[] = [];
  try {
    while (offset + 8 <= data.length) {
      const length = data.readUInt32BE(offset);
      const type = data.subarray(offset + 4, offset + 8).toString("latin1");
      offset += 8;
      if (offset + length + 4 > data.length) return false;
      const chunk = data.subarray(offset, offset + length);
      if (type === "IHDR") {
        if (foundIhdr || length !== 13) return false;
        const width = chunk.readUInt32BE(0);
        const height = chunk.readUInt32BE(4);
        const depth = chunk.readUInt8(8);
        const color = chunk.readUInt8(9);
        if (width === 0 || height === 0) return false;
        if (![1, 2, 4, 8, 16].includes(depth) || ![0, 2, 3, 4, 6].includes(color)) return false;
        foundIhdr = true;
      } else if (type === "IDAT") {
        idat.push(chunk);
      } else if (type === "IEND") {
        if (length !== 0) return false;
        foundIend = true;
        offset += length + 4;
        break;
      } else if (!foundIhdr) {
        return false;
      }
      offset += length + 4;
    }
  } catch {
    return false;
  }
  if (!foundIhdr || !foundIend) return false;
  if (idat.length > 0) {
    try {
      zlib.inflateSync(Buffer.concat(idat));
    } catch {
      return false;
    }
  }
  return true;
}

/** Avatar bytes for a base64 webhook avatar, or null when none was given. */
export function decodeAvatar(avatarB64: unknown): Buffer | null {
  if (avatarB64 === null || avatarB64 === undefined) return null;
  if (typeof avatarB64 !== "string" || !avatarB64.trim()) {
    throw new DiscordFailed("discord: avatar is not a decodable PNG");
  }
  const text = avatarB64.trim();
  let data: Buffer;
  try {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) throw new Error("bad base64");
    data = Buffer.from(text, "base64");
    if (data.toString("base64") !== text) throw new Error("bad base64");
  } catch {
    throw new DiscordFailed("discord: avatar is not a decodable PNG");
  }
  if (data.length > AVATAR_MAX_BYTES) throw new DiscordFailed("discord: avatar is larger than 7 MB");
  if (!validPng(data)) throw new DiscordFailed("discord: avatar is not a decodable PNG");
  return data;
}

/** Raw bytes from a full URL: an attachment download. */
export async function fetchBytes(url: string): Promise<Buffer> {
  const answer = await fetchDiscord(url, { method: "GET" });
  if (!answer.ok) throw httpRefusal(answer.status, await answer.text());
  return Buffer.from(await answer.arrayBuffer());
}

/** The bytes a webhook's avatar already has, or null. A failed read is none. */
export async function readWebhookAvatar(hook: Record<string, unknown>): Promise<Buffer | null> {
  const hash = hook.avatar;
  if (typeof hash !== "string" || !hash.trim()) return null;
  try {
    const answer = await fetchDiscord(`${cdnBase()}/avatars/${hook.id}/${hash.trim()}.png?size=1024`, {
      method: "GET",
    });
    if (!answer.ok) return null;
    return Buffer.from(await answer.arrayBuffer());
  } catch {
    return null;
  }
}

/* The gateway. */

const INTENTS = 33281; // guilds | guild_messages | message_content

const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const RESUMABLE = (code: number) => FATAL_CLOSE_CODES.has(code) === false;

export interface DiscordAuthor {
  id: string;
  name: string;
  bot: boolean;
}

export interface DiscordAttachment {
  filename: string;
  contentType: string;
  url: string;
}

export interface DiscordMessage {
  id: string;
  content: string;
  channelId: string;
  author: DiscordAuthor;
  webhookId: string | null;
  referenceId: string | null;
  referencedText: string | null;
  attachments: DiscordAttachment[];
  timestamp: string;
}

export interface GatewayHooks {
  /** READY landed: the connection is identified and listening. */
  onReady: () => void;
  onMessage: (message: DiscordMessage) => void;
  /** One stderr line, already prefixed by the caller. */
  log: (line: string) => void;
}

function messageOf(payload: Record<string, unknown>): DiscordMessage | null {
  const id = payload.id === undefined || payload.id === null ? "" : String(payload.id);
  const channelId =
    payload.channel_id === undefined || payload.channel_id === null ? "" : String(payload.channel_id);
  if (!id || !channelId) return null;
  const author = (payload.author ?? {}) as Record<string, unknown>;
  // The wire name is message_reference. `reference` was the discord.py
  // attribute name the test fixtures borrowed, so it stays as a fallback
  // while they transition. referenced_message.id is the last resort, the
  // same fallback the REST reader applies.
  const reference = (payload.message_reference ?? payload.reference ?? null) as Record<string, unknown> | null;
  const referenced = (payload.referenced_message ?? null) as Record<string, unknown> | null;
  const rawAttachments = Array.isArray(payload.attachments) ? payload.attachments : [];
  const attachments: DiscordAttachment[] = rawAttachments.map((item) => {
    const entry = (item ?? {}) as Record<string, unknown>;
    return {
      filename: typeof entry.filename === "string" ? entry.filename : "",
      contentType: typeof entry.content_type === "string" ? entry.content_type : "",
      url: typeof entry.url === "string" ? entry.url : "",
    };
  });
  return {
    id,
    content: typeof payload.content === "string" ? payload.content : "",
    channelId,
    author: {
      id: author.id === undefined || author.id === null ? "" : String(author.id),
      name: typeof author.username === "string" ? author.username : "",
      bot: author.bot === true,
    },
    webhookId:
      payload.webhook_id === undefined || payload.webhook_id === null ? null : String(payload.webhook_id),
    referenceId:
      reference && reference.message_id !== undefined && reference.message_id !== null
        ? String(reference.message_id)
        : referenced && referenced.id !== undefined && referenced.id !== null
          ? String(referenced.id)
          : null,
    referencedText: referenced && typeof referenced.content === "string" ? referenced.content : null,
    attachments,
    timestamp: typeof payload.timestamp === "string" ? payload.timestamp : "",
  };
}

/**
 * One gateway connection, kept: identify, heartbeat, resume.
 *
 * `run` holds the connection until the token is rejected or a caller closes
 * it. A dropped socket resumes with the session id and the last sequence
 * number, so a message that arrived before the drop is not lost and a dispatch
 * is not replayed twice.
 */
export class Gateway {
  connected = false;
  /** The bot's own user id, from READY: its own posts never fan out. */
  ownUserId = "";
  private socket: WebSocket | null = null;
  private seq: number | null = null;
  private sessionId: string | null = null;
  private resumeUrl: string | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private acked = true;
  private established = false;
  private stopped = false;

  get isEstablished(): boolean {
    return this.established;
  }

  private hooks: GatewayHooks;

  constructor(hooks: GatewayHooks) {
    this.hooks = hooks;
  }

  close(): void {
    this.stopped = true;
    this.stopHeartbeat();
    try {
      this.socket?.close();
    } catch {
      // Already closed.
    }
  }

  /** Run until the token is refused or close() lands. Throws LoginFailure. */
  async run(token: string): Promise<void> {
    while (!this.stopped) {
      const first = !this.established;
      try {
        await this.connection(token);
      } catch (error) {
        if (this.stopped) return;
        if (error instanceof LoginFailure) throw error;
        // A connection that never came up is the caller's to retry on its
        // slow clock; a dropped one is resumed here.
        if (first) throw error;
        this.hooks.log(`discord: service: ${oneLine(detailOf(error))}`.slice(0, 200));
      }
      if (this.stopped) return;
      await sleep(1000);
    }
  }

  private async connection(token: string): Promise<void> {
    if (!this.established) await this.login(token);
    const url = await this.gatewayUrl();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      this.socket = ws;
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        this.stopHeartbeat();
        this.connected = false;
        this.socket = null;
        if (error) reject(error);
        else resolve();
      };
      ws.addEventListener("open", () => {
        this.connected = true;
      });
      ws.addEventListener("message", (event: MessageEvent) => {
        try {
          this.dispatch(token, ws, String((event as MessageEvent).data), (error) => settle(error));
        } catch (error) {
          settle(error instanceof Error ? error : new Error(String(error)));
        }
      });
      ws.addEventListener("error", () => {
        // The close event carries the story; a socket error alone is noise.
      });
      ws.addEventListener("close", (event: CloseEvent) => {
        const code = (event as CloseEvent).code;
        if (FATAL_CLOSE_CODES.has(code)) {
          settle(new LoginFailure(`discord: the gateway closed with ${code}`));
          return;
        }
        if (!this.established && RESUMABLE(code)) {
          settle(new DiscordFailed(`discord: the gateway closed with ${code}`));
          return;
        }
        settle();
      });
    });
  }

  private async login(token: string): Promise<void> {
    // discord.py logs in with the token before it dials the gateway; a 401
    // here is the token being rejected, not a network hiccup.
    const answer = await fetchDiscord(`${apiBase()}/users/@me`, {
      method: "GET",
      headers: { Authorization: `Bot ${token}`, "User-Agent": "DiscordBot (custom-tooling, 1.0)" },
    });
    if (answer.status === 401) {
      throw new LoginFailure("discord: the token was rejected");
    }
    if (!answer.ok) {
      throw httpRefusal(answer.status, await answer.text());
    }
  }

  private async gatewayUrl(): Promise<string> {
    const answer = (await rest("GET", "/gateway/bot")) as Record<string, unknown> | null;
    const base = answer && typeof answer.url === "string" ? answer.url.trim() : "";
    if (!base) throw new DiscordFailed("discord: the gateway url was missing");
    const dial = this.sessionId !== null && this.resumeUrl !== null ? this.resumeUrl : base;
    const sep = dial.includes("?") ? "&" : "?";
    return `${dial}${sep}v=10&encoding=json`;
  }

  private dispatch(
    token: string,
    ws: WebSocket,
    raw: string,
    settle: (error?: Error) => void,
  ): void {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    const op = Number(frame.op);
    const data = (frame.d ?? null) as Record<string, unknown> | null;
    if (typeof frame.s === "number") this.seq = frame.s;
    if (op === 10) {
      const interval = Number(data && data.heartbeat_interval);
      this.startHeartbeat(ws, Number.isFinite(interval) && interval > 0 ? interval : 41_250);
      if (this.sessionId !== null) {
        ws.send(JSON.stringify({ op: 6, d: { token, session_id: this.sessionId, seq: this.seq } }));
      } else {
        ws.send(
          JSON.stringify({
            op: 2,
            d: {
              token,
              intents: INTENTS,
              properties: { os: "linux", browser: "custom-tooling", device: "custom-tooling" },
              compress: false,
            },
          }),
        );
      }
      return;
    }
    if (op === 11) {
      this.acked = true;
      return;
    }
    if (op === 7) {
      // A server-requested reconnect is a resume on a fresh socket.
      try {
        ws.close(4000);
      } catch {
        settle();
      }
      return;
    }
    if (op !== 0) return;
    const name = typeof frame.t === "string" ? frame.t : "";
    if (name === "READY" && data) {
      const user = (data.user ?? {}) as Record<string, unknown>;
      this.ownUserId = user.id === undefined || user.id === null ? "" : String(user.id);
      this.sessionId = typeof data.session_id === "string" ? data.session_id : null;
      this.resumeUrl = typeof data.resume_gateway_url === "string" ? data.resume_gateway_url.trim() : null;
      this.established = true;
      this.hooks.onReady();
      return;
    }
    if (name === "RESUMED") {
      this.established = true;
      return;
    }
    if (name === "MESSAGE_CREATE" && data) {
      const message = messageOf(data);
      if (!message) {
        // An event without ids is not a message we can act on, but silence
        // here once hid a whole channel.
        this.hooks.log(`discord: event without ids`);
        return;
      }
      // One line per message the gateway delivers, before any filtering: this
      // is the only evidence that Discord handed a message over at all.
      this.hooks.log(
        `discord: event msg=${message.id} author=${message.author.id} bot=${message.author.bot} chars=${message.content.length}`,
      );
      // The python client dropped its own posts before the watcher saw them.
      if (this.ownUserId && message.author.id === this.ownUserId) return;
      this.hooks.onMessage(message);
    }
  }

  private startHeartbeat(ws: WebSocket, interval: number): void {
    this.stopHeartbeat();
    this.acked = true;
    this.heartbeat = setInterval(() => {
      if (this.stopped) return;
      if (!this.acked) {
        // No acknowledgement: the connection is dead but not closed.
        try {
          ws.close(4000);
        } catch {
          // The close listener settles it.
        }
        return;
      }
      this.acked = false;
      try {
        ws.send(JSON.stringify({ op: 1, d: this.seq }));
      } catch {
        // The close listener settles it.
      }
    }, interval);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat !== null) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }
}

function detailOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "");
}
