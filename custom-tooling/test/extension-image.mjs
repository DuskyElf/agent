/**
 * Extension image mapping, tested with a stub service socket. Each case
 * runs the real extensions/custom-tooling.ts in a child node process
 * under a temp state dir, the way extension-fallback.mjs does, so the
 * live socket and the live state dir are never touched.
 *
 * The stub service answers one playwright screenshot call with a text
 * line and an image
 * field. The driver prints the tool result content as JSON. A good image
 * field becomes an image block after the text block. A malformed image
 * field falls back to the text block alone and never throws.
 *
 * Run: node custom-tooling/test/extension-image.mjs
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) {
    pass += 1;
    console.log(`ok ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name} ${detail || ""}`);
  }
}

function findTypebox() {
  const piBin = execFileSync("which", ["pi"], { encoding: "utf-8" }).trim();
  const storeRoot = path.dirname(path.dirname(fs.realpathSync(piBin)));
  const candidates = [
    path.join(storeRoot, "lib", "node_modules", "pi-monorepo", "node_modules", "typebox"),
    path.join(storeRoot, "lib", "node_modules", "typebox"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "build", "index.mjs"))) return candidate;
  }
  const walk = (dir, depth) => {
    if (depth < 0) return null;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name === "typebox" && fs.existsSync(path.join(full, "build", "index.mjs"))) return full;
      if (entry.isDirectory()) {
        const found = walk(full, depth - 1);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(path.join(storeRoot, "lib"), 5);
}

const typebox = findTypebox();
if (!typebox) {
  console.log("FAIL typebox not found under the pi store");
  process.exit(1);
}

const pngBytes = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("playwright-stub-png\n", "utf-8"),
]);
const pngBase64 = pngBytes.toString("base64");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ct-extension-image-"));
try {
  const extDir = path.join(root, "ext");
  fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
  fs.symlinkSync(typebox, path.join(root, "node_modules", "typebox"), "dir");
  fs.mkdirSync(extDir, { recursive: true });
  fs.copyFileSync(path.join(repo, "extensions", "custom-tooling.ts"), path.join(extDir, "custom-tooling.ts"));
  fs.writeFileSync(
    path.join(extDir, "driver.mjs"),
    [
      'import extension from "./custom-tooling.ts";',
      "let tool;",
      "extension({ registerTool(t) { tool = t; } });",
      'const reply = await tool.execute("stub-call", { args: ["playwright", "screenshot"] });',
      "process.stdout.write(JSON.stringify(reply.content) + \"\\n\");",
      "",
    ].join("\n"),
  );

  // The stub service binds one socket under a temp state dir and answers
  // every call with the reply this run wrote for the case.
  const stubService = [
    'import fs from "node:fs";',
    'import net from "node:net";',
    'import path from "node:path";',
    'const dir = process.env.CUSTOM_TOOLING_STATE_DIR;',
    'const reply = fs.readFileSync(process.env.CT_STUB_REPLY, "utf-8");',
    "fs.mkdirSync(dir, { recursive: true });",
    'const server = net.createServer((conn) => { conn.on("data", () => { conn.write(reply + "\\n"); conn.end(); }); });',
    'server.listen(path.join(dir, "custom-tooling.sock"));',
    "setTimeout(() => process.exit(0), 30000);",
    "",
  ].join("\n");
  const stubServicePath = path.join(root, "stub-service.mjs");
  fs.writeFileSync(stubServicePath, stubService);

  function runCase(name, replyObject) {
    const caseDir = path.join(root, name);
    const stateDir = path.join(caseDir, "state");
    const replyPath = path.join(caseDir, "reply.json");
    fs.mkdirSync(caseDir, { recursive: true });
    fs.writeFileSync(replyPath, JSON.stringify(replyObject));
    const env = {
      ...process.env,
      CUSTOM_TOOLING_STATE_DIR: stateDir,
      CT_STUB_REPLY: replyPath,
    };
    const stub = spawn(process.execPath, [stubServicePath], { env, stdio: "ignore" });
    try {
      const sock = path.join(stateDir, "custom-tooling.sock");
      for (let attempt = 0; attempt < 50 && !fs.existsSync(sock); attempt++) {
        execFileSync("sleep", ["0.1"]);
      }
      const result = spawnSync(process.execPath, [path.join(extDir, "driver.mjs")], {
        env,
        encoding: "utf-8",
        timeout: 60000,
      });
      let content = null;
      try {
        content = JSON.parse((result.stdout || "").trim().split("\n").pop());
      } catch {
        content = null;
      }
      return { result, content };
    } finally {
      stub.kill("SIGKILL");
    }
  }

  // Good image field: text block first, image block second, bytes exact.
  {
    const { result, content } = runCase("good", {
      ok: true,
      text: `/tmp/playwright/out/screenshot-20261217-134500-1234.png (${pngBytes.length} bytes)`,
      image: { data: pngBase64, mimeType: "image/png" },
    });
    check(
      "image reply becomes a text block and an image block",
      result.status === 0 &&
        Array.isArray(content) &&
        content.length === 2 &&
        content[0].type === "text" &&
        content[0].text.includes(`${pngBytes.length} bytes`) &&
        content[1].type === "image" &&
        content[1].mimeType === "image/png" &&
        content[1].data === pngBase64 &&
        Buffer.from(content[1].data, "base64").equals(pngBytes),
      `status=${result.status} stdout=${result.stdout} stderr=${result.stderr}`,
    );
  }

  // Malformed image field: text alone, no throw, no image block.
  {
    const { result, content } = runCase("bad-data", {
      ok: true,
      text: "plain answer",
      image: { data: 12345, mimeType: "image/png" },
    });
    check(
      "malformed image data falls back to text alone",
      result.status === 0 &&
        Array.isArray(content) &&
        content.length === 1 &&
        content[0].type === "text" &&
        content[0].text === "plain answer",
      `status=${result.status} stdout=${result.stdout} stderr=${result.stderr}`,
    );
  }

  // Non-image mime type: text alone.
  {
    const { result, content } = runCase("bad-mime", {
      ok: true,
      text: "plain answer",
      image: { data: pngBase64, mimeType: "text/plain" },
    });
    check(
      "non-image mime type falls back to text alone",
      result.status === 0 &&
        Array.isArray(content) &&
        content.length === 1 &&
        content[0].type === "text" &&
        content[0].text === "plain answer",
      `status=${result.status} stdout=${result.stdout} stderr=${result.stderr}`,
    );
  }

  // No image field: today's text only shape is unchanged.
  {
    const { result, content } = runCase("none", { ok: true, text: "stub service" });
    check(
      "no image field keeps the text only shape",
      result.status === 0 &&
        Array.isArray(content) &&
        content.length === 1 &&
        content[0].type === "text" &&
        content[0].text === "stub service",
      `status=${result.status} stdout=${result.stdout} stderr=${result.stderr}`,
    );
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\npass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
