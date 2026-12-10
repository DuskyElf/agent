import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import type { ToolDef } from "./service.ts";
import { bare, oneLine, splitThreadRef, tail, THREAD_MACHINES } from "./thread-refs.ts";

/**
 * The completion daemon, inside the custom-tooling service.
 *
 * `threads notify-me` registers a command for a thread; this module owns the
 * registry and the polling, binds `notify.sock` in the watcher's own
 * directory, and runs the command once through `sh -c` when the thread's run
 * finishes.
 *
 * What it does not do is block a caller. The daemon starts with the
 * service, and the `threads-notify-service` tool refuses every argument.
 * A socket tool cannot hold a call open forever, so a bare call reports
 * where it is watching instead.
 *
 * State lives in ~/.pi/agent/.tmp/threads, or THREADS_NOTIFY_STATE_DIR for
 * local runs: notify.json (0600, command strings), notify.lock, notify.sock
 * (0600), and one notify-<id>.claim per firing registration. `--list` never
 * prints a command.
 *
 * The loop sleeps with no timeout while nothing is armed or firing, so an
 * empty registry costs no thread list at all; register() wakes it, and it
 * polls on its normal schedule whenever at least one registration is armed.
 * A status in WORKING_STATUSES means the run is still open. Any other status
 * counts as done. A `notify-me ID -- CMD` registration fires on the first
 * tick that sees a finished thread, including one already finished when it
 * was registered. A start or send registration waits until it has seen the
 * run working, or until T3 reports a terminal status; on a thread that
 * settles idle without ever showing work it gets one check after
 * WAIT_GRACE_SECONDS, and fires when the run id changed since dispatch
 * (even with no assistant text), or drops with one log line when it did not.
 * A target that stays out of the thread list is dropped after
 * MISSING_GRACE_SECONDS, but a tick whose machine list failed does not age
 * the miss at all. Both graces run on a monotonic clock. An ambiguous prefix
 * is never dropped.
 *
 * Firing is one-shot. Before spawning, the registration flips to `firing` and
 * a claim file is written with the command and a token; the child waits for
 * the claim to say `spawned`, writes `started`, then runs the command. On
 * restart a `started` claim is dropped without rerunning, a claim whose child
 * is still alive is left for that child, and a claim that never spawned goes
 * back to `armed`. A failed command is logged in one line with its exit
 * status and removed, never retried.
 *
 * Registration state in memory is one discriminated union, `RegistrationState`.
 * `armed` is waiting for a tick to fire or drop it. It carries a `Wait` and a
 * missing stamp or null. `Wait` is `fireOnDone` for a plain notify-me, or
 * `awaitingRun` for a start or send dispatch. Both carry `seenWorking` and
 * the run baseline, known with its run id or unknown. `firing` holds the
 * claim token and carries the same `Wait` and missing stamp, because a
 * re-arm puts both back. `other` is a stored state this build does not know.
 * It stays inert and round-trips untouched, so a record written by another
 * version is listed and can be cancelled, but it is never polled, fired or
 * dropped by a tick.
 *
 * The legal transitions run through named functions that narrow on the kind.
 * register creates `armed`. A tick that sees the run working sets
 * `seenWorking` on either `Wait`. A tick that finds no target stamps the
 * miss, and finding the target clears it. fire moves `armed` to `firing`.
 * A spawn failure, a child error, and the claim recovery cases that ran
 * nothing move `firing` back to `armed` and clear the token. A child close
 * with a matching token, a cancel, an expired miss and a stale dispatch
 * remove the record. Nothing else changes the kind. `lastError` sits beside
 * the union on every kind. It is a diagnostic, not state, and the error
 * helpers write it in any kind, `other` included.
 *
 * The claim file is its own lifecycle, written by this daemon and finished
 * by the child. `waiting` is before the daemon records the spawn.
 * `spawned` holds the child pid when it has one. `started` means the child
 * passed the gate, so the command is running and owes no second run. The
 * daemon writes only `waiting` and `spawned`.
 *
 * notify.json keeps its old shape field for field. `toRegistration` turns a
 * stored record into the union on load and `toStored` writes it back on
 * save. `other` records are the one exception to that tidy split. They
 * keep their stored record whole, so the missing-stamp helpers below read
 * and clear stamps on it by hand.
 *
 * The command gets the final assistant message on stdin and THREAD_ID,
 * THREAD_MACHINE, THREAD_TITLE, THREAD_STATUS, THREAD_LINK, THREAD_RUN_ID and
 * THREAD_NOTIFY_ID in its environment.
 *
 * Clock: process.hrtime is CLOCK_MONOTONIC, so the stamps in notify.json
 * read the same clock the graces measure on. CUSTOM_TOOLING_NOTIFY_POLL
 * shortens the tick for a test that cannot wait five seconds a phase; the
 * test fakes the clock by planting old monotonic stamps, so both graces
 * stay at their full values.
 */

const POLL_SECONDS = numberFromEnv("CUSTOM_TOOLING_NOTIFY_POLL", 5);
const WAIT_GRACE_SECONDS = 120;
const MISSING_GRACE_SECONDS = 120;

const SHORT = 8;
const REQUEST_BYTES = 65536;
const WORKING_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const CHILD = path.join(path.dirname(new URL(import.meta.url).pathname), "../notify-child.mjs");
/** Temp files carry a dot and this prefix, so a sweep can tell them apart. */
const TEMP_PREFIX = ".tmp-";

/** A registration as it sits in notify.json. Extra fields come and go. */
interface StoredRegistration {
  id: string;
  target: string;
  command: string;
  state: string;
  [field: string]: unknown;
}

interface StoredRegistry {
  version?: number;
  registrations: StoredRegistration[];
}

/** The run id a start or send registration was dispatched against. Known
 * carries the id that was current at dispatch, which may itself be null.
 * Unknown means dispatch could not read one, and the stale path treats it
 * as no baseline at all. */
type Baseline = { kind: "known"; runId: unknown } | { kind: "unknown" };

