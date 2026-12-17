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
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SOCK_NAME = "custom-tooling.sock";
const SERVICE_FILE = "src/service.ts";
const UNIT_NAME = "custom-tooling.service";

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

interface ServiceReply {
  ok: boolean;
  text?: string;
  error?: string;
  image?: unknown;
}

function sendOnce(requestJson: string, timeoutMs: number): Promise<ServiceReply> {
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

function wrapperPath(): string {
  return path.join(os.homedir(), ".local", "state", "nix", "gcroots", "custom-tooling-service");
}

function unitFilePath(): string {
  return path.join(os.homedir(), ".config", "systemd", "user", UNIT_NAME);
}

function canExecute(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function exists(file: string): boolean {
  try {
    fs.accessSync(file);
    return true;
  } catch {
    return false;
  }
}

/** The image block for a service reply, or null when the reply carries
 * no usable image. A reply image counts only with a non-empty base64
 * string and an image mime type. Anything else falls back to text, so a
 * malformed field never loses the answer or throws. */
function replyImageBlock(reply: ServiceReply): { type: "image"; data: string; mimeType: string } | null {
  const image = reply.image;
  if (!image || typeof image !== "object") return null;
  const candidate = image as { data?: unknown; mimeType?: unknown };
  if (typeof candidate.data !== "string" || candidate.data.length === 0) return null;
  if (typeof candidate.mimeType !== "string" || !/^image\//.test(candidate.mimeType)) return null;
  return { type: "image", data: candidate.data, mimeType: candidate.mimeType };
}

/** The tool result content for one service reply: its text, then its
 * image block when it carries one. The playwright screenshot verb
 * uses this to put the png pixels in front of the model in the same
 * call. */
function replyContent(reply: ServiceReply): ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] {
  const blocks: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [
    { type: "text", text: reply.text || reply.error || "the service refused the call" },
  ];
  const image = replyImageBlock(reply);
  if (image) blocks.push(image);
  return blocks;
}

/** The live unit's state word, or empty when systemctl cannot answer. */
function unitState(): Promise<string> {
  return new Promise((resolve) => {
    execFile("systemctl", ["--user", "is-active", UNIT_NAME], { timeout: 3000 }, (_error, stdout) => {
      resolve((stdout || "").trim());
    });
  });
}

function unitOwnsService(state: string): boolean {
  return state === "active" || state === "activating" || state === "deactivating";
}

function spawnDetached(file: string, args: string[]): void {
  const child = spawn(file, args, {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.on("error", () => undefined);
  child.unref();
}

async function waitForSocket(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await sendOnce(JSON.stringify({ args: [] }), 400);
      return true;
    } catch {
      if (Date.now() >= deadline) return false;
      await new Promise((rest) => setTimeout(rest, 200));
    }
  }
}

/**
 * Start a fallback service, without ever putting a plain-PATH service.ts on
 * the live socket while the systemd wrapper service is installed. A plain
 * spawn unlinks the socket path and binds its own socket, so it takes the
 * live socket from the wrapper service and then answers zk and life calls
 * with ENOENT, because plain pi PATH has neither binary. So on the live
 * socket: while the unit owns the service, wait for its socket instead of
 * spawning (the unit restarts itself 10s after a crash); when the unit is
 * down, spawn the gcroot wrapper the unit itself runs, which carries the
 * wrapper PATH. A temp state dir and an explicit CUSTOM_TOOLING_SERVICE
 * override own a different socket or a caller-chosen service file, so they
 * keep the plain spawn. A machine with neither wrapper nor unit file has no
 * systemd service to steal from, so it keeps the plain spawn too.
 */
async function startFallback(): Promise<boolean> {
  if ((process.env.CUSTOM_TOOLING_STATE_DIR || "").trim() || (process.env.CUSTOM_TOOLING_SERVICE || "").trim()) {
    spawnDetached(process.execPath, [servicePath()]);
    return waitForSocket(4000);
  }
  let state = await unitState();
  if (unitOwnsService(state)) {
    if (await waitForSocket(15000)) return true;
    state = await unitState();
    if (unitOwnsService(state)) return false;
  }
  const wrapper = wrapperPath();
  if (canExecute(wrapper)) {
    spawnDetached(wrapper, []);
    return waitForSocket(4000);
  }
  if (exists(unitFilePath())) {
    // The unit is installed but its wrapper is gone. Wait for the socket
    // rather than plain-spawn over the live path.
    return waitForSocket(4000);
  }
  spawnDetached(process.execPath, [servicePath()]);
  return waitForSocket(4000);
}

let startAttempt: Promise<void> | null = null;

/** Start the service once per session, then let the caller retry. A failed
 * attempt clears the cache, so the next call re-checks the unit instead of
 * trusting an answer from an earlier state. */
function startServiceOnce(): Promise<void> {
  if (!startAttempt) {
    startAttempt = (async () => {
      const answered = await startFallback();
      if (!answered) startAttempt = null;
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
      // The calling thread's own identity and MCP session, by name, scoped
      // to this one call. `threads schedule` on this thread binds through
      // that session, which the long-running service does not have. A
      // webhook call proves its caller bot from the thread id alone.
      const env: Record<string, string> = {};
      const carryNames =
        words[0] === "threads" || /^threads(?:\s|$)/.test(legacy)
          ? ["T3CODE_THREAD_ID", "T3_MCP_URL", "T3_MCP_BEARER_TOKEN"]
          : words[0] === "webhook" || /^webhook(?:\s|$)/.test(legacy)
            ? ["T3CODE_THREAD_ID"]
            : [];
      for (const name of carryNames) {
        const value = process.env[name];
        if (value !== undefined) env[name] = value;
      }
      const request: { args?: string[]; command?: string; env?: Record<string, string> } =
        words.length > 0
          ? { args: words, ...(Object.keys(env).length === 0 ? {} : { env }) }
          : legacy
            ? { command: legacy, ...(Object.keys(env).length === 0 ? {} : { env }) }
            : { args: [] };
      const requestJson = JSON.stringify(request);
      try {
        const reply = await sendOnce(requestJson, 60000);
        return { content: replyContent(reply) };
      } catch (firstError) {
        try {
          await startServiceOnce();
          const reply = await sendOnce(requestJson, 60000);
          return { content: replyContent(reply) };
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
