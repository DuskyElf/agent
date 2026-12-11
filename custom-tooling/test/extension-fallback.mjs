/**
 * Extension fallback spawn choice, tested with a stub systemctl, a stub
 * gcroot wrapper, and a stub plain service. Each case runs the real
 * extensions/custom-tooling.ts in a child node process under a fake HOME,
 * so the live socket and the live state dir are never touched.
 *
 * Run: node custom-tooling/test/extension-fallback.mjs
 */
import { execFileSync, spawnSync } from "node:child_process";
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

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ct-extension-fallback-"));
try {
  // The extension under test, copied fresh, with its one runtime import
  // (typebox) linked from the pi install. Its sibling service path points
  // at a stub plain service that records being spawned.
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
      'const reply = await tool.execute("stub-call", { args: ["zk", "list", "-n", "1"] });',
      "process.stdout.write(reply.content[0].text + \"\\n\");",
      "",
    ].join("\n"),
  );
  const stubService = [
    'import fs from "node:fs";',
    'import net from "node:net";',
    'import os from "node:os";',
    'import path from "node:path";',
    'fs.writeFileSync(path.join(os.homedir(), "plain-spawned"), "spawned\\n");',
    'const dir = process.env.CUSTOM_TOOLING_STATE_DIR || path.join(os.homedir(), ".pi", "agent", ".tmp", "custom-tooling");',
    "fs.mkdirSync(dir, { recursive: true });",
    'const server = net.createServer((conn) => { conn.on("data", () => { conn.write(JSON.stringify({ ok: true, text: "stub service" }) + "\\n"); conn.end(); }); });',
    'server.listen(path.join(dir, "custom-tooling.sock"));',
    "setTimeout(() => process.exit(0), 5000);",
    "",
  ].join("\n");
  const stubServiceDir = path.join(root, "custom-tooling", "src");
  fs.mkdirSync(stubServiceDir, { recursive: true });
  fs.writeFileSync(path.join(stubServiceDir, "service.ts"), stubService);

  function fakeHome(caseName) {
    const home = path.join(root, caseName, "home");
    fs.mkdirSync(home, { recursive: true });
    return home;
  }

  function stubSystemctl(caseName) {
    const dir = path.join(root, caseName, "bin");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "systemctl"),
      '#!/bin/sh\nprintf "called\\n" >> "$HOME/systemctl-called"\nprintf "%s\\n" "$CT_STUB_UNIT_STATE"\n[ "$CT_STUB_UNIT_STATE" = "active" ] && exit 0\nexit 3\n',
    );
    fs.chmodSync(path.join(dir, "systemctl"), 0o755);
    return dir;
  }

  function runDriver(caseName, unitState, extraEnv) {
    const home = fakeHome(caseName);
    const env = { ...process.env, HOME: home };
    delete env.CUSTOM_TOOLING_STATE_DIR;
    delete env.CUSTOM_TOOLING_SERVICE;
    env.PATH = `${stubSystemctl(caseName)}:${process.env.PATH}`;
    env.CT_STUB_UNIT_STATE = unitState;
    Object.assign(env, extraEnv(home));
    const result = spawnSync(process.execPath, [path.join(extDir, "driver.mjs")], {
      env,
      encoding: "utf-8",
      timeout: 60000,
    });
    return { home, result };
  }

  // Unit active: the fallback must consult systemctl, spawn nothing, and
  // report the service as not answering at the fake live socket.
  {
    const { home, result } = runDriver("owned", "active", () => ({}));
    const socket = path.join(home, ".pi", "agent", ".tmp", "custom-tooling", "custom-tooling.sock");
    check("owned: systemctl consulted", fs.existsSync(path.join(home, "systemctl-called")), result.stderr);
    check("owned: plain service not spawned", !fs.existsSync(path.join(home, "plain-spawned")));
    check("owned: no socket bound", !fs.existsSync(socket));
    check(
      "owned: refusal names the fake socket",
      result.status === 0 && (result.stdout || "").includes(`not answering at ${socket}`),
      `status=${result.status} stdout=${result.stdout} stderr=${result.stderr}`,
    );
  }

  // Unit inactive and wrapper installed: the fallback spawns the wrapper,
  // never the plain service.
  {
    const { home, result } = runDriver("wrapper", "inactive", (homeDir) => {
      const unitDir = path.join(homeDir, ".config", "systemd", "user");
      fs.mkdirSync(unitDir, { recursive: true });
      fs.writeFileSync(path.join(unitDir, "custom-tooling.service"), "[Unit]\n");
      const wrapperDir = path.join(homeDir, ".local", "state", "nix", "gcroots", "pi-tools");
      fs.mkdirSync(wrapperDir, { recursive: true });
      const wrapper = path.join(wrapperDir, "custom-tooling-service");
      fs.writeFileSync(wrapper, '#!/bin/sh\nprintf "spawned\\n" > "$HOME/wrapper-spawned"\nexit 0\n');
      fs.chmodSync(wrapper, 0o755);
      return {};
    });
    const socket = path.join(home, ".pi", "agent", ".tmp", "custom-tooling", "custom-tooling.sock");
    check("wrapper: systemctl consulted", fs.existsSync(path.join(home, "systemctl-called")), result.stderr);
    check("wrapper: gcroot wrapper spawned", fs.existsSync(path.join(home, "wrapper-spawned")));
    check("wrapper: plain service not spawned", !fs.existsSync(path.join(home, "plain-spawned")));
    check("wrapper: no plain socket bound", !fs.existsSync(socket));
  }

  // Temp state dir: the plain spawn still works, and systemctl is not
  // consulted, because the temp socket cannot be the live one.
  {
    const stateDir = path.join(root, "temp", "state");
    const { home, result } = runDriver("temp", "active", () => ({
      CUSTOM_TOOLING_STATE_DIR: stateDir,
    }));
    check("temp: stub plain service spawned", fs.existsSync(path.join(home, "plain-spawned")), result.stderr);
    check("temp: systemctl not consulted", !fs.existsSync(path.join(home, "systemctl-called")));
    check(
      "temp: stub service answered",
      result.status === 0 && (result.stdout || "").includes("stub service"),
      `status=${result.status} stdout=${result.stdout} stderr=${result.stderr}`,
    );
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\npass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
