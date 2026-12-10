/**
 * Fake search providers for the custom-tooling self-test.
 *
 *     node search-server.ts PORT
 *
 * Routes, all POST:
 *   /tavily-ok   Tavily-shaped reply with one hit
 *   /tavily-500  HTTP 500, so the run must fall through to the next provider
 *   /exa-ok      Exa-shaped reply with one hit
 * Anything else answers 404, which the run also treats as a refusal.
 * Prints the chosen port as its first line, then serves until killed.
 *
 * Ported from the Python stub with the same routes and bodies.
 * Bodies are written with pyJsonDumps so the bytes match Python's
 * json.dumps the way the original wrote them.
 */

import http from "node:http";
import { pyJsonDumps } from "../../src/py-text.ts";

const TAVILY_HIT = {
  results: [
    {
      title: "Stub Tavily Hit",
      url: "https://example.com/tavily",
      content: "tavily says hello ".repeat(200),
      published_date: "2026-12-01T00:00:00Z",
    },
  ],
};

const EXA_HIT = {
  results: [
    {
      title: "Stub Exa Hit",
      url: "https://example.com/exa",
      text: "exa says hello",
      publishedDate: "2026-12-01T00:00:00Z",
    },
  ],
};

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
    if (req.url === "/tavily-ok") sendJson(res, 200, TAVILY_HIT);
    else if (req.url === "/tavily-500") sendJson(res, 500, { error: "tavily is down for the test" });
    else if (req.url === "/exa-ok") sendJson(res, 200, EXA_HIT);
    else sendJson(res, 404, { error: "no such stub route" });
  });
});

const port = Number.parseInt(process.argv[2] ?? "0", 10);
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  console.log(typeof address === "object" && address !== null ? address.port : port);
});