/** What an armed registration still waits for. `fireOnDone` fires on the
 * first finished tick. `awaitingRun` waits until it has seen the run
 * working, or the wait grace runs out. Both carry `seenWorking`, because a
 * tick marks working on either kind, and the baseline, because a stored
 * record may carry one on a plain registration where nothing reads it. */
type Wait =
  | { kind: "fireOnDone"; seenWorking: boolean; baseline: Baseline }
  | { kind: "awaitingRun"; seenWorking: boolean; baseline: Baseline };

/** When the target last went missing from the thread lists. Either stamp
 * may be absent in a stored record, and dropMissing reads the monotonic
 * one only, so the two stay beside each other as they sat on disk. */
interface MissingStamp {
  since: unknown;
  sinceMono: unknown;
}

/** Registration state in memory. `armed` has no token. `firing` carries the
 * token its claim was written with, which is null only in a stored record
 * this daemon did not write. Recovery treats that null as the token
 * mismatch it is and re-arms. `other` keeps the whole stored record,
 * because nothing here may rewrite a state it does not know. */
type RegistrationState =
  | { kind: "armed"; wait: Wait; missing: MissingStamp | null }
  | { kind: "firing"; token: string | null; wait: Wait; missing: MissingStamp | null }
  | { kind: "other"; record: StoredRegistration };

interface Registration {
  id: string;
  target: string;
  command: string;
  state: RegistrationState;
  createdAt: unknown;
  createdMonotonic: unknown;
  lastError: unknown;
  /** Stored fields this build does not read. They ride along untouched. */
  extra: Record<string, unknown>;
}

interface Registry {
  version: unknown;
  registrations: Registration[];
  extra: Record<string, unknown>;
}

/** What the daemon needs from T3: two thread lists and one final message. */
export interface NotifyBackend {
  /** Whole thread lists per machine, and a message per machine that failed. */
  snapshots: () => Promise<{
    snapshots: Record<string, Array<Record<string, unknown>>>;
    failures: Record<string, string>;
  }>;
  /** The last assistant message of the thread's latest run, strict or not. */
  finalMessage: (
    machine: string,
    thread: Record<string, unknown>,
    strict: boolean,
  ) => Promise<string>;
}

function numberFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/* Paths. */

/** Where the watcher keeps its files, overridable for local runs. */
function watcherPath(): string {
  return (
    process.env.THREADS_NOTIFY_STATE_DIR ||
    path.join(os.homedir(), ".pi", "agent", ".tmp", "threads")
  );
}

/** Whether this instance may serve the watcher at all. A service started
 * from a scratch state dir is a test or a second instance, and it must not
 * arm or fire the live completion registry; THREADS_NOTIFY_STATE_DIR names
 * the directory it may serve instead. */
function servesWatcher(): boolean {
  return Boolean(process.env.THREADS_NOTIFY_STATE_DIR) || !process.env.CUSTOM_TOOLING_STATE_DIR;
}

let watcherDir: string | null = null;

function registryPath(): string {
  return path.join(watcherDir!, "notify.json");
}

function lockPath(): string {
  return path.join(watcherDir!, "notify.lock");
}

function notifySocketPath(): string {
  return path.join(watcherDir!, "notify.sock");
}

function claimPath(registrationId: string): string {
  return path.join(watcherDir!, `notify-${registrationId}.claim`);
}

/* One line on the daemon's stderr, never the command or the final message. */

function log(message: unknown): void {
  process.stderr.write(`threads-notify: ${oneLine(message)}\n`);
}

function mono(): number {
  return Number(process.hrtime.bigint()) / 1e9;
}

function now(): string {
  return new Date().toISOString();
}

function pyRepr(value: unknown): string {
  if (typeof value === "string") {
    if (!value.includes("'")) return `'${value}'`;
    if (!value.includes('"')) return `"${value}"`;
    return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  }
  if (value === null) return "None";
  return String(value);
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error ?? "");
}

/* The state directory, 0700, made before anything binds into it: a bind
 * into a directory that does not exist yet fails with EACCES and serves no
 * watcher at all. An existing directory keeps whatever mode it has, so a
 * loose one is tightened here instead of inherited. */
