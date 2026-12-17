/** see - export the openpencil app active document, current page, as a
 * png at scale 1, and return the png bytes as a base64 image beside a
 * short text line, so the caller sees the pixels in this one call. The
 * bytes also land at a local path named in the text. Exports seeTool.
 *
 * Optional flags only: --node <id> and --page <name>, passed through to
 * the CLI export. Any other argument is refused with usage, never guessed.
 * The spawn transport (local binary or ssh target, quoting, timeout and
 * error mapping) comes from tools-openpencil.ts. OPENPENCIL_SEE_DIR names
 * the local directory, else it is ${process.cwd()}/.tmp/openpencil-see.
 * In ssh mode the export writes under the remote home, the bytes come
 * back through one ssh cat, and a best effort rm removes the remote temp
 * file. A failed removal is named in the output and does not fail the
 * tool. Bytes that do not start with the png signature are refused, and
 * no bogus path is handed back as success.
 */
import fs from "node:fs";
import path from "node:path";
import type { ToolDef, ToolReply } from "./service.ts";
import {
  openpencilSshPlan,
  openpencilSshTarget,
  openpencilSpawnPlan,
  openpencilTimeoutMs,
  runTransport,
  type TransportResult,
} from "./tools-openpencil.ts";

const USAGE = "see [--node <id>] [--page <name>]";

const MODULE_HELP = [
  "Export the openpencil app active document, current page, as png scale 1.",
  "Returns the png image inline, beside a short text line with its local path and size.",
  "Flags: --node <id> exports one node, --page <name> exports one page. No other arguments.",
  "Local directory: OPENPENCIL_SEE_DIR, else ${cwd}/.tmp/openpencil-see.",
].join("\n");

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Local time as yyyymmdd-hhmmss, for the see file name. */
function timestamp(when: Date): string {
  return (
    `${when.getFullYear()}${pad2(when.getMonth() + 1)}${pad2(when.getDate())}` +
    `-${pad2(when.getHours())}${pad2(when.getMinutes())}${pad2(when.getSeconds())}`
  );
}

function seeDir(): string {
  const override = (process.env.OPENPENCIL_SEE_DIR ?? "").trim();
  if (override) return override;
  return path.join(process.cwd(), ".tmp", "openpencil-see");
}

/** The parsed flags, or the refusal text when an argument names anything
 * other than --node or --page with a value. */
function parseArgs(args: string[]): { node?: string; page?: string } | { refusal: string } {
  const parsed: { node?: string; page?: string } = {};
  for (let at = 0; at < args.length; at++) {
    const flag = args[at]!;
    if (flag !== "--node" && flag !== "--page") {
      return { refusal: `see: unknown argument ${JSON.stringify(flag)}; usage: ${USAGE}` };
    }
    const key = flag === "--node" ? "node" : "page";
    if (parsed[key] !== undefined) {
      return { refusal: `see: repeated ${flag}; usage: ${USAGE}` };
    }
    const value = args[at + 1];
    if (value === undefined) {
      return { refusal: `see: ${flag} needs a value; usage: ${USAGE}` };
    }
    parsed[key] = value;
    at++;
  }
  return parsed;
}

/** The export argv for one output path. The path is the only word that
 * differs between local and ssh mode, and the flags pass through as
 * given. Live app mode omits the file argument. */
function exportArgv(outputPath: string, flags: { node?: string; page?: string }): string[] {
  const argv = ["export", "-f", "png", "-s", "1", "-o", outputPath];
  if (flags.page !== undefined) argv.push("--page", flags.page);
  if (flags.node !== undefined) argv.push("--node", flags.node);
  return argv;
}

/** The passthrough refusal for a failed export spawn result, the same
 * mapping the openpencil tool returns for a CLI that exits nonzero. */
function exportFailure(probe: TransportResult): ToolReply {
  if (probe.spawnError) return { ok: false, error: probe.spawnError, exitCode: 1 };
  return {
    ok: false,
    text: probe.text || undefined,
    error: probe.errorText || probe.text || `openpencil exited with status ${probe.status}`,
    exitCode: probe.status ?? 1,
  };
}

/** True when bytes start with the png signature. */
function hasPngSignature(bytes: Buffer): boolean {
  return bytes.length >= PNG_SIGNATURE.length && bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
}

/** The warning line when the best effort remote removal fails, else
 * undefined. Removal never fails the tool. */
function removeRemote(remotePath: string): string | undefined {
  const plan = openpencilSshPlan(["rm", "-f", remotePath]);
  if (!plan) return `warning: could not remove remote temp file ${remotePath}: no ssh target`;
  const probe = runTransport(plan, { label: "see cleanup" });
  if (probe.spawnError) {
    return `warning: could not remove remote temp file ${remotePath}: ${probe.spawnError}`;
  }
  if (probe.status !== 0) {
    const detail = probe.errorText || probe.text || `rm exited with status ${probe.status}`;
    return `warning: could not remove remote temp file ${remotePath}: ${detail.trim()}`;
  }
  return undefined;
}

