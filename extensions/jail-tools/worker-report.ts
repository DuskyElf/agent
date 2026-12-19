/**
 * Host-side worker_report tool for structured worker sessions.
 *
 * This module runs in the Pi process on the host and calls the Orca CLI
 * with execFile and an argument array. The orca-runtime grant separately
 * binds the runtime metadata file and socket into jailed worker and bot
 * guests, so guest processes can reach the runtime through the CLI. This
 * tool does not use those guest binds. index.ts registers the tool only
 * when isStructuredWorkerEnv passes on the host process env and the
 * classified profile is report eligible.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const WORKER_REPORT_MAX_CHARS = 12000;

/** The task id shape Orca uses: a task_ prefix plus alphanumeric id text. */
export const TASK_ID_PATTERN = /^task_[A-Za-z0-9]+$/;

export type WorkerReportStatus = "completed" | "blocked" | "failed";

const WORKER_STATUSES: readonly WorkerReportStatus[] = ["completed", "blocked", "failed"];

/** CLI values for orchestration task-update --status. The CLI accepts
 * pending, ready, dispatched, completed, failed, and blocked, so the
 * worker statuses map by identity and blocked stays blocked. */
export const WORKER_REPORT_CLI_STATUS: Record<WorkerReportStatus, string> = {
  completed: "completed",
  blocked: "blocked",
  failed: "failed",
};

export interface ValidWorkerReport {
  taskId: string;
  status: WorkerReportStatus;
  report: string;
}

export function validateWorkerReport(input: {
  task_id?: unknown;
  status?: unknown;
  report?: unknown;
}): ValidWorkerReport {
  const taskId = input?.task_id;
  if (typeof taskId !== "string" || !TASK_ID_PATTERN.test(taskId)) {
    throw new Error("worker_report: task_id must be a task id like task_<id>");
  }
  const status = input?.status;
  if (typeof status !== "string" || !(WORKER_STATUSES as readonly string[]).includes(status)) {
    throw new Error('worker_report: status must be "completed", "blocked", or "failed"');
  }
  const report = input?.report;
  if (typeof report !== "string" || report.trim().length === 0) {
    throw new Error("worker_report: report must be a non-empty string");
  }
  if (report.length > WORKER_REPORT_MAX_CHARS) {
    throw new Error(
      `worker_report: report is ${report.length} characters, over the ${WORKER_REPORT_MAX_CHARS} character cap`,
    );
  }
  return { taskId, status: status as WorkerReportStatus, report };
}

/** The registration gate. Orca sets ORCA_TERMINAL_HANDLE in the host Pi
 * process env at terminal spawn, and a dispatched structured worker
 * terminal handle starts with structworker_. Coordinator and bot home
 * sessions carry other handle values and do not pass. The model inside
 * the jail cannot change the host process env, so the signal cannot be
 * forged from the guest. */
export function isStructuredWorkerEnv(env: { ORCA_TERMINAL_HANDLE?: string | undefined }): boolean {
  return typeof env.ORCA_TERMINAL_HANDLE === "string" && env.ORCA_TERMINAL_HANDLE.startsWith("structworker_");
}

/** This worker's own task id from the explicit env override
 * JAIL_TOOLS_OWN_TASK_ID, when a launcher sets it. Installed Orca puts no
 * own-task env var in the structured worker Pi process env: the bundle
 * sets only ORCA_TERMINAL_HANDLE, ORCA_STRUCTURED_SESSION=1, and
 * ORCA_AGENT_SESSION_ID there, and the own task id arrives in the dispatch
 * preamble text. The primary resolution is the worker-list lookup below,
 * keyed by the structworker_ terminal handle already in env. This env
 * override stays available for a launcher that sets it explicitly. */
export function structuredWorkerOwnTaskId(env: {
  ORCA_TERMINAL_HANDLE?: string | undefined;
  JAIL_TOOLS_OWN_TASK_ID?: string | undefined;
}): string | null {
  if (!isStructuredWorkerEnv(env)) return null;
  const id = env.JAIL_TOOLS_OWN_TASK_ID;
  return typeof id === "string" && TASK_ID_PATTERN.test(id) ? id : null;
}

/** Parse worker-list JSON output and return the task id for the row whose
 * terminal handle equals this worker's handle. The installed CLI prints
 * worker-list --json wrapped as { ok, result: { workers: [...] } }, and
 * the concise rows carry taskId and terminal (agentTerminalHandle)
 * fields. Only that wrapped shape is read. Returns null otherwise. */
export function parseWorkerListOwnTask(stdout: string, terminalHandle: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const result = (parsed as { result?: unknown }).result;
  if (typeof result !== "object" || result === null) return null;
  const workers = (result as { workers?: unknown }).workers;
  if (!Array.isArray(workers)) return null;
  for (const row of workers) {
    if (typeof row !== "object" || row === null) continue;
    const candidate = row as { terminal?: unknown; taskId?: unknown };
    if (candidate.terminal === terminalHandle && typeof candidate.taskId === "string" && TASK_ID_PATTERN.test(candidate.taskId)) {
      return candidate.taskId;
    }
  }
  return null;
}

function findCliBin(): string | null {
  for (const cmd of ["orca-ide", "orca"]) {
    for (const dir of (process.env.PATH || "").split(":")) {
      if (!dir) continue;
      const candidate = path.join(dir, cmd);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile() || (st.mode & 0o111) === 0) continue;
        return fs.realpathSync(candidate);
      } catch {
        continue;
      }
    }
  }
  return null;
}