function makeStateDir(): void {
  const dir = watcherDir!;
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  if ((fs.statSync(dir).mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
}

/* The registry. Node runs one thing at a time, so a load-modify-save in a
 * synchronous function cannot interleave; saveRegistry replaces the file
 * atomically, so a reader never sees half a registry. */

function ensureState(): void {
  makeStateDir();
  try {
    const handle = fs.openSync(lockPath(), fs.constants.O_CREAT | fs.constants.O_RDWR, 0o600);
    fs.closeSync(handle);
  } catch {
    // saveRegistry reports a directory that cannot be written.
  }
  // A write killed before its rename leaves one of these; this process owns
  // the directory once it holds the socket, so they are all garbage here.
  try {
    for (const name of fs.readdirSync(watcherDir!)) {
      if (name.startsWith(TEMP_PREFIX)) silentUnlink(path.join(watcherDir!, name));
    }
  } catch {
    // Nothing listed, nothing to sweep.
  }
}

const STORED_FIELDS = new Set([
  "id",
  "target",
  "command",
  "state",
  "waitForWorking",
  "seenWorking",
  "createdAt",
  "createdMonotonic",
  "token",
  "lastError",
  "baselineRunId",
  "notFoundSince",
  "notFoundSinceMono",
]);

function stampPresent(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

/** One stored record into the in-memory union. Records this daemon writes
 * always conform. A stored record that does not is normalized at this
 * boundary, where the flag code carried the odd values through. Ids,
 * targets and commands read as strings, the two flags read by truthiness,
 * a firing token that is not a string reads as null, and an armed record
 * loses a stray token. That normalization touches only records no writer
 * in this codebase produces. A state this build does not know becomes
 * `other` and keeps its record whole. */
function toRegistration(stored: StoredRegistration): Registration {
  const extra: Record<string, unknown> = {};
  for (const key of Object.keys(stored)) {
    if (!STORED_FIELDS.has(key)) extra[key] = stored[key];
  }
  const base = {
    id: stringField(stored.id),
    target: stringField(stored.target),
    command: stringField(stored.command),
    createdAt: stored.createdAt,
    createdMonotonic: stored.createdMonotonic,
    lastError: stored.lastError,
    extra,
  };
  if (stored.state !== "armed" && stored.state !== "firing") {
    return { ...base, state: { kind: "other", record: stored } };
  }
  const wait: Wait = {
    kind: stored.waitForWorking ? "awaitingRun" : "fireOnDone",
    seenWorking: Boolean(stored.seenWorking),
    baseline: Object.hasOwn(stored, "baselineRunId")
      ? { kind: "known", runId: stored.baselineRunId }
      : { kind: "unknown" },
  };
  const missing: MissingStamp | null =
    !stampPresent(stored.notFoundSince) && !stampPresent(stored.notFoundSinceMono)
      ? null
      : { since: stored.notFoundSince, sinceMono: stored.notFoundSinceMono };
  if (stored.state === "armed") {
    return { ...base, state: { kind: "armed", wait, missing } };
  }
  return {
    ...base,
    state: {
      kind: "firing",
      token: typeof stored.token === "string" ? stored.token : null,
      wait,
      missing,
    },
  };
}

/** The stored state name for list output. `other` records keep the name
 * they were stored with, whatever this build makes of it. */
function stateName(item: Registration): unknown {
  return item.state.kind === "other" ? item.state.record.state : item.state.kind;
}

/** One in-memory registration back to its stored record, field for field
 * and in the order register writes them. An `other` record goes back as it
 * came, with only `lastError` synced, because the error helpers write it
 * beside the union in any kind. Assigning a key that is already there
 * keeps its place, and a new one lands at the end, as it did when the
 * flag code set the field directly. */
function toStored(item: Registration): StoredRegistration {
  if (item.state.kind === "other") {
    const record = item.state.record;
    if (item.lastError !== record.lastError) record.lastError = item.lastError;
    return record;
  }
  const state = item.state;
  const stored: StoredRegistration = {
    id: item.id,
    target: item.target,
    command: item.command,
    state: state.kind,
    waitForWorking: state.wait.kind === "awaitingRun",
    seenWorking: state.wait.seenWorking,
    createdAt: item.createdAt,
    createdMonotonic: item.createdMonotonic,
    token: state.kind === "firing" ? state.token : null,
    lastError: item.lastError,
  };
  if (state.wait.baseline.kind === "known") stored.baselineRunId = state.wait.baseline.runId;
  if (state.missing !== null) {
    if (state.missing.since !== undefined) stored.notFoundSince = state.missing.since;
    if (state.missing.sinceMono !== undefined) stored.notFoundSinceMono = state.missing.sinceMono;
  }
  Object.assign(stored, item.extra);
  return stored;
}

function loadRegistry(): Registry {
  let text: string;
  try {
    text = fs.readFileSync(registryPath(), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, registrations: [], extra: {} };
    throw error;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    throw new Error(`${registryPath()} is not valid JSON: ${messageOf(error)}`);
  }
  if (typeof payload !== "object" || payload === null || !Array.isArray((payload as StoredRegistry).registrations)) {
    throw new Error(`${registryPath()} has no registration list`);
  }
  const storedPayload = payload as StoredRegistry & Record<string, unknown>;
  const extra: Record<string, unknown> = {};
  for (const key of Object.keys(storedPayload)) {
    if (key !== "version" && key !== "registrations") extra[key] = storedPayload[key];
  }
  return {
    version: storedPayload.version,
    registrations: storedPayload.registrations.map(toRegistration),
    extra,
  };
}

/** Replace a file with 0600 content: temp file, fsync, rename, and fsync the
 * directory so a crash cannot leave the rename unsaved. */
function writeFileAtomic(file: string, text: string): void {
  const temporary = path.join(path.dirname(file), `${TEMP_PREFIX}${process.pid}-${randomUUID()}`);
  try {
    const handle = fs.openSync(temporary, fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_TRUNC, 0o600);
    try {
      fs.writeFileSync(handle, text);
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    fs.renameSync(temporary, file);
    let directory: number | null = null;
    try {
      directory = fs.openSync(path.dirname(file), "r");
      fs.fsyncSync(directory);
    } catch {
      // A directory that cannot be synced is not a reason to fail the write.
    } finally {
      if (directory !== null) fs.closeSync(directory);
    }
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // It was renamed, so there is nothing to remove.
    }
  }
}

function saveRegistry(payload: Registry): void {
  ensureState();
  const stored: Record<string, unknown> = {
    version: payload.version,
    registrations: payload.registrations.map(toStored),
    ...payload.extra,
  };
  writeFileAtomic(registryPath(), JSON.stringify(stored, null, 2) + "\n");
}

/** Load the registry, hand it to change, and save it when change returns
 * true. change runs on the freshly read file, so a change made from the
 * socket and one made by the loop cannot overwrite each other's work. */
function update(change: (payload: Registry) => boolean): void {
  const payload = loadRegistry();
  if (change(payload)) saveRegistry(payload);
}

function recordOf(payload: Registry, registrationId: string): Registration | undefined {
  return payload.registrations.find((item) => item.id === registrationId);
}

function silentUnlink(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    // Already gone, or never there.
  }
}

/* Claims. The daemon writes `waiting`, then `spawned` with the child pid.
 * The child rewrites the file with `started` true before it runs the
 * command, and that rewrite is its own code in notify-child.mjs. */

type Claim =
  | { kind: "waiting"; token: unknown; command: unknown }
  | { kind: "spawned"; token: unknown; pid: unknown; command: unknown }
  | { kind: "started"; token: unknown; pid: unknown; command: unknown };

/** The stored claim shape, field for field. `started` is written only by
 * the child, but the mapping covers it so a claim round-trips whole. */
function storedClaim(claim: Claim): Record<string, unknown> {
  return {
    token: claim.token,
    spawned: claim.kind !== "waiting",
    started: claim.kind === "started",
    pid: claim.kind === "waiting" ? null : claim.pid,
    command: claim.command,
  };
}

function writeClaim(registrationId: string, token: string, command: string, spawned = false, pid: number | null = null): void {
  const claim: Claim = spawned
    ? { kind: "spawned", token, pid, command }
    : { kind: "waiting", token, command };
  writeFileAtomic(claimPath(registrationId), JSON.stringify(storedClaim(claim)));
}

/** A claim file into its phase. The checks stay in the order the flag code
 * read them. Anything that does not say spawned is `waiting`, even if it
 * also says started, and recovery re-arms on that. The token stays as read,
 * so a claim with a missing or non-string token matches no registration
 * token, which is the mismatch the old comparison produced. */
function readClaim(file: string): Claim | null {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (typeof value !== "object" || value === null) return null;
    const fields = value as Record<string, unknown>;
    const token = fields.token;
    if (!fields.spawned) return { kind: "waiting", token, command: fields.command };
    if (fields.started) return { kind: "started", token, pid: fields.pid, command: fields.command };
    return { kind: "spawned", token, pid: fields.pid, command: fields.command };
  } catch {
    return null;
  }
}

function unlinkClaimIfToken(registrationId: string, token: string): void {
  const file = claimPath(registrationId);
  const claim = readClaim(file);
  if (claim !== null && claim.token === token) silentUnlink(file);
}

function processAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/* Requests. register, list and cancel are the three the CLI sends. */

async function register(target: string, command: string, waitForWorking = false): Promise<string> {
  const cleanTarget = String(target ?? "").trim();
  const cleanCommand = String(command ?? "").trim();
  if (!cleanTarget || !cleanCommand) throw new Error("register needs a target and a command");
  // The run baseline for the grace check: the target's latestRunId right now,
  // so a run that starts after dispatch reads as changed. Only a
  // waitForWorking registration consults it, so only that path pays for the
  // snapshot; a failed snapshot leaves the baseline unknown.
  const baseline: Baseline =
    waitForWorking && backend !== null ? await baselineRunId(cleanTarget) : { kind: "unknown" };
  const wait: Wait = waitForWorking
    ? { kind: "awaitingRun", seenWorking: false, baseline }
    : { kind: "fireOnDone", seenWorking: false, baseline: { kind: "unknown" } };
  const record: Registration = {
    id: randomUUID().replace(/-/g, ""),
    target: cleanTarget,
    command: cleanCommand,
    state: { kind: "armed", wait, missing: null },
    createdAt: now(),
    createdMonotonic: mono(),
    lastError: null,
    extra: {},
  };
  update((payload) => {
    payload.registrations.push(record);
    return true;
  });
  wakeLoop();
  return record.id;
}

function cancel(prefix: string): string {
  const clean = String(prefix ?? "").trim();
  if (!clean) throw new Error("cancel needs an id");
  let chosen: Registration | undefined;
  update((payload) => {
    const matches = payload.registrations.filter((item) => String(item.id).startsWith(clean));
    if (matches.length === 0) throw new Error(`no completion notification matches ${clean}`);
    if (matches.length > 1) throw new Error(`${clean} matches ${matches.length} notifications`);
    chosen = matches[0]!;
    payload.registrations = payload.registrations.filter((item) => item !== chosen);
    return true;
  });
  silentUnlink(claimPath(chosen!.id));
  return chosen!.id;
}

/** Public registration facts. Commands stay in the 0600 registry. */
function listing(): Array<Record<string, unknown>> {
  return loadRegistry().registrations.map((item) => ({
    id: item.id,
    target: item.target,
    state: stateName(item),
    createdAt: item.createdAt,
  }));
}

interface RequestReply {
  ok: boolean;
  error?: string;
  id?: string;
  registrations?: Array<Record<string, unknown>>;
}

async function answerRequest(request: unknown): Promise<RequestReply> {
  try {
    if (typeof request !== "object" || request === null || Array.isArray(request)) {
      throw new Error("request is not an object");
    }
    const fields = request as Record<string, unknown>;
    const op = fields.op;
    if (op === "register") {
      const id = await register(String(fields.target || ""), String(fields.command || ""), Boolean(fields.waitForWorking));
      return { ok: true, id };
    }
    if (op === "list") return { ok: true, registrations: listing() };
    if (op === "cancel") return { ok: true, id: cancel(String(fields.id || "")) };
    return { ok: false, error: `unknown op ${pyRepr(op)}` };
  } catch (error) {
    return { ok: false, error: oneLine(messageOf(error)) };
  }
}

/* The socket. */

/** Whether a daemon answers on that socket right now. */
function socketAnswers(file: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createConnection(file);
    let settled = false;
    const done = (value: boolean) => {
      if (settled) return;
      settled = true;
      probe.destroy();
      resolve(value);
    };
    probe.setTimeout(500, () => done(false));
    probe.on("connect", () => done(true));
    probe.on("error", () => done(false));
  });
}

