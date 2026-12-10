/** zk - list and search the notes notebook through the zk binary. Exports
 * zkTool (ToolDef). The binary's stdout, stderr and status pass through
 * untouched, with a 30 second timeout; help text comes from `zk list
 * --help` when the binary answers, else a short built-in list.
 */
import { spawnSync } from "node:child_process";
import type { ToolDef } from "./service.ts";

const USAGE = "zk list [PATH] [-m QUERY] [-n COUNT]";

function listHelp(): string {
  const probe = spawnSync("zk", ["list", "--help"], { encoding: "utf-8", timeout: 15000 });
  const text = (probe.stdout || "").trim();
  if (probe.status === 0 && text) return text;
  return [
    "List notes matching the given criteria.",
    "",
    "Flags: [-m QUERY] [-M fts|exact|re] [-t TAG] [-x PATH] [-n COUNT]",
    "       [--link-to PATH] [--linked-by PATH] [--orphan] [--mention PATH]",
  ].join("\n");
}

export const zkTool: ToolDef = {
  name: "zk",
  description: "List and search the notes notebook.",
  usage: USAGE,
  help: () => `usage: ${USAGE}\n\n${listHelp()}`,
  run: async (args: string[]) => {
    const probe = spawnSync("zk", args, {
      encoding: "utf-8",
      timeout: 30000,
      env: process.env,
    });
    if (probe.error) {
      const cause = probe.error as NodeJS.ErrnoException;
      if (cause.code === "ETIMEDOUT") return { ok: false, error: "zk timed out after 30 seconds", exitCode: 1 };
      return { ok: false, error: `zk did not start: ${cause.message}`, exitCode: 1 };
    }
    // zk's own stdout, stderr and status pass through untouched.
    return {
      ok: probe.status === 0,
      text: probe.stdout || undefined,
      error: probe.status === 0 ? undefined : (probe.stderr || probe.stdout || `zk exited with status ${probe.status}`),
      exitCode: probe.status ?? 1,
    };
  },
};
