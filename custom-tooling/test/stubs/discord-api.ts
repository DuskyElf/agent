/**
 * Fake Discord for the custom-tooling self-test: REST, webhooks, and a gateway.
 *
 *     node discord-api.ts PORT WORLD.json LOG.jsonl
 *
 * Serves the v10 REST shapes the service calls, an uncompressed websocket
 * gateway at /gateway, and a webhook execute endpoint that records what
 * arrives. A POST to /stub/dispatch sends one MESSAGE_CREATE to every open
 * gateway; a GET to /stub/drop closes them, which is how a resume is proved.
 * Every event lands in LOG.jsonl so the test can assert on what the service
 * said, not on what it meant.
 *
 * The world file holds the guild, its channels, webhooks, ids for things
 * that get created, and the messages reads answer. No network, no real
 * credentials.
 *
 * Ported from the Python stub with the same routes, bodies, log lines and
 * gateway frames. Bodies go through pyJsonDumps so the bytes match Python's
 * json.dumps the way the original wrote them. Channel order in the guild
 * channels answer is the world file's key order, read from the raw text
 * because JSON.parse sorts numeric keys.
 */

import { Buffer } from "node:buffer";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { Duplex } from "node:stream";
import { asRecord, keysOf, topLevelSlice } from "../../src/json-order.ts";
import { pyJsonDumps } from "../../src/py-text.ts";

type Rec = Record<string, unknown>;

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function asRec(value: unknown): Rec {
  return asRecord(value) ?? {};
}

/** Python int() on a query string: an integer literal or a refusal. */
function pyInt(text: string): number {
  const trimmed = text.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) throw new Error("not an integer");
  return Number.parseInt(trimmed, 10);
}

/** Python int() of a JSON value, or null where int() raised. */
function pyJsonInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10);
  }
  return null;
}

/** Python int() of a stored message id, big enough for a snowflake. */
function pyBigInt(value: unknown): bigint {
  if (typeof value === "number") return BigInt(Math.trunc(value));
  return BigInt(String(value).trim());
}

/**
 * The keys of the world file's channels object, in file order, or null
 * when the text does not scan. JSON.parse reorders numeric keys, and the
 * guild channels answer is the one route whose byte order is the world
 * file's channel order. json-order.ts scans the order; keysOf names them.
 */
function orderedChannelKeys(worldText: string): string[] | null {
  const slice = topLevelSlice(worldText, "channels");
  if (slice === null) return null;
  return keysOf(worldText, slice.start);
}

interface Hook {
  id: string;
  name: unknown;
  token: unknown;
  channel_id: string;
  avatar: unknown;
}

class State {
  world: Rec;
  guild: Rec;
  channels: Map<string, Rec> = new Map();
  webhooks: Map<string, Hook> = new Map();
  createdCategories = 0;
  createdText = 0;
  createdHooks = 0;
  messageIds: unknown[];
  appCommands: Rec[] = [];
  guildAppCommands: Map<string, Rec[]> = new Map();
  createdAppCommands = 0;
  avatarBytes: Map<string, Buffer> = new Map();
  messages: Map<string, Rec[]> = new Map();
  files: Rec;
  sessionId = "stub-session";

