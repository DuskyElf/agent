/** openpencil - pass argv words to the openpencil CLI, locally or over ssh
 * on the machine that runs the desktop app. Exports openpencilTool and
 * shellQuote. The CLI stdout, stderr and status pass through untouched,
 * with one mapping: `diff files` exit 1 means the documents differ, which
 * is a successful answer. Stdin forms are refused in v1.
 *
 * Binary resolution: OPENPENCIL_BIN names the local binary when set, else
 * `openpencil` on PATH. OPENPENCIL_TIMEOUT overrides the 30 second timeout
 * in seconds. When OPENPENCIL_SSH_TARGET is set, the CLI runs on that
 * machine through the ssh binary named by OPENPENCIL_SSH_BIN (default
 * `ssh`), so the app RPC stays local to that machine.
 */
import { spawnSync } from "node:child_process";
import type { ToolDef } from "./service.ts";

const USAGE = "openpencil [ARGS...]";

const MODULE_HELP = [
  "Pass arguments to the openpencil CLI.",
  "File arguments should be absolute paths. Local mode resolves them on homelab, and ssh mode resolves them on the target machine.",
  "Stdin forms are refused in v1: --stdin, --args-file -, and diff apply -.",
].join("\n");

/** One word quoted for a POSIX shell, so a remote shell reads it back as
 * the same word. Safe words stay bare, the rest go in single quotes with
 * each embedded quote closed, escaped and reopened. */
export function shellQuote(word: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  if (word === "") return "''";
  return "'" + word.replace(/'/g, "'\\''") + "'";
}

/** The one remote command string for an argv, every word quoted. */
function remoteCommand(argv: string[]): string {
  return ["openpencil", ...argv].map(shellQuote).join(" ");
}

/** Timeout in milliseconds, or -1 when OPENPENCIL_TIMEOUT names no positive
 * number of seconds. The default is 30 seconds. */
function timeoutMs(): number {
  const raw = (process.env.OPENPENCIL_TIMEOUT ?? "").trim();
  if (!raw) return 30000;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || !(seconds > 0)) return -1;
  return Math.round(seconds * 1000);
}

/** The file and argv one call spawns: ssh with one quoted remote command
 * when OPENPENCIL_SSH_TARGET is set, else the local binary. */
function spawnPlan(argv: string[]): { file: string; args: string[]; viaSsh: boolean } {
  const target = (process.env.OPENPENCIL_SSH_TARGET ?? "").trim();
  if (target) {
    return {
      file: (process.env.OPENPENCIL_SSH_BIN ?? "").trim() || "ssh",
      args: [target, remoteCommand(argv)],
      viaSsh: true,
    };
  }
  return { file: (process.env.OPENPENCIL_BIN ?? "").trim() || "openpencil", args: argv, viaSsh: false };
}

/** The refusal when argv names a stdin form, else null. */
function stdinRefusal(argv: string[]): string | null {
  for (let at = 0; at < argv.length; at++) {
    if (argv[at] === "--stdin") return "openpencil: --stdin is refused in v1";
    if (argv[at] === "--args-file" && argv[at + 1] === "-") {
      return "openpencil: --args-file - is refused in v1";
    }
    if (argv[at] === "diff" && argv[at + 1] === "apply" && argv[at + 2] === "-") {
      return "openpencil: diff apply - is refused in v1";
    }
  }
  return null;
}

/** Help from the binary when it answers, else the module text alone. */
function binaryHelp(): string {
  const limit = timeoutMs();
  const plan = spawnPlan(["--help"]);
  const probe = spawnSync(plan.file, plan.args, {
    encoding: "utf-8",
    timeout: limit > 0 ? Math.min(limit, 15000) : 15000,
    env: process.env,
    maxBuffer: 64 * 1024 * 1024,
  });
  const text = (probe.stdout || "").trim();
  if (probe.status === 0 && text) return text;
  return "";
}

function helpText(): string {
  const fromBinary = binaryHelp();
  return `usage: ${USAGE}\n\n${MODULE_HELP}${fromBinary ? `\n\n${fromBinary}` : ""}`;
}

export const openpencilTool: ToolDef = {
  name: "openpencil",
  description: "Run the openpencil CLI, locally or over ssh on the app machine.",
  usage: USAGE,
  help: () => helpText(),
  run: async (args: string[]) => {
    if (args.length === 0) return { ok: true, text: helpText(), exitCode: 0 };
    const refused = stdinRefusal(args);
    if (refused) {
      return {
        ok: false,
        error: `${refused}; stdin forms are refused in v1 (--stdin, --args-file -, diff apply -)`,
        exitCode: 1,
      };
    }
    const limit = timeoutMs();
    if (limit < 0) {
      return {
        ok: false,
        error: `openpencil: bad OPENPENCIL_TIMEOUT ${JSON.stringify(process.env.OPENPENCIL_TIMEOUT ?? "")}`,
        exitCode: 1,
      };
    }
    const plan = spawnPlan(args);
    const probe = spawnSync(plan.file, plan.args, {
      encoding: "utf-8",
      timeout: limit,
      env: process.env,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (probe.error) {
      const cause = probe.error as NodeJS.ErrnoException;
      if (cause.code === "ETIMEDOUT") {
        return { ok: false, error: `openpencil timed out after ${limit / 1000} seconds`, exitCode: 1 };
      }
      return { ok: false, error: `${plan.file} did not start: ${cause.message}`, exitCode: 1 };
    }
    // `diff files` exit 1 means the documents differ. That is a successful
    // answer, so ok is true and the exit code still passes through.
    if (probe.status === 1 && args[0] === "diff" && args[1] === "files") {
      return {
        ok: true,
        text: probe.stdout || undefined,
        error: probe.stderr || undefined,
        exitCode: 1,
      };
    }
    // The CLI stdout, stderr and status pass through untouched.
    return {
      ok: probe.status === 0,
      text: probe.stdout || undefined,
      error: probe.status === 0 ? undefined : (probe.stderr || probe.stdout || `openpencil exited with status ${probe.status}`),
      exitCode: probe.status ?? 1,
    };
  },
};
