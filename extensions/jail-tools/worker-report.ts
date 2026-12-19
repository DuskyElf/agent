/**
 * Host-side worker_report tool for structured worker sessions.
 *
 * A jailed worker cannot reach the Orca runtime from inside the guest, so
 * this module runs in the Pi process on the host and calls the Orca CLI
 * with execFile and an argument array. The guest never receives a token,
 * a runtime file, or a socket for this. index.ts registers the tool only
 * when isStructuredWorkerEnv passes on the host process env.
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

/** Validate, then call orchestration task-update on the host. Validation
 * runs first, so a bad call never reaches the CLI. On CLI failure the
 * thrown error carries the CLI stdout and stderr text. On success the
 * returned text is a one-line confirmation naming task id and status. */
export async function runWorkerReport(
  input: { task_id?: unknown; status?: unknown; report?: unknown },
  exec: CliExec = defaultExec,
  bin: string | null = ORCA_CLI_BIN,
): Promise<string> {
  const report = validateWorkerReport(input);
  if (!bin) {
    throw new Error("worker_report: orca CLI (orca-ide or orca) not found on the host PATH");
  }
  const args = [
    "orchestration",
    "task-update",
    "--id",
    report.taskId,
    "--status",
    WORKER_REPORT_CLI_STATUS[report.status],
    "--result",
    report.report,
  ];
  const out = await exec(bin, args);
  if (out.code !== 0) {
    const text = [out.stdout, out.stderr].filter((part) => part.trim().length > 0).join("\n");
    throw new Error(text || `worker_report: orca CLI exited with code ${out.code}`);
  }
  return `worker_report: task ${report.taskId} marked ${report.status}`;
}