/** One reply line: JSON text with unescaped non-ASCII, `", "` between
 * items and `": "` after keys. The CLI parses it either way; a raw reader
 * sees no difference. */
function pythonJson(value: unknown): string {
  const text = JSON.stringify(value);
  let out = "";
  let inString = false;
  let escaped = false;
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    if (inString) {
      if (escaped) {
        out += char;
        escaped = false;
      } else if (char === "\\") {
        out += char;
        escaped = true;
      } else if (char === '"') {
        out += char;
        inString = false;
      } else {
        out += char;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
    } else if (char === ",") {
      out += ", ";
    } else if (char === ":") {
      out += ": ";
    } else {
      out += char;
    }
  }
  return out;
}

function writeReply(connection: net.Socket, reply: unknown): void {
  try {
    connection.write(pythonJson(reply) + "\n");
  } catch {
    // The caller went away; nothing left to answer.
  }
  connection.end();
}

function serveIpc(): net.Server {
  const server = net.createServer((connection) => {
    let buffer = "";
    connection.on("error", () => undefined);
    connection.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf-8");
      const at = buffer.indexOf("\n");
      if (at < 0) {
        if (buffer.length <= REQUEST_BYTES) return;
        writeReply(connection, { ok: false, error: "request is past the size cap" });
        return;
      }
      const line = buffer.slice(0, at);
      buffer = "";
      let request: unknown;
      try {
        request = JSON.parse(line);
      } catch {
        writeReply(connection, { ok: false, error: "request is not JSON" });
        return;
      }
      answerRequest(request).then((reply) => writeReply(connection, reply));
    });
  });
  return server;
}

