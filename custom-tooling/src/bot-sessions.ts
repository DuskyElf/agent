/**
 * bot-sessions - the mapping from a bot's extra Discord threads to the T3
 * threads that run them.
 *
 * One bot keeps its main thread in routes.json. A session is one more
 * Discord thread under that bot's own channel, with its own T3 thread, and
 * the same bot on both ends. This module owns the record file and nothing
 * else: load and atomic save of bot-sessions.json in the Discord state
 * dir, lookup by Discord thread id and by bot plus title, the sibling
 * list, the wake line a new session thread receives, and the lines of the
 * Sessions block in the shared state file. Discord calls and T3 calls
 * stay with their owners in tools-bots.ts and discord-service.ts.
 *
 * The file is the routing truth, keyed by Discord thread id. The Sessions
 * block in the state file is a mirror the code rewrites from this file on
 * create and on end. Routes thread_id keeps its one thread per bot shape
 * and stays main for every bare name route.
 */

import fs from "node:fs";
import path from "node:path";
import { stateDir } from "./discord-ipc.ts";
import { oneLine } from "./py-text.ts";

export interface BotSessionRecord {
  bot: string;
  title: string;
  title_key: string;
  parent_channel_id: string;
  discord_thread_id: string;
  t3_thread_id: string;
  state: "open" | "ended";
  created_at: string;
  ended_at: string | null;
}

/** The session record file, beside routes.json in the Discord state dir. */
function botSessionsPath(): string {
  return path.join(stateDir(), "bot-sessions.json");
}

/** The key two titles compare by: trimmed, lowercased, one space between words. */
export function sessionTitleKey(title: string): string {
  return oneLine(title).trim().toLowerCase().replace(/\s+/g, " ");
}

/** A clean display title for a session. */
export function cleanSessionTitle(title: string): string {
  return oneLine(title).trim().replace(/\s+/g, " ").slice(0, 100);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanRecord(value: unknown): BotSessionRecord | null {
  if (!isRecord(value)) return null;
  const str = (field: string): string =>
    typeof value[field] === "string" ? (value[field] as string).trim() : "";
  const bot = str("bot");
  const discordThreadId = str("discord_thread_id");
  const t3ThreadId = str("t3_thread_id");
  const parentChannelId = str("parent_channel_id");
  if (!bot || !discordThreadId || !t3ThreadId || !parentChannelId) return null;
  if (!/^[0-9]+$/.test(discordThreadId) || !/^[0-9]+$/.test(parentChannelId)) return null;
  const title = cleanSessionTitle(str("title"));
  if (!title) return null;
  const state = value["state"] === "ended" ? "ended" : value["state"] === "open" ? "open" : null;
  if (state === null) return null;
  return {
    bot,
    title,
    title_key: sessionTitleKey(str("title_key") || title),
    parent_channel_id: parentChannelId,
    discord_thread_id: discordThreadId,
    t3_thread_id: t3ThreadId,
    state,
    created_at: str("created_at") || new Date(0).toISOString(),
    ended_at: typeof value["ended_at"] === "string" && (value["ended_at"] as string).trim()
      ? (value["ended_at"] as string).trim()
      : null,
  };
}

/** Every session record by Discord thread id. A missing or malformed file reads as none. */
export function loadBotSessions(): Map<string, BotSessionRecord> {
  const sessions = new Map<string, BotSessionRecord>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(botSessionsPath(), "utf-8"));
  } catch {
    return sessions;
  }
  if (!isRecord(parsed)) return sessions;
  for (const [key, value] of Object.entries(parsed)) {
    const record = cleanRecord(value);
    if (record === null) continue;
    if (record.discord_thread_id !== key.trim()) continue;
    sessions.set(record.discord_thread_id, record);
  }
  return sessions;
}

/** Write the record file whole, through a temp file and a rename. */
export function saveBotSessions(sessions: Map<string, BotSessionRecord>): void {
  const target = botSessionsPath();
  const directory = path.dirname(target) || ".";
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const out: Record<string, unknown> = {};
  for (const [id, record] of sessions) out[id] = { ...record };
  const tmp = target + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(out, null, 1) + "\n", "utf-8");
  fs.renameSync(tmp, target);
}

/** Save one record into the file, leaving the others as they stand. */
export function putBotSession(record: BotSessionRecord): void {
  const sessions = loadBotSessions();
  sessions.set(record.discord_thread_id, { ...record });
  saveBotSessions(sessions);
}

/** The record for one Discord thread id, open or ended, or null. */
export function sessionByDiscordThread(discordThreadId: string): BotSessionRecord | null {
  const id = String(discordThreadId || "").trim();
  if (!id) return null;
  return loadBotSessions().get(id) ?? null;
}

/** The open record for one Discord thread id, or null. */
export function openSessionByDiscordThread(discordThreadId: string): BotSessionRecord | null {
  const record = sessionByDiscordThread(discordThreadId);
  return record !== null && record.state === "open" ? record : null;
}

/** The open record with this bot and title key, or null. Ended records never match. */
export function openSessionByBotTitle(bot: string, title: string): BotSessionRecord | null {
  const key = sessionTitleKey(title);
  if (!key) return null;
  for (const record of loadBotSessions().values()) {
    if (record.bot === bot && record.state === "open" && record.title_key === key) return record;
  }
  return null;
}

/** The open sessions of one bot, oldest first. */
export function openSessionsForBot(bot: string): BotSessionRecord[] {
  const found = [...loadBotSessions().values()].filter(
    (record) => record.bot === bot && record.state === "open",
  );
  found.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
  return found;
}

/** The bot name for one T3 thread id across open session records, or null. */
export function botForSessionT3Thread(t3ThreadId: string): string | null {
  const id = String(t3ThreadId || "").trim();
  if (!id) return null;
  for (const record of loadBotSessions().values()) {
    if (record.state === "open" && record.t3_thread_id === id) return record.bot;
  }
  return null;
}

/**
 * The wake line a new session thread receives. It names the bot, the
 * session and its Discord thread, lists the live siblings with main
 * first, and states the shared state file rule in plain words. Each
 * session thread is the same bot, so each one may independently edit the
 * same shared state file. Nobody owns it alone.
 */
export function buildSessionWakeLine(record: BotSessionRecord, siblings: BotSessionRecord[]): string {
  const titles = siblings.map((sibling) => sibling.title);
  const listing = titles.length > 0 ? `main, ${titles.join(", ")}` : "main";
  return [
    `You are ${record.bot}, in session "${record.title}", in Discord thread ${record.discord_thread_id}.`,
    `You are one bot with these live sessions: ${listing}. Main is one of them.`,
    `You share one state file with every session of this bot. Each session thread is the same bot, and each bot thread can independently edit the same shared state file.`,
    `Never edit the bots-handles comment in that file. It is routing data the code rewrites.`,
    `Post replies in this Discord thread by its numeric thread id ${record.discord_thread_id}, never by title alone. Do not schedule yourself.`,
  ].join("\n");
}

/** The Sessions block lines for one bot's state file, open sessions only. */
export function sessionBlockLines(bot: string): string[] {
  const open = openSessionsForBot(bot);
  if (open.length === 0) return [];
  const lines = ["## Sessions", ""];
  for (const record of open) {
    lines.push(`- ${record.title} (open, discord thread ${record.discord_thread_id})`);
  }
  return lines;
}
