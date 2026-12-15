/**
 * Fake GitHub notifications endpoint for the custom-tooling self-test.
 *
 *     node github-notifications.ts PORT MODE_FILE
 *
 * GET /notifications answers in the GitHub API shape. The mode file
 * (rewritten by the suite before each phase) holds one token:
 *
 *   one          one item, id 1001
 *   two          two items, newest first: id 1002, then id 1001
 *   two-updated  id 1002 again with a later updated_at, then id 1001
 *   many         five fresh ids 2001 to 2005, then id 1002 again with
 *                a later updated_at, all with long titles
 *   fail         HTTP 500, the poller failure path
 *
 * Anything else answers 404. Prints the chosen port as its first line,
 * then serves until killed. The poller reaches it through
 * CUSTOM_TOOLING_GH_NOTIFICATIONS_URL, the way search reaches its stubs.
 */

import fs from "node:fs";
import http from "node:http";
import { pyJsonDumps } from "../../src/py-text.ts";

const PRIMED = {
  id: "1001",
  unread: true,
  reason: "mention",
  updated_at: "2026-12-15T10:00:00Z",
  repository: { full_name: "NixOS/nixpkgs" },
  subject: {
    title: "Stub primed pull request",
    url: "https://api.github.com/repos/NixOS/nixpkgs/pulls/601",
  },
};

const FRESH = {
  id: "1002",
  unread: true,
  reason: "mention",
  updated_at: "2026-12-15T11:30:00Z",
  repository: { full_name: "pingdotgg/t3code" },
  subject: {
    title: "Stub new mention title",
    url: "https://api.github.com/repos/pingdotgg/t3code/issues/42",
  },
};

const UPDATED = {
  ...FRESH,
  updated_at: "2026-12-15T12:00:00Z",
  subject: { ...FRESH.subject, title: "Stub updated mention title" },
};

const MANY = [
  ...Array.from({ length: 5 }, (_, index) => {
    const n = 2001 + index;
    return {
      id: String(n),
      unread: true,
      reason: "mention",
      updated_at: "2026-12-15T13:00:00Z",
      repository: { full_name: "pingdotgg/t3code" },
      subject: {
        title: `Stub many ${n} ${"x".repeat(220)}`,
        url: `https://api.github.com/repos/pingdotgg/t3code/issues/${n}`,
      },
    };
  }),
  {
    id: "1002",
    unread: true,
    reason: "mention",
    updated_at: "2026-12-15T13:00:00Z",
    repository: { full_name: "pingdotgg/t3code" },
    subject: {
      title: `Stub many 1002 ${"x".repeat(220)}`,
      url: "https://api.github.com/repos/pingdotgg/t3code/issues/42",
    },
  },
];

const MODE_FILE = process.argv[3] ?? "";

function mode(): string {
  try {
    return fs.readFileSync(MODE_FILE, "utf-8").split(/\s+/).filter((token) => token.length > 0)[0] ?? "one";
  } catch {
    return "one";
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
    const route = (req.url || "").split("?")[0];
    if (route !== "/notifications") {
      sendJson(res, 404, { error: "no such stub route" });
      return;
    }
    const current = mode();
    if (current === "fail") sendJson(res, 500, { message: "stub notifications are down" });
    else if (current === "two") sendJson(res, 200, [FRESH, PRIMED]);
    else if (current === "two-updated") sendJson(res, 200, [UPDATED, PRIMED]);
    else if (current === "many") sendJson(res, 200, MANY);
    else sendJson(res, 200, [PRIMED]);
  });
});

const port = Number.parseInt(process.argv[2] ?? "0", 10);
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  console.log(typeof address === "object" && address !== null ? address.port : port);
});
