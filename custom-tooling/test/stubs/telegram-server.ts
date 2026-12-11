/**
 * Fake Telegram Bot API for the custom-tooling self-test.
 *
 *     node telegram-server.ts PORT LOG.jsonl [MODE_FILE]
 *
 * Serves the routes the telegram tool calls, under /bot<token>/:
 *
 *   GET getMe        one stub bot, id 777
 *   GET getUpdates   two messages: one from allowed chat 111, one from
 *                    refused chat 999 whose text must never be printed
 *                    or mirrored
 *   GET sendMessage  records the call and answers message_id 42
 *   POST sendPhoto   records chat_id, caption, filename, content type and
 *                    whether the file bytes marker arrived, answers 43
 *   POST sendDocument records chat_id, caption, filename, content type and
 *                    whether the file bytes marker arrived, answers 44
 *   GET getFile      maps a stub file_id to a stub file_path
 *   GET /file/...    serves stub photo bytes for that file_path
 *
 * Every request lands in LOG.jsonl without the token, so a test can
 * assert on the calls, not on what the tool meant. No network, no real
 * credentials. Prints the chosen port as its first line, then serves
 * until killed.
 *
 * A getUpdates with timeout>0 and nothing pending is held at most 2s
 * before it answers empty, so a long poll loop sees appends. The mode
 * file, when named, holds tokens read on each getUpdates: append103,
 * append104 and append105 add that update once, append106 adds an allowed
 * photo with a caption, append107 an allowed photo with no caption, and
 * append108 a refused photo. 429once answers one 429 with retry_after 1
 * before ordinary answers resume.
 */

import fs from "node:fs";
import http from "node:http";
import { pyJsonDumps } from "../../src/py-text.ts";

const LOG_PATH = process.argv[3] ?? "";
const MODE_PATH = process.argv[4] ?? "";
const appended = new Set<string>();
let rateLimited = false;

function modeTokens(): string[] {
  if (!MODE_PATH) return [];
  try {
    return fs.readFileSync(MODE_PATH, "utf-8").split(/\s+/).filter((t) => t.length > 0);
  } catch {
    return [];
  }
}

const UPDATES = [
  {
    update_id: 101,
    message: {
      message_id: 11,
      from: { id: 111, is_bot: false, first_name: "Dusky", username: "duskyelf" },
      chat: { id: 111, type: "private", first_name: "Dusky", username: "duskyelf" },
      date: 1765065600,
      text: "hello from telegram",
      reply_to_message: {
        message_id: 10,
        from: { id: 777, is_bot: true, first_name: "Prahlad", username: "prahlad_ak_bot" },
        chat: { id: 111, type: "private", first_name: "Dusky", username: "duskyelf" },
        date: 1765065540,
        text: "earlier bot message",
      },
    },
  },
  {
    update_id: 102,
    message: {
      message_id: 12,
      from: { id: 999, is_bot: false, first_name: "Stranger", username: "stranger" },
      chat: { id: 999, type: "private", first_name: "Stranger", username: "stranger" },
      date: 1765065660,
      text: "secret refused text xyzzy",
    },
  },
];

const updatesList = [...UPDATES];
const EXTRA_FROM = { id: 111, is_bot: false, first_name: "Dusky", username: "duskyelf" };
const EXTRA_CHAT = { id: 111, type: "private", first_name: "Dusky", username: "duskyelf" };

