/**
 * Stub web server for the fetch suite: pages, redirects, errors, an image and
 * a chat-completions endpoint.
 *
 *     node fetch-server.ts PORT
 *
 * Binds `::` dual-stack, so the same server answers on 127.0.0.1 (for the
 * refusals) and on the host's globally-scoped address (for the reads the
 * public-address rule lets through). `/k%C3%B6ln` and `/a%20b` check that both
 * tools percent-encode a non-ASCII path and a space before the request.
 * `/hop` is a public redirect chain that ends on `/sub/article`; `/bounce` is
 * a redirect chain that ends private; `/loop` redirects to itself.
 *
 * The chat endpoint answers `$FETCH_STUB_LLM` (a file, "status:content" on one
 * line) so a test can switch it between an answer, an empty answer and a 401.
 * Every chat request is appended to `$FETCH_STUB_LLM_LOG` as one JSON line,
 * written the way Python's json.dumps wrote it.
 *
 * Ported from the Python stub with the same routes and bodies.
 */

import fs from "node:fs";
import http from "node:http";
import { pyJsonDumps } from "../../src/py-text.ts";

const ARTICLE = `<!doctype html><html><head><title>Kernel notes</title></head><body>
<nav><a href="/">Home</a> <a href="/blog">Blog</a></nav>
<article>
<h1>Kernel notes</h1>
<p>The kernel keeps its configuration in a file that the build reads once, and a
change to that file rebuilds the whole image from the same sources.</p>
<h2>Build</h2>
<p>Building the image takes one pass over the configuration and does not touch
the network when every source is already in the store.</p>
<ul><li>alpha</li><li>beta</li></ul>
</article>
<footer>copyright footer junk</footer>
</body></html>`;

const SHELL =
  '<html><head><title>App</title></head><body><div id="app"></div>' +
  "<p>Loading.</p>" +
  "<script>var a = 1;</script>".repeat(220) +
  "</body></html>";

const JS_SHELL =
  '<html><head><title>void</title></head><body><div id="app"></div>' +
  "<p>For full functionality of this site it is necessary to enable JavaScript.</p>" +
  "</body></html>";

const EMPTY = Buffer.from('<html><body><div id="app"></div><script>render()</script></body></html>', "utf-8");
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("stub-image-body", "utf-8"),
]);

function answer(
  res: http.ServerResponse,
  body: Buffer | string,
  status = 200,
  contentType = "text/html; charset=utf-8",
): void {
  const bytes = typeof body === "string" ? Buffer.from(body, "utf-8") : body;
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": String(bytes.length),
  });
  res.end(bytes);
}

function redirect(res: http.ServerResponse, location: string, status = 302): void {
  res.writeHead(status, {
    Location: location,
    "Content-Length": "0",
  });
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

function handlePost(req: http.IncomingMessage, res: http.ServerResponse): void {
  void readBody(req).then((body) => {
    if (req.url !== "/llm/chat/completions") {
      answer(res, '{"error":"no such endpoint"}', 404, "application/json");
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.length > 0 ? body.toString("utf-8") : "{}") as unknown;
    } catch {
      req.socket.destroy();
      return;
    }
    const seen = {
      path: req.url,
      auth: req.headers["authorization"] ?? null,
      session: req.headers["x-opencode-session"] ?? null,
      user_agent: req.headers["user-agent"] ?? null,
      body: parsed,
    };
    fs.appendFileSync(process.env.FETCH_STUB_LLM_LOG ?? "/dev/null", pyJsonDumps(seen) + "\n", "utf-8");

    let statusText = "200";
    let content = "stub answer";
    try {
      const raw = fs.readFileSync(process.env.FETCH_STUB_LLM ?? "", "utf-8").trim();
      const colon = raw.indexOf(":");
      if (colon >= 0) {
        statusText = raw.slice(0, colon);
        content = raw.slice(colon + 1);
      } else {
        statusText = raw;
        content = "";
      }
    } catch {
      statusText = "200";
      content = "stub answer";
    }
    const status = statusText === "" ? 200 : Number.parseInt(statusText, 10);
    if (status !== 200) {
      answer(res, '{"error":"refused"}', status, "application/json");
      return;
    }
    answer(res, pyJsonDumps({ choices: [{ message: { content } }] }), 200, "application/json");
  });
}

function handleGet(req: http.IncomingMessage, res: http.ServerResponse, port: number): void {
  const path = (req.url ?? "").split("?", 1)[0] ?? "";
  const privateBase = `http://127.0.0.1:${port}`;
  if (path.startsWith("/hop")) {
    redirect(res, "/sub/article");
  } else if (path.startsWith("/bounce")) {
    redirect(res, privateBase + "/private");
  } else if (path.startsWith("/loop")) {
    redirect(res, "/loop");
  } else if (path.startsWith("/json")) {
    answer(res, '{"answer": 42}', 200, "application/json");
  } else if (path.startsWith("/text")) {
    answer(res, "plain text page", 200, "text/plain; charset=utf-8");
  } else if (path.startsWith("/pdf")) {
    answer(res, "%PDF-1.4\n", 200, "application/pdf");
  } else if (path.startsWith("/shell")) {
    answer(res, SHELL);
  } else if (path.startsWith("/jsshell")) {
    answer(res, JS_SHELL);
  } else if (path.startsWith("/empty")) {
    answer(res, EMPTY);
  } else if (path.startsWith("/short")) {
    answer(res, "<html><body><article><p>Hi there.</p></article></body></html>");
  } else if (path.startsWith("/blocked")) {
    answer(res, "<html><body>go away</body></html>", 403);
  } else if (path.startsWith("/bad")) {
    answer(res, "nope", 400);
  } else if (path.startsWith("/noisy")) {
    res.writeHead(400, "x".repeat(400) + " y", { "Content-Length": "0" });
    res.end();
  } else if (path.startsWith("/big")) {
    answer(res, "x".repeat(5000), 200, "text/plain");
  } else if (path.startsWith("/img-hop")) {
    redirect(res, "/image.png");
  } else if (path.startsWith("/image.png")) {
    answer(res, PNG, 200, "image/png");
  } else if (path.startsWith("/private")) {
    answer(res, "<html><body><article><p>private page</p></article></body></html>");
  } else if (
    path.startsWith("/article") ||
    path.startsWith("/sub/article") ||
    path.startsWith("/k%C3%B6ln") ||
    path.startsWith("/a%20b")
  ) {
    answer(res, ARTICLE);
  } else {
    answer(res, "<html><body>no such page</body></html>", 404);
  }
}

const server = http.createServer((req, res) => {
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  if (req.method === "POST") {
    handlePost(req, res);
  } else {
    req.resume();
    handleGet(req, res, port);
  }
});

const port = process.argv[2] !== undefined ? Number.parseInt(process.argv[2], 10) : 0;
server.listen(port, "::", () => {
  const address = server.address();
  console.log(typeof address === "object" && address !== null ? address.port : port);
});