  constructor(world: Rec, worldText: string) {
    this.world = world;
    const guildRaw = world["guild"];
    this.guild =
      typeof guildRaw === "object" &&
      guildRaw !== null &&
      !Array.isArray(guildRaw) &&
      Object.keys(guildRaw).length > 0
        ? (guildRaw as Rec)
        : { id: "9", name: "Stub Guild" };
    const worldChannels = asRec(world["channels"] || {});
    const ordered = orderedChannelKeys(worldText);
    const channelIds: string[] = [];
    if (ordered !== null) {
      for (const cid of ordered) {
        if (cid in worldChannels && !channelIds.includes(cid)) channelIds.push(cid);
      }
    }
    for (const cid of Object.keys(worldChannels)) {
      if (!channelIds.includes(cid)) channelIds.push(cid);
    }
    for (const cid of channelIds) {
      const entry = asRec(worldChannels[cid]);
      const channel: Rec = {
        id: String(cid),
        name: entry["name"] || `chan-${cid}`,
        type: "type" in entry ? entry["type"] : 0,
      };
      if (entry["parent_id"]) channel["parent_id"] = String(entry["parent_id"]);
      this.channels.set(String(cid), channel);
    }
    const worldHooks = asRec(world["webhooks"] || {});
    for (const cid of Object.keys(worldHooks)) {
      const hooks = worldHooks[cid];
      if (!Array.isArray(hooks)) continue;
      for (const rawHook of hooks) {
        const hook = asRec(rawHook);
        const id = String(hook["id"]);
        this.webhooks.set(id, {
          id,
          name: hook["name"],
          token: hook["token"] || `tok-${hook["id"]}`,
          channel_id: String(cid),
          avatar: null,
        });
      }
    }
    const messageIds = world["message_ids"];
    this.messageIds = Array.isArray(messageIds) ? [...messageIds] : [];
    const worldMessages = asRec(world["messages"] || {});
    for (const cid of Object.keys(worldMessages)) {
      const items = worldMessages[cid];
      this.messages.set(
        String(cid),
        Array.isArray(items) ? items.map((item) => ({ ...asRec(item) })) : [],
      );
    }
    this.files = asRec(world["files"] || {});
    const seededCommands = world["app_commands"];
    this.appCommands = Array.isArray(seededCommands)
      ? seededCommands.map((item) => ({ ...asRec(item) }))
      : [];
    const seededGuildCommands = asRec(world["guild_app_commands"] || {});
    for (const gid of Object.keys(seededGuildCommands)) {
      const items = seededGuildCommands[gid];
      this.guildAppCommands.set(
        String(gid),
        Array.isArray(items) ? items.map((item) => ({ ...asRec(item) })) : [],
      );
    }
  }
}

const LOG_PATH = process.argv[4] ?? "";
const connections: Connection[] = [];

let state: State;

function log(event: string, fields: Rec): void {
  const record: Rec = { ev: event, ...fields };
  fs.appendFileSync(LOG_PATH, pyJsonDumps(record) + "\n", "utf-8");
}

/** Path segments with Discord's /api/v10 prefix dropped. */
function partsOf(path: string): string[] {
  const queryAt = path.indexOf("?");
  const clean = (queryAt >= 0 ? path.slice(0, queryAt) : path).replace(/^\/+|\/+$/g, "");
  const parts = clean.split("/").filter((part) => part.length > 0);
  if (parts.length >= 2 && parts[0] === "api" && (parts[1] as string).startsWith("v")) {
    return parts.slice(2);
  }
  return parts;
}

function sendJson(res: http.ServerResponse, payload: unknown, status = 200): void {
  const body = Buffer.from(pyJsonDumps(payload), "utf-8");
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(body.length),
  });
  res.end(body);
}

function httpError(res: http.ServerResponse, status: number, message: string, code = 10000): void {
  sendJson(res, { message, code }, status);
}