function applyMode(): void {
  for (const token of modeTokens()) {
    if (appended.has(token)) continue;
    if (token === "append103") {
      appended.add(token);
      updatesList.push({ update_id: 103, message: { message_id: 13, from: EXTRA_FROM, chat: EXTRA_CHAT, date: 1765065720, text: "hello again from telegram" } });
    } else if (token === "append104") {
      appended.add(token);
      updatesList.push({ update_id: 104, message: { message_id: 14, from: EXTRA_FROM, chat: EXTRA_CHAT, date: 1765065780, text: "hello after rate limit" } });
    } else if (token === "append105") {
      appended.add(token);
      updatesList.push({ update_id: 105, message: { message_id: 15, from: EXTRA_FROM, chat: EXTRA_CHAT, date: 1765065840, text: "hello mirror fails" } });
    } else if (token === "append106") {
      appended.add(token);
      updatesList.push({
        update_id: 106,
        message: {
          message_id: 16,
          from: EXTRA_FROM,
          chat: EXTRA_CHAT,
          date: 1765065900,
          caption: "explain this diagram please",
          photo: [
            { file_id: "stub-photo-small", file_unique_id: "u-small", width: 90, height: 90, file_size: 100 },
            { file_id: "stub-photo-caption", file_unique_id: "u-caption", width: 800, height: 600, file_size: 2000 },
          ],
        },
      });
    } else if (token === "append107") {
      appended.add(token);
      updatesList.push({
        update_id: 107,
        message: {
          message_id: 17,
          from: EXTRA_FROM,
          chat: EXTRA_CHAT,
          date: 1765065960,
          photo: [
            { file_id: "stub-photo-plain", file_unique_id: "u-plain", width: 800, height: 600, file_size: 1500 },
          ],
        },
      });
    } else if (token === "append108") {
      appended.add(token);
      updatesList.push({
        update_id: 108,
        message: {
          message_id: 18,
          from: { id: 999, is_bot: false, first_name: "Stranger", username: "stranger" },
          chat: { id: 999, type: "private", first_name: "Stranger", username: "stranger" },
          date: 1765066020,
          caption: "refused photo caption xyzzy",
          photo: [
            { file_id: "stub-photo-refused", file_unique_id: "u-refused", width: 800, height: 600, file_size: 1500 },
          ],
        },
      });
    }
  }
}

function log(record: Record<string, unknown>): void {
  if (!LOG_PATH) return;
  try {
    fs.appendFileSync(LOG_PATH, pyJsonDumps(record) + "\n", "utf-8");
  } catch {
    // The log is a witness for the test, never a reason to drop the answer.
  }
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(pyJsonDumps(payload), "utf-8");
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(body.length),
  });
  res.end(body);
}

const FILE_PATHS: Record<string, string> = {
  "stub-photo-small": "photos/stub-small.jpg",
  "stub-photo-caption": "photos/stub-caption.jpg",
  "stub-photo-plain": "photos/stub-plain.jpg",
  "stub-photo-refused": "photos/stub-refused.jpg",
};

const FILE_MARKERS: Record<string, string> = {
  "photos/stub-small.jpg": "stub-photo-small-bytes",
  "photos/stub-caption.jpg": "stub-photo-caption-bytes",
  "photos/stub-plain.jpg": "stub-photo-plain-bytes",
  "photos/stub-refused.jpg": "stub-photo-refused-bytes",
};

