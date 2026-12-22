/**
 * jail-tools test harness. Mocks the small slice of ExtensionAPI the
 * extension uses, loads it from a temporary run dir, and drives the tools the
 * way Pi would. Each mode covers one scenario; test.sh asserts the output.
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";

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
const BOT_ID_ENV = process.env.JT_BOT_ID_ENV || "ORCA_BOT_ID";
const BOT_ID_VALUE = process.env.JT_BOT_ID_VALUE || "";
if (BOT_ID_VALUE) process.env[BOT_ID_ENV] = BOT_ID_VALUE;
const ORCA_BOT_TOKEN_VALUE = process.env.JT_ORCA_BOT_TOKEN_VALUE || "";
if (ORCA_BOT_TOKEN_VALUE) process.env.ORCA_BOT_TOOLS_TOKEN = ORCA_BOT_TOKEN_VALUE;
const TERMINAL_HANDLE_VALUE = process.env.JT_TERMINAL_HANDLE || "";
if (TERMINAL_HANDLE_VALUE) process.env.ORCA_TERMINAL_HANDLE = TERMINAL_HANDLE_VALUE;
const OWN_TASK_VALUE = process.env.JT_OWN_TASK_ID || "";
if (OWN_TASK_VALUE) process.env.JAIL_TOOLS_OWN_TASK_ID = OWN_TASK_VALUE;
// Hermetic ardia fact for direct harness runs: every mode except
// ardiabrowser assumes host resolution finds no shared Ardia
// instance, so pin both overrides at paths that do not exist.
// test.sh exports the same pin; the ardiabrowser mode sets its own
// dummy fixture through the environment and is exempt.
if (MODE !== "ardiabrowser" && MODE !== "ardialate" && MODE !== "ardiacold" && MODE !== "botardia" && MODE !== "botardia-stale") {
  process.env.JAIL_TOOLS_ARDIA_BIN = "/nonexistent/jail-tools-test/ardia-bin/ardia";
  process.env.JAIL_TOOLS_ARDIA_DATA_DIR = "/nonexistent/jail-tools-test/ardia-shared";
  process.env.JAIL_TOOLS_ARDIA_APP_BIN = "/nonexistent/jail-tools-test/ardia-app/ardia";
}

const tools = new Map();
const commands = new Map();
const messages = [];
const entries = [];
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
  registerCommand(name, opts) {
    commands.set(name, opts);
  },
  sendMessage(message, options) {
    messages.push({ message, options });
  },
  appendEntry(customType, data) {
    entries.push({ type: "custom", customType, data });
  },
  on(event, fn) {
    (handlers[event] ||= []).push(fn);
  },
  ui,
};
let branchOverride = null;
const jtConfig = await import(path.join(RUN_DIR, "config.ts"));
const WORKER_BOTH_AGENT_LABELS = [
  ...jtConfig.PROFILES.worker.defaultLabels.filter((label) => label !== "jail-channel"),
  jtConfig.PROFILES.worker.agentLabels.shared,
  "jail-channel",
];
function presetBranch(labels, profileKey = "worker") {
  // Branch override, not an appended entry, so entry counts in the
  // failrestart and widen modes still measure only real edits.
  branchOverride = [{ type: "custom", customType: "jail-perms-state", data: { selection: labels, profileKey } }];
}
const ctx = {
  cwd: process.env.JT_CTX_CWD || process.cwd(),
  ui,
  waitForIdle: async () => {},
  sessionManager: {
    getBranch: () => (branchOverride === null ? [...entries] : [...branchOverride]),
    getEntries: () => (branchOverride === null ? [...entries] : [...branchOverride]),
  },
};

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

async function runCommand(name, args = "") {
  const command = commands.get(name);
  if (!command) throw new Error(`no command ${name}`);
  return command.handler(args, ctx);
}

async function emitInput(text) {
  const out = [];
  for (const fn of handlers.input || []) out.push(await fn({ text, source: "rpc" }, ctx));
  return out;
}

function lastMessage() {
  return messages[messages.length - 1]?.message;
}

function lastMessageText() {
  return lastMessage()?.content ?? "";
}

function lastDetails() {
  return lastMessage()?.details ?? {};
}

function completions(name, prefix) {
  return commands.get(name)?.getArgumentCompletions?.(prefix)?.map((item) => item.value) ?? [];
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
  if (!status) return "none";
  const rest = status.slice(status.indexOf("agent=") + 6);
  return rest.split(" ")[0];
}

function unitCount() {
  const status = statuses.filter((entry) => entry.includes("units=")).pop();
  return status ? status.slice(status.indexOf("units=") + 6) : "none";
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
  const configWrite = await call("bash", { command: `echo PROTECTED_MARKER >> ${JSON.stringify(path.join(commonDir, "config"))}` });
  console.log(`worktree config write: ${text(configWrite).trim().replace(/\n/g, ",")}`);
  const hookWrite = await call("bash", { command: `echo evil > ${JSON.stringify(path.join(commonDir, "hooks", "evil-hook"))}` });
  console.log(`worktree hook write: ${text(hookWrite).trim().replace(/\n/g, ",")}`);
  const gitfileWrite = await call("bash", { command: "echo evil > /workspace/.git" });
  console.log(`worktree gitfile write: ${text(gitfileWrite).trim().replace(/\n/g, ",")}`);
  const mvGitfile = await call("bash", { command: "mv /workspace/.git /workspace/.git2" });
  console.log(`worktree gitfile mv: ${text(mvGitfile).trim().replace(/\n/g, ",")}`);
  const commondirWrite = await call("bash", { command: `echo evil > ${JSON.stringify(path.join(gitDir, "commondir"))}` });
  console.log(`worktree commondir write: ${text(commondirWrite).trim().replace(/\n/g, ",")}`);
  const gitdirWrite = await call("bash", { command: `echo evil > ${JSON.stringify(path.join(gitDir, "gitdir"))}` });
  console.log(`worktree gitdir write: ${text(gitdirWrite).trim().replace(/\n/g, ",")}`);
  const worktreeConfigWrite = await call("bash", { command: `echo PROTECTED_MARKER >> ${JSON.stringify(path.join(commonDir, "config.worktree"))}` });
  console.log(`worktree config.worktree write: ${text(worktreeConfigWrite).trim().replace(/\n/g, ",")}`);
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

if (MODE === "gitprotect") {
  console.log("=== normal repo git config and hooks stay protected ===");
  if (process.env.JT_NO_GIT_GRANT === "1") {
    presetBranch(WORKER_BOTH_AGENT_LABELS.filter((label) => label !== "git-rw"));
  }
  await emit("session_start");
  console.log(`agent mode: ${agentMode()}`);
  const changed = await call("bash", { command: "printf 'protected\\n' > /workspace/g.txt && git -C /workspace add g.txt && git -C /workspace -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m protected && git -C /workspace log -1 --pretty=%s && git -C /workspace status --short" });
  console.log(`normal repo commit: ${text(changed).trim().replace(/\n/g, ",")}`);
  const configWrite = await call("bash", { command: "echo PROTECTED_MARKER >> /workspace/.git/config" });
  console.log(`normal config write: ${text(configWrite).trim().replace(/\n/g, ",")}`);
  const mvGit = await call("bash", { command: "mv /workspace/.git /workspace/.git2" });
  console.log(`normal gitdir mv: ${text(mvGit).trim().replace(/\n/g, ",")}`);
  const commondirCreate = await call("bash", { command: "printf '/workspace/evilcommon\\n' > /workspace/.git/commondir" });
  console.log(`normal commondir create: ${text(commondirCreate).trim().replace(/\n/g, ",")}`);
  const worktreeCreate = await call("bash", { command: "printf 'evil\\n' > /workspace/.git/config.worktree" });
  console.log(`normal config.worktree create: ${text(worktreeCreate).trim().replace(/\n/g, ",")}`);
  const hookWrite = await call("bash", { command: "echo evil > /workspace/.git/hooks/evil-hook" });
  console.log(`normal hook write: ${text(hookWrite).trim().replace(/\n/g, ",")}`);
  const hookAppend = await call("bash", { command: "echo PROTECTED_MARKER >> /workspace/.git/hooks/pre-commit" });
  console.log(`normal hook append: ${text(hookAppend).trim().replace(/\n/g, ",")}`);
  const worktreeConfigWrite = await call("bash", { command: "echo PROTECTED_MARKER >> /workspace/.git/config.worktree" });
  console.log(`normal config.worktree write: ${text(worktreeConfigWrite).trim().replace(/\n/g, ",")}`);
  try {
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["-C", process.cwd(), "status", "--porcelain"], { encoding: "utf8" });
    console.log("host git while jail alive: ok");
  } catch (error) {
    console.log(`host git while jail alive: failed ${String(error?.stderr || error?.message || error).split("\n")[0]}`);
  }
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "ownartifacts") {
  console.log("=== owned placeholder artifacts survive user touches, ours clean up ===");
  await emit("session_start");
  console.log(`agent mode: ${agentMode()}`);
  const cwd = process.cwd();
  fs.appendFileSync(path.join(cwd, ".git", "commondir"), "user\n");
  fs.writeFileSync(path.join(cwd, ".git", "config.worktree"), "user\n");
  fs.writeFileSync(path.join(cwd, ".git", "hooks", "user-note"), "user\n");
  fs.rmSync(path.join(cwd, ".git", "gitdir"));
  fs.writeFileSync(path.join(cwd, ".git", "gitdir"), "");
  console.log("host touches done");
  const guest = await call("bash", { command: "echo evil > /workspace/.git/commondir; echo evil > /workspace/.git/gitdir; echo evil > /workspace/.git/hooks/evil-hook" });
  console.log(`guest placeholder writes: ${text(guest).trim().replace(/\n/g, ",")}`);
  await emit("session_shutdown");
  const kept = (name) => fs.existsSync(path.join(cwd, ".git", name));
  console.log(`after shutdown commondir kept: ${kept("commondir")}`);
  console.log(`after shutdown config.worktree kept: ${kept("config.worktree")}`);
  console.log(`after shutdown gitdir kept: ${kept("gitdir")}`);
  console.log(`after shutdown hooks user-note kept: ${kept(path.join("hooks", "user-note"))}`);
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
  await runCommand("jail", "");
  console.log(`identity kind: ${lastDetails().identityKind}`);
  console.log(`identity label: ${lastDetails().identityLabel}`);
  console.log(`identity line: ${(lastMessageText().match(/Identity:.*/g) || []).join(",")}`);
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "ownretry") {
  console.log("=== own task lookup retries after a transient null ===");
  const tool = tools.get("worker_report");
  console.log(`worker_report present: ${tool !== undefined}`);
  if (tool) {
    await expectReject("first report unresolved", () =>
      call("worker_report", { task_id: "task_abc123", status: "completed", report: "done" }),
    );
    const second = await call("worker_report", { task_id: "task_abc123", status: "completed", report: "done" });
    console.log(`second report: ${text(second).trim()}`);
  }
  process.exit(0);
}

if (MODE === "workerreport") {
  console.log("=== worker_report gate and host-side call ===");
  const tool = tools.get("worker_report");
  console.log(`worker_report present: ${tool !== undefined}`);
  if (tool) {
    await expectReject("bad task id", () => call("worker_report", { task_id: "bad", status: "completed", report: "done" }));
    await expectReject("bad status", () => call("worker_report", { task_id: "task_abc123", status: "done", report: "done" }));
    await expectReject("empty report", () => call("worker_report", { task_id: "task_abc123", status: "completed", report: "" }));
    await expectReject("over-cap report", () => call("worker_report", { task_id: "task_abc123", status: "completed", report: "x".repeat(12001) }));
    const good = await call("worker_report", { task_id: "task_abc123", status: "blocked", report: "waiting on input" });
    console.log(`good report: ${text(good).trim()}`);
    await expectReject("mismatched task", () => call("worker_report", { task_id: "task_other999", status: "completed", report: "done" }));
    const dash = await call("worker_report", { task_id: "task_abc123", status: "completed", report: "--minustwo words" });
    console.log(`dash report: ${text(dash).trim()}`);
  }
  process.exit(0);
}

if (MODE === "pathprobe") {
  console.log("=== guest PATH from the two Nix profiles ===");
  await emit("session_start");
  const probe = await call("bash", { command: "printf '%s' \"$PATH\"" });
  console.log(`guest path: ${text(probe).trim()}`);
  const ca = await call("bash", { command: "test -f /etc/ssl/certs/ca-certificates.crt && echo CA_BOUND || echo NO_CA" });
  console.log(`ca probe: ${text(ca).trim()}`);
  const lang = await call("bash", { command: "printf '%s' \"$LANG\"" });
  console.log(`guest lang: ${text(lang).trim()}`);
  const tmp = await call("bash", { command: "while read -r l; do case \"$l\" in *\" /tmp \"*) printf %s \"$l\";; esac; done < /proc/mounts" });
  console.log(`tmp probe: ${text(tmp).trim().replace(/\n/g, ",")}`);
  const gitbinds = await call("bash", { command: "test -f /jail-tools/gitbinds.ts && echo GITBINDS_BOUND || echo NO_GITBINDS" });
  console.log(`gitbinds probe: ${text(gitbinds).trim()}`);
  await expectReject("big read", () => call("read", { path: process.env.JT_BIG_FILE || "" }));
  const binGrep = await call("grep", { pattern: "BINNEEDLE", path: ".", literal: true });
  console.log(`binary grep probe: ${text(binGrep).trim().replace(/\n/g, ",")}`);
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "puckenv") {
  console.log("=== puck pds env single-file bind ===");
  await emit("session_start");
  console.log(`agent mode: ${agentMode()}`);
  console.log(`passthrough flag: ${passthroughFlag()}`);
  const guestPath = process.env.JT_PUCK_ENV_GUEST || "";
  const viaBash = await call("bash", {
    command: `test -f ${JSON.stringify(guestPath)} && cat ${JSON.stringify(guestPath)} || echo NOFILE; (echo puck-write-probe >> ${JSON.stringify(guestPath)}) 2>/dev/null && echo WRITE_OK || echo WRITE_FAIL`,
  });
  console.log(`puck env bash: ${text(viaBash).trim().replace(/\n/g, ",")}`);
  try {
    const viaRead = await call("read", { path: guestPath });
    console.log(`puck env read: ${text(viaRead).trim().split("\n")[0]}`);
  } catch (error) {
    console.log(`puck env read: ${error.message}`);
  }
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "bot") {
  console.log("=== bot identity runs jailed under the bot profile ===");
  await emit("session_start");
  console.log(`agent mode: ${agentMode()}`);
  console.log(`passthrough flag: ${passthroughFlag()}`);
  await runCommand("jail", "");
  console.log(`jail view identity kind: ${lastDetails().identityKind}`);
  console.log(`jail view identity label: ${lastDetails().identityLabel}`);
  console.log(`jail view passthrough: ${lastDetails().passthrough}`);
  console.log(`jail view selection: ${JSON.stringify(lastDetails().selection)}`);
  console.log(`jail view locked units: ${(lastDetails().lockedUnits || []).join(", ")}`);
  console.log(`jail view source label: ${lastDetails().sourceLabel}`);
  console.log(`jail view workspace line: ${(lastMessageText().match(/Workspace:.*/g) || []).join(",")}`);
  console.log(`jail view passthrough row: ${(lastMessageText().match(/superbot-passthrough[^\n]*/g) || []).join(",")}`);
  console.log(`jail view workspace row: ${(lastMessageText().match(/workspace-rw[^\n]*/g) || []).join(",")}`);
  await runCommand("jail", "superbot-passthrough");
  console.log(`jail view unit superbot-passthrough: ${lastMessageText().trim().replace(/\n/g, ",")}`);
  await runCommand("jail-edit", "toggle superbot-passthrough --dry-run");
  console.log(`jail edit bot passthrough toggle: ${lastMessageText().trim().replace(/\n/g, ",")}`);
  await runCommand("jail-edit", "menu");
  await emitInput("16"); // passthrough is row 16, after puck-pds-env-ro at 15 and ardia-browser at 14
  console.log(`jail edit bot passthrough menu row: ${(lastMessageText().match(/superbot-passthrough[^\n]*/g) || []).join(",")}`);
  await emitInput("done");
  console.log(`jail edit bot passthrough menu: ${lastMessageText().trim().replace(/\n/g, ",")}`);
  await expectReject("bot read outside marker", () => call("read", { path: MARKER }));
  const probe = await call("bash", { command: "pwd; test -f /etc/passwd && echo ETC_BOUND" });
  console.log(`bot bash probe: ${text(probe).trim().replace(/\n/g, ",")}`);
  const bang = await emit("user_bash");
  console.log(`user_bash local: ${bang[0] === undefined}`);
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "botfail") {
  console.log("=== bot identity refuses the no-jail unit from env ===");
  await expectReject("session_start", () => emit("session_start"));
  console.log(`passthrough flag: ${passthroughFlag()}`);
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "passthrough") {
  console.log("=== passthrough needs realpath and the bot token ===");
  await emit("session_start");
  console.log(`env units present after passthrough start: ${"JAIL_TOOLS_PROFILE" in process.env}`);
  await runCommand("jail", "");
  console.log(`jail view passthrough: ${lastMessageText().trim().replace(/\n/g, ",")}`);
  console.log(`jail view token env: ${lastDetails().identityEnvVar}`);
  console.log(`jail view identity kind: ${lastDetails().identityKind}`);
  console.log(`jail view identity label: ${lastDetails().identityLabel}`);
  await runCommand("jail", "superbot-passthrough");
  console.log(`jail view unit superbot-passthrough: ${lastMessageText().trim().replace(/\n/g, ",")}`);
  await runCommand("jail-edit", "toggle network --dry-run");
  console.log(`jail edit passthrough toggle: ${lastMessageText().trim().replace(/\n/g, ",")}`);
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
  presetBranch(WORKER_BOTH_AGENT_LABELS);
  await emit("session_start");
  console.log(`agent mode: ${agentMode()}`);
  const sock = await call("bash", { command: "printf '%s' \"$SSH_AUTH_SOCK\"" });
  console.log(`agent socket: ${text(sock).trim()}`);
  const list = await call("bash", { command: "ssh-add -L | wc -l" });
  console.log(`shared identities visible: ${text(list).trim()}`);
  const warning = notices.find((n) => n.startsWith("warning:"));
  console.log(`warning: ${warning ? warning.slice(8) : "NONE"}`);
  await runCommand("jail", "");
  console.log(`fallback agent line: ${(lastMessageText().match(/SSH agent:.*/g) || []).join(",")}`);
  console.log(`fallback dedicated row: ${(lastMessageText().match(/ssh-agent-dedicated[^\n]*/g) || []).join(",")}`);
  console.log(`fallback shared row: ${(lastMessageText().match(/ssh-agent-shared[^\n]*/g) || []).join(",")}`);
  await runCommand("jail", "ssh-agent-dedicated");
  console.log(`fallback unit dedicated: ${lastMessageText().trim().replace(/\n/g, ",")}`);
  await runCommand("jail", "ssh-agent-shared");
  console.log(`fallback unit shared: ${lastMessageText().trim().replace(/\n/g, ",")}`);
  await runCommand("jail-edit", "toggle ssh-agent-dedicated --dry-run");
  console.log(`fallback toggle dedicated dry run: ${lastMessageText().trim().replace(/\n/g, ",")}`);
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "jailview") {
  console.log("=== /jail view ===");
  await emit("session_start");
  console.log(`agent mode: ${agentMode()}`);
  console.log(`footer units: ${unitCount()}`);
  await runCommand("jail", "");
  console.log(`view: ${lastMessageText().trim().replace(/\n/g, "|")}`);
  console.log(`view details units: ${JSON.stringify(lastDetails().units)}`);
  console.log(`view agent: requested=${lastDetails().agentRequested} running=${lastDetails().agentRunning}`);
  await runCommand("jail", "json");
  console.log(`view json network: ${JSON.parse(lastMessageText()).network}`);
  await runCommand("jail", "network");
  console.log(`unit network: ${lastMessageText().trim().replace(/\n/g, ",")}`);
  await runCommand("jail", "ssh-agent-dedicated");
  console.log(`unit dedicated: ${lastMessageText().trim().replace(/\n/g, ",")}`);
  await runCommand("jail", "ssh-agent-shared");
  console.log(`unit shared: ${lastMessageText().trim().replace(/\n/g, ",")}`);
  await runCommand("jail", "bogus-unit");
  console.log(`unit bogus: ${lastMessageText().trim().replace(/\n/g, ",")}`);
  console.log(`jail completions: ${completions("jail", "net").join(",")}`);
  console.log(`edit completions verb: ${completions("jail-edit", "tog").join(",")}`);
  console.log(`edit completions unit: ${completions("jail-edit", "toggle net").join(",")}`);
  console.log(`edit completions set: ${completions("jail-edit", "set ssh-agent ").join(",")}`);
  await emit("session_shutdown");
  process.exit(0);
}

// Network probe choice: a TCP connect from jailed bash to the harness sshd
// port on loopback. With --share-net it connects. Without it the new netns
// has no usable loopback route and the connect is refused or times out.
async function netProbe() {
  const result = await call("bash", {
    command: `node -e "const net=require('net');const s=net.connect({host:'127.0.0.1',port:${SSH_PORT}},()=>{console.log('CONNECTED');process.exit(0)});s.on('error',()=>{console.log('REFUSED');process.exit(0)});setTimeout(()=>{console.log('TIMEOUT');process.exit(0)},1500)"`,
    timeout: 10,
  });
  return text(result).trim();
}

if (MODE === "nonet") {
  console.log("=== session edit without network ===");
  await emit("session_start");
  await runCommand("jail-edit", "toggle network --yes");
  console.log(`agent mode: ${agentMode()}`);
  await runCommand("jail", "");
  console.log(`view network line: ${(lastMessageText().match(/Network:.*/g) || []).join(",")}`);
  console.log(`source: ${lastDetails().source}`);
  console.log(`net probe: ${await netProbe()}`);
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "dedicated-fail") {
  // Worker defaults now grant shared explicitly, so preset a dedicated-only
  // selection to keep proving that path fails closed on a protected key.
  presetBranch(jtConfig.PROFILES.worker.defaultLabels.filter((label) => label !== jtConfig.PROFILES.worker.agentLabels.shared));
}

if (MODE === "dedicated-fail" || MODE === "unknown" || MODE === "dnsfail") {
  console.log(`=== ${MODE} fails startup closed ===`);
  await expectReject("session_start", () => emit("session_start"));
  await expectReject("bash after fail", () => call("bash", { command: "printf x" }));
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "editflow") {
  console.log("=== /jail-edit toggle, confirm, undo, cancel ===");
  await emit("session_start");
  console.log(`entries start: ${entries.length}`);
  // Cancel path first. An ordinary reply cancels and passes through.
  await runCommand("jail-edit", "toggle skills-ro");
  console.log(`diff cancel: ${lastMessageText().trim().replace(/\n/g, ",")}`);
  const cancelled = await emitInput("hello ordinary");
  console.log(`cancel input action: ${cancelled[0]?.action}`);
  console.log(`cancel message: ${lastMessageText().trim()}`);
  console.log(`entries after cancel: ${entries.length}`);
  await runCommand("jail", "skills-ro");
  console.log(`skills after cancel: ${(lastMessageText().match(/State:.*/g) || []).join(",")}`);
  // Persist refusal and dry run apply nothing.
  await runCommand("jail-edit", "toggle network --persist");
  console.log(`persist refusal: ${lastMessageText().trim()}`);
  await runCommand("jail-edit", "toggle network --dry-run");
  console.log(`dry run: ${lastMessageText().trim().replace(/\n/g, ",")}`);
  console.log(`entries after dry run: ${entries.length}`);
  // Real toggle off, confirmed with reply 1.
  await runCommand("jail-edit", "toggle network");
  console.log(`diff network off: ${lastMessageText().trim().replace(/\n/g, ",")}`);
  const applied = await emitInput("1");
  console.log(`confirm action: ${applied[0]?.action}`);
  console.log(`applied: ${lastMessageText().trim().split("\n").slice(0, 3).join(",")}`);
  console.log(`entries after apply: ${entries.length}`);
  await runCommand("jail", "network");
  console.log(`network after apply: ${(lastMessageText().match(/State:.*/g) || []).join(",")}`);
  console.log(`net probe after off: ${await netProbe()}`);
  // Undo restores network through the same confirm path.
  await runCommand("jail-edit", "undo");
  console.log(`diff undo: ${lastMessageText().trim().replace(/\n/g, ",")}`);
  await emitInput("yes");
  await runCommand("jail", "network");
  console.log(`network after undo: ${(lastMessageText().match(/State:.*/g) || []).join(",")}`);
  console.log(`net probe after undo: ${await netProbe()}`);
  // --yes skips the confirm turn. skills-ro is the toggle here because the
  // daemon node binary lives in the nix store; removing nix-store-ro in
  // this harness would remove the daemon binary itself.
  await runCommand("jail-edit", "toggle skills-ro --yes");
  console.log(`applied yes: ${lastMessageText().trim().split("\n").slice(0, 3).join(",")}`);
  await runCommand("jail", "skills-ro");
  console.log(`skills after yes: ${(lastMessageText().match(/State:.*/g) || []).join(",")}`);
  // Menu form: number 7 is skills-ro, done reviews, ordinary text cancels.
  await runCommand("jail-edit", "menu");
  console.log(`menu first: ${lastMessageText().trim().split("\n")[0]}`);
  await emitInput("7");
  console.log(`menu after toggle: ${(lastMessageText().match(/skills-ro[^\n]*/g) || []).join(",")}`);
  await emitInput("done");
  console.log(`menu diff: ${lastMessageText().trim().replace(/\n/g, ",")}`);
  const menuCancel = await emitInput("not a confirm");
  console.log(`menu cancel action: ${menuCancel[0]?.action}`);
  console.log(`entries final: ${entries.length}`);
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "undowalk") {
  console.log("=== repeated undo walks back through history ===");
  await emit("session_start");
  async function editAndConfirm(command) {
    await runCommand("jail-edit", command);
    await emitInput("1");
  }
  async function unitState(unit) {
    await runCommand("jail", unit);
    return (lastMessageText().match(/State:.*/g) || []).join(",");
  }
  await editAndConfirm("toggle skills-ro");
  await editAndConfirm("toggle git-config-ro");
  console.log(`after two edits skills: ${await unitState("skills-ro")}`);
  console.log(`after two edits gitconfig: ${await unitState("git-config-ro")}`);
  await editAndConfirm("undo");
  console.log(`after undo1 skills: ${await unitState("skills-ro")}`);
  console.log(`after undo1 gitconfig: ${await unitState("git-config-ro")}`);
  await editAndConfirm("undo");
  console.log(`after undo2 skills: ${await unitState("skills-ro")}`);
  console.log(`after undo2 gitconfig: ${await unitState("git-config-ro")}`);
  await runCommand("jail-edit", "undo");
  console.log(`after undo3: ${lastMessageText().trim()}`);
  console.log(`entries final: ${entries.length}`);
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "failrestart") {
  console.log("=== failed restart keeps the old jail running ===");
  presetBranch(WORKER_BOTH_AGENT_LABELS);
  await emit("session_start");
  console.log(`agent mode at start: ${agentMode()}`);
  // Isolate this harness jail's node daemon by pid. A bwrap monitor
  // carries the daemon path later in its argv, so a substring scan
  // cannot tell monitor from daemon. Require args[1] to be the daemon
  // file, /proc/<pid>/exe to resolve to the profile-resolved node binary
  // host.ts spawned the daemon with, and an ancestor chain that reaches
  // this harness process.
  const hostMod = await import(path.join(RUN_DIR, "host.ts"));
  const nodeExe = fs.realpathSync(hostMod.nodeBin());
  const ppidOf = (pid) => {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const rest = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
    return Number(rest[1]);
  };
  const findOwnDaemonPid = () => {
    for (const name of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      try {
        const args = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
        if (args[1] !== "/jail-tools/daemon.ts") continue;
        if (fs.realpathSync(`/proc/${pid}/exe`) !== nodeExe) continue;
        let ancestor = pid;
        for (let hops = 0; hops < 8; hops++) {
          ancestor = ppidOf(ancestor);
          if (ancestor === process.pid) return pid;
          if (!ancestor || ancestor === 1) break;
        }
      } catch { /* process exited during the scan */ }
    }
    return null;
  };
  const oldDaemonPid = findOwnDaemonPid();
  console.log(`old daemon pid found before tightening: ${oldDaemonPid !== null} (${oldDaemonPid})`);
  await runCommand("jail-edit", "set ssh-agent dedicated --yes");
  console.log(`failed restart block: ${lastMessageText().trim().replace(/\n/g, ",")}`);
  console.log(`entries after failed restart: ${entries.length}`);
  const stillThere = oldDaemonPid !== null && fs.existsSync(`/proc/${oldDaemonPid}`);
  console.log(`old daemon still running after failed restart: ${stillThere}`);
  const back = await call("bash", { command: "echo BACK" });
  console.log(`bash after failed restart: ${text(back).trim()}`);
  await runCommand("jail", "");
  console.log(`view agent after failed restart: ${(lastMessageText().match(/SSH agent:.*/g) || []).join(",")}`);
  // A later successful edit swaps the jail and only then stops the old one.
  await runCommand("jail-edit", "toggle skills-ro --yes");
  let gone = false;
  for (let attempt = 0; attempt < 50 && oldDaemonPid !== null; attempt++) {
    if (!fs.existsSync(`/proc/${oldDaemonPid}`)) { gone = true; break; }
    await new Promise((rest) => setTimeout(rest, 100));
  }
  console.log(`old daemon gone after successful edit: ${gone}`);
  const back2 = await call("bash", { command: "echo BACK" });
  console.log(`bash after successful edit: ${text(back2).trim()}`);
  console.log(`entries final: ${entries.length}`);
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "widen") {
  console.log("=== widening past the session-start selection is refused ===");
  presetBranch(WORKER_BOTH_AGENT_LABELS.filter((label) => label !== "skills-ro"));
  await emit("session_start");
  await runCommand("jail-edit", "toggle skills-ro");
  console.log(`widen refusal: ${lastMessageText().trim()}`);
  await runCommand("jail", "skills-ro");
  console.log(`skills after widen refusal: ${(lastMessageText().match(/State:.*/g) || []).join(",")}`);
  console.log(`entries after widen refusal: ${entries.length}`);
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "envbranch") {
  console.log("=== env units are consumed on the branch restore path ===");
  pi.appendEntry("jail-perms-state", {
    selection: [
      ...jtConfig.PROFILES.worker.defaultLabels.filter((label) => label !== "skills-ro" && label !== "jail-channel"),
      jtConfig.PROFILES.worker.agentLabels.shared,
      "jail-channel",
    ],
    profileKey: "worker",
  });
  await emit("session_start");
  console.log(`env units present after start: ${"JAIL_TOOLS_PROFILE" in process.env}`);
  await runCommand("jail", "skills-ro");
  console.log(`skills state: ${(lastMessageText().match(/State:.*/g) || []).join(",")}`);
  await runCommand("jail", "");
  console.log(`source: ${lastDetails().source}`);
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "treeback") {
  console.log("=== tree navigation to a no-entry node restores the start selection ===");
  await emit("session_start");
  await runCommand("jail-edit", "toggle skills-ro");
  await emitInput("1");
  await runCommand("jail", "skills-ro");
  console.log(`skills after edit: ${(lastMessageText().match(/State:.*/g) || []).join(",")}`);
  branchOverride = [];
  await emit("session_tree");
  await runCommand("jail", "skills-ro");
  console.log(`skills after tree back: ${(lastMessageText().match(/State:.*/g) || []).join(",")}`);
  await runCommand("jail-edit", "undo");
  console.log(`undo after tree back: ${lastMessageText().trim()}`);
  branchOverride = null;
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "envreload") {
  console.log("=== second extension instance in one process keeps the env profile ===");
  await emit("session_start");
  console.log(`env units present after first start: ${"JAIL_TOOLS_PROFILE" in process.env}`);
  await runCommand("jail", "ssh-agent-dedicated");
  console.log(`first instance dedicated: ${(lastMessageText().match(/State:.*/g) || []).join(",")}`);
  const fresh = await import(`${path.join(RUN_DIR, "index.ts")}?second=1`);
  await fresh.default(pi);
  await emit("session_start");
  console.log(`env units present after second start: ${"JAIL_TOOLS_PROFILE" in process.env}`);
  await runCommand("jail", "ssh-agent-dedicated");
  console.log(`second instance dedicated: ${(lastMessageText().match(/State:.*/g) || []).join(",")}`);
  await runCommand("jail", "");
  console.log(`second instance source: ${lastDetails().source}`);
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "treefail") {
  console.log("=== tree switch after a failed restart keeps the running jail ===");
  presetBranch(WORKER_BOTH_AGENT_LABELS);
  await emit("session_start");
  console.log(`agent mode at start: ${agentMode()}`);
  await runCommand("jail-edit", "set ssh-agent dedicated --yes");
  console.log(`failed restart block: ${lastMessageText().trim().split("\n")[0]}`);
  const kept = await call("bash", { command: "echo BACK" });
  console.log(`bash while old jail kept: ${text(kept).trim()}`);
  branchOverride = [];
  await emit("session_tree");
  const back = await call("bash", { command: "echo BACK" });
  console.log(`bash after tree restore: ${text(back).trim()}`);
  console.log(`agent mode after tree restore: ${agentMode()}`);
  await runCommand("jail", "");
  console.log(`view after tree restore: ${(lastMessageText().match(/SSH agent:.*/g) || []).join(",")}`);
  console.log(`source after tree restore: ${lastDetails().source}`);
  branchOverride = null;
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "guards") {
  console.log("=== JSON line guards and request timeout ===");
  const host = await import(path.join(RUN_DIR, "host.ts"));
  const config = await import(path.join(RUN_DIR, "config.ts"));
  const fake = () => {
    let buf = "";
    const server = net.createServer((sock) => {
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl === -1) return;
        const req = JSON.parse(buf.slice(0, nl));
        sock.write("null\n");
        sock.write(JSON.stringify({ id: req.id, type: "result", value: { ok: true } }) + "\n");
      });
    });
    return server;
  };
  const fakePath = path.join(RUN_DIR, "fake.sock");
  const fakeServer = fake();
  await new Promise((resolve) => fakeServer.listen(fakePath, resolve));
  const fakeJail = new host.Jail(fakePath, null, "", { socket: "", guestSocket: "", upstreamSocket: "", upstreamDir: null, proxy: null, mode: "off", warning: null, child: null }, (x) => String(x), {});
  const guarded = await fakeJail.request("ping", {}, 5000);
  console.log(`host null guard: ${JSON.stringify(guarded)}`);
  fakeServer.close();
  const hangPath = path.join(RUN_DIR, "hang.sock");
  const hangServer = net.createServer(() => {});
  await new Promise((resolve) => hangServer.listen(hangPath, resolve));
  const hangJail = new host.Jail(hangPath, null, "", { socket: "", guestSocket: "", upstreamSocket: "", upstreamDir: null, proxy: null, mode: "off", warning: null, child: null }, (x) => String(x), {});
  await expectReject("request timeout", () => hangJail.request("ping", {}, 100));
  hangServer.close();
  const jail = await host.startJail(process.cwd(), ctx, false, { profile: config.profileByKey("worker"), labels: config.profileByKey("worker").defaultLabels, source: "default" });
  const daemonReply = await new Promise((resolve, reject) => {
    const sock = net.createConnection({ path: jail.socketPath });
    let buf = "";
    const timer = setTimeout(() => reject(new Error("daemon guard probe timed out")), 5000);
    sock.on("connect", () => sock.write("null\n" + JSON.stringify({ id: 99, op: "ping", args: {} }) + "\n"));
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (buf.includes('"id":99')) { clearTimeout(timer); sock.destroy(); resolve(buf.trim()); }
    });
    sock.on("error", (error) => { clearTimeout(timer); reject(error); });
  });
  console.log(`daemon null guard: ${daemonReply}`);
  const inheritedReply = await new Promise((resolve, reject) => {
    const sock = net.createConnection({ path: jail.socketPath });
    let buf = "";
    const timer = setTimeout(() => reject(new Error("daemon inherited op probe timed out")), 5000);
    sock.on("connect", () => sock.write(JSON.stringify({ id: 100, op: "toString", args: {} }) + "\n" + JSON.stringify({ id: 101, op: "constructor", args: {} }) + "\n"));
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (buf.includes('"id":100') && buf.includes('"id":101')) { clearTimeout(timer); sock.destroy(); resolve(buf.trim()); }
    });
    sock.on("error", (error) => { clearTimeout(timer); reject(error); });
  });
  console.log(`daemon inherited op guard: ${inheritedReply.replace(/\n/g, ",")}`);
  await jail.shutdown();
  process.exit(0);
}

if (MODE === "cycle") {
  console.log("=== glob terminates on a symlink cycle ===");
  await emit("session_start");
  const found = await call("find", { pattern: "*", path: ".", limit: 50 });
  const foundText = text(found).trim();
  console.log(`cycle glob lines: ${foundText ? foundText.split("\n").length : 0}`);
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "imgread") {
  console.log("=== Pi read tool returns an image block for a PNG ===");
  await emit("session_start");
  const result = await call("read", { path: process.env.JT_PNG_FILE || "" });
  console.log(`image read content: ${JSON.stringify(result?.content).slice(0, 400)}`);
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "agentview") {
  console.log("=== agent rows through /jail after an agent edit ===");
  await emit("session_start");
  await runCommand("jail-edit", `set ssh-agent ${process.env.JT_AGENT_MODE || "off"} --yes`);
  await runCommand("jail", "");
  console.log(`view agent: requested=${lastDetails().agentRequested} running=${lastDetails().agentRunning}`);
  await emit("session_shutdown");
  process.exit(0);
}

if (MODE === "orcaruntime") {
  // This mode proves bind placement, the private guest parent dir modes,
  // and a raw socket connect. It does not run the orca-ide CLI binary
  // against the fake server, so CLI protocol behaviour stays unproven
  // in the harness.
  console.log("=== orca runtime binds land in the guest ===" );
  const meta = process.env.JT_ORCA_META || "";
  const sock = process.env.JT_ORCA_SOCK || "";
  let connections = 0;
  const server = net.createServer((conn) => { connections++; conn.end(); });
  await new Promise((resolve) => server.listen(sock, resolve));
  fs.writeFileSync(meta, JSON.stringify({ transports: [{ kind: "unix", endpoint: sock }], authToken: "dummy-token" }));
  process.env.JAIL_TOOLS_ORCA_RUNTIME_FILE = meta;
  const host = await import(path.join(RUN_DIR, "host.ts"));
  const config = await import(path.join(RUN_DIR, "config.ts"));
  const jail = await host.startJail(process.cwd(), ctx, false, { profile: config.profileByKey("worker"), source: "env" });
  const orcaBinds = jail.permissions.binds.filter((bind) => bind.unit === "orca-runtime");
  console.log(`orca binds: ${JSON.stringify(orcaBinds)}`);
  const sink = [];
  await jail.send(jail.nextId(), "bash", {
    command: `cat ${JSON.stringify(meta)}; echo; test -S ${JSON.stringify(sock)} && echo ORCA_SOCKET_PRESENT || echo ORCA_SOCKET_MISSING; printf 'ORCA_USER_DATA_PATH=%s\n' "$ORCA_USER_DATA_PATH"; node -e "const fs=require('fs'),p=require('path');for(const d of [p.dirname(process.argv[1]),p.dirname(p.dirname(process.argv[1]))]){const m=fs.statSync(d).mode&511;console.log('ORCA_PARENT '+d+' mode='+m.toString(8)+' private='+((m&63)===0))}" ${JSON.stringify(sock)}; node -e "require('net').createConnection(process.argv[1]).on('connect',()=>{console.log('ORCA_CONNECT_OK');process.exit(0)}).on('error',(e)=>{console.log('ORCA_CONNECT_ERR '+e.code);process.exit(1)})" ${JSON.stringify(sock)}`,
    cwd: "/workspace",
    timeout: 30,
  }, (chunk) => sink.push(chunk.toString("utf8")));
  console.log(`orca guest: ${sink.join("").trim().replace(/\n/g, ",")}`);
  console.log(`orca host connections: ${connections}`);
  await jail.shutdown();
  const noOrcaLabels = config.profileByKey("worker").defaultLabels.filter((label) => label !== "orca-runtime");
  const gated = await host.startJail(process.cwd(), ctx, false, { profile: config.profileByKey("worker"), labels: noOrcaLabels, source: "env" });
  const gatedSink = [];
  await gated.send(gated.nextId(), "bash", {
    command: `printf 'ORCA_USER_DATA_PATH=%s\n' "$ORCA_USER_DATA_PATH"; test -S ${JSON.stringify(sock)} && echo ORCA_SOCKET_PRESENT || echo ORCA_SOCKET_MISSING`,
    cwd: "/workspace",
    timeout: 30,
  }, (chunk) => gatedSink.push(chunk.toString("utf8")));
  console.log(`orca gated guest: ${gatedSink.join("").trim().replace(/\n/g, ",")}`);
  console.log(`orca gated binds: ${gated.permissions.binds.filter((bind) => bind.unit === "orca-runtime").length}`);
  await gated.shutdown();
  server.close();
  process.exit(0);
}

if (MODE === "ardiabrowser") {
  // This mode proves the shared-instance binds, the guest PATH entry,
  // and the env. The dummy ardia script is not the real CLI, so CLI
  // protocol behaviour against a real shared app stays unproven here.
  console.log("=== ardia-browser binds land in the guest ===" );
  const dataDir = process.env.JT_ARDIA_DATA || "";
  const sock = path.join(dataDir, "ArdiaControl.sock");
  const server = net.createServer((conn) => { conn.end(); });
  await new Promise((resolve) => server.listen(sock, resolve));
  const host = await import(path.join(RUN_DIR, "host.ts"));
  const config = await import(path.join(RUN_DIR, "config.ts"));
  const jail = await host.startJail(process.cwd(), ctx, false, { profile: config.profileByKey("worker"), source: "env" });
  const ardiaBinds = jail.permissions.binds.filter((bind) => bind.unit === "ardia-browser");
  console.log(`ardia binds: ${JSON.stringify(ardiaBinds)}`);
  const sink = [];
  await jail.send(jail.nextId(), "bash", {
    command: `command -v ardia; ardia --version; printf 'ARDIA_DATA_DIR=%s\n' "$ARDIA_DATA_DIR"; printf 'ARDIA_WS_ENV=%s\n' "$ARDIA_WS"; test -S "$ARDIA_DATA_DIR/ArdiaControl.sock" && echo ARDIA_SOCKET_PRESENT || echo ARDIA_SOCKET_MISSING; node -e "console.log('ARDIA_CONFIG_ENTRIES='+require('fs').readdirSync(process.env.ARDIA_DATA_DIR+'/config').length)"; node -e "require('fs').writeFileSync(process.env.ARDIA_DATA_DIR+'/Browse/from-guest.txt','x')" && echo ARDIA_BROWSE_WRITABLE || echo ARDIA_BROWSE_RO; test -e ~/.config/ardia && echo OWNER_CONFIG_PRESENT || echo OWNER_CONFIG_ABSENT; printf 'PATH=%s\n' "$PATH"`,
    cwd: "/workspace",
    timeout: 30,
  }, (chunk) => sink.push(chunk.toString("utf8")));
  console.log(`ardia guest: ${sink.join("").trim().replace(/\n/g, ",")}`);
  console.log(`ardia browse file on host: ${fs.existsSync(path.join(dataDir, "Browse", "from-guest.txt"))}`);
  await jail.shutdown();
  const noArdiaLabels = config.profileByKey("worker").defaultLabels.filter((label) => label !== "ardia-browser");
  const gated = await host.startJail(process.cwd(), ctx, false, { profile: config.profileByKey("worker"), labels: noArdiaLabels, source: "env" });
  const gatedSink = [];
  await gated.send(gated.nextId(), "bash", {
    command: `command -v ardia || echo ARDIA_ABSENT; printf 'ARDIA_DATA_DIR=%s\n' "$ARDIA_DATA_DIR"; printf 'PATH=%s\n' "$PATH"`,
    cwd: "/workspace",
    timeout: 30,
  }, (chunk) => gatedSink.push(chunk.toString("utf8")));
  console.log(`ardia gated guest: ${gatedSink.join("").trim().replace(/\n/g, ",")}`);
  console.log(`ardia gated binds: ${gated.permissions.binds.filter((bind) => bind.unit === "ardia-browser").length}`);
  await gated.shutdown();
  server.close();
  process.exit(0);
}
if (MODE === "ardialate") {
  // The jail starts with NO app running: no control socket, no
  // control file, so the start-time fact carries no endpoint. The
  // fake app then appears host-side (control file plus a listening
  // socket in a child process). The next guest CLI call must still
  // succeed by name through the launcher shim, which asks the jail
  // daemon for the endpoint the host re-validated after the app
  // appeared. A guest attempt to write the endpoint file directly
  // must fail through the read-only bind. Finally the fake app is
  // SIGKILLed, leaving a real stale socket inode behind (a clean
  // server close would unlink the path and prove nothing); after
  // the refresh throttle window the CLI must get no endpoint again.
  console.log("=== ardia late-start endpoint via launcher shim ===" );
  const dataDir = process.env.JT_ARDIA_DATA || "";
  const sock = path.join(dataDir, "ArdiaControl.sock");
  const controlFile = path.join(dataDir, "Chromium", "ArdiaControl.json");
  for (const stale of [sock, controlFile]) { try { fs.unlinkSync(stale); } catch { /* absent at start */ } }
  const host = await import(path.join(RUN_DIR, "host.ts"));
  const config = await import(path.join(RUN_DIR, "config.ts"));
  const jail = await host.startJail(process.cwd(), ctx, false, { profile: config.profileByKey("worker"), source: "env" });
  const probeCommand = `command -v ardia; ardia --version; printf 'ARDIA_DATA_DIR=%s\n' "$ARDIA_DATA_DIR"; test -S "$ARDIA_DATA_DIR/ArdiaControl.sock" && echo ARDIA_SOCKET_PRESENT || echo ARDIA_SOCKET_MISSING`;
  const probe = async () => {
    const sink = [];
    await jail.send(jail.nextId(), "bash", { command: probeCommand, cwd: "/workspace", timeout: 30 }, (chunk) => sink.push(chunk.toString("utf8")));
    return sink.join("").trim().replace(/\n/g, ",");
  };
  console.log(`ardia late first: ${await probe()}`);
  // The app appears after the jail exists, as a child listener so
  // the kill below leaves its socket inode behind.
  fs.mkdirSync(path.dirname(controlFile), { recursive: true });
  fs.writeFileSync(controlFile, JSON.stringify({ port: 45987, browser: "/devtools/browser/dummy-browser-id", token: "dummy-token-value-1234567890", pid: process.pid, generation: 1 }) + "\n", { mode: 0o600 });
  const child = spawn(process.execPath, ["-e", "require('net').createServer((c) => c.end()).listen(process.argv[1], () => setInterval(() => {}, 10000))", sock], { stdio: "ignore" });
  const deadline = Date.now() + 3000;
  let live = false;
  while (Date.now() < deadline && !live) {
    live = await new Promise((resolve) => {
      const conn = net.createConnection({ path: sock });
      conn.on("connect", () => { conn.end(); resolve(true); });
      conn.on("error", () => resolve(false));
    });
    if (!live) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  console.log(`ardia late app on host: socket=${live && fs.existsSync(sock)}`);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  console.log(`ardia late second: ${await probe()}`);
  // The guest cannot write the endpoint: the host file ro-binds over
  // the fixed guest path inside the otherwise rw runtime dir.
  const writeSink = [];
  await jail.send(jail.nextId(), "bash", { command: `(echo forged > /run/jail-tools/ardia-ws) && echo WRITE_OK || echo WRITE_FAIL; ardia --version`, cwd: "/workspace", timeout: 30 }, (chunk) => writeSink.push(chunk.toString("utf8")));
  console.log(`ardia late guest write: ${writeSink.join("").trim().replace(/\n/g, ",")}`);
  // Hard kill: the listener dies, its socket file stays as a stale
  // socket-shaped entry. Stale earns nothing.
  child.kill("SIGKILL");
  await new Promise((resolve) => child.on("exit", resolve));
  const staleSocket = fs.existsSync(sock) && fs.lstatSync(sock).isSocket();
  console.log(`ardia late stale on host: socket=${fs.existsSync(sock)} socketStale=${staleSocket}`);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  console.log(`ardia late stale: ${await probe()}`);
  await jail.shutdown();
  process.exit(0);
}
if (MODE === "ardiacold") {
  // Cold start: no app endpoint at jail start. The fake app binary
  // and fake systemd-run/systemctl stand in for the host unit
  // manager (a nested jail cannot reach the host user manager, so
  // the live systemd start stays coordinator-proven host-side).
  // The first guest CLI invocation rides a bash tool call whose
  // pre-request host refresh must start the fake app through the
  // recorded systemd-run argv, then serve its endpoint through the
  // shim. The control socket is still absent in the guest (the
  // socket bind is captured at jail start, and this harness shows
  // that limit unchanged), while the endpoint path works. A second
  // jail without the ardia-browser grant must launch nothing.
  console.log("=== ardia cold start via host refresh ===" );
  const dataDir = process.env.JT_ARDIA_DATA || "";
  const fakesDir = path.join(path.dirname(dataDir), "ardia-cold-fakes");
  fs.mkdirSync(fakesDir, { recursive: true });
  const fakeApp = path.join(fakesDir, "fake-app");
  fs.writeFileSync(fakeApp, "#!" + process.execPath + "\n" + [
    'const fs=require("fs"),net=require("net"),path=require("path");',
    'const at=process.argv.indexOf("--data-dir");const dir=process.argv[at+1];',
    'fs.mkdirSync(path.join(dir,"Chromium"),{recursive:true});',
    'fs.mkdirSync(path.join(dir,"Browse"),{recursive:true});',
    'net.createServer((c)=>c.end()).listen(path.join(dir,"ArdiaControl.sock"),()=>{',
    'fs.writeFileSync(path.join(dir,"Chromium","ArdiaControl.json"),JSON.stringify({port:45987,browser:"/devtools/browser/dummy-browser-id",token:"dummy-token-value-1234567890",pid:process.pid,generation:1})+"\\n",{mode:0o600});',
    'setInterval(()=>{},10000);});',
    "",
  ].join("\n"), { mode: 0o755 });
  const fakeRun = path.join(fakesDir, "fake-systemd-run");
  fs.writeFileSync(fakeRun, "#!" + process.execPath + "\n" + [
    'const fs=require("fs"),{spawn}=require("child_process");',
    'fs.appendFileSync(process.env.JT_FAKE_RUN_LOG,JSON.stringify(process.argv.slice(2))+"\\n");',
    'const at=process.argv.indexOf("--data-dir");const dir=process.argv[at+1];',
    'const unitAt=process.argv.findIndex((a)=>a.startsWith("--unit="));',
    'const child=spawn(process.argv[unitAt+1],["--data-dir",dir],{detached:true,stdio:"ignore"});',
    'child.unref();',
    "",
  ].join("\n"), { mode: 0o755 });
  const fakeCtl = path.join(fakesDir, "fake-systemctl");
  fs.writeFileSync(fakeCtl, "#!" + process.execPath + "\nprocess.exit(process.argv.includes('is-active')?3:1);\n", { mode: 0o755 });
  const runLog = path.join(fakesDir, "systemd-run.log");
  process.env.JT_FAKE_RUN_LOG = runLog;
  process.env.JAIL_TOOLS_ARDIA_APP_BIN = fakeApp;
  process.env.JAIL_TOOLS_SYSTEMD_RUN_BIN = fakeRun;
  process.env.JAIL_TOOLS_SYSTEMCTL_BIN = fakeCtl;
  process.env.JAIL_TOOLS_ARDIA_START_TIMEOUT_MS = "8000";
  const launches = () => { try { return fs.readFileSync(runLog, "utf8").trim().split("\n").filter(Boolean); } catch { return []; } };
  const probeCommand = `command -v ardia; ardia --version; printf 'ARDIA_DATA_DIR=%s\n' "$ARDIA_DATA_DIR"; test -S "$ARDIA_DATA_DIR/ArdiaControl.sock" && echo ARDIA_SOCKET_PRESENT || echo ARDIA_SOCKET_MISSING`;
  const host = await import(path.join(RUN_DIR, "host.ts"));
  const config = await import(path.join(RUN_DIR, "config.ts"));
  const probe = async (jail) => {
    const sink = [];
    await jail.send(jail.nextId(), "bash", { command: probeCommand, cwd: "/workspace", timeout: 30 }, (chunk) => sink.push(chunk.toString("utf8")));
    return sink.join("").trim().replace(/\n/g, ",");
  };
  const gatedLabels = config.profileByKey("worker").defaultLabels.filter((label) => label !== "ardia-browser");
  const gated = await host.startJail(process.cwd(), ctx, false, { profile: config.profileByKey("worker"), labels: gatedLabels, source: "env" });
  console.log(`ardia cold gated: ${await probe(gated)}`);
  await gated.shutdown();
  console.log(`ardia cold gated launches: ${launches().length}`);
  const jail = await host.startJail(process.cwd(), ctx, false, { profile: config.profileByKey("worker"), source: "env" });
  console.log(`ardia cold first: ${await probe(jail)}`);
  console.log(`ardia cold launches: ${launches().length} ${launches()[0] || ""}`);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  console.log(`ardia cold second: ${await probe(jail)}`);
  console.log(`ardia cold launches after second: ${launches().length}`);
  await jail.shutdown();
  try {
    const control = JSON.parse(fs.readFileSync(path.join(dataDir, "Chromium", "ArdiaControl.json"), "utf8"));
    process.kill(control.pid);
  } catch { /* fake app already gone */ }
  process.exit(0);
}
if (MODE === "botardia" || MODE === "botardia-stale") {
  // Structured bot shape through the index path: relay token only, no
  // bot id env, puck bot home cwd. The stale variant restores a saved
  // bot selection from before the ardia-browser grant existed.
  console.log("=== structured bot ardia reachability ===");
  const dataDir = process.env.JT_ARDIA_DATA || "";
  const sock = path.join(dataDir, "ArdiaControl.sock");
  const server = net.createServer((conn) => { conn.end(); });
  await new Promise((resolve) => server.listen(sock, resolve));
  if (MODE === "botardia-stale") {
    const stale = jtConfig.PROFILES.bot.defaultLabels.filter((label) => label !== "ardia-browser");
    presetBranch(stale, "bot");
  }
  await emit("session_start");
  await runCommand("jail", "");
  console.log(`structured bot selection: ${JSON.stringify(lastDetails().selection)}`);
  console.log(`structured bot source: ${lastDetails().source}`);
  const probe = await call("bash", {
    command: `command -v ardia || echo ARDIA_ABSENT; ardia --version; printf 'ARDIA_DATA_DIR=%s\n' "$ARDIA_DATA_DIR"; printf 'ARDIA_WS_ENV=%s\n' "$ARDIA_WS"; test -S "$ARDIA_DATA_DIR/ArdiaControl.sock" && echo ARDIA_SOCKET_PRESENT || echo ARDIA_SOCKET_MISSING; printf 'PATH=%s\n' "$PATH"`,
  });
  console.log(`structured bot ardia guest: ${text(probe).trim().replace(/\n/g, ",")}`);
  await emit("session_shutdown");
  server.close();
  process.exit(0);
}
// Direct startJail modes for the agent logging proxy. The guest script
// lives in the workspace bind for the run and is removed afterwards.
function writeAgentGuestScript() {
  const scriptPath = path.join(process.cwd(), ".agentlog-guest.mjs");
  fs.writeFileSync(scriptPath, `
