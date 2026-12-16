/**
 * Fake discord service socket for the custom-tooling self-test.
 *
 *     node discord-service.ts [LOG_FILE]
 *
 * Listens on $DISCORD_STATE/ipc.sock, one JSON object per line in, one per
 * line out. It answers the ops the tools need: routes.channels, send, read,
 * reply.context for bot-cli, and the provision.* plus registry.* ops for
 * `bots`, against a small in-memory guild. Send ids embed a hash of the text
 * so the test can prove a message arrived verbatim. A reply_to always answers
 * reply_unsupported, the way webhook channels do, so the fallback path runs.
 *
 * A new channel takes the next id from 900, so two runs against a fresh stub
 * land on the same ids. Every request is appended to LOG_FILE (first
 * argument) when it names one, so a test can diff the calls two
 * implementations make. DISCORD_STUB_FAIL names one op that answers
 * {"ok": false, "error": "discord: the stub refused the request"} instead,
 * for the refusal paths.
 *
 * Ported from the Python stub with the same guild, the same op
 * answers and the same request log lines byte for byte.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { asRecord } from "../../src/json-order.ts";
import { oneLine, pyJsonDumps, pyRepr } from "../../src/py-text.ts";

interface ChannelEntry {
  name: unknown;
  kind: unknown;
  bots: unknown[];
}

type JsonRecord = Record<string, unknown>;

const CHANNELS = new Map<string, ChannelEntry>([
  ["100", { name: "bot-manager", kind: "bot", bots: ["bots"] }],
  ["101", { name: "taskie", kind: "bot", bots: ["taskie"] }],
  ["102", { name: "taskie-bots", kind: "group", bots: ["taskie", "bots"] }],
  ["103", { name: "ops", kind: "group", bots: ["bots"] }],
  ["104", { name: "zz", kind: "group", bots: ["bots"] }],
  ["200", { name: "dup", kind: "group", bots: ["bots", "aa"] }],
  ["201", { name: "dup", kind: "group", bots: ["bots", "bb"] }],
  ["300", { name: "nick", kind: "bot", bots: ["bots"] }],
  ["302", { name: "other", kind: "group", bots: ["nick"] }],
]);

const REGISTRY_CHANNELS = new Map<string, unknown>();
const REGISTRY_MENTIONS = new Map<string, unknown>();

const JUMP = "https://discord.com/channels/1/100/999";
const LOG_FILE = process.argv[2] ?? "";
const FAIL_OP = process.env.DISCORD_STUB_FAIL ?? "";

/** The way Python's str() spells a JSON value in a refusal or an id. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  return String(value);
}

function sendId(channel: unknown, text: unknown): string {
  const body = typeof text === "string" ? text : "";
  const digest = createHash("sha1").update(body, "utf-8").digest("hex").slice(0, 8);
  return `m-${pyStr(channel)}-${digest}-${[...body].length}`;
}

function unknownOp(op: unknown): JsonRecord {
  return { ok: false, error: `discord: unknown op ${pyRepr(oneLine(pyStr(op)))}` };
}

function record(request: JsonRecord): void {
  if (!LOG_FILE) return;
  try {
    fs.appendFileSync(LOG_FILE, pyJsonDumps(request) + "\n", "utf-8");
  } catch {
    // The log is a witness for the test, never a reason to drop the answer.
  }
}

/**
 * Adopt the guild routes.json names, so the world's ids are known here.
 * The tools read routes.json directly; the fake guild only needs the same
 * channel ids and names for a rename or a delete to find them.
 */
function syncChannels(): void {
  const state = process.env.DISCORD_STATE ?? "";
  if (!state) return;
  let routes: JsonRecord;
  try {
    routes = asRecord(JSON.parse(fs.readFileSync(path.join(state, "routes.json"), "utf-8")) as unknown) ?? {};
  } catch {
    return;
  }
  const channels = asRecord(routes["channels"]);
  if (channels === null) return;
  for (const [cid, entry] of Object.entries(channels)) {
    if (!/^[0-9]+$/.test(cid.trim())) continue;
    if (CHANNELS.has(cid)) continue;
    const channel = asRecord(entry);
    if (channel === null) continue;
    const bots = channel["bots"] || [];
    CHANNELS.set(cid, {
      name: channel["name"] ?? null,
      kind: channel["kind"] || "bot",
      bots: Array.isArray(bots) ? [...bots] : [],
    });
  }
}

function nextChannelId(): string {
  let highest = 899;
  for (const cid of CHANNELS.keys()) {
    if (/^[0-9]+$/.test(cid)) highest = Math.max(highest, Number.parseInt(cid, 10));
  }
  return String(highest + 1);
}

