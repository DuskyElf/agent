/** openpencil - pass argv words to the openpencil CLI, locally or over ssh
 * on the machine that runs the desktop app. Exports openpencilTool, the
 * spawn transport the see tool shares (openpencilTimeoutMs,
 * openpencilSpawnPlan, openpencilSshTarget, openpencilSshPlan and
 * runTransport), and shellQuote. The CLI stdout, stderr and status pass
 * through untouched, with one mapping: `diff files` exit 1 means the
 * documents differ, which is a successful answer. Stdin forms are
 * refused in v1.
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
  // A $HOME/... word double quotes instead, so the remote shell expands
  // $HOME and reads the rest of the path literally. The see tool names
  // its remote temp file this way. Words with globs, dollars or spaces
  // elsewhere never match and keep the single quote rule below.
  if (word === "$HOME" || /^\$HOME(\/[A-Za-z0-9_@%+=:,./-]*){1,}$/.test(word)) {
    return '"' + word + '"';
  }
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  if (word === "") return "''";
  return "'" + word.replace(/'/g, "'\\''") + "'";
}

/** One remote command string for words, every word quoted. */
export function shellCommand(words: string[]): string {
  return words.map(shellQuote).join(" ");
}

/** Timeout in milliseconds, or -1 when OPENPENCIL_TIMEOUT names no positive
 * number of seconds. The default is 30 seconds. Callers check for -1 and
 * refuse before they spawn, which keeps the refusal wording theirs. */
export function openpencilTimeoutMs(): number {
  const raw = (process.env.OPENPENCIL_TIMEOUT ?? "").trim();
  if (!raw) return 30000;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || !(seconds > 0)) return -1;
  return Math.round(seconds * 1000);
}

/** The ssh target when OPENPENCIL_SSH_TARGET is set, else empty. */
export function openpencilSshTarget(): string {
  return (process.env.OPENPENCIL_SSH_TARGET ?? "").trim();
}

export interface OpenpencilSpawnPlan {
  file: string;
  args: string[];
  viaSsh: boolean;
}

/** The ssh plan for one remote command, or null when no target is set.
 * The see tool runs its cat and rm fetch words through this plan. */
export function openpencilSshPlan(remoteWords: string[]): OpenpencilSpawnPlan | null {
  const target = openpencilSshTarget();
  if (!target) return null;
  return {
    file: (process.env.OPENPENCIL_SSH_BIN ?? "").trim() || "ssh",
    args: [target, shellCommand(remoteWords)],
    viaSsh: true,
  };
}

/** The file and argv one call spawns: ssh with one quoted remote command
 * when OPENPENCIL_SSH_TARGET is set, else the local binary. */
export function openpencilSpawnPlan(argv: string[]): OpenpencilSpawnPlan {
  const viaSsh = openpencilSshPlan(["openpencil", ...argv]);
  if (viaSsh) return viaSsh;
  return { file: (process.env.OPENPENCIL_BIN ?? "").trim() || "openpencil", args: argv, viaSsh: false };
}

export interface TransportResult {
  status: number | null;
  /** Stdout as utf8 text, empty in binary mode. */
  text: string;
  /** Stderr as utf8 text. */
  errorText: string;
  /** Stdout bytes in binary mode, the utf8 bytes of text otherwise. */
  buffer: Buffer;
  /** The mapped refusal when the spawn itself failed, else undefined.
   * A timeout reads `<label> timed out after N seconds` and a spawn that
   * never started reads `<file> did not start: <cause>`, the wording the
   * openpencil tool has always returned. */
  spawnError?: string;
}

/** Run one spawn plan through the transport: the same timeout, env and
 * buffer cap for every caller. Callers validate openpencilTimeoutMs()
 * first and keep their own refusal for a bad value. A timeoutMs option
 * overrides the configured timeout, which the help probe uses to cap
 * itself at 15 seconds. */
export function runTransport(
  plan: OpenpencilSpawnPlan,
  options?: { label?: string; binary?: boolean; timeoutMs?: number },
): TransportResult {
  const configured = openpencilTimeoutMs();
  const limit = options?.timeoutMs ?? (configured > 0 ? configured : 30000);
  const label = options?.label ?? "openpencil";
  const common = { timeout: limit, env: process.env, maxBuffer: 64 * 1024 * 1024 };
  const probe = options?.binary
    ? spawnSync(plan.file, plan.args, common)
    : spawnSync(plan.file, plan.args, { ...common, encoding: "utf-8" });
  const text = options?.binary ? "" : (probe.stdout || "");
  const errorText = options?.binary
    ? (probe.stderr ? probe.stderr.toString("utf-8") : "")
    : (probe.stderr || "");
  const buffer = options?.binary ? (probe.stdout || Buffer.alloc(0)) : Buffer.from(text, "utf-8");
  if (probe.error) {
    const cause = probe.error as NodeJS.ErrnoException;
    const spawnError =
      cause.code === "ETIMEDOUT"
        ? `${label} timed out after ${limit / 1000} seconds`
        : `${plan.file} did not start: ${cause.message}`;
    return { status: probe.status, text, errorText, buffer, spawnError };
  }
  return { status: probe.status, text, errorText, buffer };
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
  const limit = openpencilTimeoutMs();
  const plan = openpencilSpawnPlan(["--help"]);
  const probe = runTransport(plan, {
    timeoutMs: limit > 0 ? Math.min(limit, 15000) : 15000,
  });
  const text = probe.text.trim();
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
    const limit = openpencilTimeoutMs();
    if (limit < 0) {
      return {
        ok: false,
        error: `openpencil: bad OPENPENCIL_TIMEOUT ${JSON.stringify(process.env.OPENPENCIL_TIMEOUT ?? "")}`,
        exitCode: 1,
      };
    }
    const plan = openpencilSpawnPlan(args);
    const probe = runTransport(plan);
    if (probe.spawnError) {
      return { ok: false, error: probe.spawnError, exitCode: 1 };
    }
    // `diff files` exit 1 means the documents differ. That is a successful
    // answer, so ok is true and the exit code still passes through.
    if (probe.status === 1 && args[0] === "diff" && args[1] === "files") {
      return {
        ok: true,
        text: probe.text || undefined,
        error: probe.errorText || undefined,
        exitCode: 1,
      };
    }
    // The CLI stdout, stderr and status pass through untouched.
    return {
      ok: probe.status === 0,
      text: probe.text || undefined,
      error: probe.status === 0 ? undefined : (probe.errorText || probe.text || `openpencil exited with status ${probe.status}`),
      exitCode: probe.status ?? 1,
    };
  },
};