import net from "node:net";
const mode = process.argv[2];
function frame(payload) { const h = Buffer.alloc(4); h.writeUInt32BE(payload.length, 0); return Buffer.concat([h, payload]); }
function str(bytes) { const h = Buffer.alloc(4); h.writeUInt32BE(bytes.length, 0); return Buffer.concat([h, bytes]); }
if (mode === "sign") {
  const blob = Buffer.from(process.argv[3], "base64");
  const data = Buffer.from(process.argv[4], "utf8");
  const flags = Buffer.alloc(4);
  const payload = Buffer.concat([Buffer.from([13]), str(blob), str(data), flags]);
  const sock = net.createConnection({ path: process.env.SSH_AUTH_SOCK });
  let got = Buffer.alloc(0); let done = false;
  const finish = (label) => { if (done) return; done = true; console.log(label); process.exit(0); };
  sock.on("connect", () => sock.write(frame(payload)));
  sock.on("data", (chunk) => { got = Buffer.concat([got, chunk]); if (got.length >= 5) finish("SIGN_RESPONSE_TYPE " + got[4]); });
  sock.on("close", () => finish(got.length > 0 ? "SIGN_RESPONSE_BYTES " + got.length : "SIGN_CLOSED"));
  sock.on("error", (e) => finish("SIGN_ERROR " + (e.code || e.message)));
  setTimeout(() => finish("SIGN_TIMEOUT"), 4000);
} else if (mode === "connect") {
  const sock = net.createConnection({ path: process.argv[3] });
  sock.on("connect", () => { console.log("CONNECT_OK"); process.exit(0); });
  sock.on("error", (e) => { console.log("CONNECT_FAIL " + (e.code || e.message)); process.exit(0); });
  setTimeout(() => { console.log("CONNECT_TIMEOUT"); process.exit(0); }, 3000);
}
`);
  return scriptPath;
}
async function guestRun(jail, command) {
  const sink = [];
  await jail.send(jail.nextId(), "bash", { command, cwd: "/workspace", timeout: 30 }, (chunk) => sink.push(chunk.toString("utf8")));
  return sink.join("").trim();
}
if (MODE === "agentlog" || MODE === "agentlogfail") {
  console.log(`=== agent logging proxy (${MODE}) ===`);
  const host = await import(path.join(RUN_DIR, "host.ts"));
  const config = await import(path.join(RUN_DIR, "config.ts"));
  const pubText = fs.readFileSync(process.env.JT_CLIENT_PUB || "", "utf8").trim();
  const blobB64 = pubText.split(/\s+/)[1] || "";
  const scriptPath = writeAgentGuestScript();
  try {
    const signCmd = `node /workspace/.agentlog-guest.mjs sign ${blobB64} agentlog-sign-data`;
    if (MODE === "agentlogfail") {
      const jail = await host.startJail(process.cwd(), ctx, false, { profile: config.profileByKey("worker"), source: "env" });
      console.log(`agentlogfail mode: ${jail.agent.mode}`);
      console.log(`agentlogfail guest sign: ${await guestRun(jail, signCmd)}`);
      const failureNotices = notices.filter((n) => n.includes("sign") || n.includes("logging"));
      console.log(`agentlogfail notices: ${failureNotices.length}`);
      console.log(`agentlogfail first notice: ${(failureNotices[0] || "NONE").slice(0, 200)}`);
      await jail.shutdown();
    } else {
      const dedicated = await host.startJail(process.cwd(), ctx, false, { profile: config.profileByKey("worker"), source: "env" });
      console.log(`agentlog dedicated mode: ${dedicated.agent.mode}`);
      console.log(`agentlog dedicated upstream: ${dedicated.agent.upstreamSocket}`);
      console.log(`agentlog dedicated upstream in runtime: ${dedicated.agent.upstreamSocket.startsWith(dedicated.runtimeDir)}`);
      console.log(`agentlog dedicated upstream bound: ${dedicated.permissions.binds.some((b) => b.host === dedicated.agent.upstreamSocket || b.guest === dedicated.agent.upstreamSocket)}`);
      console.log(`agentlog dedicated guest upstream connect: ${await guestRun(dedicated, `node /workspace/.agentlog-guest.mjs connect ${JSON.stringify(dedicated.agent.upstreamSocket)}`)}`);
      console.log(`agentlog dedicated guest sign: ${await guestRun(dedicated, signCmd)}`);
      await dedicated.shutdown();
      console.log(`agentlog dedicated upstream dir after shutdown: ${fs.existsSync(dedicated.agent.upstreamDir)}`);
      const sharedLabels = config.profileByKey("worker").defaultLabels.filter((l) => l !== config.profileByKey("worker").agentLabels.dedicated);
      const shared = await host.startJail(process.cwd(), ctx, false, { profile: config.profileByKey("worker"), labels: sharedLabels, source: "env" });
      console.log(`agentlog shared mode: ${shared.agent.mode}`);
      console.log(`agentlog shared upstream bound: ${shared.permissions.binds.some((b) => b.host === shared.agent.upstreamSocket || b.guest === shared.agent.upstreamSocket)}`);
      console.log(`agentlog shared guest upstream connect: ${await guestRun(shared, `node /workspace/.agentlog-guest.mjs connect ${JSON.stringify(shared.agent.upstreamSocket)}`)}`);
      console.log(`agentlog shared guest sock is proxy: ${shared.agent.guestSocket}`);
      console.log(`agentlog shared guest sign: ${await guestRun(shared, signCmd)}`);
      await shared.shutdown();
    }
  } finally {
    fs.rmSync(scriptPath, { force: true });
  }
  process.exit(0);
}

if (MODE === "invariant") {
  console.log("=== one frozen bind list across argv, mapper, daemon, /jail JSON ===");
  const host = await import(path.join(RUN_DIR, "host.ts"));
  const config = await import(path.join(RUN_DIR, "config.ts"));
  const labels = jtConfig.PROFILES.worker.defaultLabels.filter((label) => label !== "skills-ro");
  const jail = await host.startJail(process.cwd(), ctx, false, { profile: config.profileByKey("worker"), labels, source: "env" });
  console.log(`invariant binds: ${JSON.stringify(jail.permissions.binds)}`);
  console.log(`mapper workspace: ${jail.mapPath(`${process.cwd()}/ops.txt`)}`);
  console.log(`mapper etc: ${jail.mapPath("/etc/passwd")}`);
  try {
    console.log(`mapper skill: ${jail.mapPath(process.env.JT_SKILL_FILE || "")}`);
  } catch (error) {
    console.log(`mapper skill: ${error.message}`);
  }
  const daemonEtc = await jail.request("readFile", { path: "/etc/passwd" });
  console.log(`daemon etc read bytes: ${Buffer.from(String(daemonEtc), "base64").length > 0}`);
  await expectReject("daemon unbound etc hostname", () => jail.request("readFile", { path: "/etc/hostname" }));
  await expectReject("daemon home dir", () => jail.request("stat", { path: "/home/duskyelf" }));
  const sink = [];
  await jail.send(jail.nextId(), "bash", {
    command: `test -f /etc/passwd && echo ETC_BOUND; test -d ${JSON.stringify(process.env.JT_GUEST_SKILLS || "/nonexistent-skills")} && echo SKILLS_PRESENT || echo SKILLS_ABSENT`,
    cwd: "/workspace",
    timeout: 0,
  }, (chunk) => sink.push(chunk.toString("utf8")));
  console.log(`bwrap mounts: ${sink.join("").trim().replace(/\n/g, ",")}`);
  await jail.shutdown();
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
