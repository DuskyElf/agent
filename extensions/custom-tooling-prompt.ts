/**
 * custom-tooling-prompt - inject the system prompt instead of reading it.
 *
 * Gated behind CUSTOM_TOOLING_INJECT. With the gate off this file registers
 * nothing and every session behaves as today: the first turn reads
 * notes/bots.md or notes/threads.md. With the gate on, before_agent_start
 * asks the service which bot owns this T3 thread and adds that text as a
 * prompt section. A worker thread gets notes/threads.md, a bot thread gets
 * notes/bots.md plus its state file. Sections keep the base prompt intact.
 * Every step sits in try/catch and falls back to undefined, so a bad
 * injection never reaches a live session.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function socketPath(): string {
  const dir =
    process.env.CUSTOM_TOOLING_STATE_DIR ||
    path.join(os.homedir(), ".pi", "agent", ".tmp", "custom-tooling");
  return path.join(dir, "custom-tooling.sock");
}

function askService(command: string, timeoutMs: number): Promise<{ ok: boolean; text?: string; error?: string }> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath());
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("timed out"));
    }, timeoutMs);
    let buffer = "";
    sock.on("connect", () => {
      sock.write(JSON.stringify({ command }) + "\n");
    });
    sock.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf-8");
      const at = buffer.indexOf("\n");
      if (at < 0) return;
      clearTimeout(timer);
      sock.end();
      try {
        resolve(JSON.parse(buffer.slice(0, at)));
      } catch {
        reject(new Error("bad reply"));
      }
    });
    sock.on("error", (error: Error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function notesDir(cwd: string): string {
  try {
    if (fs.statSync(path.join(cwd, "notes", "bots.md")).isFile()) return path.join(cwd, "notes");
  } catch {
    // Not an agent checkout; fall through to the homelab default.
  }
  return path.join(os.homedir(), ".pi", "agent", "notes");
}

function safeBotName(raw: unknown): string | null {
  if (typeof raw !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(raw)) return null;
  return raw;
}

export default function customToolingPrompt(pi: ExtensionAPI) {
  pi.on("before_agent_start", async (event, ctx) => {
    try {
      if (!process.env.CUSTOM_TOOLING_INJECT) return undefined;
      const threadId = (process.env.T3CODE_THREAD_ID || "").trim();
      if (!threadId) return undefined;
      let bot: string | null = null;
      try {
        const reply = await askService(`custom-tooling whoami ${threadId}`, 5000);
        if (reply.ok && reply.text) {
          const parsed = JSON.parse(reply.text) as { bot?: unknown };
          bot = safeBotName(parsed.bot);
        }
      } catch {
        return undefined;
      }
      const dir = notesDir(ctx.cwd);
      // A section, not a replacement: the base prompt stays, and the files
      // the first turn would have read arrive as part of it instead.
      if (!bot) {
        const threads = fs.readFileSync(path.join(dir, "threads.md"), "utf-8");
        event.systemPromptOptions.sections.custom_tooling_prompt = threads;
        return undefined;
      }
      const bots = fs.readFileSync(path.join(dir, "bots.md"), "utf-8");
      let state = "";
      try {
        state = fs.readFileSync(path.join(dir, "state", "bots", `${bot}.md`), "utf-8");
      } catch {
        state = "";
      }
      event.systemPromptOptions.sections.custom_tooling_prompt =
        state ? `${bots}\n\n${state}` : bots;
      return undefined;
    } catch {
      return undefined;
    }
  });
}
