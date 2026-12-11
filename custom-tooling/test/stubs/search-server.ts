/**
 * Fake search providers for the custom-tooling self-test.
 *
 *     node search-server.ts PORT
 *
 * Routes, all POST:
 *   /tavily-ok   Tavily-shaped reply with one hit
 *   /tavily-500  HTTP 500, so the run must fall through to the next provider
 *   /exa-ok      Exa-shaped reply with one hit
 *   /tavily-many, /exa-many, /tinyfish-many
 *                five hits each, more than the --limit 3 cases ask for, so
 *                the suite can see whether the route truncates to the limit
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

function manyHits(label: string, slug: string, textField: string, dateField: string): { results: Array<Record<string, string>> } {
  return {
    results: Array.from({ length: 5 }, (_unused, index) => {
      const n = index + 1;
      return {
        title: `Stub ${label} Many ${n}`,
        url: `https://example.com/${slug}-many-${n}`,
        [textField]: `${label.toLowerCase()} many ${n}`,
        [dateField]: "2026-12-01T00:00:00Z",
      };
    }),
  };
}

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
    // TinyFish carries its query in the URL, so route on the path alone.
    const route = (req.url || "").split("?")[0];
    if (route === "/tavily-ok") sendJson(res, 200, TAVILY_HIT);
    else if (route === "/tavily-500") sendJson(res, 500, { error: "tavily is down for the test" });
    else if (route === "/exa-ok") sendJson(res, 200, EXA_HIT);
    else if (route === "/tavily-many") sendJson(res, 200, manyHits("Tavily", "tavily", "content", "published_date"));
    else if (route === "/exa-many") sendJson(res, 200, manyHits("Exa", "exa", "text", "publishedDate"));
    else if (route === "/tinyfish-many") sendJson(res, 200, manyHits("Tinyfish", "tinyfish", "snippet", "date"));
    else sendJson(res, 404, { error: "no such stub route" });
  });
});

const port = Number.parseInt(process.argv[2] ?? "0", 10);
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  console.log(typeof address === "object" && address !== null ? address.port : port);
});
