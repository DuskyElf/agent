/**
 * bot-state - where a bot's state file lives.
 *
 * One resolver for the bots tool and for the prompt extension, so the two
 * never disagree about which file a bot reads and writes. Candidates, in
 * order:
 *
 *   notes/personal/<bot>/state.md   the current home for most bots
 *   notes/<bot>/state.md            apalaka, agreed as an exception
 *   notes/state/bots/<bot>.md       the old path, kept as a fallback
 *
 * The fallback is what lets gitbot stay at the old path while the other
 * bots move. A writer uses the file that already resolves, and a bot with
 * no file yet gets the first candidate. BOTS_DIR overrides the notes
 * directory itself for tests; a caller with a checkout of its own (the
 * extension, through cwd) prefers that checkout when it has one.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** `~` written by a person, in a path that goes to the filesystem. */
function expandUser(raw: string): string {
  return raw.replace(/^~(?=$|\/)/, os.homedir());
}

/**
 * The notes directory. A cwd that is an agent checkout wins, then the
 * BOTS_DIR override, then the homelab default.
 */
export function notesDirFor(cwd?: string): string {
  if (cwd) {
    try {
      if (fs.statSync(path.join(cwd, "notes", "bots.md")).isFile()) {
        return path.join(cwd, "notes");
      }
    } catch {
      // Not an agent checkout; fall through.
    }
  }
  const override = process.env.BOTS_DIR;
  if (override) return expandUser(override);
  return path.join(os.homedir(), ".pi", "agent", "notes");
}

/** Every path a bot's state file may live at, first choice first. */
function botStateCandidates(bot: string, notesDir: string): string[] {
  return [
    path.join(notesDir, "personal", bot, "state.md"),
    path.join(notesDir, bot, "state.md"),
    path.join(notesDir, "state", "bots", `${bot}.md`),
  ];
}

/** The first candidate that exists, or null when the bot has no file yet. */
export function resolveBotStateFile(bot: string, notesDir: string): string | null {
  for (const candidate of botStateCandidates(bot, notesDir)) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // This candidate does not exist; the next one may.
    }
  }
  return null;
}

/** Where a new state file goes: notes/personal/<bot>/state.md. */
export function defaultBotStateFile(bot: string, notesDir: string): string {
  return path.join(notesDir, "personal", bot, "state.md");
}

/** The file a writer should use: the resolved one, else the default. */
export function botStateFileForWrite(bot: string, notesDir: string): string {
  return resolveBotStateFile(bot, notesDir) ?? defaultBotStateFile(bot, notesDir);
}