const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const parts = url.pathname.split("/").filter((part) => part.length > 0);
    const method = parts[parts.length - 1] ?? "";
    const params = new Map<string, string>();
    for (const [key, value] of url.searchParams.entries()) params.set(key, value);
    if (method === "getMe") {
      log({ ev: "getMe" });
      sendJson(res, 200, {
        ok: true,
        result: {
          id: 777,
          is_bot: true,
          first_name: "Prahlad",
          username: "prahlad_ak_bot",
        },
      });
      return;
    }
    if (method === "getUpdates") {
      const offsetRaw = params.get("offset");
      const offset = offsetRaw === null ? null : Number(offsetRaw);
      const limitRaw = params.get("limit");
      const timeoutRaw = params.get("timeout");
      const respond = () => {
        if (res.destroyed || res.writableEnded) return;
        applyMode();
        if (modeTokens().includes("429once") && !rateLimited) {
          rateLimited = true;
          log({
            ev: "getUpdates",
            offset,
            limit: limitRaw === null ? null : Number(limitRaw),
            timeout: timeoutRaw,
            allowed_updates: params.get("allowed_updates"),
            rate_limited: true,
          });
          sendJson(res, 429, {
            ok: false,
            error_code: 429,
            description: "Too Many Requests",
            parameters: { retry_after: 1 },
          });
          return;
        }
        log({
          ev: "getUpdates",
          offset,
          limit: limitRaw === null ? null : Number(limitRaw),
          timeout: timeoutRaw,
          allowed_updates: params.get("allowed_updates"),
        });
        let updates = updatesList;
        if (offset !== null && Number.isFinite(offset)) {
          updates = updates.filter((update) => update.update_id >= offset);
        }
        if (limitRaw !== null) {
          const limit = Number(limitRaw);
          if (Number.isFinite(limit)) updates = updates.slice(0, limit);
        }
        sendJson(res, 200, { ok: true, result: updates });
      };
      applyMode();
      const timeoutMs = Number(timeoutRaw ?? "0");
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        let hasPending = modeTokens().includes("429once") && !rateLimited;
        if (!hasPending) {
          hasPending = updatesList.some(
            (update) => offset === null || !Number.isFinite(offset) || update.update_id >= offset,
          );
        }
        if (hasPending) respond();
        else setTimeout(respond, 2000);
      } else {
        respond();
      }
      return;
    }
    if (url.pathname.startsWith("/file/")) {
      const remote = parts.slice(2).join("/");
      const marker = FILE_MARKERS[remote] ?? "";
      const bytes = Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        Buffer.from(marker, "utf-8"),
      ]);
      log({ ev: "file", file_path: remote, size: bytes.length });
      res.writeHead(200, {
        "Content-Type": "image/jpeg",
        "Content-Length": String(bytes.length),
      });
      res.end(bytes);
      return;
    }
    if (method === "getFile") {
      const fileId = params.get("file_id") ?? "";
      log({ ev: "getFile", file_id: fileId });
      const filePath = FILE_PATHS[fileId] ?? "";
      if (!filePath) {
        sendJson(res, 400, { ok: false, error_code: 400, description: "Bad Request: file not found" });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        result: { file_id: fileId, file_size: 2000, file_path: filePath },
      });
      return;
    }
    if (method === "sendPhoto") {
      const text = body.toString("latin1");
      const field = (name: string): string => {
        const match = new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r\\n]+)`).exec(text);
        return match === null ? "" : match[1]!;
      };
      const fileMatch = /name="photo"; filename="([^"]+)"/.exec(text);
      const typeMatch = /name="photo"; filename="[^"]+"\r\nContent-Type: ([^\r\n]+)/.exec(text);
      log({
        ev: "sendPhoto",
        chat_id: field("chat_id"),
        caption: field("caption"),
        filename: fileMatch === null ? "" : fileMatch[1]!,
        content_type: typeMatch === null ? "" : typeMatch[1]!,
        has_marker: text.includes("photo-send-marker-xyz"),
        body_bytes: body.length,
      });
      sendJson(res, 200, {
        ok: true,
        result: {
          message_id: 43,
          from: { id: 777, is_bot: true, first_name: "Prahlad", username: "prahlad_ak_bot" },
          chat: { id: Number(field("chat_id")) || 0, type: "private" },
          date: 1765066080,
          caption: field("caption"),
          photo: [{ file_id: "sent-photo-1", file_unique_id: "u-sent", width: 800, height: 600, file_size: body.length }],
        },
      });
      return;
    }
    if (method === "sendDocument") {
      const text = body.toString("latin1");
      const field = (name: string): string => {
        const match = new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r\\n]+)`).exec(text);
        return match === null ? "" : match[1]!;
      };
      const fileMatch = /name="document"; filename="([^"]+)"/.exec(text);
      const typeMatch = /name="document"; filename="[^"]+"\r\nContent-Type: ([^\r\n]+)/.exec(text);
      log({
        ev: "sendDocument",
        chat_id: field("chat_id"),
        caption: field("caption"),
        filename: fileMatch === null ? "" : fileMatch[1]!,
        content_type: typeMatch === null ? "" : typeMatch[1]!,
        has_marker: text.includes("document-send-marker-xyz"),
        body_bytes: body.length,
      });
      sendJson(res, 200, {
        ok: true,
        result: {
          message_id: 44,
          from: { id: 777, is_bot: true, first_name: "Prahlad", username: "prahlad_ak_bot" },
          chat: { id: Number(field("chat_id")) || 0, type: "private" },
          date: 1765066080,
          caption: field("caption"),
          document: { file_id: "sent-document-1", file_unique_id: "u-sent-doc", file_name: fileMatch === null ? "" : fileMatch[1]!, file_size: body.length },
        },
      });
      return;
    }
    if (method === "sendMessage") {
      const chatId = params.get("chat_id") ?? "";
      log({ ev: "sendMessage", chat_id: chatId, text: params.get("text") ?? "" });
      sendJson(res, 200, {
        ok: true,
        result: {
          message_id: 42,
          from: { id: 777, is_bot: true, first_name: "Prahlad", username: "prahlad_ak_bot" },
          chat: { id: Number(chatId) || 0, type: "private" },
          date: 1765065720,
          text: params.get("text") ?? "",
        },
      });
      return;
    }
    log({ ev: "unknown", method });
    sendJson(res, 404, { ok: false, error_code: 404, description: "Not Found" });
  });
});

const port = Number.parseInt(process.argv[2] ?? "0", 10);
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  console.log(typeof address === "object" && address !== null ? address.port : port);
});