function listen(server: net.Server, file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", (error) => reject(error));
    server.listen(file, () => {
      try {
        fs.chmodSync(file, 0o600);
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });
}

/* Thread lists, through the backend. */

interface Snapshots {
  snapshots: Record<string, Array<Record<string, unknown>>>;
  failed: Set<string>;
}

async function listThreads(): Promise<Snapshots> {
  const { snapshots, failures } = await backend!.snapshots();
  for (const [name, text] of Object.entries(failures)) log(`${name} thread list failed: ${text}`);
  return { snapshots, failed: new Set(Object.keys(failures)) };
}

function listFailedFor(target: string, failed: Set<string>): boolean {
  const [machine] = splitThreadRef(target);
  if (machine) return failed.has(machine);
  return THREAD_MACHINES.every((name) => failed.has(name));
}

async function baselineRunId(target: string): Promise<Baseline> {
  let listed: Snapshots;
  try {
    listed = await listThreads();
  } catch {
    return { kind: "unknown" };
  }
  if (listFailedFor(target, listed.failed)) return { kind: "unknown" };
  let found: [string, Record<string, unknown>] | null;
  try {
    found = findThread(target, listed.snapshots);
  } catch {
    return { kind: "unknown" };
  }
  if (found === null) return { kind: "unknown" };
  const runId = found[1].latestRunId;
  return { kind: "known", runId: typeof runId === "string" && runId ? runId : null };
}


/** The one thread a stored target names: [machine, thread], or null. */
function findThread(
  target: string,
  snapshots: Record<string, Array<Record<string, unknown>>>,
): [string, Record<string, unknown>] | null {
  const [machine, prefix] = splitThreadRef(target);
  const wanted = bare(prefix);
  if (!wanted) return null;
  const machines = machine ? [machine] : [...THREAD_MACHINES];
  const matches: Array<[string, Record<string, unknown>]> = [];
  for (const name of machines) {
    for (const thread of snapshots[name] || []) {
      const threadId = String(thread.threadId || "");
      if (bare(threadId).startsWith(wanted) || tail(threadId).startsWith(wanted)) matches.push([name, thread]);
    }
  }
  if (matches.length === 0) return null;
  const exact = matches.filter((match) => bare(String(match[1].threadId || "")) === wanted);
  if (exact.length === 1) return exact[0]!;
  if (matches.length === 1) return matches[0]!;
  throw new Error(`${target} matches ${matches.length} threads`);
}

/* Bookkeeping per registration. `lastError` is not part of the state union.
 * It is written beside it in any kind, `other` included, exactly as the
 * flag code wrote it. */

function noteError(registrationId: string, error: unknown): void {
  const text = oneLine(messageOf(error));
  let written = false;
  update((payload) => {
    const current = recordOf(payload, registrationId);
    if (current === undefined || current.lastError === text) return false;
    current.lastError = text;
    written = true;
    return true;
  });
  if (written) log(`${registrationId.slice(0, SHORT)} ${text}`);
}

function clearError(registrationId: string): void {
  update((payload) => {
    const current = recordOf(payload, registrationId);
    if (current === undefined || !current.lastError) return false;
    current.lastError = null;
    return true;
  });
}

/** `armed` to `firing`. The wait and the missing stamp carry over, because
 * a re-arm puts them back. False when the record is not armed. */
function beginFiring(item: Registration, token: string): boolean {
  const state = item.state;
  if (state.kind !== "armed") return false;
  item.state = { kind: "firing", token, wait: state.wait, missing: state.missing };
  return true;
}

/** `firing` back to `armed`, as a spawn that ran nothing used to. False
 * when the record is not firing. */
function rearm(item: Registration): boolean {
  const state = item.state;
  if (state.kind !== "firing") return false;
  item.state = { kind: "armed", wait: state.wait, missing: state.missing };
  return true;
}

/** Re-arm only the firing record that owns this token. An armed record has
 * no token to match, and a firing record with a null token matches none,
 * which is what the old token comparison produced. */
function rearmWithToken(item: Registration, token: string): boolean {
  const state = item.state;
  return state.kind === "firing" && state.token === token ? rearm(item) : false;
}

/** The missing stamp in any kind. An `other` record keeps its stamps in the
 * stored record it carries, and they stay inert there. */
function missingOf(item: Registration): MissingStamp | null {
  const state = item.state;
  if (state.kind !== "other") return state.missing;
  const since = state.record.notFoundSince;
  const sinceMono = state.record.notFoundSinceMono;
  if (!stampPresent(since) && !stampPresent(sinceMono)) return null;
  return { since, sinceMono };
}

/** A missing stamp with its present stamps removed. A stamp stored as
 * null stays, because the old per-field deletes removed a stamp only when
 * it was neither absent nor null. Both gone reads as no stamp. */
function clearedMissing(missing: MissingStamp): MissingStamp | null {
  const since = stampPresent(missing.since) ? undefined : missing.since;
  const sinceMono = stampPresent(missing.sinceMono) ? undefined : missing.sinceMono;
  return since === undefined && sinceMono === undefined ? null : { since, sinceMono };
}

/** Resolve firing claims left by a restart or a finished child process. */
function recoverClaims(): void {
  update((payload) => {
    let changed = false;
    const keep: Registration[] = [];
    for (const item of payload.registrations) {
      const state = item.state;
      // A record that is not firing is left alone, `other` included. That
      // tolerance is deliberate. An unknown state is never rewritten here.
      if (state.kind !== "firing") {
        keep.push(item);
        continue;
      }
      const file = claimPath(item.id);
      if (!fs.existsSync(file)) {
        // No claim at all: the daemon died before writing one, so nothing ran.
        rearm(item);
        changed = true;
        keep.push(item);
        continue;
      }
      const claim = readClaim(file);
      if (claim === null) {
        log(`${item.id.slice(0, SHORT)} claim read failed`);
        keep.push(item);
        silentUnlink(file);
        continue;
      }
      if (claim.token !== state.token || claim.kind === "waiting") {
        rearm(item);
        changed = true;
        keep.push(item);
        silentUnlink(file);
        continue;
      }
      if (claim.kind === "started") {
        // The command started; the ping is owed by that child, not by us.
        changed = true;
        silentUnlink(file);
        continue;
      }
      if (!processAlive(claim.pid)) {
        rearm(item);
        changed = true;
        keep.push(item);
        silentUnlink(file);
        continue;
      }
      // A live child owns this claim. Leave the file in place: the child
      // writes `started` before it runs, and the next restart reads that and
      // drops the registration without firing again.
      keep.push(item);
    }
    if (!changed) return false;
    payload.registrations = keep;
    return true;
  });
}

/* The tick. */

function runOpen(thread: Record<string, unknown>): boolean {
  return WORKING_STATUSES.has(String(thread.status ?? ""));
}

function stateOf(thread: Record<string, unknown>): string {
  if (thread.settled) return "settled";
  if (WORKING_STATUSES.has(String(thread.status ?? ""))) return "working";
  if (thread.snoozed) return "snoozed";
  return "inbox";
}

function isDone(thread: Record<string, unknown>): boolean {
  return !runOpen(thread) && stateOf(thread) !== "working";
}

/** True when a dispatched run has not been observed finishing yet. Only an
 * `awaitingRun` wait that has not seen working can be in this state. */
function waitingForRun(item: Registration, thread: Record<string, unknown>): boolean {
  const state = item.state;
  if (state.kind !== "armed" || state.wait.kind !== "awaitingRun" || state.wait.seenWorking) return false;
  if (runOpen(thread)) return true;
  const status = thread.status;
  return status === undefined || status === null || status === "idle";
}

/** Record that the run was seen working. An armed record takes the mark on
 * either wait kind, as a tick has always done. A firing or `other` record
 * takes nothing, and no tick hands one here. */
function observeWorking(item: Registration): boolean {
  const state = item.state;
  if (state.kind !== "armed" || state.wait.seenWorking) return false;
  state.wait.seenWorking = true;
  return true;
}

function markWorking(item: Registration): void {
  update((payload) => {
    const current = recordOf(payload, item.id);
    if (current === undefined) return false;
    return observeWorking(current);
  });
  clearError(item.id);
}

function ageOfStamp(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  const value = Number(raw);
  if (!Number.isFinite(value)) return null;
  return mono() - value;
}

function restampCreated(item: Registration): void {
  update((payload) => {
    const current = recordOf(payload, item.id);
    if (current === undefined) return false;
    current.createdMonotonic = mono();
    return true;
  });
}

function waitGraceExpired(item: Registration): boolean {
  const age = ageOfStamp(item.createdMonotonic);
  if (age === null) return false;
  if (age < 0) {
    restampCreated(item);
    return false;
  }
  return age >= WAIT_GRACE_SECONDS;
}

/** Forget a past miss now that the target is listed again. The stamp is
 * cleared in any kind that carries one, as the field deletes always did. */
function clearMissing(item: Registration): void {
  const snapshot = missingOf(item);
  if (snapshot === null) return;
  // The old gate, kept. A snapshot whose since stamp is falsy and whose
  // mono stamp is absent never reached the update at all.
  if (!snapshot.since && (snapshot.sinceMono === undefined || snapshot.sinceMono === null)) return;
  update((payload) => {
    const current = recordOf(payload, item.id);
    if (current === undefined || missingOf(current) === null) return false;
    const state = current.state;
    if (state.kind === "other") {
      if (stampPresent(state.record.notFoundSince)) delete state.record.notFoundSince;
      if (stampPresent(state.record.notFoundSinceMono)) delete state.record.notFoundSinceMono;
    } else if (state.missing !== null) {
      state.missing = clearedMissing(state.missing);
    }
    return true;
  });
}

/** Drop a target missing past grace. True means stop processing it. */
function dropMissing(item: Registration): boolean {
  let dropped = false;
  update((payload) => {
    const current = recordOf(payload, item.id);
    if (current === undefined || current.state.kind !== "armed") {
      // Tolerated as before. A record that left `armed` since the tick
      // snapshot, or vanished, answers true here and the caller logs the
      // dropping line over a record this function did not drop.
      dropped = true;
      return false;
    }
    const state = current.state;
    const missing = state.missing;
    if (missing === null || missing.sinceMono === undefined || missing.sinceMono === null) {
      state.missing = { since: now(), sinceMono: mono() };
      return true;
    }
    const age = mono() - Number(missing.sinceMono);
    if (!Number.isFinite(age)) return false;
    if (age < 0) {
      state.missing = { since: now(), sinceMono: mono() };
      return true;
    }
    if (age < MISSING_GRACE_SECONDS) return false;
    payload.registrations = payload.registrations.filter((entry) => entry !== current);
    dropped = true;
    return true;
  });
  if (dropped) log(`${item.id.slice(0, SHORT)} ${item.target} not in thread list, dropping`);
  return dropped;
}

async function fire(
  item: Registration,
  machine: string,
  thread: Record<string, unknown>,
  message?: string,
): Promise<void> {
  let text = message;
  if (text === undefined) {
    try {
      text = await backend!.finalMessage(machine, thread, false);
    } catch (error) {
      noteError(item.id, `final message failed: ${messageOf(error)}`);
      return;
    }
  }
  const token = randomUUID().replace(/-/g, "");
  let began = false;
  update((payload) => {
    const current = recordOf(payload, item.id);
    if (current === undefined || !beginFiring(current, token)) return false;
    current.lastError = null;
    began = true;
    return true;
  });
  if (!began) return;
  const file = claimPath(item.id);
  let child: ChildProcess | null = null;
  try {
    writeClaim(item.id, token, item.command);
    child = spawn(process.execPath, [CHILD, file, token], {
      stdio: ["pipe", "ignore", "ignore"],
      env: commandEnvironment(item, machine, thread),
      detached: true,
    });
    writeClaim(item.id, token, item.command, true, child.pid ?? null);
  } catch (error) {
    try {
      child?.kill("SIGKILL");
    } catch {
      // It never started, or it already left.
    }
    update((payload) => {
      const current = recordOf(payload, item.id);
      if (current === undefined || !rearmWithToken(current, token)) return false;
      return true;
    });
    silentUnlink(file);
    noteError(item.id, `command failed to start: ${messageOf(error)}`);
    return;
  }
  child.stdin?.on("error", () => undefined);
  try {
    child.stdin?.end(text ?? "");
  } catch {
    // The child closed its stdin; the command still runs.
  }
  finishCommand(child, item.id, token);
}

/** Log a failure in one line, then remove the one-shot registration. */
function finishCommand(child: ChildProcess, registrationId: string, token: string): void {
  let handled = false;
  child.on("error", (error) => {
    if (handled) return;
    handled = true;
    update((payload) => {
      const current = recordOf(payload, registrationId);
      if (current === undefined || !rearmWithToken(current, token)) return false;
      return true;
    });
    unlinkClaimIfToken(registrationId, token);
    noteError(registrationId, `command failed to start: ${messageOf(error)}`);
  });
  child.on("close", (code, signal) => {
    if (handled) return;
    handled = true;
    if (signal) log(`notification ${registrationId.slice(0, SHORT)} died by signal ${signalNumber(signal)}`);
    else if (code !== 0 && code !== null) log(`notification ${registrationId.slice(0, SHORT)} exited ${code}`);
    update((payload) => {
      // Only the firing record that owns this token is removed. An armed
      // record has no token to match, as a null token never matched.
      const kept = payload.registrations.filter(
        (item) =>
          !(item.id === registrationId && item.state.kind === "firing" && item.state.token === token),
      );
      if (kept.length === payload.registrations.length) return false;
      payload.registrations = kept;
      return true;
    });
    unlinkClaimIfToken(registrationId, token);
  });
}

function signalNumber(signal: NodeJS.Signals): number {
  return os.constants.signals[signal] ?? 0;
}

function commandEnvironment(item: Registration, machine: string, thread: Record<string, unknown>): NodeJS.ProcessEnv {
  const runId = thread.latestRunId;
  return {
    ...process.env,
    THREAD_ID: String(thread.threadId ?? ""),
    THREAD_MACHINE: machine,
    THREAD_TITLE: String(thread.title ?? ""),
    THREAD_STATUS: String(thread.status ?? ""),
    THREAD_LINK: String(thread.link ?? ""),
    THREAD_RUN_ID: typeof runId === "string" || typeof runId === "number" ? String(runId) : "",
    THREAD_NOTIFY_ID: item.id,
  };
}

/* A dispatched run never seen working, past the grace: fire or drop. The
 * decision is the run baseline, not the message text: a different run id now
 * means a run began since and the command fires, even with no assistant text;
 * an unchanged one means the thread never ran. */
async function resolveStaleWait(
  item: Registration,
  machine: string,
  thread: Record<string, unknown>,
): Promise<void> {
  const runId = thread.latestRunId;
  // The tick hands over an armed snapshot, so its wait holds the baseline.
  // A firing snapshot carries the same wait. Anything else reads as no
  // baseline, which is the path an absent baselineRunId always took.
  const snapshot = item.state;
  const baseline: Baseline = snapshot.kind === "other" ? { kind: "unknown" } : snapshot.wait.baseline;
  if (baseline.kind === "known" && runId === baseline.runId) {
    dropRecord(item);
    log(`${item.id.slice(0, SHORT)} dispatch went nowhere, thread never ran, dropping`);
    return;
  }
  const strict = baseline.kind === "known";
  let message: string;
  try {
    message = await backend!.finalMessage(machine, thread, strict);
  } catch (error) {
    noteError(item.id, `final message failed: ${messageOf(error)}`);
    return;
  }
  if (!message && !strict) {
    dropRecord(item);
    log(`${item.id.slice(0, SHORT)} dispatch went nowhere, thread never ran, dropping`);
    return;
  }
  log(`${item.id.slice(0, SHORT)} run never seen, grace expired, firing`);
  await fire(item, machine, thread, message);
}

function dropRecord(item: Registration): void {
  update((payload) => {
    const kept = payload.registrations.filter((entry) => entry.id !== item.id);
    if (kept.length === payload.registrations.length) return false;
    payload.registrations = kept;
    return true;
  });
}

let ticking = false;

/** One poll. A tick that throws is the loop's to log, not to die on. */
async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    recoverClaims();
    const armed = loadRegistry()
      .registrations.filter((item) => item.state.kind === "armed")
      .map((item) => structuredClone(item));
    if (armed.length === 0) return;
    const { snapshots, failed } = await listThreads();
    for (const item of armed) {
      let found: [string, Record<string, unknown>] | null;
      try {
        found = findThread(String(item.target || ""), snapshots);
      } catch (error) {
        noteError(item.id, error);
        continue;
      }
      if (found === null) {
        // A failed list is not an absence: the registration only ages on
        // ticks where its machine actually answered.
        if (listFailedFor(String(item.target || ""), failed)) continue;
        if (dropMissing(item)) continue;
        noteError(item.id, `${item.target} is not in the thread list`);
        continue;
      }
      clearMissing(item);
      const [machine, thread] = found;
      if (!isDone(thread)) {
        markWorking(item);
        continue;
      }
      if (waitingForRun(item, thread)) {
        if (waitGraceExpired(item)) await resolveStaleWait(item, machine, thread);
        else clearError(item.id);
        continue;
      }
      await fire(item, machine, thread);
    }
  } finally {
    ticking = false;
  }
}

