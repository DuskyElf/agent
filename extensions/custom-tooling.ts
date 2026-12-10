/**
 * custom-tooling - the one Pi tool that reaches the local tool service.
 *
 * Bots never use bash or a binary for these calls. They call this tool with
 * the arguments, e.g. ["zk", "list", "-n", "5"]. No arguments returns the
 * tool index. A refusal comes back as text, never as a throw, so a broken
 * daemon cannot fail a bot's turn.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import net from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SOCK_NAME = "custom-tooling.sock";
const SERVICE_FILE = "src/service.ts";

function stateDir(): string {
  return (
    process.env.CUSTOM_TOOLING_STATE_DIR ||
    path.join(os.homedir(), ".pi", "agent", ".tmp", "custom-tooling")
  );
}

function socketPath(): string {
  return path.join(stateDir(), SOCK_NAME);
}

function servicePath(): string {
  const override = (process.env.CUSTOM_TOOLING_SERVICE || "").trim();
  if (override) return override;
  try {
    const here = path.dirname(fileURLToPath(new URL(import.meta.url)));
    return path.join(here, "..", "custom-tooling", SERVICE_FILE);
  } catch {
    return path.join(os.homedir(), ".pi", "agent", "custom-tooling", SERVICE_FILE);
  }
}

function sendOnce(requestJson: string, timeoutMs: number): Promise<{ ok: boolean; text?: string; error?: string }> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath());
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("timed out waiting for the service"));
    }, timeoutMs);
    let buffer = "";
    sock.on("connect", () => {
      sock.write(requestJson + "\n");
    });
    sock.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf-8");
      const at = buffer.indexOf("\n");
      if (at < 0) return;
      clearTimeout(timer);
      sock.end();
      try {
        const reply = JSON.parse(buffer.slice(0, at));
        if (typeof reply !== "object" || reply === null || typeof reply.ok !== "boolean") {
          reject(new Error("the service sent a bad reply"));
          return;
        }
        resolve(reply);
      } catch {
        reject(new Error("the service sent a bad reply"));
      }
    });
    sock.on("error", (error: Error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

let startAttempt: Promise<void> | null = null;

/** Start the service once per session, then let the caller retry. */
function startServiceOnce(): Promise<void> {
  if (!startAttempt) {
    startAttempt = (async () => {
      const child = spawn(process.execPath, [servicePath()], {
        detached: true,
        stdio: "ignore",
        env: process.env,
      });
      child.unref();
      const deadline = Date.now() + 4000;
      for (;;) {
        try {
          await sendOnce(JSON.stringify({ args: [] }), 400);
          return;
        } catch {
          if (Date.now() >= deadline) return;
          await new Promise((rest) => setTimeout(rest, 200));
        }
      }
    })();
  }
  return startAttempt;
}

export default function customTooling(pi: ExtensionAPI) {
  pi.registerTool({
    name: "custom-tooling",
    label: "Custom tooling",
    description:
      "Run a homelab tool by its arguments, e.g. args: [\"zk\", \"list\", \"-n\", \"5\"]. No args lists the tools.",
    parameters: Type.Object({
      args: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "The tool name first, then its flags and values, each word its own element. Text is sent as written: no quoting, no shell.",
        }),
      ),
      command: Type.Optional(
        Type.String({
          description: "A whole command line as one string, for callers that still use one.",
        }),
      ),
    }),

    async execute(_toolCallId, params) {
      const words = Array.isArray(params.args) ? params.args.filter((word) => typeof word === "string") : [];
      const legacy = typeof params.command === "string" && params.command.trim() ? params.command.trim() : "";
      const request: { args?: string[]; command?: string } =
        words.length > 0 ? { args: words } : legacy ? { command: legacy } : { args: [] };
      const requestJson = JSON.stringify(request);
      try {
        const reply = await sendOnce(requestJson, 60000);
        return {
          content: [{ type: "text", text: reply.text || reply.error || "the service refused the call" }],
        };
      } catch (firstError) {
        try {
          await startServiceOnce();
          const reply = await sendOnce(requestJson, 60000);
          return {
            content: [{ type: "text", text: reply.text || reply.error || "the service refused the call" }],
          };
        } catch (secondError) {
          const detail =
            secondError instanceof Error ? secondError.message : String(secondError ?? firstError);
          return {
            content: [{ type: "text", text: `custom-tooling: the service is not answering at ${socketPath()}: ${detail}` }],
          };
        }
      }
    },
  });
}