function httpEmpty(res: http.ServerResponse, status = 204): void {
  res.writeHead(status, { "Content-Length": "0" });
  res.end();
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function avatarName(data: Buffer): string {
  return crypto.createHash("sha1").update(data).digest("hex").slice(0, 16);
}

function dataUri(text: unknown): Buffer {
  if (typeof text !== "string") return Buffer.alloc(0);
  const comma = text.indexOf(",");
  if (comma < 0) return Buffer.alloc(0);
  return Buffer.from(text.slice(comma + 1), "base64");
}

function hookJson(hook: Hook): Rec {
  const data = hook["avatar"]
    ? state.avatarBytes.get(`${hook["id"]}\0${String(hook["avatar"])}`)
    : undefined;
  return {
    id: hook["id"],
    name: hook["name"] ?? null,
    token: hook["token"] ?? null,
    channel_id: hook["channel_id"],
    avatar: data !== undefined ? (hook["avatar"] ?? null) : null,
    url: `https://discord.com/api/webhooks/${hook["id"]}/${String(hook["token"])}`,
  };
}

function splitBuffer(data: Buffer, separator: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  for (;;) {
    const at = data.indexOf(separator, start);
    if (at < 0) {
      parts.push(data.subarray(start));
      return parts;
    }
    parts.push(data.subarray(start, at));
    start = at + separator.length;
  }
}

function stripCrLf(data: Buffer): Buffer {
  let begin = 0;
  let end = data.length;
  while (begin < end && (data[begin] === 13 || data[begin] === 10)) begin += 1;
  while (end > begin && (data[end - 1] === 13 || data[end - 1] === 10)) end -= 1;
  return data.subarray(begin, end);
}

function rstripCrLf(data: Buffer): Buffer {
  let end = data.length;
  while (end > 0 && (data[end - 1] === 13 || data[end - 1] === 10)) end -= 1;
  return data.subarray(0, end);
}

function multipart(raw: Buffer, contentType: string): { body: Rec; uploads: unknown[] } {
  const boundary = contentType.split("boundary=").pop() ?? "";
  const separator = Buffer.concat([Buffer.from("--", "utf-8"), Buffer.from(boundary, "utf-8")]);
  let body: Rec = {};
  const uploads: unknown[] = [];
  for (const rawPart of splitBuffer(raw, separator)) {
    const part = stripCrLf(rawPart);
    if (part.length === 0 || part.equals(Buffer.from("--", "utf-8"))) continue;
    const headEnd = part.indexOf(Buffer.from("\r\n\r\n", "utf-8"));
    const head = headEnd >= 0 ? part.subarray(0, headEnd) : part;
    const data = headEnd >= 0 ? part.subarray(headEnd + 4) : Buffer.alloc(0);
    const headText = head.toString("utf-8");
    if (headText.includes('name="payload_json"')) {
      const textData = rstripCrLf(data);
      body = asRec(JSON.parse(textData.length > 0 ? textData.toString("utf-8") : "{}") as unknown);
      continue;
    }
    let name = "?";
    if (headText.includes('filename="')) {
      name = (headText.split('filename="')[1] ?? "").split('"')[0] ?? "?";
    }
    uploads.push([name, crypto.createHash("sha1").update(data).digest("hex").slice(0, 8), data.length]);
  }
  return { body, uploads };
}

function parseBodyJson(raw: Buffer): Rec {
  return asRec(JSON.parse(raw.length > 0 ? raw.toString("utf-8") : "{}") as unknown);
}

function messagesList(req: http.IncomingMessage, res: http.ServerResponse, cid: string): void {
  const queryAt = (req.url ?? "").indexOf("?");
  const params: Record<string, string> = {};
  if (queryAt >= 0) {
    for (const pair of (req.url as string).slice(queryAt + 1).split("&")) {
      const eq = pair.indexOf("=");
      if (eq >= 0) params[pair.slice(0, eq)] = pair.slice(eq + 1);
      else params[pair] = "";
    }
  }
  const limit = params["limit"] ? pyInt(params["limit"]) : 50;
  const before = "before" in params ? (params["before"] as string) : null;
  const after = "after" in params ? (params["after"] as string) : null;
  let items = [...(state.messages.get(cid) ?? [])];
  if (before !== null && items.length > 0) {
    const beforeId = pyBigInt(before);
    items = items.filter((item) => pyBigInt(item["id"]) < beforeId);
  }
  if (after !== null && items.length > 0) {
    const afterId = pyBigInt(after);
    items = items.filter((item) => pyBigInt(item["id"]) > afterId);
  }
  const decorated = items.map((item) => ({ item, key: pyBigInt(item["id"]) }));
  decorated.sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
  items = decorated.map((entry) => entry.item);
  log("read", { channel: cid, limit, before, after });
  sendJson(res, items.slice(0, limit));
}

function executeWebhook(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  wid: string,
  token: string,
  raw: Buffer,
): void {
  const hook = state.webhooks.get(wid);
  if (hook === undefined || hook["token"] !== token) {
    httpError(res, 404, "Unknown Webhook", 10007);
    return;
  }
  const contentType = req.headers["content-type"] ?? "";
  let body: Rec = {};
  let uploads: unknown[] = [];
  if (contentType.startsWith("multipart/form-data")) {
    const parsed = multipart(raw, contentType);
    body = parsed.body;
    uploads = parsed.uploads;
  } else {
    body = parseBodyJson(raw);
  }
  const messageId = state.messageIds.length > 0 ? state.messageIds.shift() : "800";
  log("post", {
    hook: wid,
    channel: hook["channel_id"],
    content: body["content"] ?? null,
    username: body["username"] ?? null,
    files: uploads,
    id: messageId ?? null,
    has_username: "username" in body,
  });
  sendJson(res, { id: messageId ?? null, content: body["content"] ?? null });
}

function dispatch(payload: Rec, res: http.ServerResponse): void {
  // A recorded dispatch also lands in channel history, so a startup scan
  // can fetch it after a restart. Plain dispatches keep the old shape and
  // never touch history, so reads in the fan-out cases stay frozen.
  if (payload["record"] === true) {
    const data = asRec(payload["d"]);
    const cid = String(data["channel_id"] ?? "");
    if (cid && data["id"] !== undefined) {
      const history = state.messages.get(cid) ?? [];
      history.push({
        id: String(data["id"]),
        content: typeof data["content"] === "string" ? data["content"] : "",
        timestamp: typeof data["timestamp"] === "string" ? data["timestamp"] : "2026-12-07T00:00:00+00:00",
        author: {
          username: asRec(data["author"])["username"] ?? "",
          bot: asRec(data["author"])["bot"] === true,
        },
        webhook_id: data["webhook_id"] ?? null,
        reference: null,
        referenced_message: null,
        attachments: [],
        guild_id: "9",
      });
      state.messages.set(cid, history);
    }
  }
  let sent = 0;
  for (const connection of [...connections]) {
    const dispatchData: unknown = payload["d"];
    connection.dispatch(
      (payload["t"] as string) || "MESSAGE_CREATE",
      !dispatchData || (Array.isArray(dispatchData) && dispatchData.length === 0)
        ? {}
        : dispatchData,
    );
    sent += 1;
  }
  sendJson(res, { ok: true, sent });
}

async function handleGet(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const path = (req.url ?? "").split("?")[0] ?? "";
  const parts = partsOf(path);
  log("req", { method: "GET", path });
  if (path === "/gateway" || (parts.length === 1 && parts[0] === "gateway")) {
    // A request that reaches the HTTP handler is not an upgrade. The
    // Python stub answered it with the same refusal when no key was
    // present, and a real websocket client always arrives as an upgrade.
    httpError(res, 400, "Not a websocket");
    return;
  }
  if (parts.length === 2 && parts[0] === "gateway" && parts[1] === "bot") {
    const port = req.socket.localPort ?? 0;
    sendJson(res, { url: `ws://127.0.0.1:${port}/gateway`, shards: 1 });
    return;
  }
  if (parts.length === 2 && parts[0] === "users" && parts[1] === "@me") {
    const mode = state.world["user_mode"] || "ok";
    if (mode === "401") {
      httpError(res, 401, "401: Unauthorized", 0);
      return;
    }
    sendJson(res, {
      id: state.world["bot_id"] || "900",
      username: "stubbot",
      bot: true,
    });
    return;
  }
  if (parts.length === 2 && parts[0] === "stub" && parts[1] === "drop") {
    let dropped = 0;
    for (const connection of [...connections]) {
      connection.close();
      dropped += 1;
    }
    sendJson(res, { ok: true, dropped });
    return;
  }
  if (parts.length === 3 && parts[0] === "users" && parts[1] === "@me" && parts[2] === "guilds") {
    const seeded = state.world["bot_guilds"];
    if (Array.isArray(seeded)) {
      sendJson(res, seeded.map((item) => ({ ...asRec(item) })));
    } else {
      sendJson(res, [state.guild]);
    }
    return;
  }
  if (parts.length === 3 && parts[0] === "applications" && parts[2] === "commands") {
    sendJson(res, state.appCommands);
    return;
  }
  if (
    parts.length === 5 &&
    parts[0] === "applications" &&
    parts[2] === "guilds" &&
    parts[4] === "commands"
  ) {
    sendJson(res, state.guildAppCommands.get(parts[3] as string) ?? []);
    return;
  }
  if (parts.length === 3 && parts[0] === "guilds" && parts[2] === "channels") {
    sendJson(res, [...state.channels.values()]);
    return;
  }
  if (parts.length === 2 && parts[0] === "channels") {
    const channel = state.channels.get(parts[1] as string);
    if (channel === undefined) {
      httpError(res, 404, "Unknown Channel", 10003);
      return;
    }
    sendJson(res, channel);
    return;
  }
  if (parts.length === 3 && parts[0] === "channels" && parts[2] === "webhooks") {
    const hooks = [...state.webhooks.values()]
      .filter((hook) => hook["channel_id"] === parts[1])
      .map((hook) => hookJson(hook));
    sendJson(res, hooks);
    return;
  }
  if (parts.length === 3 && parts[0] === "channels" && parts[2] === "messages") {
    messagesList(req, res, parts[1] as string);
    return;
  }
  if (parts.length === 4 && parts[0] === "channels" && parts[2] === "messages") {
    for (const item of state.messages.get(parts[1] as string) ?? []) {
      if (String(item["id"]) === parts[3]) {
        log("fetch_message", { channel: parts[1], id: parts[3] });
        sendJson(res, item);
        return;
      }
    }
    httpError(res, 404, "Unknown Message", 10008);
    return;
  }
  if (parts.length === 3 && parts[0] === "avatars") {
    const data = state.avatarBytes.get(`${parts[1]}\0${(parts[2] as string).split(".")[0]}`);
    if (data === undefined) {
      httpError(res, 404, "Unknown Asset", 10015);
      return;
    }
    res.writeHead(200, {
      "Content-Type": "image/png",
      "Content-Length": String(data.length),
    });
    res.end(data);
    return;
  }
  if (parts.length >= 2 && parts[0] === "cdn") {
    const item = state.files[(parts as string[]).slice(1).join("/")];
    if (item === undefined || item === null || typeof item !== "object") {
      httpError(res, 404, "Unknown File", 10015);
      return;
    }
    const itemRec = item as Rec;
    const data =
      "b64" in itemRec
        ? Buffer.from(String(itemRec["b64"]), "base64")
        : Buffer.from(String(itemRec["text"] ?? ""), "utf-8");
    res.writeHead(200, {
      "Content-Type": (itemRec["type"] as string) || "application/octet-stream",
      "Content-Length": String(data.length),
    });
    res.end(data);
    return;
  }
  httpError(res, 404, "Unknown Endpoint", 10000);
}

async function handlePost(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const path = (req.url ?? "").split("?")[0] ?? "";
  const parts = partsOf(path);
  log("req", { method: "POST", path });
  const raw = await readBody(req);
  if (parts[0] === "stub" && parts.length === 2) {
    const payload = parseBodyJson(raw);
    if (parts[1] === "dispatch") {
      dispatch(payload, res);
      return;
    }
    if (parts[1] === "drop") {
      const targets = [...connections];
      sendJson(res, { ok: true, dropped: targets.length });
      for (const connection of targets) connection.close();
      return;
    }
    if (parts[1] === "world") {
      Object.assign(state.world, payload);
      const ids = payload["message_ids"];
      if (Array.isArray(ids)) state.messageIds = [...ids];
      sendJson(res, { ok: true });
      return;
    }
    httpError(res, 404, "Unknown Stub Op");
    return;
  }
  if (parts[0] === "applications" && parts.length === 3 && parts[2] === "commands") {
    const payload = parseBodyJson(raw);
    const command: Rec = {
      id: String(5000 + state.createdAppCommands),
      application_id: parts[1] as string,
      name: payload["name"] ?? null,
      description: payload["description"] ?? null,
      type: payload["type"] ?? null,
    };
    state.createdAppCommands += 1;
    state.appCommands.push(command);
    log("create_app_command", {
      id: command["id"],
      name: command["name"],
      description: command["description"],
      type: command["type"],
    });
    sendJson(res, command, 201);
    return;
  }
  if (parts[0] === "guilds" && parts.length === 3 && parts[2] === "channels") {
    const payload = parseBodyJson(raw);
    // The same ids tooling/tests/test-discord-service.py hands out:
    // categories count up from 300, text channels from 400.
    let cid: string;
    let channelState: Rec;
    if (payload["type"] === 4) {
      cid = String(300 + state.createdCategories);
      state.createdCategories += 1;
      channelState = { name: payload["name"] ?? null, type: 4 };
    } else {
      cid = String(400 + state.createdText);
      state.createdText += 1;
      channelState = {
        name: payload["name"] ?? null,
        type: 0,
        parent_id: payload["parent_id"] ?? null,
      };
    }
    let channel = state.channels.get(cid);
    if (channel === undefined) {
      channel = { id: cid, name: null, type: channelState["type"] };
      state.channels.set(cid, channel);
    }
    for (const [key, value] of Object.entries(channelState)) {
      if (value !== null) channel[key] = value;
    }
    log("create_channel", {
      id: cid,
      name: payload["name"] ?? null,
      kind: payload["type"] ?? null,
      parent: payload["parent_id"] ?? null,
    });
    sendJson(res, channel, 201);
    return;
  }
  if (parts[0] === "channels" && parts.length === 3 && parts[2] === "webhooks") {
    const payload = parseBodyJson(raw);
    if (!state.channels.has(parts[1] as string)) {
      httpError(res, 404, "Unknown Channel", 10003);
      return;
    }
    const wid = String(700 + state.createdHooks);
    state.createdHooks += 1;
    let avatar: unknown = null;
    if (payload["avatar"]) {
      const data = dataUri(payload["avatar"]);
      avatar = avatarName(data);
      state.avatarBytes.set(`${wid}\0${avatar}`, data);
    }
    const hook: Hook = {
      id: wid,
      name: payload["name"] ?? null,
      token: `tok-${wid}`,
      channel_id: parts[1] as string,
      avatar,
    };
    state.webhooks.set(wid, hook);
    log("create_webhook", {
      id: wid,
      channel: parts[1],
      name: payload["name"] ?? null,
      avatar: avatar ?? null,
    });
    sendJson(res, hookJson(hook), 201);
    return;
  }
  if (parts[0] === "channels" && parts.length === 3 && parts[2] === "typing") {
    log("typing", { channel: parts[1] });
    httpEmpty(res);
    return;
  }
  if (parts[0] === "channels" && parts.length === 3 && parts[2] === "messages") {
    const payload = parseBodyJson(raw);
    const messageId = state.messageIds.length > 0 ? state.messageIds.shift() : "800";
    log("post", {
      channel: parts[1] as string,
      content: payload["content"] ?? null,
      username: null,
      files: [],
      id: messageId ?? null,
      has_username: false,
    });
    sendJson(res, { id: messageId ?? null, content: payload["content"] ?? null }, 201);
    return;
  }
  if (parts[0] === "webhooks" && parts.length === 3) {
    executeWebhook(req, res, parts[1] as string, parts[2] as string, raw);
    return;
  }
  httpError(res, 404, "Unknown Endpoint", 10000);
}

async function handlePatch(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const path = (req.url ?? "").split("?")[0] ?? "";
  const parts = partsOf(path);
  log("req", { method: "PATCH", path });
  const raw = await readBody(req);
  const payload = parseBodyJson(raw);
  if (parts[0] === "applications" && parts.length === 4 && parts[2] === "commands") {
    const command = state.appCommands.find((item) => item["id"] === parts[3]);
    if (command === undefined) {
      httpError(res, 404, "Unknown Application Command", 10002);
      return;
    }
    if ("description" in payload) command["description"] = payload["description"];
    log("update_app_command", { id: command["id"], description: command["description"] ?? null });
    sendJson(res, command);
    return;
  }
  if (parts[0] === "channels" && parts.length === 2) {
    const channel = state.channels.get(parts[1] as string);
    if (channel === undefined) {
      httpError(res, 404, "Unknown Channel", 10003);
      return;
    }
    if ("name" in payload) channel["name"] = payload["name"];
    log("rename_channel", { id: parts[1], name: payload["name"] ?? null });
    sendJson(res, channel);
    return;
  }
  if (parts[0] === "webhooks" && parts.length === 2) {
    const hook = state.webhooks.get(parts[1] as string);
    if (hook === undefined) {
      httpError(res, 404, "Unknown Webhook", 10007);
      return;
    }
    if ("name" in payload) hook["name"] = payload["name"];
    if ("avatar" in payload) {
      const data = payload["avatar"] ? dataUri(payload["avatar"]) : Buffer.alloc(0);
      if (data.length > 0) {
        hook["avatar"] = avatarName(data);
        state.avatarBytes.set(`${hook["id"]}\0${String(hook["avatar"])}`, data);
      } else {
        hook["avatar"] = null;
      }
    }
    log("update_webhook", { id: parts[1], name: payload["name"] ?? null, avatar: hook["avatar"] ?? null });
    sendJson(res, hookJson(hook));
    return;
  }
  httpError(res, 404, "Unknown Endpoint", 10000);
}

function handleDelete(req: http.IncomingMessage, res: http.ServerResponse): void {
  req.resume();
  const path = (req.url ?? "").split("?")[0] ?? "";
  const parts = partsOf(path);
  log("req", { method: "DELETE", path });
  if (parts[0] === "applications" && parts.length === 4 && parts[2] === "commands") {
    const index = state.appCommands.findIndex((item) => item["id"] === parts[3]);
    if (index < 0) {
      httpError(res, 404, "Unknown Application Command", 10002);
      return;
    }
    const [removed] = state.appCommands.splice(index, 1);
    log("delete_app_command", { id: removed?.["id"] ?? parts[3], name: removed?.["name"] ?? null });
    httpEmpty(res);
    return;
  }
  if (
    parts[0] === "applications" &&
    parts.length === 6 &&
    parts[2] === "guilds" &&
    parts[4] === "commands"
  ) {
    const items = state.guildAppCommands.get(parts[3] as string) ?? [];
    const index = items.findIndex((item) => item["id"] === parts[5]);
    if (index < 0) {
      httpError(res, 404, "Unknown Application Command", 10002);
      return;
    }
    const [removed] = items.splice(index, 1);
    state.guildAppCommands.set(parts[3] as string, items);
    log("delete_guild_app_command", {
      guild: parts[3],
      id: removed?.["id"] ?? parts[5],
      name: removed?.["name"] ?? null,
    });
    httpEmpty(res);
    return;
  }
  if (parts[0] === "channels" && parts.length === 2) {
    if (!state.channels.has(parts[1] as string)) {
      httpError(res, 404, "Unknown Channel", 10003);
      return;
    }
    state.channels.delete(parts[1] as string);
    log("delete_channel", { id: parts[1] });
    httpEmpty(res);
    return;
  }
  if (parts[0] === "webhooks" && parts.length === 2) {
    if (!state.webhooks.has(parts[1] as string)) {
      httpError(res, 404, "Unknown Webhook", 10007);
      return;
    }
    state.webhooks.delete(parts[1] as string);
    log("delete_webhook", { id: parts[1] });
    httpEmpty(res);
    return;
  }
  httpError(res, 404, "Unknown Endpoint", 10000);
}

class Connection {
  sock: Duplex;
  seq = 0;
  session: string | null = null;
  closed = false;
  finished = false;
  buffer: Buffer = Buffer.alloc(0);

  constructor(sock: Duplex, head: Buffer) {
    this.sock = sock;
    if (head.length > 0) this.buffer = Buffer.concat([this.buffer, head]);
    sock.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drainFrames();
    });
    sock.on("end", () => this.finish());
    sock.on("error", () => this.finish());
    sock.on("close", () => this.finish());
  }

  sendJson(payload: unknown): void {
    this.sendFrame(1, Buffer.from(pyJsonDumps(payload), "utf-8"));
  }

  sendFrame(opcode: number, data: Buffer): void {
    let header: Buffer;
    if (data.length < 126) {
      header = Buffer.from([0x80 | opcode, data.length]);
    } else if (data.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(data.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(data.length), 2);
    }
    try {
      this.sock.write(Buffer.concat([header, data]));
    } catch {
      // The socket is gone; the close event finishes the connection.
    }
  }

  dispatch(name: string, data: unknown): void {
    this.seq += 1;
    this.sendJson({ op: 0, t: name, s: this.seq, d: data });
    log("dispatch", { t: name, s: this.seq });
  }

  run(): void {
    log("ws-open", {});
    const heartbeat = "heartbeat_ms" in state.world ? state.world["heartbeat_ms"] : 41250;
    this.sendJson({ op: 10, d: { heartbeat_interval: heartbeat ?? null } });
    if (this.buffer.length > 0) this.drainFrames();
  }

  /** Close without the ws-close line, the way the Python loop died. */
  drop(): void {
    this.finished = true;
    const index = connections.indexOf(this);
    if (index >= 0) connections.splice(index, 1);
    this.close();
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    log("ws-close", {});
    const index = connections.indexOf(this);
    if (index >= 0) connections.splice(index, 1);
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.sock.destroy();
    } catch {
      // The socket is already gone.
    }
  }

  drainFrames(): void {
    for (;;) {
      const frame = this.readFrame();
      if (frame === null) return;
      if (!this.handleFrame(frame.opcode, frame.payload)) return;
    }
  }

  readFrame(): { opcode: number; payload: Buffer } | null {
    const buffer = this.buffer;
    if (buffer.length < 2) return null;
    const opcode = (buffer[0] as number) & 0x0f;
    const masked = ((buffer[1] as number) & 0x80) !== 0;
    let length = (buffer[1] as number) & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buffer.length < offset + 2) return null;
      length = buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buffer.length < offset + 8) return null;
      const bigLength = buffer.readBigUInt64BE(offset);
      if (bigLength > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      length = Number(bigLength);
      offset += 8;
    }
    let mask: Buffer | null = null;
    if (masked) {
      if (buffer.length < offset + 4) return null;
      mask = buffer.subarray(offset, offset + 4);
      offset += 4;
    }
    if (buffer.length < offset + length) return null;
    let payload = Buffer.from(buffer.subarray(offset, offset + length));
    if (mask !== null) {
      for (let idx = 0; idx < payload.length; idx += 1) {
        payload[idx] = (payload[idx] as number) ^ (mask[idx % 4] as number);
      }
    }
    this.buffer = buffer.subarray(offset + length);
    return { opcode, payload };
  }

  /** Returns false when the run loop should stop. */
  handleFrame(opcode: number, payload: Buffer): boolean {
    if (opcode === 8) {
      this.finish();
      return false;
    }
    if (opcode === 9) {
      this.sendFrame(10, payload);
      return true;
    }
    if (opcode !== 1) return true;
    let packet: unknown;
    try {
      packet = JSON.parse(payload.toString("utf-8")) as unknown;
    } catch {
      return true;
    }
    const packetRec = asRecord(packet);
    if (packetRec === null) {
      this.drop();
      return false;
    }
    const op = packetRec["op"];
    const rawData: unknown = packetRec["d"];
    const data: unknown =
      !rawData || (Array.isArray(rawData) && rawData.length === 0) ? {} : rawData;
    // Python called data.get only on the identify and resume branches,
    // and died there on a non-object d. Drop the connection the same way.
    if ((op === 2 || op === 6) && asRecord(data) === null) {
      this.drop();
      return false;
    }
    const dataRec = asRec(data);
    if (op === 2) {
      this.session = state.sessionId;
      log("identify", {
        token: dataRec["token"] ?? null,
        intents: dataRec["intents"] ?? null,
        properties: dataRec["properties"] ?? null,
      });
      this.seq += 1;
      const port = this.sockPort();
      this.sendJson({
        op: 0,
        t: "READY",
        s: this.seq,
        d: {
          session_id: this.session,
          resume_gateway_url: `ws://127.0.0.1:${port}/gateway`,
          user: {
            id: state.world["bot_id"] || "900",
            username: "stubbot",
          },
          guilds: [{ id: state.guild["id"] ?? null }],
        },
      });
    } else if (op === 1) {
      log("heartbeat", { seq: data ?? null });
      this.sendJson({ op: 11 });
    } else if (op === 6) {
      if (dataRec["session_id"] !== state.sessionId) {
        log("resume-refused", { session_id: dataRec["session_id"] ?? null });
        this.sendJson({ op: 9, d: false });
        return true;
      }
      this.session = state.sessionId;
      log("resume", {
        session_id: dataRec["session_id"] ?? null,
        seq: dataRec["seq"] ?? null,
      });
      const seqValue = dataRec["seq"];
      if (seqValue) {
        const parsed = pyJsonInt(seqValue);
        if (parsed === null) {
          this.drop();
          return false;
        }
        this.seq = parsed;
      } else {
        this.seq = 0;
      }
      this.sendJson({ op: 0, t: "RESUMED", s: this.seq, d: {} });
    }
    return true;
  }

  sockPort(): number {
    const socket = this.sock as { localPort?: number };
    return socket.localPort ?? 0;
  }
}

