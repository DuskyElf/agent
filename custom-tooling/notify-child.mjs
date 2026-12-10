// The child of one notification: the gate, then the command.
//
// The daemon writes the claim file, spawns this process, then records its pid
// and `spawned: true`. Until `spawned` appears this child waits at the gate,
// so a daemon that dies between writing the claim and spawning it leaves a
// claim whose restart re-arms the registration, and this process exits
// without running anything.
//
// Once through the gate this child writes `started: true` into the claim
// (atomically, so a restart never reads half a file) and runs the command
// through `sh -c`. The claim's `command` is read here, not passed on an argv,
// so the command string never shows up in a process list.
//
// argv: node notify-child.mjs CLAIM_PATH TOKEN
import fs from "node:fs";
import { spawn } from "node:child_process";

const [claimPath, token] = process.argv.slice(2);
const GATE_POLL_MS = 50;
const GATE_TRIES = 200;

function readClaim() {
  try {
    const value = JSON.parse(fs.readFileSync(claimPath, "utf-8"));
    return typeof value === "object" && value !== null ? value : null;
  } catch {
    return null;
  }
}

function writeStarted(claim) {
  const temporary = `${claimPath}.${process.pid}.tmp`;
  const handle = fs.openSync(temporary, "w", 0o600);
  try {
    fs.writeFileSync(handle, JSON.stringify({ ...claim, started: true }));
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  fs.renameSync(temporary, claimPath);
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

if (!claimPath || !token) process.exit(0);

let claim = readClaim();
for (let tries = 0; tries < GATE_TRIES; tries++) {
  if (claim === null && !fs.existsSync(claimPath)) process.exit(0);
  if (claim !== null && claim.spawned) break;
  await sleep(GATE_POLL_MS);
  claim = readClaim();
}
if (claim === null || !claim.spawned || claim.token !== token) process.exit(0);

claim = { ...claim, started: true };
try {
  writeStarted(claim);
} catch {
  process.exit(0);
}
const command = typeof claim.command === "string" ? claim.command : "";
if (!command) process.exit(0);

const shell = spawn("sh", ["-c", command], { stdio: ["inherit", "ignore", "ignore"] });
shell.on("error", () => process.exit(127));
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => {
    try {
      shell.kill(signal);
    } catch {
      // The command already left.
    }
  });
}
shell.on("close", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