/** Whether the loop owes anyone a poll: an armed or firing registration.
 * An `other` record owes none. It sits inert until a cancel or a list
 * touches it, as an unknown state string always did. */
function hasPending(): boolean {
  return loadRegistry().registrations.some(
    (item) => item.state.kind === "armed" || item.state.kind === "firing",
  );
}

/* The loop. It sleeps with no timeout while nothing is pending, and
 * register() wakes it, so an empty registry costs no thread list at all. */

let pendingWork = false;
let waiter: (() => void) | null = null;
let stopping = false;
let loopRunning = false;

function wakeLoop(): void {
  pendingWork = true;
  const resume = waiter;
  waiter = null;
  if (resume) resume();
}

function waitForWork(timeoutMs: number | null): Promise<void> {
  if (pendingWork || stopping) return Promise.resolve();
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | null = null;
    waiter = () => {
      if (timer !== null) clearTimeout(timer);
      waiter = null;
      resolve();
    };
    if (timeoutMs !== null) {
      timer = setTimeout(() => {
        waiter = null;
        resolve();
      }, timeoutMs);
    }
  });
}

async function pollForever(): Promise<void> {
  loopRunning = true;
  while (!stopping) {
    try {
      await tick();
    } catch (error) {
      log(`poll failed: ${messageOf(error)}`);
    }
    if (stopping) break;
    pendingWork = false;
    let pending: boolean;
    try {
      pending = hasPending();
    } catch (error) {
      // A bad registry still owes a retry.
      log(`poll failed: ${messageOf(error)}`);
      pending = true;
    }
    await waitForWork(pending ? POLL_SECONDS * 1000 : null);
  }
  loopRunning = false;
}

