/**
 * jail-tools test harness. Mocks the small slice of ExtensionAPI the
 * extension uses, loads it from a temporary run dir, and drives the tools the
 * way Pi would. Each mode covers one scenario; test.sh asserts the output.
 */
import fs from "node:fs";
import path from "node:path";

const RUN_DIR = process.env.JT_RUN_DIR;
if (!RUN_DIR) {
  process.stderr.write("JT_RUN_DIR is required\n");
  process.exit(2);
}
const MODE = process.argv[2] || "main";
const MARKER = process.env.JT_MARKER || "";
const FAKE_KEY = process.env.JT_FAKE_KEY || "";
const OUTSIDE = process.env.JT_OUTSIDE || "";
const REMOTE_URL = process.env.JT_REMOTE_URL || "";
const SSH_PORT = process.env.JT_SSH_PORT || "";
const TOKEN_ENV = process.env.JT_BOT_TOKEN_ENV || "ORCA_AGENT_LAUNCH_TOKEN";
const TOKEN_VALUE = process.env.JT_TOKEN_VALUE || "";
if (TOKEN_VALUE) process.env[TOKEN_ENV] = TOKEN_VALUE;

const tools = new Map();
const handlers = {};
const notices = [];
const statuses = [];
const ui = {
  setStatus: (key, value) => statuses.push(`${key}=${value}`),
  notify: (message, level) => notices.push(`${level}:${message}`),
};
const pi = {
  registerTool(tool) {
    tools.set(tool.name, tool);
  },
  on(event, fn) {
    (handlers[event] ||= []).push(fn);
  },
  ui,
};
const ctx = { cwd: process.cwd(), ui };