/** Resolved once at module load from the host PATH, orca-ide then orca. */
export const ORCA_CLI_BIN: string | null = findCliBin();

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type CliExec = (bin: string, args: string[]) => Promise<CliResult>;

const defaultExec: CliExec = (bin, args) =>
  new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 15_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) });
        return;
      }
      const code = (error as { code?: unknown }).code;
      if (typeof code === "number") {
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      } else {
        reject(error);
      }
    });
  });

export function buildWorkerReportArgs(report: ValidWorkerReport): string[] {
  return [
    "orchestration",
    "task-update",
    "--id",
    report.taskId,
    "--status",
    WORKER_REPORT_CLI_STATUS[report.status],
    `--result=${report.report}`,
  ];
}

/** Validate, then call orchestration task-update on the host. Validation
 * runs first, so a bad call never reaches the CLI. When ownTaskId is
 * given, the report task id must equal it exactly. On CLI failure the
 * thrown error carries the CLI stdout and stderr text. On success the
 * returned text is a one-line confirmation naming task id and status.
 * The report rides in one --result=<report> token because the installed
 * CLI parser treats a following token starting with -- as a new flag. */
export async function runWorkerReport(
  input: { task_id?: unknown; status?: unknown; report?: unknown },
  exec: CliExec = defaultExec,
  bin: string | null = ORCA_CLI_BIN,
  ownTaskId: string | null = null,
): Promise<string> {
  const report = validateWorkerReport(input);
  if (ownTaskId !== null && report.taskId !== ownTaskId) {
    throw new Error("worker_report: task_id does not match this worker's own task");
  }
  if (!bin) {
    throw new Error("worker_report: orca CLI (orca-ide or orca) not found on the host PATH");
  }
  const args = buildWorkerReportArgs(report);
  const out = await exec(bin, args);
  if (out.code !== 0) {
    const text = [out.stdout, out.stderr].filter((part) => part.trim().length > 0).join("\n");
    throw new Error(text || `worker_report: orca CLI exited with code ${out.code}`);
  }
  return `worker_report: task ${report.taskId} marked ${report.status}`;
}

/** The nextCursor from a wrapped worker-list result object, or null
 * when the page is the last one or the shape is anything else. */
export function parseWorkerListNextCursor(stdout: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const result = (parsed as { result?: unknown }).result;
  if (typeof result !== "object" || result === null) return null;
  const cursor = (result as { nextCursor?: unknown }).nextCursor;
  return typeof cursor === "string" && cursor.length > 0 ? cursor : null;
}

export const WORKER_LIST_MAX_PAGES = 20;

/** Outcome of the own-task lookup. Truncation is distinct from
 * not-found: the search stopped past the page cap with a cursor still
 * present, so the own row may exist beyond the cap. */
export type OwnTaskLookup =
  | { kind: "found"; taskId: string }
  | { kind: "not-found" }
  | { kind: "truncated" };

/** Resolve this worker's own task id host side. The explicit
 * JAIL_TOOLS_OWN_TASK_ID override wins when set. Otherwise the CLI
 * worker-list lookup keyed by the structworker_ terminal handle already
 * in env names the task. Every page request passes --terminal-state, so
 * only live workers scan. The filter runs active first, then
 * reclaimable: installed Orca maps a succeeded or failed worker row that
 * has not been released to reclaimable, not active, so an active-only
 * scan would lose a just-finished worker that is still settling. Pages
 * follow result.nextCursor until the row matches, the cursor is absent,
 * any cursor repeats, or 20 pages pass in a pass. */
export async function lookupOwnTaskId(
  env: { ORCA_TERMINAL_HANDLE?: string | undefined; JAIL_TOOLS_OWN_TASK_ID?: string | undefined },
  exec: CliExec = defaultExec,
  bin: string | null = ORCA_CLI_BIN,
): Promise<OwnTaskLookup> {
  const fromEnv = structuredWorkerOwnTaskId(env);
  if (fromEnv !== null) return { kind: "found", taskId: fromEnv };
  const handle = env.ORCA_TERMINAL_HANDLE;
  if (!handle || !bin) return { kind: "not-found" };
  let truncated = false;
  for (const terminalState of ["active", "reclaimable"]) {
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < WORKER_LIST_MAX_PAGES; page++) {
      const args = ["orchestration", "worker-list", "--json", "--terminal-state", terminalState];
      if (cursor !== null) args.push("--cursor", cursor);
      let out: CliResult;
      try {
        out = await exec(bin, args);
      } catch {
        return { kind: "not-found" };
      }
      if (out.code !== 0) return { kind: "not-found" };
      const found = parseWorkerListOwnTask(out.stdout, handle);
      if (found !== null) return { kind: "found", taskId: found };
      const next = parseWorkerListNextCursor(out.stdout);
      if (next === null || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
      if (page === WORKER_LIST_MAX_PAGES - 1) truncated = true;
    }
  }
  return truncated ? { kind: "truncated" } : { kind: "not-found" };
}

/** Registration decision. A structworker_ terminal handle in the host
 * process env plus a worker identity kind registers the tool. The own
 * task id resolves lazily at first execution through lookupOwnTaskId. */
export function shouldRegisterWorkerReport(
  env: { ORCA_TERMINAL_HANDLE?: string | undefined },
  reportEligible: boolean,
): boolean {
  return isStructuredWorkerEnv(env) && reportEligible;
}
