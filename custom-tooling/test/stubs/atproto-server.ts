/**
 * Fake public appview for the custom-tooling atproto parity checks.
 *
 *     node atproto-server.ts PORT MODE_FILE
 *
 * Serves three follows (zed, amir, bea), a profile with counts, and a
 * handful of posts. The mode file (rewritten by test.sh before each phase)
 * selects one failure:
 *
 *   happy        everything answers
 *   feed-error   bea.test's feed answers 500 {"message": "boom"}
 *   own-fail     any non-follow actor's feed answers 500 (the own handle)
 *   follows-fail getFollows answers 500 {"message": "nope"}
 *   profile-fail getProfile answers 500 {"message": "down"}
 *
 * Prints the chosen port as its first line, then serves until killed.
 * Ported from the Python stub with the same world, the same mode
 * file read on every request, and the same bodies byte for byte.
 */

import fs from "node:fs";
import http from "node:http";
import { pyJsonDumps } from "../../src/py-text.ts";

interface Follow {
  did: string;
  handle: string;
  displayName: string;
  description: string;
}

const FOLLOWS: Follow[] = [
  {
    did: "did:plc:zed",
    handle: "zed.test",
    displayName: "Zed",
    description: "writing compilers for a living",
  },
  {
    did: "did:plc:amir",
    handle: "amir.test",
    displayName: "Amir",
    description: "nix, keyboards",
  },
  {
    did: "did:plc:bea",
    handle: "bea.test",
    displayName: "Bea",
    description: "bea.test builds things",
  },
];

function post(handle: string, text: string, created: string, rkey: string): unknown {
  const short = handle.split(".")[0]!;
  return {
    post: {
      uri: `at://did:plc:${short}/app.bsky.feed.post/${rkey}`,
      author: {
        handle,
        displayName: short.charAt(0).toUpperCase() + short.slice(1),
        description: `${handle} builds things`,
      },
      record: { text, createdAt: created },
    },
  };
}

// Recent posts sit far in the future so the 14-day moving window stays
// deterministic as real time passes; only own2 and z2 are old dates.
const FEEDS: Record<string, unknown[]> = {
  "duskyelf.com": [
    post("duskyelf.com", "shipped the index", "2099-12-08T10:00:00.000Z", "own1"),
    post("duskyelf.com", "old news", "2026-11-20T10:00:00.000Z", "own2"),
  ],
  "zed.test": [
    post("zed.test", "wrote a tokenizer\nin an afternoon", "2099-12-05T09:00:00.000Z", "z1"),
    post("zed.test", "ancient", "2026-11-01T09:00:00.000Z", "z2"),
  ],
  "amir.test": [post("amir.test", "fixed the pipe | leak", "2099-11-28T09:00:00.000Z", "a1")],
  "bea.test": [],
};

const FOLLOW_HANDLES = new Set(FOLLOWS.map((follow) => follow.handle));
const MODE_FILE = process.argv[3] ?? "";

function mode(): string {
  try {
    const tokens = fs.readFileSync(MODE_FILE, "utf-8").trim().split(/\s+/);
    return tokens[0] ?? "happy";
  } catch {
    return "happy";
  }
}

/** Python int(): an optional sign and digits, or the fallback. */
function pyInt(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const trimmed = value.trim();
  if (!/^[+-]?[0-9]+$/.test(trimmed)) return fallback;
  return Number.parseInt(trimmed, 10);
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
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const params = new Map<string, string>();
  for (const [key, value] of url.searchParams.entries()) {
    if (!params.has(key)) params.set(key, value);
  }
  const at = url.pathname.indexOf("app.bsky.");
  const method = at >= 0 ? url.pathname.slice(at) : "";
  const current = mode();
  const actor = params.get("actor") ?? "";

  if (method === "app.bsky.actor.getProfile") {
    if (current === "profile-fail") {
      sendJson(res, 500, { message: "down" });
      return;
    }
    sendJson(res, 200, {
      handle: actor || "duskyelf.com",
      followersCount: 37,
      followsCount: 51,
      postsCount: 93,
    });
    return;
  }

  if (method === "app.bsky.graph.getFollows") {
    if (current === "follows-fail") {
      sendJson(res, 500, { message: "nope" });
      return;
    }
    const limit = pyInt(params.get("limit"), 100);
    const start = pyInt(params.get("cursor") || undefined, 0);
    const window = FOLLOWS.slice(start, start + limit);
    const answer: Record<string, unknown> = { follows: window };
    if (start + window.length < FOLLOWS.length) {
      answer["cursor"] = String(start + window.length);
    }
    sendJson(res, 200, answer);
    return;
  }

  if (method === "app.bsky.feed.getAuthorFeed") {
    if (current === "feed-error" && actor === "bea.test") {
      sendJson(res, 500, { message: "boom" });
      return;
    }
    if (current === "own-fail" && !FOLLOW_HANDLES.has(actor)) {
      sendJson(res, 500, { message: "down" });
      return;
    }
    sendJson(res, 200, { feed: FEEDS[actor] ?? [] });
    return;
  }

  sendJson(res, 404, { error: "no such stub route" });
});

const port = Number.parseInt(process.argv[2] ?? "0", 10);
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  console.log(typeof address === "object" && address !== null ? address.port : port);
});