/* Wiring. */

let backend: NotifyBackend | null = null;
let server: net.Server | null = null;

/** Start the daemon in this process. Returns the socket server when it owns
 * the socket, or null when another daemon already answers there. */
export async function startNotify(serveBackend: NotifyBackend): Promise<net.Server | null> {
  if (!servesWatcher()) {
    log("off: a scratch state dir needs THREADS_NOTIFY_STATE_DIR to serve one");
    return null;
  }
  const chosen = watcherPath();
  if (server !== null) return server;
  watcherDir = chosen;
  backend = serveBackend;
  const file = notifySocketPath();
  if (fs.existsSync(file)) {
    if (await socketAnswers(file)) {
      // Another daemon owns this socket. Two pollers
      // over one registry would fire twice, so this instance stops before it
      // reads or writes anything there.
      log(`already running at ${file}`);
      watcherDir = null;
      return null;
    }
    silentUnlink(file);
  }
  // Make the directory first. Binding into a missing directory fails and
  // drops the watcher.
  try {
    makeStateDir();
  } catch (error) {
    log(`cannot make ${chosen}: ${messageOf(error)}`);
    watcherDir = null;
    return null;
  }
  const bound = serveIpc();
  try {
    await listen(bound, file);
  } catch (error) {
    log(`cannot bind ${file}: ${messageOf(error)}`);
    watcherDir = null;
    return null;
  }
  // Holding the socket makes this process the one owner, so claims and the
  // registry can be repaired now and not before.
  server = bound;
  ensureState();
  try {
    recoverClaims();
  } catch (error) {
    // A damaged registry does not stop the tool socket; the loop logs it
    // again on every tick.
    log(`poll failed: ${messageOf(error)}`);
  }
  log(`watching ${registryPath()}`);
  if (!loopRunning) void pollForever();
  return server;
}