const INBOUND = new Map<string, JsonRecord>();
let inboundNextId = 701;

function slug(text: unknown): string {
  return pyStr(text)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function inboundProvision(request: JsonRecord): JsonRecord {
  const op = request["op"];
  if (op === "provision.create_inbound_webhook") {
    const name = slug(request["name"]);
    const bot = pyStr(request["bot"]).trim();
    if (!name) return { ok: false, error: "discord: webhook endpoint name is empty" };
    if (!bot) return { ok: false, error: "discord: webhook endpoint needs a bot name" };
    for (const entry of INBOUND.values()) {
      if (entry["name"] === name) {
        return { ok: false, error: `discord: webhook endpoint '${name}' already exists` };
      }
    }
    const cid = nextChannelId();
    CHANNELS.set(cid, { name, kind: "bot", bots: [bot] });
    const id = String(inboundNextId++);
    const entry: JsonRecord = {
      webhook_id: id,
      channel_id: cid,
      name,
      bot,
      channel_name: name,
      wake_file: `notes/personal/schedules/${bot}/${name}.md`,
      created_at: "2026-12-12T09:09:00.000Z",
      last_wake_at: null,
    };
    INBOUND.set(id, entry);
    return {
      ok: true,
      id,
      channel_id: cid,
      name,
      bot,
      wake_file: entry["wake_file"],
      secret_path: `~/.pi/user/webhooks/${bot}-${name}.url`,
    };
  }
  if (op === "provision.list_inbound_webhooks") {
    const webhooks = [...INBOUND.values()]
      .sort((a, b) => pyStr(a["name"]).localeCompare(pyStr(b["name"])))
      .map((entry) => ({ ...entry }));
    return { ok: true, webhooks };
  }
  if (op === "provision.delete_inbound_webhook") {
    const name = slug(request["name"]);
    for (const [id, entry] of INBOUND.entries()) {
      if (entry["name"] === name) {
        INBOUND.delete(id);
        CHANNELS.delete(pyStr(entry["channel_id"]));
        return { ok: true, id, channel_id: entry["channel_id"], name };
      }
    }
    return { ok: false, error: `discord: unknown webhook endpoint '${name}'` };
  }
  return unknownOp(op);
}

function provision(request: JsonRecord): JsonRecord {
  const op = request["op"];
  if (op === "provision.create_channel") {
    const cid = nextChannelId();
    const name = request["name"] || "";
    CHANNELS.set(cid, {
      name: typeof name === "string" ? name : pyStr(name),
      kind: request["kind"] || "bot",
      bots: [],
    });
    return { ok: true, id: cid };
  }
  if (op === "provision.delete_channel") {
    CHANNELS.delete(pyStr(request["id"] || request["channel"] || ""));
    return { ok: true };
  }
  if (op === "provision.create_thread") {
    const cid = nextChannelId();
    const name = request["name"] || "";
    CHANNELS.set(cid, {
      name: typeof name === "string" ? name : pyStr(name),
      kind: "bot",
      bots: [],
    });
    return { ok: true, id: cid };
  }
  if (op === "provision.archive_thread") {
    const cid = pyStr(request["channel"] || request["id"] || "");
    CHANNELS.delete(cid);
    return { ok: true };
  }
  if (op === "provision.rename_channel") {
    const cid = pyStr(request["channel"] || "");
    const entry = CHANNELS.get(cid);
    if (entry === undefined) {
      return { ok: false, error: `discord: no channel ${cid}` };
    }
    const oldName = entry.name;
    entry.name = request["name"] ?? null;
    return { ok: true, old_name: oldName };
  }
  if (op === "provision.ensure_webhook") return { ok: true };
  if (op === "provision.rename_webhook") return { ok: true };
  if (op === "provision.webhook_avatar") return { ok: true, avatar_b64: "c3R1Yi1hdmF0YXI=" };
  if (op === "provision.delete_webhook") return { ok: true };
  if (
    op === "provision.create_inbound_webhook" ||
    op === "provision.list_inbound_webhooks" ||
    op === "provision.delete_inbound_webhook"
  ) {
    return inboundProvision(request);
  }
  return unknownOp(op);
}

function registry(request: JsonRecord): JsonRecord {
  const op = request["op"];
  if (op === "registry.register_channel") {
    REGISTRY_CHANNELS.set(pyStr(request["channel"]), request["command"] ?? null);
    return { ok: true };
  }
  if (op === "registry.unregister_channel") {
    REGISTRY_CHANNELS.delete(pyStr(request["channel"]));
    return { ok: true };
  }
  if (op === "registry.register_mention") {
    REGISTRY_MENTIONS.set(pyStr(request["name"]), request["command"] ?? null);
    return { ok: true };
  }
  if (op === "registry.unregister_mention") {
    REGISTRY_MENTIONS.delete(pyStr(request["name"]));
    return { ok: true };
  }
  if (op === "registry.list") {
    return {
      ok: true,
      channels: new Map(REGISTRY_CHANNELS),
      mentions: new Map(REGISTRY_MENTIONS),
    };
  }
  return unknownOp(op);
}

function handle(request: unknown): JsonRecord {
  const recordRequest = asRecord(request);
  if (recordRequest === null) {
    return { ok: false, error: "discord: the request was not an object" };
  }
  const op = recordRequest["op"];
  record(recordRequest);
  syncChannels();
  if (FAIL_OP && op === FAIL_OP) {
    return { ok: false, error: "discord: the stub refused the request" };
  }

  if (op === "routes.channels") {
    return { ok: true, channels: CHANNELS };
  }
  if (op === "send") {
    if (recordRequest["reply_to"] !== null && recordRequest["reply_to"] !== undefined) {
      return {
        ok: false,
        error: "discord: reply_to is not supported on bot channels",
        code: "reply_unsupported",
      };
    }
    return { ok: true, id: sendId(recordRequest["channel"], recordRequest["text"] || "") };
  }
  if (op === "read") {
    // Channel 104 (zz) holds no messages, so its read answers zero lines.
    if (pyStr(recordRequest["channel"]) === "104") {
      return { ok: true, lines: [], warnings: ["discord: stub warning"] };
    }
    const limit = Object.hasOwn(recordRequest, "limit") ? recordRequest["limit"] : 10;
    const before = recordRequest["before"] || "";
    // bot-cli asks for the newest message before a reply target plus one to
    // learn whether that target is in the channel. Channel 100 holds 111, a
    // message with no text, and holds no 222.
    if (pyStr(recordRequest["channel"]) === "100" && before === "112") {
      return {
        ok: true,
        lines: ["[111] bots 2026-12-12T01:35:00.123456+00:00 (reply to none): "],
        warnings: [],
      };
    }
    if (pyStr(recordRequest["channel"]) === "100" && before === "223") {
      return { ok: true, lines: [], warnings: [] };
    }
    // Backend-shaped lines, as the real service composes them. The first
    // text carries the limit and cursor, so the goldens still prove both
    // reached the service. The second is a webhook reply fallback, quote
    // and jump link embedded in its text, for the plain read to drop.
    return {
      ok: true,
      lines: [
        `[1579808191552950314] taskie 2026-12-12T01:33:00.123456+00:00 (reply to none): limit=${pyStr(limit)} before=${pyStr(before)}`,
        `[1579808191552950315] bots 2026-12-12T01:34:00.123456+00:00 (reply to 1579808191552950314): > quoted ask text ^ https://discord.com/channels/1/100/999 @superbot the answer`,
      ],
      warnings: ["discord: stub warning"],
    };
  }
  if (op === "reply.context") {
    if (pyStr(recordRequest["reply_to"]) === "111") {
      return { ok: true, text: "", url: JUMP };
    }
    if (pyStr(recordRequest["reply_to"]) === "222") {
      return { ok: true, text: "", url: "" };
    }
    return { ok: true, text: `source for ${pyStr(recordRequest["reply_to"])}`, url: JUMP };
  }
  if (pyStr(op).startsWith("provision.")) return provision(recordRequest);
  if (pyStr(op).startsWith("registry.")) return registry(recordRequest);
  return unknownOp(op);
}

function answerLine(line: string): string {
  let reply: JsonRecord;
  try {
    reply = handle(JSON.parse(line) as unknown);
  } catch {
    reply = { ok: false, error: "discord: the request was not JSON" };
  }
  return pyJsonDumps(reply) + "\n";
}

function main(): void {
  const state = process.env.DISCORD_STATE || path.join(os.homedir(), ".pi/agent/.tmp/discord");
  fs.mkdirSync(state, { recursive: true });
  const sockPath = path.join(state, "ipc.sock");
  fs.rmSync(sockPath, { force: true });

  const server = net.createServer((socket) => {
    socket.setEncoding("utf-8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let at = buffer.indexOf("\n");
      while (at >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        socket.write(answerLine(line));
        at = buffer.indexOf("\n");
      }
    });
    socket.on("end", () => {
      if (buffer.length > 0) {
        socket.write(answerLine(buffer));
        buffer = "";
      }
    });
    socket.on("error", () => {
      // A client that hangs up mid-line loses that line, as it did under
      // the Python handler. The server keeps answering the next client.
    });
  });

  server.listen(sockPath, () => {
    fs.chmodSync(sockPath, 0o600);
    console.log("ready");
  });
}

main();