/** The success text: one short line with the local path and the byte
 * size. The image block carries the pixels. A cleanup warning rides
 * as a second line when the remote removal failed. */
function successText(localPath: string, bytes: number, warning?: string): string {
  const lines = [`${localPath} (${bytes} bytes)`];
  if (warning) lines.push(warning);
  return lines.join("\n");
}

/** The image payload for one validated png. */
function pngImage(bytes: Buffer): { data: string; mimeType: string } {
  return { data: bytes.toString("base64"), mimeType: "image/png" };
}

export const seeTool: ToolDef = {
  name: "see",
  description: "Export the active openpencil document as a png and return its local path.",
  usage: USAGE,
  help: () => `usage: ${USAGE}\n\n${MODULE_HELP}`,
  run: async (args: string[]) => {
    const parsed = parseArgs(args);
    if ("refusal" in parsed) {
      return { ok: false, error: parsed.refusal, exitCode: 1 };
    }
    if (openpencilTimeoutMs() < 0) {
      return {
        ok: false,
        error: `see: bad OPENPENCIL_TIMEOUT ${JSON.stringify(process.env.OPENPENCIL_TIMEOUT ?? "")}`,
        exitCode: 1,
      };
    }

    const fileName = `see-${timestamp(new Date())}-${process.pid}.png`;
    const dir = seeDir();
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `see: cannot create ${dir}: ${message}`, exitCode: 1 };
    }
    const localPath = path.join(dir, fileName);
    const sshTarget = openpencilSshTarget();

    if (!sshTarget) {
      const probe = runTransport(openpencilSpawnPlan(exportArgv(localPath, parsed)), {
        label: "openpencil",
      });
      if (probe.spawnError || probe.status !== 0) return exportFailure(probe);
      let bytes: Buffer;
      try {
        bytes = fs.readFileSync(localPath);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          error: `see: export reported success but ${localPath} cannot be read: ${message}`,
          exitCode: 1,
        };
      }
      if (!hasPngSignature(bytes)) {
        try {
          fs.unlinkSync(localPath);
        } catch {
          // The refusal below is the answer either way.
        }
        return {
          ok: false,
          error: `see: ${localPath} is not a png (bad png signature, ${bytes.length} bytes)`,
          exitCode: 1,
        };
      }
      return { ok: true, text: successText(localPath, bytes.length), exitCode: 0, image: pngImage(bytes) };
    }

    // Ssh mode: the export writes under the remote home, named by a
    // $HOME word the transport double quotes so the remote shell expands
    // $HOME. The same word names the file for cat and for rm.
    const remotePath = `$HOME/${fileName}`;
    const probe = runTransport(openpencilSpawnPlan(exportArgv(remotePath, parsed)), {
      label: "openpencil",
    });
    if (probe.spawnError || probe.status !== 0) return exportFailure(probe);

    const fetchPlan = openpencilSshPlan(["cat", remotePath]);
    if (!fetchPlan) {
      const warning = removeRemote(remotePath);
      return {
        ok: false,
        error: `see: no ssh target to fetch ${remotePath}${warning ? `\n${warning}` : ""}`,
        exitCode: 1,
      };
    }
    const fetched = runTransport(fetchPlan, { label: "see fetch", binary: true });
    const warning = removeRemote(remotePath);
    if (fetched.spawnError) {
      return {
        ok: false,
        error: `see: fetching the exported png failed: ${fetched.spawnError}${warning ? `\n${warning}` : ""}`,
        exitCode: 1,
      };
    }
    if (fetched.status !== 0) {
      const detail = fetched.errorText || fetched.text || `cat exited with status ${fetched.status}`;
      return {
        ok: false,
        error: `see: fetching the exported png failed: cat exited with status ${fetched.status}: ${detail.trim()}${warning ? `\n${warning}` : ""}`,
        exitCode: fetched.status ?? 1,
      };
    }

    const bytes = fetched.buffer;
    try {
      fs.writeFileSync(localPath, bytes);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: `see: cannot write ${localPath}: ${message}${warning ? `\n${warning}` : ""}`,
        exitCode: 1,
      };
    }
    if (!hasPngSignature(bytes)) {
      try {
        fs.unlinkSync(localPath);
      } catch {
        // The refusal below is the answer either way.
      }
      return {
        ok: false,
        error: `see: ${localPath} is not a png (bad png signature, ${bytes.length} bytes)${warning ? `\n${warning}` : ""}`,
        exitCode: 1,
      };
    }
    return { ok: true, text: successText(localPath, bytes.length, warning), exitCode: 0, image: pngImage(bytes) };
  },
};