export function stopNotify(): void {
  stopping = true;
  wakeLoop();
  if (server !== null) {
    const closing = server;
    server = null;
    try {
      closing.close();
    } catch {
      // Already closed.
    }
    silentUnlink(notifySocketPath());
  }
}

/* The client. `threads notify-me` sends one request and prints one line. */

export class NotifyFailure extends Error {}

function connectErrorText(error: NodeJS.ErrnoException): string {
  if (error.code === "ENOENT") return "[Errno 2] No such file or directory";
  if (error.code === "ECONNREFUSED") return "[Errno 111] Connection refused";
  if (error.code === "ETIMEDOUT" || error.code === "EAGAIN") return "timed out";
  return error.message;
}

export function notifyRequest(op: string, payload: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const file = path.join(watcherPath(), "notify.sock");
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(file);
    let answer = "";
    let settled = false;
    const fail = (text: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new NotifyFailure(text));
    };
    socket.setTimeout(2000, () => fail(`threads-notify-service is not answering at ${file}: timed out`));
    socket.on("connect", () => {
      socket.write(JSON.stringify({ op, ...payload }) + "\n");
    });
    socket.on("data", (chunk: Buffer) => {
      answer += chunk.toString("utf-8");
      const at = answer.indexOf("\n");
      if (at < 0) return;
      const line = answer.slice(0, at);
      settled = true;
      socket.destroy();
      let reply: unknown;
      try {
        reply = JSON.parse(line);
      } catch (error) {
        reject(new NotifyFailure(`threads-notify-service sent a bad reply: ${messageOf(error)}`));
        return;
      }
      if (typeof reply !== "object" || reply === null || !(reply as { ok?: unknown }).ok) {
        const detail = typeof reply === "object" && reply !== null ? (reply as { error?: unknown }).error : null;
        reject(new NotifyFailure(oneLine(String(detail || "unknown watcher error"))));
        return;
      }
      resolve(reply as Record<string, unknown>);
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      fail(`threads-notify-service is not answering at ${file}: ${connectErrorText(error)}`);
    });
  });
}

export const notifyServiceTool: ToolDef = {
  name: "threads-notify-service",
  description: "The completion daemon: registrations and the poll that fires them.",
  usage: "threads-notify-service",
  // Every argument, --help included, gets the same refusal.
  helpThroughRun: true,
  help: () => "",
  run: async (args: string[]) => {
    if (args.length > 0) {
      return { ok: false, error: "threads-notify-service takes no arguments", exitCode: 2 };
    }
    if (server === null) {
      return {
        ok: false,
        error: "the notify daemon is not running here; set THREADS_NOTIFY_STATE_DIR to serve one",
        exitCode: 1,
      };
    }
    return { ok: true, text: `watching ${registryPath()}`, exitCode: 0 };
  },
};
