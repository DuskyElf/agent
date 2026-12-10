/**
 * Fake T3 MCP endpoint for the notification daemon checks.
 *
 *     node notify-server.ts PORT WORLD_FILE
 *
 * Speaks the MCP streamable-HTTP wire the client expects: initialize,
 * notifications/initialized, tools/call answered as plain JSON on POST /mcp.
 * The world lives in a JSON file the test rewrites between ticks, so one
 * daemon can watch a run finish, a machine go down, and a thread disappear:
 *
 *     {
 *       "links": ["asus"],                    asus is linked when named
 *       "down": ["homelab"],                  machines whose calls fail
 *       "threads": {"homelab": [...], "asus": [...]},
 *       "items": {"<threadId>": [{"type": ..., "text": ..., "runId": ...}]}
 *     }
 *
 * A thread object carries the fields the daemon reads: threadId, title,
 * status, settled, snoozed, latestRunId, link.
 *
 * Prints the chosen port as its first line, then serves until killed.
 * Ported from the Python stub with the same world file read on every
 * request, the same session header, and the same replies byte for byte.
 */

import fs from "node:fs";
import http from "node:http";
import { asRecord } from "../../src/json-order.ts";
import { pyJsonDumps } from "../../src/py-text.ts";

const ASUS_ENV = "env-asus-notify";
const HOME_ENV = "env-homelab-notify";
const WORLD = process.argv[3] ?? "";

interface World {
  links: unknown[];
  down: unknown[];
  threads: Record<string, unknown>;
  items: Record<string, unknown>;
}

function world(): World {
  let loaded: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(WORLD, "utf-8"));
    loaded = asRecord(parsed) ?? {};
  } catch {
    loaded = {};
  }
  return {
    links: Array.isArray(loaded["links"]) ? (loaded["links"] as unknown[]) : [],
    down: Array.isArray(loaded["down"]) ? (loaded["down"] as unknown[]) : [],
    threads: asRecord(loaded["threads"]) ?? {},
    items: asRecord(loaded["items"]) ?? {},
  };
}

function machineOf(args: Record<string, unknown>): string {
  return args["environmentId"] === ASUS_ENV ? "asus" : "homelab";
}

/**
 * Python int() on a JSON value: booleans are 1 and 0, floats cut toward
 * zero, a digit string parses, anything else fails and gives null.
 */
function pyIntValue(value: unknown): number | null {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === "string" && /^[+-]?[0-9]+$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10);
  }
  return null;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  session?: string,
): void {
  const body = Buffer.from(pyJsonDumps(payload), "utf-8");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Content-Length": String(body.length),
  };
  if (session !== undefined) headers["mcp-session-id"] = session;
  res.writeHead(status, headers);
  res.end(body);
}

function result(res: http.ServerResponse, ident: unknown, value: unknown): void {
  sendJson(res, 200, { jsonrpc: "2.0", id: ident ?? null, result: value }, "notify-session");
}

function tool(res: http.ServerResponse, ident: unknown, payload: unknown, isError = false): void {
  result(res, ident, {
    content: [{ type: "text", text: pyJsonDumps(payload) }],
    isError,
  });
}

function toolError(res: http.ServerResponse, ident: unknown, code: string, message: string): void {
  tool(res, ident, { code, message }, true);
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const server = http.createServer((req, res) => {
  const method = req.method ?? "";
  if (method === "GET") {
    sendJson(res, 405, { error: "method not allowed" });
    return;
  }
  if (method === "DELETE") {
    sendJson(res, 200, {});
    return;
  }
  if (method !== "POST") {
    sendJson(res, 404, { error: "no such stub route" });
    return;
  }

  void readBody(req).then((raw) => {
    if (req.url !== "/mcp") {
      sendJson(res, 404, { error: "no such stub route" });
      return;
    }
    let message: unknown;
    try {
      message = JSON.parse(raw.length > 0 ? raw.toString("utf-8") : "null") as unknown;
    } catch {
      sendJson(res, 400, { error: "not json" });
      return;
    }
    const record = asRecord(message);
    if (record === null) {
      sendJson(res, 400, { error: "not an object" });
      return;
    }

    const rpcMethod = record["method"];
    const ident = record["id"] ?? null;
    const params = asRecord(record["params"]) ?? {};
    const current = world();

    if (rpcMethod === "initialize") {
      result(res, ident, {
        protocolVersion: "2025-11-25",
        capabilities: {},
        serverInfo: { name: "stub-notify", version: "0" },
      });
      return;
    }
    if (rpcMethod === "notifications/initialized") {
      res.writeHead(202, { "Content-Length": "0" });
      res.end();
      return;
    }
    if (rpcMethod === "tools/list") {
      result(res, ident, {
        tools: ["t3_environment_links", "t3_thread_list", "t3_thread_read"].map((name) => ({
          name,
          description: name,
          inputSchema: { type: "object" },
        })),
      });
      return;
    }
    if (rpcMethod !== "tools/call") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: ident,
        error: { code: -32601, message: "no such stub method" },
      });
      return;
    }

    const name = params["name"];
    const args = asRecord(params["arguments"]) ?? {};
    const machine = machineOf(args);
    if (current.down.includes(machine)) {
      toolError(res, ident, "unreachable", `${machine} is down for the test`);
      return;
    }

    if (name === "t3_environment_links") {
      const links = current.links
        .filter((label) => label === "asus")
        .map((label) => ({
          label,
          environmentId: ASUS_ENV,
          status: "reachable",
          access: "full",
        }));
      tool(res, ident, { links, environmentId: HOME_ENV });
      return;
    }
    if (name === "t3_thread_list") {
      const threads = current.threads[machine];
      tool(res, ident, { threads: Array.isArray(threads) ? threads : [] });
      return;
    }
    if (name === "t3_thread_read") {
      const wanted = args["threadId"];
      const stored = typeof wanted === "string" ? current.items[wanted] : undefined;
      let items: Record<string, unknown>[] = Array.isArray(stored)
        ? (stored.map((item) => asRecord(item) ?? {}))
        : [];
      if (Object.hasOwn(args, "limit")) {
        const limit = pyIntValue(args["limit"]);
        if (limit !== null) items = items.slice(0, limit);
      }
      const capValue = Object.hasOwn(args, "maxCharsPerItem")
        ? pyIntValue(args["maxCharsPerItem"])
        : 20000;
      const cap = capValue ?? 20000;
      const cut = items.map((item) => {
        const rawText = item["text"] || "";
        const text = typeof rawText === "string" ? rawText : String(rawText);
        const points = [...text];
        if (points.length > cap) {
          return { ...item, text: points.slice(0, cap).join(""), textTruncated: true };
        }
        return item;
      });
      tool(res, ident, { items: cut });
      return;
    }
    toolError(res, ident, "unknown_tool", "no such stub tool");
  });
});

const port = Number.parseInt(process.argv[2] ?? "0", 10);
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  console.log(typeof address === "object" && address !== null ? address.port : port);
});