async function call(name, params, signal) {
  const tool = tools.get(name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.execute(`test-${name}`, params, signal, undefined, ctx);
}

function text(result) {
  return result?.content?.map((c) => c.text || "").join("\n") ?? String(result);
}

async function emit(event) {
  const out = [];
  for (const fn of handlers[event] || []) out.push(await fn({}, ctx));
  return out;
}

async function expectReject(label, fn) {
  try {
    const result = await fn();
    console.log(`${label}: UNEXPECTED SUCCESS ${JSON.stringify(text(result)).slice(0, 120)}`);
  } catch (error) {
    console.log(`${label}: ${error.message}`);
  }
}

const mod = await import(path.join(RUN_DIR, "index.ts"));
await mod.default(pi);

function agentMode() {
  const status = statuses.filter((entry) => entry.startsWith("jail-tools=jail: up agent=")).pop();
  return status ? status.slice(status.indexOf("agent=") + 6) : "none";
}
function passthroughFlag() {
  return statuses.includes("jail-tools=passthrough");
}

if (MODE === "fail") {
  console.log("=== forced jail failure never falls back ===");
  await expectReject("session_start rejected", () => emit("session_start"));
  await expectReject("read rejected", () => call("read", { path: MARKER }));
  await expectReject("bash rejected", () => call("bash", { command: `cat ${JSON.stringify(MARKER)}` }));
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "worktree") {
  console.log("=== linked worktree runs git inside the jail ===");
  const gitDir = process.env.JT_GIT_DIR || "";
  const commonDir = process.env.JT_COMMON_DIR || "";
  await emit("session_start");
  console.log(`agent mode: ${agentMode()}`);
  const bound = await call("bash", {
    command: `for d in ${JSON.stringify(gitDir)} ${JSON.stringify(commonDir)}; do test -d "$d" && echo "BOUND $d"; done`,
  });
  console.log(`git dir binds: ${text(bound).trim().replace(/\n/g, ",")}`);
  const changed = await call("bash", { command: "echo jailed >> /workspace/f && git -C /workspace status --short" });
  console.log(`worktree change: ${text(changed).trim()}`);
  const commit = await call("bash", {
    command:
      "git -C /workspace add f && " +
      "git -C /workspace -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m jailed",
  });
  console.log(`worktree commit: ${text(commit).trim().replace(/\n/g, ",")}`);
  const log = await call("bash", { command: "git -C /workspace log -1 --pretty=%s" });
  console.log(`worktree log: ${text(log).trim()}`);
  const commonConfig = await call("read", { path: path.join(commonDir, "config") });
  console.log(`common dir read: ${text(commonConfig).trim().split("\n")[0]}`);
  const guestGitDir = process.env.JT_GUEST_GIT_DIR || "";
  if (guestGitDir) {
    try {
      const guestHead = await call("read", { path: path.join(guestGitDir, "HEAD") });
      console.log(`guest git read: ${text(guestHead).trim().split("\n")[0]}`);
    } catch (error) {
      console.log(`guest git read: ${error.message}`);
    }
  }
  const guestCommonDir = process.env.JT_GUEST_COMMON_DIR || "";
  if (guestCommonDir) {
    try {
      const guestConfig = await call("read", { path: path.join(guestCommonDir, "config") });
      console.log(`guest common read: ${text(guestConfig).trim().split("\n")[0]}`);
    } catch (error) {
      console.log(`guest common read: ${error.message}`);
    }
  }
  await expectReject("outside marker", () => call("read", { path: MARKER }));
  await expectReject("outside grep", () => call("grep", { pattern: "OUTSIDE_SENTINEL", path: OUTSIDE }));
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "skills") {
  console.log("=== skills bind is read-only and scoped to the skills dir ===");
  await emit("session_start");
  console.log(`agent mode: ${agentMode()}`);
  const skill = await call("read", { path: process.env.JT_SKILL_FILE || "" });
  console.log(`skill read: ${text(skill).trim().split("\n")[0]}`);
  const ref = await call("read", { path: process.env.JT_SKILL_REF || "" });
  console.log(`skill ref read: ${text(ref).trim().split("\n")[0]}`);
  await expectReject("skill write", () =>
    call("write", { path: process.env.JT_SKILL_FILE || "", content: "bad\n" }),
  );
  await expectReject("agent root read", () => call("read", { path: process.env.JT_AGENT_ROOT_FILE || "" }));
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "resolv") {
  console.log("=== resolv.conf bind ===");
  await emit("session_start");
  console.log(`agent mode: ${agentMode()}`);
  const viaBash = await call("bash", {
    command: "test -f /etc/resolv.conf && cat /etc/resolv.conf || echo NOFILE",
  });
  console.log(`resolv bash: ${text(viaBash).trim().replace(/\n/g, ",")}`);
  try {
    const viaRead = await call("read", { path: "/etc/resolv.conf" });
    console.log(`resolv read: ${text(viaRead).trim().replace(/\n/g, ",")}`);
  } catch (error) {
    console.log(`resolv read: ${error.message}`);
  }
  const resolvHostPath = process.env.JT_RESOLV_HOST || "";
  if (resolvHostPath) {
    try {
      const viaHostRead = await call("read", { path: resolvHostPath });
      console.log(`resolv host read: ${text(viaHostRead).trim().replace(/\n/g, ",")}`);
    } catch (error) {
      console.log(`resolv host read: ${error.message}`);
    }
  }
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "start-ok") {
  console.log("=== jail starts ===");
  await emit("session_start");
  console.log(`agent mode: ${agentMode()}`);
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "worktree-bad") {
  console.log("=== unresolvable gitfile stays a policy error ===");
  await expectReject("session_start", () => emit("session_start"));
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "gate") {
  console.log("=== token gate ===");
  await emit("session_start");
  console.log(`agent mode: ${agentMode()}`);
  console.log(`passthrough flag: ${passthroughFlag()}`);
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "passthrough") {
  console.log("=== passthrough needs realpath and the bot token ===");
  await emit("session_start");
  const marker = await call("read", { path: MARKER });
  console.log(`marker: ${text(marker).trim()}`);
  const bang = await emit("user_bash");
  console.log(`user_bash local: ${bang[0] === undefined}`);
  console.log(`passthrough flag: ${passthroughFlag()}`);
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "fallback") {
  console.log("=== passphrase-protected key falls back to the shared agent ===");
  await emit("session_start");
  console.log(`agent mode: ${agentMode()}`);
  const sock = await call("bash", { command: "printf '%s' \"$SSH_AUTH_SOCK\"" });
  console.log(`agent socket: ${text(sock).trim()}`);
  const list = await call("bash", { command: "ssh-add -L | wc -l" });
  console.log(`shared identities visible: ${text(list).trim()}`);
  const warning = notices.find((n) => n.startsWith("warning:"));
  console.log(`warning: ${warning ? warning.slice(8) : "NONE"}`);
  await emit("session_shutdown");
  process.exit(0);
}

console.log("=== jailed files, grep, find, write and edit ===");
await expectReject("read fake key", () => call("read", { path: FAKE_KEY }));
await expectReject("read outside marker", () => call("read", { path: MARKER }));
await expectReject("grep outside", () => call("grep", { pattern: "OUTSIDE_SENTINEL", path: OUTSIDE }));
await expectReject("find outside", () => call("find", { pattern: "*", path: OUTSIDE }));
await expectReject("symlink escape", () => call("read", { path: "escape-link" }));
await expectReject("symlink child escape", () => call("read", { path: "escape-link/new" }));

await emit("session_start");
console.log(`agent mode: ${agentMode()}`);
const sock = await call("bash", { command: "printf '%s' \"$SSH_AUTH_SOCK\"" });
console.log(`agent socket: ${text(sock).trim()}`);
const identities = await call("bash", { command: "ssh-add -L | wc -l" });
console.log(`dedicated identities: ${text(identities).trim()}`);
const noLeak = await call("bash", {
  command: `if [ -n "$JAIL_TEST_SECRET" ]; then echo LEAK; else echo NO_LEAK; fi`,
});
console.log(`host secret: ${text(noLeak).trim()}`);

console.log(text(await call("write", { path: "ops.txt", content: "alpha\n" })).trim());
const edited = await call("edit", { path: "ops.txt", edits: [{ oldText: "alpha", newText: "beta" }] });
console.log(`edit: ${text(edited).trim()}`);
const readBack = await call("read", { path: "ops.txt" });
console.log(`read back: ${text(readBack).trim()}`);

console.log("=== hand-written daemon grep ===");
const grep = await call("grep", { pattern: "beta", path: ".", literal: true });
console.log(`grep hit: ${text(grep).trim()}`);
const grepNone = await call("grep", { pattern: "NOT_PRESENT_TOKEN", path: ".", literal: true });
console.log(`grep none: ${text(grepNone).trim()}`);
const grepCase = await call("grep", { pattern: "BETA", path: ".", ignoreCase: true });
console.log(`grep ignoreCase: ${text(grepCase).trim()}`);

console.log("=== find and ls go through the daemon ===");
const found = await call("find", { pattern: "ops.txt", path: "." });
console.log(`find hit: ${text(found).trim().split("\n")[0]}`);
const listed = await call("bash", { command: "ls -1 /home/duskyelf/.ssh | sort" });
console.log(`guest ssh files: ${text(listed).trim().replace(/\n/g, ",")}`);

console.log("=== background jobs survive, are capped, and are cleaned up ===");
const start = await call("bash", {
  command: "sleep 60 >/workspace/bg.out 2>&1 & echo $! > /workspace/bg.pid; echo started",
});
console.log(`bg start: ${text(start).trim()}`);
const alive = await call("bash", {
  command: `pid=$(cat /workspace/bg.pid); if kill -0 "$pid" 2>/dev/null; then echo "ALIVE $pid"; else echo DEAD; fi`,
});
console.log(`bg check: ${text(alive).trim()}`);
const cap = [];
for (let i = 0; i < 20; i++) {
  cap.push(call("bash", { command: "sleep 3" }).catch((error) => `CAP:${error.message}`));
}
const capResults = await Promise.all(cap);
console.log(`cap rejections: ${capResults.filter((r) => String(r).startsWith("CAP:")).length}`);

console.log("=== user_bash uses the jail backend ===");
const bang = await emit("user_bash");
const ops = bang.flat().find((v) => v?.operations)?.operations;
const sink = [];
const bangResult = await ops.exec("pwd && echo --- && ls -1 /home/duskyelf/.ssh", "/workspace", {
  onData: (chunk) => sink.push(chunk.toString("utf8")),
});
console.log(`user_bash output: ${sink.join("").trim().replace(/\n/g, ",")}`);
console.log(`user_bash exit: ${bangResult.exitCode}`);

const controller = new AbortController();
setTimeout(() => controller.abort(), 300);
const abortSink = [];
await expectReject("abort", () =>
  ops.exec("echo first; sleep 30; echo second", "/workspace", {
    onData: (chunk) => abortSink.push(chunk.toString("utf8")),
    signal: controller.signal,
  }),
);
console.log(`abort stream: ${JSON.stringify(abortSink.join(""))}`);

console.log("=== actual SSH push path, dry-run writes nothing ===");
const push = await call("bash", {
  command: `GIT_SSH_COMMAND="ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o BatchMode=yes -p ${SSH_PORT}" git -C /workspace push --dry-run ${JSON.stringify(REMOTE_URL)} HEAD:refs/heads/main 2>&1`,
  timeout: 30,
});
console.log(`push output: ${text(push).trim().replace(/\n/g, ",")}`);
console.log(`push exit: ${/Command exited with code/.test(text(push)) ? "nonzero" : "0"}`);

await emit("session_shutdown");
console.log("shutdown complete");