const server = http.createServer((req, res) => {
  const run = (): Promise<void> => {
    if (req.method === "GET") return handleGet(req, res);
    if (req.method === "POST") return handlePost(req, res);
    if (req.method === "PATCH") return handlePatch(req, res);
    if (req.method === "DELETE") {
      handleDelete(req, res);
      return Promise.resolve();
    }
    req.resume();
    httpError(res, 404, "Unknown Endpoint", 10000);
    return Promise.resolve();
  };
  void run().catch(() => req.socket.destroy());
});

server.on("upgrade", (req, socket, head) => {
  const path = (req.url ?? "").split("?")[0] ?? "";
  const parts = partsOf(path);
  if (!(path === "/gateway" || (parts.length === 1 && parts[0] === "gateway"))) {
    log("req", { method: "GET", path });
    const body = Buffer.from(pyJsonDumps({ message: "Unknown Endpoint", code: 10000 }), "utf-8");
    const head = Buffer.from(
      `HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n`,
      "utf-8",
    );
    socket.end(Buffer.concat([head, body]));
    return;
  }
  log("req", { method: "GET", path });
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    const body = Buffer.from(pyJsonDumps({ message: "Not a websocket", code: 10000 }), "utf-8");
    const head = Buffer.from(
      `HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n`,
      "utf-8",
    );
    socket.end(Buffer.concat([head, body]));
    return;
  }
  const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      "\r\n",
  );
  const connection = new Connection(socket, head);
  connections.push(connection);
  connection.run();
});

function main(): void {
  const port = Number.parseInt(process.argv[2] ?? "0", 10);
  const worldText = fs.readFileSync(process.argv[3] ?? "", "utf-8");
  const world = asRec(JSON.parse(worldText) as unknown);
  const created = new State(world, worldText);
  state = created;
  server.listen(port, "127.0.0.1", () => {
    console.log(pyJsonDumps({ ready: true, port }));
  });
}

main();
