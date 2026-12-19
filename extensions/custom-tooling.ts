/**
 * custom-tooling - the one Pi tool that reaches the local tool service.
 *
 * Bots never use bash or a binary for these calls. They call this tool with
 * the arguments, e.g. ["search", "pi harness", "--limit", "5"]. No arguments returns the
 * tool index. A refusal comes back as text, never as a throw, so a broken
 * daemon cannot fail a bot's turn.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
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

const ServiceReplySchema = Type.Object({
  ok: Type.Boolean(),
  text: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
  exitCode: Type.Optional(Type.Number()),
  image: Type.Optional(Type.Unknown()),
});

type ServiceReply = Static<typeof ServiceReplySchema>;

const ImageReplySchema = Type.Object({
  data: Type.String({ minLength: 1 }),
  mimeType: Type.String({ pattern: /^image\// }),
});

type ImageReply = Static<typeof ImageReplySchema>;

interface TextBlock {
  type: "text";
  text: string;
}

interface ImageBlock {
  type: "image";
  data: string;
  mimeType: string;
}

type ContentBlock = TextBlock | ImageBlock;

type ServiceRequest = { args: string[] } | { command: string };

interface ToolParams {
  args?: unknown;
  command?: unknown;
}

function parseServiceReply(raw: unknown): ServiceReply | null {
  return Check(ServiceReplySchema, raw) ? raw : null;
}

function parseImageReply(raw: unknown): ImageReply | null {
  return Check(ImageReplySchema, raw) ? raw : null;
}

function buildRequest(params: ToolParams): ServiceRequest {
  const words = Array.isArray(params.args) ? params.args.filter((word): word is string => typeof word === "string") : [];
  const legacy = typeof params.command === "string" ? params.command.trim() : "";
  if (words.length > 0) return { args: words };
  if (legacy) return { command: legacy };
  return { args: [] };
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
        const raw: unknown = JSON.parse(buffer.slice(0, at));
        const reply = parseServiceReply(raw);
        if (!reply) {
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
function replyImageBlock(reply: ServiceReply): ImageBlock | null {
  const image = parseImageReply(reply.image);
  if (!image) return null;
  return { type: "image", data: image.data, mimeType: image.mimeType };
}

/** The tool result content for one service reply: its text, then its
 * image block when it carries one. The playwright screenshot verb
 * uses this to put the png pixels in front of the model in the same
 * call. */
function replyContent(reply: ServiceReply): ContentBlock[] {
  const blocks: ContentBlock[] = [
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

function spawnPlainService(): Promise<boolean> {
  spawnDetached(process.execPath, [servicePath()]);
  return waitForSocket(4000);
}

/**
 * Start a fallback service, without ever putting a plain-PATH service.ts on
 * the live socket while the systemd wrapper service is installed. A plain
 * spawn unlinks the socket path and binds its own socket, so it takes the
 * live socket from the wrapper service and then answers calls that need a
 * wrapper binary with ENOENT, because plain pi PATH has neither gwscli nor
 * playwright-cli. So on the live socket: while the unit owns the service,
 * wait for its socket instead of spawning (the unit restarts itself 10s
 * after a crash); when the unit is down, spawn the gcroot wrapper the unit
 * itself runs, which carries the wrapper PATH. A temp state dir and an
 * explicit CUSTOM_TOOLING_SERVICE override own a different socket or a
 * caller-chosen service file, so they keep the plain spawn. A machine with
 * neither wrapper nor unit file has no systemd service to steal from, so
 * it keeps the plain spawn too.
 */
async function startFallback(): Promise<boolean> {
  if ((process.env.CUSTOM_TOOLING_STATE_DIR || "").trim() || (process.env.CUSTOM_TOOLING_SERVICE || "").trim()) {
    return spawnPlainService();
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
  return spawnPlainService();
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
      "Run a local tool by its arguments, e.g. args: [\"search\", \"pi harness\", \"--limit\", \"5\"]. No args lists the tools.",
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
      const requestJson = JSON.stringify(buildRequest(params));
      try {
        const reply = await sendOnce(requestJson, 60000);
        return { content: replyContent(reply), details: undefined };
      } catch (firstError) {
        try {
          await startServiceOnce();
          const reply = await sendOnce(requestJson, 60000);
          return { content: replyContent(reply), details: undefined };
        } catch (secondError) {
          const detail =
            secondError instanceof Error ? secondError.message : String(secondError ?? firstError);
          return {
            content: [{ type: "text", text: `custom-tooling: the service is not answering at ${socketPath()}: ${detail}` }],
            details: undefined,
          };
        }
      }
    },
  });
}
