/**
 * custom-tooling-prompt - inject the system prompt instead of reading it.
 *
 * On by default. before_agent_start asks the service which bot owns this T3
 * thread and adds that text as a prompt section: notes/bots.md plus the bot's
 * state file for a bot thread, notes/threads.md for a worker thread.
 * CUSTOM_TOOLING_INJECT=0 turns it off.
 *
 * A subagent is not a T3 thread: it runs in an in-memory session with no
 * session file, so it gets nothing. A service that is down, slow, or answers
 * nonsense also gets nothing. Sections keep the base prompt intact, and every
 * step sits in try/catch, so a failed build never reaches a live session.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { quoteArgument, sendCommand } from "../custom-tooling/src/client.ts";

/** A local whoami answer is milliseconds; a hung service must not hold a run. */
const ASK_TIMEOUT_MS = 2000;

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

/** Read whoami's reply. undefined means nonsense, not "no bot". */
function readWhoami(text: string): { bot: string | null } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || !("bot" in parsed)) return undefined;
  const raw = (parsed as { bot: unknown }).bot;
  if (raw === null) return { bot: null };
  const bot = safeBotName(raw);
  return bot === null ? undefined : { bot };
}

function sectionFor(bot: string | null, dir: string): string {
  if (bot === null) {
    return fs.readFileSync(path.join(dir, "threads.md"), "utf-8");
  }
  const bots = fs.readFileSync(path.join(dir, "bots.md"), "utf-8");
  let state = "";
  try {
    state = fs.readFileSync(path.join(dir, "state", "bots", `${bot}.md`), "utf-8");
  } catch {
    // A bot without a state file still gets its runbook.
  }
  return state ? `${bots}\n\n${state}` : bots;
}

export default function customToolingPrompt(pi: ExtensionAPI) {
  pi.on("before_agent_start", async (event, ctx) => {
    try {
      if (process.env.CUSTOM_TOOLING_INJECT === "0") return undefined;
      const threadId = (process.env.T3CODE_THREAD_ID || "").trim();
      if (!threadId) return undefined;
      // An in-memory child has no session file. Only a real T3 thread does.
      if (!ctx.sessionManager.getSessionFile()) return undefined;
      const reply = await sendCommand(
        `custom-tooling whoami ${quoteArgument(threadId)}`,
        undefined,
        undefined,
        ASK_TIMEOUT_MS,
      );
      if (!reply.ok || typeof reply.text !== "string") return undefined;
      const who = readWhoami(reply.text);
      if (who === undefined) return undefined;
      // A section, not a replacement: the base prompt stays, and the files
      // the first turn would have read arrive as part of it instead.
      event.systemPromptOptions.sections.custom_tooling_prompt = sectionFor(who.bot, notesDir(ctx.cwd));
      return undefined;
    } catch {
      return undefined;
    }
  });
}
