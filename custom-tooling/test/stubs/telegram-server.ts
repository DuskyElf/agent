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
 *
 * Every request lands in LOG.jsonl without the token, so a test can
 * assert on the calls, not on what the tool meant. No network, no real
 * credentials. Prints the chosen port as its first line, then serves
 * until killed.
 *
 * A getUpdates with timeout>0 and nothing pending is held at most 2s
 * before it answers empty, so a long poll loop sees appends. The mode
 * file, when named, holds tokens read on each getUpdates: append103,
 * append104 and append105 add that update once, and 429once answers one
 * 429 with retry_after 1 before ordinary answers resume.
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

const server = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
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
