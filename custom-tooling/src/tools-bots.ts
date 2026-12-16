/**
 * bots - provision bot and group channels, and wake bot threads.
 *
 * Reached as `custom-tooling bots ...`: list, create, rename, retire,
 * refresh, group and notify. Argv, defaults,
 * stdout, stderr, exit status and refusal text are fixed, because bots
 * quote those refusals back. A bot thread gets no `Read notes/bots.md ...`
 * pre-text in the sent message, because automatic wakes keep its context
 * and it reads its state file at each run start (see below).
 *
 * Two files keep a fixed byte shape, because other tools read them:
 * routes.json (read and rewritten whole, key order included) and a bot's
 * state file, whose location bot-state.ts resolves, with its
 * `bots-handles` comment. The discord
 * side is the socket the service serves, the threads side is the same MCP
 * entry `threads` uses, and a new bot's picture is drawn by the `avatar`
 * tool on PATH.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import { envValue, runWithEnv } from "./env-scope.ts";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { ToolDef } from "./service.ts";
import { buildHelp, formatUsage, formatWidth, type HelpRow } from "./argparse.ts";
import { channelEntry, channelName, compareChannelOrder, newChannelName, slugify } from "./channels.ts";
import { exchange, routesPath, ServiceDown } from "./discord-ipc.ts";
import { botStateFileForWrite, defaultBotStateFile, notesDirFor, resolveBotStateFile } from "./bot-state.ts";
import { asRecord, keysOf, topLevelSlice } from "./json-order.ts";
import { oneLine, osErrorText, pyJsonDumps, pyRepr } from "./py-text.ts";
import { botForThreadId, interruptThread, NOTIFY_THREAD_PREFIX, retitleThread, sendText, settleThread, startThread } from "./tools-threads.ts";
import {
  buildSessionWakeLine,
  cleanSessionTitle,
  loadBotSessions,
  openSessionByBotTitle,
  openSessionsForBot,
  putBotSession,
  saveBotSessions,
  sessionBlockLines,
  sessionTitleKey,
  type BotSessionRecord,
} from "./bot-sessions.ts";
import type { RoutesCache } from "./tools-threads.ts";

const IDLE_DEFAULT_SECONDS = 600;
const AVATAR_VARIANTS = ["beam", "bauhaus", "ring"];
const AVATAR_TIMEOUT_MS = 60000;
const PROJECT_DEFAULT = "homelab agent";
const MANUAL_REFRESH_MESSAGE = "Manual refresh.";
const FORWARD_SOURCE = "<from:discord>";
const EXCERPT_CHARS = 60;
const RECORD_RE = /<!--\s*bots-handles:\s*(\{[\s\S]*?\})\s*-->/;

/* Paths. Where a bot's state file lives is bot-state.ts's call, shared
 * with the prompt extension so a writer and a reader never disagree:
 * the file that already resolves wins, and a new bot gets
 * notes/personal/<name>/state.md. */

function stateTarget(name: string): string {
  return botStateFileForWrite(name, notesDirFor());
}

/* The routes model. Channels and bots live in Maps so a rewrite keeps the
 * order the file held: js objects would sort channel ids as numbers. */

interface BotConfig {
  display_name: string;
  project: string;
  title: string;
  idle_seconds: number;
  thread_id?: string;
  avatar_b64?: string;
}

interface BotChannel {
  bots: string[];
  kind: "bot" | "group";
  name?: string;
}

interface Routes {
  channels: Map<string, BotChannel>;
  bots: Map<string, BotConfig>;
}

function emptyRoutes(): Routes {
  return { channels: new Map(), bots: new Map() };
}

function base64Bytes(value: string): Buffer | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) return null;
  try {
    return Buffer.from(value, "base64");
  } catch {
    return null;
  }
}

/**
 * routes.json as bots sees it: channels keyed by raw channel id, each with
 * its members, its kind and the name a human uses; bots keyed by name.
 *
 * A channel entry written as a bare list of bot names reads as kind bot.
 * Anything malformed is dropped, never guessed.
 */
function loadRoutes(): Routes {
  const target = routesPath();
  const routes = emptyRoutes();
  let raw: string;
  let parsed: unknown;
  try {
    raw = fs.readFileSync(target, "utf-8");
    parsed = JSON.parse(raw);
  } catch {
    return routes;
  }
  const document = asRecord(parsed);
  if (document === null) return routes;
  const rawChannels = document.channels === undefined ? document : document.channels;
  const channelsAt = topLevelSlice(raw, "channels");
  const channelKeys =
    rawChannels === document
      ? keysOf(raw, 0)
      : channelsAt === null
        ? Object.keys(rawChannels as Record<string, unknown>)
        : keysOf(raw, channelsAt.start);
  const channels = rawChannels as Record<string, unknown>;
  for (const key of channelKeys) {
    if (key === "bots") continue;
    const value = channels[key];
    if (key.trim() === "" || !/^[0-9]+$/.test(key.trim())) continue;
    const cid = key.trim();
    if (Array.isArray(value)) {
      const clean = value
        .filter((n): n is string => typeof n === "string" && !!n.trim())
        .map((n) => n.trim());
      if (clean.length > 0) routes.channels.set(cid, { bots: clean, kind: "bot" });
      continue;
    }
    const entry = asRecord(value);
    if (entry === null) continue;
    const rawBots = entry.bots === undefined ? [] : entry.bots;
    let kind: "bot" | "group" = "bot";
    if (entry.kind === "group") kind = "group";
    if (!Array.isArray(rawBots)) continue;
    const clean = rawBots
      .filter((n): n is string => typeof n === "string" && !!n.trim())
      .map((n) => n.trim());
    if (clean.length === 0 && kind !== "group") continue;
    const uniq: string[] = [];
    for (const name of clean) if (!uniq.includes(name)) uniq.push(name);
    const channel: BotChannel = { bots: uniq, kind };
    const stored = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : null;
    if (stored) channel.name = stored;
    routes.channels.set(cid, channel);
  }
  const botsObject = asRecord(document.bots);
  const botsAt = topLevelSlice(raw, "bots");
  if (botsObject !== null) {
    const botKeys = botsAt === null ? Object.keys(botsObject) : keysOf(raw, botsAt.start);
    for (const name of botKeys) {
      const config = botsObject[name];
      if (name.trim() === "") continue;
      const fields = asRecord(config);
      if (fields === null) continue;
      const project = fields.project;
      const title = fields.title;
      if (typeof project !== "string" || !project.trim()) continue;
      if (typeof title !== "string" || !title.trim()) continue;
      let idle = IDLE_DEFAULT_SECONDS;
      const rawIdle = fields.idle_seconds === undefined ? IDLE_DEFAULT_SECONDS : fields.idle_seconds;
      if (typeof rawIdle === "number" && Number.isFinite(rawIdle)) idle = Math.trunc(rawIdle);
      else if (typeof rawIdle === "string" && /^[+-]?[0-9]+$/.test(rawIdle.trim())) idle = parseInt(rawIdle.trim(), 10);
      if (idle <= 0) idle = IDLE_DEFAULT_SECONDS;
      const display =
        typeof fields.display_name === "string" && fields.display_name.trim()
          ? fields.display_name.trim()
          : name.trim();
      const entry: BotConfig = {
        display_name: display,
        project: project.trim(),
        title: title.trim(),
        idle_seconds: idle,
      };
      const threadId = fields.thread_id;
      if (typeof threadId === "string" && threadId.trim()) entry.thread_id = threadId.trim();
      const storedAvatar = fields.avatar_b64;
      if (typeof storedAvatar === "string" && storedAvatar.trim() && base64Bytes(storedAvatar.trim()) !== null) {
        entry.avatar_b64 = storedAvatar.trim();
      }
      routes.bots.set(name.trim(), entry);
    }
  }
  return routes;
}

/** Write routes.json whole, in the docs' order, with `", "` and `": "`
 * separators. */
function saveRoutes(routes: Routes): void {
  const target = routesPath();
  const directory = path.dirname(target) || ".";
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const channels = new Map<string, unknown>();
  for (const [cid, channel] of routes.channels) {
    const entry: Record<string, unknown> = { bots: channel.bots, kind: channel.kind };
    if (channel.name !== undefined) entry.name = channel.name;
    channels.set(cid, entry);
  }
  const bots = new Map<string, unknown>();
  for (const [name, config] of routes.bots) {
    const entry: Record<string, unknown> = {
      display_name: config.display_name,
      project: config.project,
      title: config.title,
      idle_seconds: config.idle_seconds,
    };
    if (config.thread_id !== undefined) entry.thread_id = config.thread_id;
    if (config.avatar_b64 !== undefined) entry.avatar_b64 = config.avatar_b64;
    bots.set(name, entry);
  }
  const tmp = target + ".tmp";
  fs.writeFileSync(tmp, pyJsonDumps({ channels, bots }), "utf-8");
  fs.renameSync(tmp, target);
}

/** A deep copy, the way copy.deepcopy(deepcopy) hands the rename its tree. */
function cloneRoutes(routes: Routes): Routes {
  const copy: Routes = { channels: new Map(), bots: new Map() };
  for (const [cid, channel] of routes.channels) {
    copy.channels.set(cid, { bots: [...channel.bots], kind: channel.kind, ...(channel.name === undefined ? {} : { name: channel.name }) });
  }
  for (const [name, config] of routes.bots) copy.bots.set(name, { ...config });
  return copy;
}

function validName(name: unknown): name is string {
  return typeof name === "string" && name.trim() !== "" && !/\s/.test(name.trim());
}

function validChannel(channel: unknown): channel is string {
  return typeof channel === "string" && channel.trim() !== "" && /^[0-9]+$/.test(channel.trim());
}

function channelBots(routes: Routes, channelId: string): string[] {
  const entry = routes.channels.get(String(channelId));
  if (entry === undefined) return [];
  return entry.bots;
}

/** The readable name of a bot's own channel, or null. */
function botChannelName(routes: Routes, name: string): string | null {
  for (const cid of botChannels(routes, name)) {
    const entry = routes.channels.get(cid)!;
    if (entry.kind === "bot") return channelName(cid, entry);
  }
  return null;
}

function botChannels(routes: Routes, name: string): string[] {
  const found: string[] = [];
  for (const cid of routes.channels.keys()) {
    if (channelBots(routes, cid).includes(name)) found.push(cid);
  }
  return found.sort(compareChannelOrder);
}

/* Bot state files: the `bots-handles` comment is a note for the bot to
 * read, never the routing truth, so every write rebuilds it from routes. */

const KEEP = Symbol("keep");

/** Record this bot's channel name and its thread id in its state file. */
function writeBotRecord(name: string, channel: string | null, threadId: string | typeof KEEP = KEEP): void {
  const target = stateTarget(name);
  fs.mkdirSync(path.dirname(target) || ".", { recursive: true, mode: 0o700 });
  let text: string;
  try {
    text = fs.readFileSync(target, "utf-8");
  } catch {
    text = `# ${name}\nNext: fill in your next step.\n`;
  }
  let previousThread: string | null = null;
  const match = RECORD_RE.exec(text);
  if (match) {
    try {
      const record = asRecord(JSON.parse(match[1]!));
      const kept = record?.thread_id;
      if (typeof kept === "string" && kept.trim()) previousThread = kept.trim();
    } catch {
      // A record that does not parse is replaced, not repaired.
    }
  }
  const thread = threadId === KEEP ? previousThread : threadId;
  text = text.replace(new RegExp(RECORD_RE.source, "g"), "").replace(/\s+$/, "") + "\n";
  const payload: Record<string, unknown> = { channel };
  if (typeof thread === "string" && thread.trim()) payload.thread_id = thread.trim();
  text += "\n<!-- bots-handles: " + pyJsonDumps(payload) + " -->\n";
  const tmp = target + ".tmp";
  fs.writeFileSync(tmp, text, "utf-8");
  fs.renameSync(tmp, target);
}

/** Seed a new bot's state file, leaving an existing one alone. */
function seedBotFile(name: string): void {
  const notesDir = notesDirFor();
  if (resolveBotStateFile(name, notesDir) !== null) return;
  const target = defaultBotStateFile(name, notesDir);
  fs.mkdirSync(path.dirname(target) || ".", { recursive: true, mode: 0o700 });
  const tmp = target + ".tmp";
  fs.writeFileSync(tmp, `# ${name}\nNext: fill in your next step.\n`, "utf-8");
  fs.renameSync(tmp, target);
}

/** Rewrite only the Sessions block in a bot's state file, from the session
 * records. The block holds one line per open session and is absent when
 * none stand open. The bots-handles comment and every other section stay
 * as they stand. */
function writeSessionsBlock(name: string): void {
  const target = stateTarget(name);
  fs.mkdirSync(path.dirname(target) || ".", { recursive: true, mode: 0o700 });
  let text: string;
  try {
    text = fs.readFileSync(target, "utf-8");
  } catch {
    text = `# ${name}\nNext: fill in your next step.\n`;
  }
  const block = sessionBlockLines(name);
  const lines = text.split("\n");
  const headingAt = lines.findIndex((line) => line.trim() === "## Sessions");
  const isEnd = (line: string): boolean =>
    /^##\s/.test(line) || line.trim().startsWith("<!-- bots-handles:");
  if (headingAt >= 0) {
    let endAt = lines.length;
    for (let at = headingAt + 1; at < lines.length; at += 1) {
      if (isEnd(lines[at]!)) {
        endAt = at;
        break;
      }
    }
    const replacement = block.length > 0 ? [...block, ""] : [];
    lines.splice(headingAt, endAt - headingAt, ...replacement);
  } else if (block.length > 0) {
    const commentAt = lines.findIndex((line) => line.trim().startsWith("<!-- bots-handles:"));
    const insertAt = commentAt >= 0 ? commentAt : lines.length;
    // A trailing empty split entry is the file's last newline, not a line
    // to keep blank space in front of the heading.
    let at = insertAt;
    while (at > 0 && lines[at - 1]!.trim() === "") at -= 1;
    const head = [...lines.slice(0, at), "", ...block, ""];
    const tail = lines.slice(insertAt).filter((line, index, all) => !(index === all.length - 1 && line === ""));
    lines.length = 0;
    lines.push(...head, ...tail);
  }
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  const out = lines.join("\n") + "\n";
  const tmp = target + ".tmp";
  fs.writeFileSync(tmp, out, "utf-8");
  fs.renameSync(tmp, target);
}

/** Move a bot state file, rewriting its `# OLD` heading when it has one. */
function moveBotFile(old: string, next: string): void {
  const notesDir = notesDirFor();
  const oldPath = botStateFileForWrite(old, notesDir);
  const newPath = botStateFileForWrite(next, notesDir);
  let text: string;
  try {
    text = fs.readFileSync(oldPath, "utf-8");
  } catch {
    return;
  }
  const at = text.indexOf("\n");
  const first = at < 0 ? text : text.slice(0, at + 1);
  if (first.trim() === `# ${old}`) {
    text = `# ${next}\n` + (at < 0 ? "" : text.slice(at + 1));
    const tmp = oldPath + ".tmp";
    fs.writeFileSync(tmp, text, "utf-8");
    fs.renameSync(tmp, oldPath);
  }
  fs.mkdirSync(path.dirname(newPath) || ".", { recursive: true, mode: 0o700 });
  fs.renameSync(oldPath, newPath);
}

/* Avatars: the bytes the backend stores, drawn by the `avatar` tool on PATH
 * when the caller gives no file, so a new bot never keeps Discord's
 * placeholder. */

class BotsFailed extends Error {}

function readAvatarBytes(target: string): Buffer {
  try {
    return fs.readFileSync(target);
  } catch (error) {
    const detail = osErrorText(error as NodeJS.ErrnoException, target);
    throw new BotsFailed(`bots: cannot read avatar ${target}: ${detail}`.slice(0, 300));
  }
}

function avatarB64FromBytes(avatar: Buffer): string {
  return avatar.toString("base64");
}

function avatarBytesFromB64(value: unknown): Buffer | null {
  if (typeof value !== "string" || !value.trim()) return null;
  return base64Bytes(value.trim());
}

function pickAvatarVariant(): string {
  return AVATAR_VARIANTS[crypto.randomInt(AVATAR_VARIANTS.length)]!;
}

function avatarError(detail: unknown): BotsFailed {
  return new BotsFailed(`bots: the avatar tool failed: ${oneLine(detail)}`.slice(0, 300));
}

/** Run the avatar tool once, leaving a 128px PNG at `out`. */
function writeAvatarFile(name: string, variant: string, out: string): void {
  const tool = "avatar";
  const argv = [name, "--variant", variant, "--out", out];
  const done = spawnAvatar(tool, argv);
  if (done.status !== 0) {
    throw avatarError(done.stderr || `exit ${done.status}`);
  }
}

function spawnAvatar(tool: string, argv: string[]): { status: number; stderr: string } {
  const done = spawnSync(tool, argv, { encoding: "utf-8", timeout: AVATAR_TIMEOUT_MS });
  if (done.error) {
    const error = done.error as NodeJS.ErrnoException;
    if (error.code === "ETIMEDOUT") {
      // A timeout refusal names the argv as a list of quoted words.
      const shown = `[${[tool, ...argv].map((word) => pyRepr(word)).join(", ")}]`;
      throw new BotsFailed(
        `bots: cannot run the avatar tool: Command ${shown} timed out after 60 seconds`.slice(0, 300),
      );
    }
    throw new BotsFailed(
      `bots: cannot run the avatar tool: ${osErrorText(error, tool)}`.slice(0, 300),
    );
  }
  return { status: done.status ?? 0, stderr: done.stderr || "" };
}

/** PNG bytes for `name`, drawn by the avatar tool into a throwaway directory. */
function renderAvatar(name: string, variant: string): Buffer {
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), "bots-avatar-"));
  try {
    const target = path.join(outdir, "avatar.png");
    try {
      writeAvatarFile(name, variant, target);
    } catch (error) {
      if (error instanceof BotsFailed) throw error;
      throw avatarError(error);
    }
    return readAvatarBytes(target);
  } finally {
    try {
      fs.rmSync(outdir, { recursive: true, force: true });
    } catch {
      // The temporary directory goes with the process either way.
    }
  }
}

/* The discord backend, over ipc.sock. Every request and every refusal
 * keeps the service's exact words. */

function refused(answer: Record<string, unknown>, what: string): string {
  const line = answer.error;
  if (typeof line === "string" && line) return line;
  if (line !== undefined && line !== null && String(line)) return String(line);
  return `discord: the service refused the ${what}`;
}

async function provision(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const answer = await exchange(request);
  if (!answer.ok) throw new Error(refused(answer, String(request.op ?? "request")));
  return answer;
}

function webhookName(name: unknown): string {
  const webhook = name === null || name === undefined ? "" : String(name).trim();
  if (!webhook || /\s/.test(webhook)) throw new Error(`discord: bad webhook name ${pyRepr(String(name))}`.slice(0, 300));
  return webhook;
}

function needChannelId(channel: unknown): string {
  if (typeof channel !== "string" || !channel.trim()) throw new Error("discord: channel needs an id");
  const cid = channel.trim();
  if (!/^[0-9]+$/.test(cid)) throw new Error("discord: channel must be a channel id");
  return cid;
}

function needRegistryCommand(command: unknown): string {
  if (typeof command !== "string" || !command.trim()) throw new Error("discord: command needs a command");
  return command;
}

function needRegistryName(name: unknown): string {
  if (typeof name !== "string" || !name.trim()) throw new Error("discord: name needs a name");
  let cleaned = name.trim();
  if (cleaned.startsWith("@")) cleaned = cleaned.slice(1).trim();
  if (!cleaned) throw new Error("discord: name needs a name");
  return cleaned;
}

function channelIdOf(answer: Record<string, unknown>, label: string): string {
  const cid = answer.id;
  if (typeof cid !== "string" || !/^[0-9]+$/.test(cid.trim())) throw new Error(label);
  return cid.trim();
}

const backend = {
  async createChannel(name: string, avatar: Buffer): Promise<string> {
    const stripped = webhookName(name);
    const made = await provision({ op: "provision.create_channel", name, kind: "bot" });
    const cid = channelIdOf(made, "discord: the channel answer was malformed");
    await provision({
      op: "provision.ensure_webhook",
      channel: cid,
      name: stripped,
      avatar_b64: avatarB64FromBytes(avatar),
    });
    return cid;
  },

  async createThread(parentChannel: unknown, title: string): Promise<string> {
    const cid = needChannelId(parentChannel);
    const wanted = cleanSessionTitle(title);
    if (!wanted) throw new Error("discord: thread name is empty");
    const made = await provision({
      op: "provision.create_thread",
      channel: cid,
      name: wanted,
    });
    return channelIdOf(made, "discord: the thread answer was malformed");
  },

  async archiveThread(threadId: unknown): Promise<void> {
    await provision({ op: "provision.archive_thread", channel: needChannelId(threadId) });
  },

  async createGroup(name: string): Promise<string> {
    const made = await provision({ op: "provision.create_channel", name, kind: "group" });
    return channelIdOf(made, "discord: the channel answer was malformed");
  },

  async deleteChannel(channel: unknown, name: string): Promise<void> {
    const cid = needChannelId(channel);
    await provision({ op: "provision.delete_webhook", channel: cid, name: webhookName(name) });
    await provision({ op: "provision.delete_channel", id: cid });
  },

  async deleteGroup(group: unknown): Promise<void> {
    await provision({ op: "provision.delete_channel", id: needChannelId(group) });
  },

  async groupAddBot(group: unknown, name: string, avatar: Buffer | null): Promise<void> {
    const cid = needChannelId(group);
    await provision({
      op: "provision.ensure_webhook",
      channel: cid,
      name: webhookName(name),
      avatar_b64: avatar === null ? null : avatarB64FromBytes(avatar),
    });
  },

  async botAvatar(channel: unknown, name: string): Promise<string | null> {
    const cid = needChannelId(channel);
    const answer = await provision({ op: "provision.webhook_avatar", channel: cid, name: webhookName(name) });
    const avatar = answer.avatar_b64;
    if (typeof avatar !== "string" || !avatar.trim()) return null;
    return avatar.trim();
  },

  async groupRemoveBot(group: unknown, name: string): Promise<void> {
    const cid = needChannelId(group);
    await provision({ op: "provision.delete_webhook", channel: cid, name: webhookName(name) });
  },

  async renameChannel(channel: unknown, name: unknown): Promise<string> {
    const cid = needChannelId(channel);
    const wanted = typeof name === "string" ? name.trim() : "";
    if (!wanted) throw new Error("discord: channel name is empty");
    const answer = await provision({ op: "provision.rename_channel", channel: cid, name: wanted });
    if (typeof answer.old_name !== "string") throw new Error("discord: the channel answer was malformed");
    return answer.old_name;
  },

  async renameChannelBot(channel: unknown, old: string, next: string): Promise<void> {
    const cid = needChannelId(channel);
    await provision({
      op: "provision.rename_webhook",
      channel: cid,
      old_name: webhookName(old),
      new_name: webhookName(next),
    });
  },

  async registerChannel(channel: unknown, command: unknown): Promise<void> {
    const cid = needChannelId(channel);
    needRegistryCommand(command);
    await provision({ op: "registry.register_channel", channel: cid, command });
  },

  async unregisterChannel(channel: unknown): Promise<void> {
    await provision({ op: "registry.unregister_channel", channel: needChannelId(channel) });
  },

  async registerMention(name: unknown, command: unknown): Promise<void> {
    const clean = needRegistryName(name);
    needRegistryCommand(command);
    await provision({ op: "registry.register_mention", name: clean, command });
  },

  async unregisterMention(name: unknown): Promise<void> {
    await provision({ op: "registry.unregister_mention", name: needRegistryName(name) });
  },
};

/** A bot's avatar bytes in base64, from routes or its own channel. */
async function botAvatarB64(routes: Routes, name: string): Promise<string | null> {
  const config = routes.bots.get(name);
  if (config?.avatar_b64) return config.avatar_b64;
  for (const cid of botChannels(routes, name)) {
    if (routes.channels.get(cid)!.kind !== "bot") continue;
    try {
      const recovered = await backend.botAvatar(cid, name);
      if (recovered) return recovered;
    } catch {
      continue;
    }
  }
  return null;
}

/* No pre-text. Every message to a bot thread carries only what it says:
 * the launch is idle, a wake is the forward line, a refresh is the reason.
 * Automatic wakes keep the bot's context, unless the thread has been idle
 * for over 30 minutes, in which case sendText sends fresh, and every wake
 * first reconfigures the thread to the bot role's current model. The bot reads
 * its state file at the start of every run, so a continuing session does
 * not act on a stale copy. A manual refresh always sends fresh, and that
 * new session re-injects notes/bots.md plus the bot's state file through
 * `custom-tooling-prompt`. */

function notifyChannelCommand(channel: string): string {
  return `custom-tooling bots notify --channel ${channel.trim()}`;
}

function notifyMentionCommand(name: string): string {
  return `custom-tooling bots notify --mention ${name.trim()}`;
}

export interface RegisteredNotifyReply {
  ok: boolean;
  error?: string;
}

/**
 * Run one registered bots-notify command in-process, or say it is not one.
 *
 * The discord registry stores the notify command as one string. The form
 * written now is the front-door line (`custom-tooling bots notify ...`).
 * Registrations written before the per-tool clients went away name
 * `bin/bots` instead; both forms run here, so a channel registered under
 * the old form keeps waking its bots with no rewrite of the registry file.
 * Anything else returns null, and the caller runs it through `sh -c` the
 * way it always has. The route's DISCORD_* values travel in `env`, scoped
 * to this one run.
 */
export async function runRegisteredBotsNotify(
  command: string,
  text: string,
  env: Record<string, string>,
): Promise<RegisteredNotifyReply | null> {
  const words = command.trim().split(/\s+/).filter(Boolean);
  let tail: string[] | null = null;
  if (words[0] === "custom-tooling" && words[1] === "bots" && words[2] === "notify" && words.length === 5) {
    tail = words.slice(3);
  } else if ((words[0] === "bin/bots" || (words[0] ?? "").endsWith("/bin/bots")) && words[1] === "notify" && words.length === 4) {
    tail = words.slice(2);
  }
  if (tail === null) return null;
  const args: Args = { command: "notify" };
  if (tail[0] === "--channel") args.channel = tail[1];
  else if (tail[0] === "--mention") args.mention = tail[1];
  else return null;
  try {
    const answer = await runWithEnv(env, () => commandNotify(args, text));
    if (answer.code === 0) return { ok: true };
    return { ok: false, error: answer.err.join("\n") || "bots: notify failed" };
  } catch (error) {
    return { ok: false, error: backendError(error) };
  }
}

function backendError(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error ?? "");
  return oneLine(detail || "bots: the backend refused the request").slice(0, 300);
}

function isUnknownError(error: unknown): boolean {
  const text = oneLine(error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  return (
    text.includes("unknown") ||
    text.includes("not found") ||
    text.includes("404") ||
    text.includes("bad handle") ||
    text.includes("no such")
  );
}

/* The wake line a bot thread receives from discord. */

function excerpt(text: unknown, limit = EXCERPT_CHARS): string | null {
  let flat = typeof text === "string" ? oneLine(text) : "";
  if (!flat) return null;
  if (flat.length > limit) {
    let cut = flat.slice(0, limit);
    if (cut.includes(" ")) cut = cut.slice(0, cut.lastIndexOf(" "));
    flat = cut + "...";
  }
  return flat.replace(/"/g, '\\"');
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `%d %b %H:%M` in local time, the stamp a forward line carries. */
export function stampAt(when: Date): string {
  const day = String(when.getDate()).padStart(2, "0");
  const month = MONTHS[when.getMonth()]!;
  const hour = String(when.getHours()).padStart(2, "0");
  const minute = String(when.getMinutes()).padStart(2, "0");
  return `${day} ${month} ${hour}:${minute}`;
}

export function forwardLine(label: string, text: string, author: string, replyText: string | null): string {
  const stamp = stampAt(new Date());
  let head = `${FORWARD_SOURCE} #${label}@${oneLine(author) || "unknown"} at ${stamp}`;
  if (replyText !== null) {
    const quote = excerpt(replyText);
    if (quote) head = `${head} (reply to "${quote}")`;
    else head = `${head} (reply text unreadable)`;
  }
  return `${head}: ${text}`;
}

function channelLabel(routes: Routes, cid: string): string {
  const entry = routes.channels.get(String(cid));
  return channelName(cid, entry === undefined ? {} : entry);
}

function replyExcerptEnv(): string | null {
  const repliedTo = (envValue("DISCORD_REPLY_TO") || "").trim();
  if (!repliedTo || repliedTo === "none") return null;
  return envValue("DISCORD_REPLY_TEXT") || "";
}

/* One command's answer: what goes to each stream, and its status. */

interface Answer {
  code: number;
  out: string[];
  err: string[];
}

function ok(out: string[] = []): Answer {
  return { code: 0, out, err: [] };
}

function fail(message: string): Answer {
  return { code: 1, out: [], err: [oneLine(message)] };
}

function pyInt(text: string): number | null {
  const trimmed = text.trim();
  if (!/^[+-]?[0-9](_?[0-9])*$/.test(trimmed)) return null;
  return Number(trimmed.replace(/_/g, ""));
}

interface Args {
  command: string;
  name?: string;
  avatar?: string;
  project?: string;
  title?: string;
  idle?: string;
  old?: string;
  new?: string;
  message?: string;
  target?: string;
  value?: string;
  add?: string;
  remove?: string;
  channel?: string;
  mention?: string;
}

function commandList(): Answer {
  const routes = loadRoutes();
  const out: string[] = [];
  for (const name of [...routes.bots.keys()].sort()) {
    const config = routes.bots.get(name)!;
    const labels = botChannels(routes, name).map((cid) => channelLabel(routes, cid));
    out.push(
      `${name} display=${config.display_name} ` +
        `project=${config.project} title=${config.title} ` +
        `idle=${config.idle_seconds} ` +
        `channels=${labels.length > 0 ? labels.join(",") : "-"}`,
    );
  }
  const groups: Array<[string, string[]]> = [];
  for (const [cid, entry] of routes.channels) {
    if (entry.kind !== "group") continue;
    groups.push([channelLabel(routes, cid), channelBots(routes, cid)]);
  }
  groups.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    const left = a[1];
    const right = b[1];
    for (let at = 0; at < Math.min(left.length, right.length); at++) {
      if (left[at] !== right[at]) return left[at]! < right[at]! ? -1 : 1;
    }
    return left.length - right.length;
  });
  for (const [label, members] of groups) {
    out.push(`group ${label} bots=${members.length > 0 ? members.join(",") : "-"}`);
  }
  return ok(out);
}

async function commandCreate(args: Args): Promise<Answer> {
  const name = (args.name || "").trim();
  if (!slugify(name)) return fail("bots: channel name is empty");
  if (!validName(name)) return fail("bots: bot needs a name");
  const project = (args.project || PROJECT_DEFAULT).trim() || PROJECT_DEFAULT;
  const title = (args.title || name).trim() || name;
  const idleText = args.idle === undefined ? String(IDLE_DEFAULT_SECONDS) : args.idle;
  const idle = pyInt(idleText);
  if (idle === null) return fail("bots: idle must be a whole number of seconds");
  if (idle <= 0) return fail("bots: idle must be 1 or more seconds");
  let routes = loadRoutes();
  if (routes.bots.has(name)) return fail(`bots: bot ${pyRepr(name)} already exists`);
  let avatar: Buffer;
  try {
    avatar = args.avatar ? readAvatarBytes(args.avatar) : renderAvatar(name, pickAvatarVariant());
  } catch (error) {
    if (error instanceof BotsFailed) return fail(error.message);
    return fail(avatarError(error).message);
  }
  const channel = newChannelName(name);
  let cid: string;
  try {
    cid = await backend.createChannel(name, avatar);
  } catch (error) {
    return fail(backendError(error));
  }
  if (!validChannel(cid)) return fail("bots: the backend answer was malformed");
  const channelCommand = notifyChannelCommand(channel);
  try {
    await backend.registerChannel(cid, channelCommand);
  } catch (error) {
    try {
      await backend.deleteChannel(cid, name);
    } catch {
      // Nothing more to undo.
    }
    return fail(backendError(error));
  }
  try {
    await backend.registerMention(name, notifyMentionCommand(name));
  } catch (error) {
    try {
      await backend.unregisterChannel(cid);
    } catch {
      // Nothing more to undo.
    }
    try {
      await backend.deleteChannel(cid, name);
    } catch {
      // Nothing more to undo.
    }
    return fail(backendError(error));
  }
  let threadId: string;
  try {
    threadId = await startThread(project, title, null, "bot");
  } catch (error) {
    for (const undo of [
      () => backend.unregisterMention(name),
      () => backend.unregisterChannel(cid),
      () => backend.deleteChannel(cid, name),
    ]) {
      try {
        await undo();
      } catch {
        // Each undo is best effort; the refusal is the story.
      }
    }
    return fail(`bots: cannot start thread: ${oneLine(error instanceof Error ? error.message : String(error))}`.slice(0, 300));
  }
  try {
    routes = loadRoutes();
    const entry: BotConfig = {
      display_name: name,
      project,
      title,
      idle_seconds: idle,
      thread_id: threadId,
    };
    const avatarB64 = avatarB64FromBytes(avatar);
    if (avatarB64) entry.avatar_b64 = avatarB64;
    routes.bots.set(name, entry);
    routes.channels.set(cid, { bots: [name], kind: "bot", name: channel });
    saveRoutes(routes);
    seedBotFile(name);
    writeBotRecord(name, channel, threadId);
  } catch (error) {
    for (const undo of [
      () => backend.unregisterMention(name),
      () => backend.unregisterChannel(cid),
      () => backend.deleteChannel(cid, name),
    ]) {
      try {
        await undo();
      } catch {
        // Each undo is best effort; the refusal is the story.
      }
    }
    return fail(backendError(error));
  }
  return ok([channel]);
}

async function commandRetire(args: Args): Promise<Answer> {
  const name = (args.name || "").trim();
  if (!validName(name)) return fail("bots: bot needs a name");
  let routes = loadRoutes();
  if (!routes.bots.has(name)) return fail(`bots: unknown bot ${pyRepr(name)}`);
  const owned: string[] = [];
  const grouped: string[] = [];
  for (const [cid, entry] of routes.channels) {
    if (!entry.bots.includes(name)) continue;
    if (entry.kind === "bot") owned.push(cid);
    else grouped.push(cid);
  }
  try {
    for (const cid of owned) await backend.unregisterChannel(cid);
    await backend.unregisterMention(name);
  } catch (error) {
    return fail(backendError(error));
  }
  for (const cid of owned) {
    try {
      await backend.deleteChannel(cid, name);
    } catch (error) {
      if (isUnknownError(error)) continue;
      return fail(backendError(error));
    }
  }
  try {
    for (const cid of grouped) await backend.groupRemoveBot(cid, name);
  } catch (error) {
    return fail(backendError(error));
  }
  routes = loadRoutes();
  for (const [cid, entry] of [...routes.channels]) {
    const members = entry.bots.filter((member) => member !== name);
    if (entry.kind === "group") entry.bots = members;
    else if (members.length > 0) entry.bots = members;
    else routes.channels.delete(cid);
  }
  routes.bots.delete(name);
  saveRoutes(routes);
  writeBotRecord(name, null);
  return ok();
}

async function retitleBotThread(threadId: string, title: string, cache: RoutesCache): Promise<void> {
  try {
    await retitleThread(threadId, title, cache);
  } catch (error) {
    throw new BotsFailed(
      `bots: cannot retitle thread: ${oneLine(error instanceof Error ? error.message : String(error))}`.slice(0, 300),
    );
  }
}

type RenameStep =
  | ["channel", string]
  | ["entry", string]
  | ["registry-channel", string]
  | ["mention"]
  | ["thread"];

async function rollbackRename(
  finished: RenameStep[],
  oldNames: Map<string, string>,
  oldCommands: Map<string, string>,
  oldMentionCommand: string,
  next: string,
  old: string,
  oldTitle: string,
  threadId: string,
  cache: RoutesCache,
): Promise<void> {
  for (const step of [...finished].reverse()) {
    try {
      if (step[0] === "thread") {
        await retitleBotThread(threadId, oldTitle, cache);
        await sendText(threadId, `Rename to \`${next}\` failed.`, true, cache, "bot");
      } else if (step[0] === "mention") {
        try {
          await backend.unregisterMention(next);
        } catch {
          // Best effort, then restore the old registration.
        }
        await backend.registerMention(old, oldMentionCommand);
      } else if (step[0] === "registry-channel") {
        await backend.registerChannel(step[1], oldCommands.get(step[1])!);
      } else if (step[0] === "entry") {
        await backend.renameChannelBot(step[1], next, old);
      } else {
        await backend.renameChannel(step[1], oldNames.get(step[1]) ?? old);
      }
    } catch {
      // A rollback step is best effort and stays silent.
    }
  }
}

async function commandRename(args: Args): Promise<Answer> {
  const old = typeof args.old === "string" ? args.old.trim() : "";
  const next = typeof args.new === "string" ? args.new.trim() : "";
  if (!validName(next)) return fail("bots: rename needs a new name");
  if (!slugify(next)) return fail("bots: channel name is empty");
  const routes = loadRoutes();
  if (!routes.bots.has(old)) return fail(`bots: unknown bot ${pyRepr(old)}`);
  if (routes.bots.has(next)) return fail(`bots: bot ${pyRepr(next)} already exists`);
  const config = routes.bots.get(old)!;
  const threadId = config.thread_id;
  if (threadId === undefined) return fail(`bots: cannot rename ${pyRepr(old)}: missing thread`);
  const oldTitle = config.title.trim() ? config.title : old;
  const owned: string[] = [];
  const grouped: string[] = [];
  for (const [cid, entry] of routes.channels) {
    if (!entry.bots.includes(old)) continue;
    if (entry.kind === "bot") owned.push(cid);
    else grouped.push(cid);
  }
  if (owned.length === 0) return fail(`bots: cannot rename ${pyRepr(old)}: no channel`);
  const notesDir = notesDirFor();
  const oldStatePath = resolveBotStateFile(old, notesDir);
  if (resolveBotStateFile(next, notesDir) !== null && oldStatePath !== null) {
    return fail(`bots: cannot rename ${pyRepr(old)}: state file for ${pyRepr(next)} already exists`);
  }
  const newLabel = newChannelName(next);
  const oldCommands = new Map<string, string>();
  for (const cid of owned) oldCommands.set(cid, notifyChannelCommand(channelLabel(routes, cid)));
  const newChannelCommand = notifyChannelCommand(newLabel);
  const oldMentionCommand = notifyMentionCommand(old);
  const newMentionCommand = notifyMentionCommand(next);
  const finished: RenameStep[] = [];
  const oldNames = new Map<string, string>();
  // One link-ids lookup per command, the way threads.links() caches it per
  // process: the retitle and the wake below share this, and so does a
  // rollback, instead of each asking T3 for the link list again.
  const threadCache: RoutesCache = {};
  let step = "rename the channel";
  try {
    for (const cid of owned) {
      oldNames.set(cid, await backend.renameChannel(cid, newLabel));
      finished.push(["channel", cid]);
    }
    step = "rename the bot entry";
    for (const cid of [...owned, ...grouped]) {
      await backend.renameChannelBot(cid, old, next);
      finished.push(["entry", cid]);
    }
    step = "update the registry";
    for (const cid of owned) {
      await backend.unregisterChannel(cid);
      await backend.registerChannel(cid, newChannelCommand);
      finished.push(["registry-channel", cid]);
    }
    await backend.registerMention(next, newMentionCommand);
    finished.push(["mention"]);
    await backend.unregisterMention(old);
    step = "retitle the thread";
    await retitleBotThread(threadId, next, threadCache);
    finished.push(["thread"]);
  } catch (error) {
    await rollbackRename(finished, oldNames, oldCommands, oldMentionCommand, next, old, oldTitle, threadId, threadCache);
    return fail(
      `bots: cannot rename ${pyRepr(old)}: ${step}: ${oneLine(error instanceof Error ? error.message : String(error))}`.slice(0, 300),
    );
  }
  step = "save the routes";
  try {
    const renamed = cloneRoutes(routes);
    const moved = renamed.bots.get(old)!;
    renamed.bots.delete(old);
    moved.display_name = next;
    moved.title = next;
    renamed.bots.set(next, moved);
    for (const [cid, channel] of renamed.channels) {
      if (channel.bots.includes(old)) {
        channel.bots = channel.bots.map((member) => (member === old ? next : member));
      }
      if (owned.includes(cid)) channel.name = newLabel;
    }
    saveRoutes(renamed);
    step = "move the state file";
    moveBotFile(old, next);
    writeBotRecord(next, newLabel, threadId);
  } catch (error) {
    await rollbackRename(finished, oldNames, oldCommands, oldMentionCommand, next, old, oldTitle, threadId, threadCache);
    try {
      const movedPath = resolveBotStateFile(next, notesDir);
      const backTo = oldStatePath ?? defaultBotStateFile(old, notesDir);
      if (movedPath !== null && resolveBotStateFile(old, notesDir) === null && movedPath !== backTo) {
        fs.mkdirSync(path.dirname(backTo) || ".", { recursive: true, mode: 0o700 });
        fs.renameSync(movedPath, backTo);
      }
    } catch {
      // The state file stays where it is; the refusal says what failed.
    }
    try {
      saveRoutes(routes);
    } catch {
      // The routes file is rewritten with the pre-rename routes.
    }
    return fail(`bots: cannot rename ${pyRepr(old)}: ${step}: ${backendError(error)}`.slice(0, 300));
  }
  // The wake is last, after the commit, because the fresh session asks the
  // service which bot this thread is: committed first, whoami answers the new
  // name and the prompt section is the state file that now exists. With no
  // identity in the message, that session would inject the old file and the
  // move would take it away again. This explicit admin notice stays fresh
  // for that reason. It is not a schedule, thread completion, or Discord
  // wake. A wake that fails here keeps the rename, which is already the
  // user's answer, and says so in one line.
  try {
    await sendText(threadId, `Renamed from \`${old}\` to \`${next}\`.`, true, threadCache, "bot");
  } catch (error) {
    return fail(
      `bots: cannot rename ${pyRepr(old)}: wake the thread: ${oneLine(error instanceof Error ? error.message : String(error))}`.slice(0, 300),
    );
  }
  return ok([newLabel]);
}

async function commandRefresh(args: Args): Promise<Answer> {
  const name = (args.name || "").trim();
  if (!validName(name)) return fail("bots: bot needs a name");
  const reason = oneLine(args.message || MANUAL_REFRESH_MESSAGE).trim() || MANUAL_REFRESH_MESSAGE;
  const routes = loadRoutes();
  const config = routes.bots.get(name);
  if (config === undefined) return fail(`bots: unknown bot ${pyRepr(name)}`);
  const threadId = config.thread_id;
  if (threadId === undefined) return fail(`bots: cannot refresh ${pyRepr(name)}: missing thread`);
  // The role reconfigures the thread to the bot model's current peak
  // branch inside the same resolved send, so refresh is one configure
  // and one fresh send with a single link-list lookup.
  const threadCache: RoutesCache = {};
  try {
    await sendText(threadId, reason, true, threadCache, "bot");
  } catch (error) {
    return fail(
      `bots: cannot refresh ${pyRepr(name)}: ${oneLine(error instanceof Error ? error.message : String(error))}`.slice(0, 300),
    );
  }
  return ok([`bots: queued refresh for ${name}; it takes effect when the bot completes the current task.`]);
}

async function groupCreate(rawName: string): Promise<Answer> {
  const name = (rawName || "").trim();
  if (!validName(name)) return fail("bots: bot needs a name");
  if (!slugify(name)) return fail("bots: channel name is empty");
  let gid: string;
  try {
    gid = await backend.createGroup(name);
  } catch (error) {
    return fail(backendError(error));
  }
  if (!validChannel(gid)) return fail("bots: the backend answer was malformed");
  const channel = newChannelName(name);
  try {
    await backend.registerChannel(gid, notifyChannelCommand(channel));
  } catch (error) {
    try {
      await backend.deleteGroup(gid);
    } catch {
      // Nothing more to undo.
    }
    return fail(backendError(error));
  }
  const routes = loadRoutes();
  routes.channels.set(gid, { bots: [], kind: "group", name: channel });
  saveRoutes(routes);
  return ok([channel]);
}

async function groupRetire(rawTarget: string): Promise<Answer> {
  const target = (rawTarget || "").trim();
  const routes = loadRoutes();
  const found = channelEntry(routes.channels, target);
  if (found === null) return fail(`bots: unknown channel ${pyRepr(target)}`);
  const [cid] = found;
  const entry = routes.channels.get(cid)!;
  if (entry.kind !== "group") return fail(`bots: channel ${pyRepr(target)} is not a group channel`);
  try {
    await backend.unregisterChannel(cid);
  } catch (error) {
    return fail(backendError(error));
  }
  const members = channelBots(routes, cid);
  try {
    for (const member of members) await backend.groupRemoveBot(cid, member);
  } catch (error) {
    return fail(backendError(error));
  }
  try {
    await backend.deleteGroup(cid);
  } catch (error) {
    return fail(backendError(error));
  }
  routes.channels.delete(cid);
  saveRoutes(routes);
  for (const member of members) writeBotRecord(member, botChannelName(routes, member));
  return ok();
}

async function commandGroup(args: Args): Promise<Answer> {
  const target = (args.target || "").trim();
  const value = args.value ? args.value.trim() : "";
  if (target === "create" || target === "retire") {
    if (args.add !== undefined || args.remove !== undefined) {
      return fail("bots: group create and retire take no --add or --remove");
    }
    if (!value) return fail(`bots: group ${target} needs a value`);
    return target === "create" ? groupCreate(value) : groupRetire(value);
  }
  if (value) return fail("bots: group needs --add BOT or --remove BOT");
  if ((args.add === undefined) === (args.remove === undefined)) {
    return fail("bots: group needs --add BOT or --remove BOT");
  }
  const name = ((args.add !== undefined ? args.add : args.remove) || "").trim();
  if (!validName(name)) return fail("bots: bot needs a name");
  const routes = loadRoutes();
  if (!routes.bots.has(name)) return fail(`bots: unknown bot ${pyRepr(name)}`);
  const found = channelEntry(routes.channels, target);
  if (found === null) return fail(`bots: unknown channel ${pyRepr(target)}`);
  const [cid] = found;
  const entry = routes.channels.get(cid)!;
  if (entry.kind !== "group") return fail(`bots: channel ${pyRepr(target)} is not a group channel`);
  const members = [...entry.bots];
  if (args.add !== undefined) {
    // A member that is already here is re-ensured rather than refused: the
    // same call repairs a group entry made without the bot's avatar.
    const avatarB64 = await botAvatarB64(routes, name);
    try {
      await backend.groupAddBot(cid, name, avatarBytesFromB64(avatarB64));
    } catch (error) {
      return fail(backendError(error));
    }
    if (avatarB64) routes.bots.get(name)!.avatar_b64 = avatarB64;
    if (!members.includes(name)) {
      members.push(name);
      entry.bots = members;
    }
    saveRoutes(routes);
    writeBotRecord(name, botChannelName(routes, name));
    return ok();
  }
  if (members.includes(name)) {
    try {
      await backend.groupRemoveBot(cid, name);
    } catch (error) {
      return fail(backendError(error));
    }
    entry.bots = members.filter((member) => member !== name);
    saveRoutes(routes);
    writeBotRecord(name, botChannelName(routes, name));
  }
  return ok();
}

/** Send one line to a bot's thread. Automatic wakes keep the session,
 * unless the thread has been idle for over 30 minutes, so a thread
 * notification cannot clear a message that arrived just before it. Every
 * wake first reconfigures the thread to the bot role's current model, so
 * a peak switch takes effect on the next message. */
export async function sendToBotThread(name: string, line: string): Promise<unknown> {
  const routes = loadRoutes();
  const threadId = routes.bots.get(name)?.thread_id;
  if (!threadId) throw new Error(`bots: cannot send to ${pyRepr(name)}: missing thread`);
  return await sendText(threadId, line, false, {}, "bot");
}

/** Send one line to a session thread by its T3 thread id. The session
 * twin of sendToBotThread, which resolves a bot name to its main thread. */
export async function sendToBotSessionThread(t3ThreadId: string, line: string): Promise<unknown> {
  if (!t3ThreadId.trim()) throw new Error("bots: cannot send to a session thread: missing thread");
  return await sendText(t3ThreadId, line, false, {}, "bot");
}

/**
 * Open a session for one bot under its own channel: one Discord thread,
 * one T3 thread, one open record, one new line in the state file's
 * Sessions block, one wake line in the new thread, and one ack line in
 * the Discord thread. An open session with the same title key already
 * standing returns it with created false, and nothing else is made. A
 * failure after the Discord thread stands archives it again and saves no
 * open record.
 */
export async function createBotSession(
  bot: string,
  parentChannelId: string,
  title: string,
): Promise<{ record: BotSessionRecord; created: boolean }> {
  const wanted = cleanSessionTitle(title);
  if (!wanted) throw new Error("bots: a session needs a title");
  const existing = openSessionByBotTitle(bot, wanted);
  if (existing !== null) return { record: existing, created: false };
  const routes = loadRoutes();
  const config = routes.bots.get(bot);
  if (config === undefined) throw new Error(`bots: cannot open a session for ${pyRepr(bot)}: unknown bot`);
  const discordThreadId = await backend.createThread(parentChannelId, wanted);
  let record: BotSessionRecord;
  try {
    const t3ThreadId = await startThread(config.project, `${bot}: ${wanted}`, null, "bot");
    record = {
      bot,
      title: wanted,
      title_key: sessionTitleKey(wanted),
      parent_channel_id: String(parentChannelId).trim(),
      discord_thread_id: discordThreadId,
      t3_thread_id: t3ThreadId,
      state: "open",
      created_at: new Date().toISOString(),
      ended_at: null,
    };
    putBotSession(record);
  } catch (error) {
    try {
      await backend.archiveThread(discordThreadId);
    } catch {
      // Nothing more to undo. The refusal is the story.
    }
    throw error;
  }
  try {
    writeSessionsBlock(bot);
  } catch {
    // The block is a mirror of the record file. The next create or end
    // rewrites it from the records, so a failed rewrite loses no routing.
  }
  try {
    await sendText(record.t3_thread_id, buildSessionWakeLine(record, openSessionsForBot(bot)), false, {}, "bot");
  } catch (error) {
    // A session that never woke does not stand open. Ending it archives
    // the Discord thread and settles the T3 thread, best effort, and the
    // wake refusal is the story the caller logs.
    try {
      await endBotSession(record.discord_thread_id);
    } catch {
      // The record ends first inside endBotSession either way.
    }
    throw error;
  }
  try {
    await provision({
      op: "send",
      text: `Session ${wanted} open.`,
      files: [],
      channel: record.discord_thread_id,
      bot,
    });
  } catch {
    // The session stands open without its ack line.
  }
  return { record, created: true };
}

/**
 * End the open session on one Discord thread. The record ends first, so
 * later messages there wake nobody. Then the Discord thread archives,
 * the T3 thread interrupts and settles, and the Sessions block loses its
 * line. Nothing posts after the archive. An unknown or already ended
 * thread ends nothing and answers false. When a step refuses, the later
 * steps still run and the first refusal rides back to the caller.
 */
export async function endBotSession(discordThreadId: string): Promise<boolean> {
  const sessions = loadBotSessions();
  const record = sessions.get(String(discordThreadId || "").trim());
  if (record === undefined || record.state !== "open") return false;
  record.state = "ended";
  record.ended_at = new Date().toISOString();
  sessions.set(record.discord_thread_id, record);
  saveBotSessions(sessions);
  // Every step runs even when an earlier one refuses, so a failed archive
  // does not leave the T3 thread live. The first refusal rides back to
  // the caller, who logs it, after the block rewrite.
  let failure: unknown = null;
  const step = async (work: () => Promise<unknown>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      if (failure === null) failure = error;
    }
  };
  await step(() => backend.archiveThread(record.discord_thread_id));
  await step(() => interruptThread(record.t3_thread_id));
  await step(() => settleThread(record.t3_thread_id));
  try {
    writeSessionsBlock(record.bot);
  } catch (error) {
    if (failure === null) failure = error;
  }
  if (failure !== null) throw failure;
  return true;
}

/* The bound origin thread a --notify-bot completion post names, or
 * null. Only one token slot counts: the third word, right after the
 * mention and the thread ref, where botNotifyCommand puts it. A post
 * in an older shape, or a snippet that contains the same words, names
 * no origin here. */
function notifyThreadToken(text: string): string | null {
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length < 3) return null;
  if (!/^[A-Za-z][A-Za-z0-9-]*\/[A-Za-z0-9:_-]+$/.test(tokens[1]!)) return null;
  const token = tokens[2]!;
  if (!token.startsWith(NOTIFY_THREAD_PREFIX)) return null;
  const id = token.slice(NOTIFY_THREAD_PREFIX.length).trim();
  return id || null;
}

async function commandNotify(args: Args, stdin: string | undefined): Promise<Answer> {
  const cid = typeof args.channel === "string" ? args.channel.trim() : "";
  const mention = typeof args.mention === "string" ? args.mention.trim() : "";
  const picked = [cid, mention].filter((value) => value.length > 0);
  if (picked.length !== 1) return fail("bots: notify needs --channel CHANNEL or --mention NAME");
  const text = (stdin ?? "").trim();
  if (!text) return ok();
  const author = (envValue("DISCORD_AUTHOR") || "").trim() || "unknown";
  const replyText = replyExcerptEnv();
  const routes = loadRoutes();
  let label: string;
  let members: string[];
  let mentionThreadId: string | null = null;
  if (cid) {
    const found = channelEntry(routes.channels, cid);
    if (found === null) return fail(`bots: unknown channel ${pyRepr(cid)}`);
    const [channel, entry] = found;
    members = channelBots(routes, channel);
    label = channelName(channel, entry);
  } else {
    if (!validName(mention)) return fail("bots: bot needs a name");
    if (!routes.bots.has(mention)) return fail(`bots: unknown bot ${pyRepr(mention)}`);
    // A mention can come from any channel, so label that one when routes
    // knows it and fall back to the bot name otherwise.
    const origin = (envValue("DISCORD_CHANNEL") || "").trim();
    members = [mention];
    const found = channelEntry(routes.channels, origin);
    label = found === null ? mention : channelName(found[0], found[1]);
    // A completion post that names its bound origin wakes that exact
    // thread, main or open session of any bot, instead of the
    // mentioned bot's main thread. The id counts only when it still
    // belongs to a bot's main or open session thread, so a stale,
    // ended or foreign token falls back to the main thread below. The
    // fan-out sends once to the chosen thread, so the post wakes one
    // thread and never two.
    const originThread = notifyThreadToken(text);
    if (originThread !== null && botForThreadId(originThread) !== null) {
      mentionThreadId = originThread;
    }
  }
  const line = forwardLine(label, text, author, replyText);
  const err: string[] = [];
  // One lookup for the whole fan-out, not one per member: the first send
  // resolves the link list and the rest reuse it. Discord wakes go fresh
  // only when the bot thread has been idle for over 30 minutes. Every
  // member send first reconfigures to the bot role's current model.
  const threadCache: RoutesCache = {};
  for (const member of members) {
    const config = routes.bots.get(member);
    const threadId = mentionThreadId ?? config?.thread_id;
    if (threadId === undefined) {
      err.push(`bots: cannot notify ${pyRepr(member)}: missing thread`);
      continue;
    }
    try {
      await sendText(threadId, line, false, threadCache, "bot");
    } catch (error) {
      err.push(
        `bots: cannot notify ${pyRepr(member)}: ${oneLine(error instanceof Error ? error.message : String(error))}`.slice(0, 300),
      );
    }
  }
  if (err.length > 0) return { code: 1, out: [], err };
  return ok();
}

/* The argv, in argparse's shape: one choice then that choice's flags. */

const VERBS = ["list", "create", "rename", "retire", "refresh", "group", "notify"] as const;

const VERB_HELP: Array<[string, string]> = [
  ["list", "print bots plus group channels from routes.json"],
  ["create", "provision a bot channel plus backend entry"],
  ["rename", "move a bot to a new name"],
  ["retire", "delete the bot channel, keep its file"],
  ["refresh", "reload the model, then queue a fresh-context refresh with the bot task"],
  ["group", "group create NAME, group retire CHANNEL, group CHANNEL --add BOT, group CHANNEL --remove BOT"],
  ["notify", "service-run: fan out one channel message to member threads"],
];

const CHOICES = `{${VERBS.join(",")}}`;

function topUsage(wide: number): string {
  return formatUsage("bots", ["[-h]"], [`${CHOICES} ...`], wide);
}

function topHelp(wide: number): string {
  const rows: HelpRow[] = [{ invocation: CHOICES, help: "", positional: true }];
  for (const [name, text] of VERB_HELP) rows.push({ invocation: `  ${name}`, help: text, positional: true });
  rows.push({ invocation: "-h, --help", help: "show this help message and exit" });
  return buildHelp(topUsage(wide), "Provision bots and group channels.", rows, wide);
}

interface VerbSpec {
  options: string[];
  positionals: Array<{ metavar: string; help: string }>;
  usage: (wide: number) => string;
  help: (wide: number) => string;
}

const VERB_SPECS: Record<string, VerbSpec> = {
  list: {
    options: [],
    positionals: [],
    usage: (wide) => formatUsage("bots list", ["[-h]"], [], wide),
    help: (wide) =>
      buildHelp(VERB_SPECS.list!.usage(wide), null, [
        { invocation: "-h, --help", help: "show this help message and exit" },
      ], wide),
  },
  create: {
    options: ["avatar", "project", "title", "idle"],
    positionals: [{ metavar: "name", help: "the bot name" }],
    usage: (wide) =>
      formatUsage(
        "bots create",
        ["[-h]", "[--avatar AVATAR]", "[--project PROJECT]", "[--title TITLE]", "[--idle IDLE]"],
        ["name"],
        wide,
      ),
    help: (wide) =>
      buildHelp(VERB_SPECS.create!.usage(wide), null, [
        { invocation: "name", help: "the bot name", positional: true },
        { invocation: "-h, --help", help: "show this help message and exit" },
        {
          invocation: "--avatar AVATAR",
          help: "a file handed to the backend as the avatar bytes (default: drawn by the avatar tool)",
        },
        { invocation: "--project PROJECT", help: "the agent project (default homelab agent)" },
        { invocation: "--title TITLE", help: "the agent thread title (default NAME)" },
        { invocation: "--idle IDLE", help: "idle seconds before a nudge (default 600)" },
      ], wide),
  },
  rename: {
    options: [],
    positionals: [
      { metavar: "old", help: "the bot name now" },
      { metavar: "new", help: "the bot name wanted" },
    ],
    usage: (wide) => formatUsage("bots rename", ["[-h]"], ["old", "new"], wide),
    help: (wide) =>
      buildHelp(VERB_SPECS.rename!.usage(wide), null, [
        { invocation: "old", help: "the bot name now", positional: true },
        { invocation: "new", help: "the bot name wanted", positional: true },
        { invocation: "-h, --help", help: "show this help message and exit" },
      ], wide),
  },
  retire: {
    options: [],
    positionals: [{ metavar: "name", help: "the bot name" }],
    usage: (wide) => formatUsage("bots retire", ["[-h]"], ["name"], wide),
    help: (wide) =>
      buildHelp(VERB_SPECS.retire!.usage(wide), null, [
        { invocation: "name", help: "the bot name", positional: true },
        { invocation: "-h, --help", help: "show this help message and exit" },
      ], wide),
  },
  refresh: {
    options: ["message"],
    positionals: [{ metavar: "name", help: "the bot name" }],
    usage: (wide) => formatUsage("bots refresh", ["[-h]", "[--message MESSAGE]"], ["name"], wide),
    help: (wide) =>
      buildHelp(VERB_SPECS.refresh!.usage(wide), null, [
        { invocation: "name", help: "the bot name", positional: true },
        { invocation: "-h, --help", help: "show this help message and exit" },
        {
          invocation: "--message MESSAGE",
          help: `why the manual refresh happened (default ${MANUAL_REFRESH_MESSAGE})`,
        },
      ], wide),
  },
  group: {
    options: ["add", "remove"],
    positionals: [
      { metavar: "CHANNEL|create|retire", help: "create, retire, or a channel name" },
      { metavar: "NAME|CHANNEL", help: "NAME for create, channel for retire" },
    ],
    usage: (wide) =>
      formatUsage(
        "bots group",
        ["[-h]", "[--add ADD]", "[--remove REMOVE]"],
        ["CHANNEL|create|retire", "[NAME|CHANNEL]"],
        wide,
      ),
    help: (wide) =>
      buildHelp(VERB_SPECS.group!.usage(wide), null, [
        { invocation: "CHANNEL|create|retire", help: "create, retire, or a channel name", positional: true },
        { invocation: "NAME|CHANNEL", help: "NAME for create, channel for retire", positional: true },
        { invocation: "-h, --help", help: "show this help message and exit" },
        { invocation: "--add ADD", help: "a bot name to add" },
        { invocation: "--remove REMOVE", help: "a bot name to remove" },
      ], wide),
  },
  notify: {
    options: ["channel", "mention"],
    positionals: [],
    usage: (wide) =>
      formatUsage("bots notify", ["[-h]", "[--channel CHANNEL]", "[--mention MENTION]"], [], wide),
    help: (wide) =>
      buildHelp(VERB_SPECS.notify!.usage(wide), null, [
        { invocation: "-h, --help", help: "show this help message and exit" },
        { invocation: "--channel CHANNEL", help: "a channel name to fan out" },
        { invocation: "--mention MENTION", help: "a bot name to send to" },
      ], wide),
  },
};

/** The count of positionals each verb takes, required then optional. */
const POSITIONALS: Record<string, { required: number; total: number }> = {
  list: { required: 0, total: 0 },
  create: { required: 1, total: 1 },
  rename: { required: 2, total: 2 },
  retire: { required: 1, total: 1 },
  refresh: { required: 1, total: 1 },
  group: { required: 1, total: 2 },
  notify: { required: 0, total: 0 },
};

interface ParseError {
  message: string;
}

type Parsed = { help: true; verb: string } | { help: false; args: Args };

function isHelpToken(token: string): boolean {
  if (token === "-h" || token === "--help") return true;
  if (token.length > 2 && token.startsWith("--") && "--help".startsWith(token)) return true;
  return token.length > 1 && token.startsWith("-") && !token.startsWith("--") && token.includes("h");
}

function looksLikeOption(token: string): boolean {
  if (token === "--") return true;
  if (token.length < 2 || !token.startsWith("-") || token === "-") return false;
  return !/^-\d/.test(token);
}

function matchLong(token: string, options: string[]): string | null {
  const body = token.slice(2);
  const all = [...options, "help"];
  const exact = all.find((name) => name === body);
  if (exact) return exact;
  const prefixed = all.filter((name) => name.startsWith(body));
  if (prefixed.length === 1) return prefixed[0]!;
  return null;
}

function parseBots(argv: string[], wide: number): Parsed {
  const topFail = (message: string): never => {
    throw { message: `${topUsage(wide)}\nbots: error: ${message}` } satisfies ParseError;
  };
  const extras: string[] = [];
  let choice: string | null = null;
  let at = 0;
  while (at < argv.length) {
    const token = argv[at]!;
    if (token === "--") {
      at++;
      if (at < argv.length) {
        choice = argv[at]!;
        at++;
      }
      break;
    }
    if (isHelpToken(token)) return { help: true, verb: "top" };
    if (looksLikeOption(token)) {
      extras.push(token);
      at++;
      continue;
    }
    choice = token;
    at++;
    break;
  }
  if (choice === null) topFail("the following arguments are required: command");
  const verb = choice!;
  if (!(VERBS as readonly string[]).includes(verb)) {
    topFail(
      `argument command: invalid choice: ${pyRepr(verb)} (choose from ${VERBS.map((name) => `'${name}'`).join(", ")})`,
    );
  }
  const spec = VERB_SPECS[verb]!;
  const positions = POSITIONALS[verb]!;
  const subFail = (message: string): never => {
    throw { message: `${spec.usage(wide)}\nbots ${verb}: error: ${message}` } satisfies ParseError;
  };
  const args: Args = { command: verb };
  const values = new Map<string, string>();
  const positional: string[] = [];
  const tail = argv.slice(at);
  let index = 0;
  while (index < tail.length) {
    const token = tail[index]!;
    if (token === "--") {
      // argparse's `--` bookkeeping, fitted to what it reports: the separator
      // lands in the leftovers when the words after it filled no positional
      // and nothing was filled before it, or when leftovers already existed
      // and nothing follows. Twelve argv shapes pin this in test/bots.sh.
      const filledBefore = positional.length;
      const extrasBefore = extras.length;
      const rest = tail.slice(index + 1);
      for (const item of rest) {
        if (positional.length < positions.total) positional.push(item);
        else extras.push(item);
      }
      const filledAfter = positional.length > filledBefore;
      const keep =
        rest.length === 0
          ? filledBefore === 0 || extrasBefore > 0
          : filledBefore === 0 && !filledAfter;
      if (keep) extras.splice(extrasBefore, 0, "--");
      break;
    }
    if (isHelpToken(token)) return { help: true, verb };
    if (token.startsWith("--") && token.length > 2) {
      const eq = token.indexOf("=");
      const matched = matchLong(eq < 0 ? token : token.slice(0, eq), spec.options);
      if (matched === null) {
        extras.push(token);
        index++;
        continue;
      }
      const inline = eq < 0 ? null : token.slice(eq + 1);
      if (matched === "help") {
        if (inline !== null) subFail(`argument -h/--help: ignored explicit argument ${pyRepr(inline)}`);
        return { help: true, verb };
      }
      let taken = inline;
      if (taken === null) {
        const next = tail[index + 1];
        if (next === undefined || looksLikeOption(next)) {
          subFail(`argument --${matched}: expected one argument`);
        }
        taken = next!;
        index++;
      }
      values.set(matched, taken);
      index++;
      continue;
    }
    if (looksLikeOption(token)) {
      extras.push(token);
      index++;
      continue;
    }
    if (positional.length < positions.total) positional.push(token);
    else extras.push(token);
    index++;
  }
  if (positional.length < positions.required) {
    const missing = spec.positionals.slice(positional.length, positions.required).map((item) => item.metavar);
    subFail(`the following arguments are required: ${missing.join(", ")}`);
  }
  if (extras.length > 0) topFail(`unrecognized arguments: ${extras.join(" ")}`);
  const at0 = positional[0];
  if (verb === "rename") {
    args.old = at0;
    args.new = positional[1];
  } else if (verb === "group") {
    args.target = at0;
    args.value = positional[1];
  } else if (positions.required > 0) {
    args.name = at0;
  }
  for (const [key, value] of values) {
    if (key === "avatar") args.avatar = value;
    else if (key === "project") args.project = value;
    else if (key === "title") args.title = value;
    else if (key === "idle") args.idle = value;
    else if (key === "message") args.message = value;
    else if (key === "add") args.add = value;
    else if (key === "remove") args.remove = value;
    else if (key === "channel") args.channel = value;
    else if (key === "mention") args.mention = value;
  }
  return { help: false, args };
}

function helpFor(verb: string, wide: number): string {
  if (verb === "top") return topHelp(wide);
  return VERB_SPECS[verb]!.help(wide);
}

export const botsTool: ToolDef = {
  name: "bots",
  description: "Provision bot and group channels, and wake bot threads.",
  usage:
    "bots list | create NAME [--avatar FILE] [--project P] [--title T] [--idle S] | rename OLD NEW | retire NAME | refresh NAME [--message MSG] | group create NAME | group retire CHANNEL | group CHANNEL --add BOT | group CHANNEL --remove BOT | notify --channel CHANNEL | notify --mention NAME",
  helpThroughRun: true,
  help: async () => topHelp(80 - 2),
  run: async (args: string[], ctx?: { stdin?: string; width?: number }) => {
    const wide = formatWidth(ctx?.width);
    let parsed: Parsed;
    try {
      parsed = parseBots(args, wide);
    } catch (error) {
      if (error !== null && typeof error === "object" && "message" in (error as Record<string, unknown>)) {
        return { ok: false, error: (error as { message: string }).message, exitCode: 2 };
      }
      return { ok: false, error: error instanceof Error ? error.message : String(error), exitCode: 2 };
    }
    if (parsed.help) return { ok: true, text: helpFor(parsed.verb, wide), exitCode: 0 };
    const commands: Args = parsed.args;
    let answer: Answer;
    try {
      if (commands.command === "list") answer = commandList();
      else if (commands.command === "create") answer = await commandCreate(commands);
      else if (commands.command === "rename") answer = await commandRename(commands);
      else if (commands.command === "retire") answer = await commandRetire(commands);
      else if (commands.command === "refresh") answer = await commandRefresh(commands);
      else if (commands.command === "notify") answer = await commandNotify(commands, ctx?.stdin);
      else answer = await commandGroup(commands);
    } catch (error) {
      if (error instanceof ServiceDown) answer = fail(error.message);
      else answer = fail(backendError(error));
    }
    const reply: { ok: boolean; text?: string; error?: string; exitCode: number } = {
      ok: answer.code === 0,
      exitCode: answer.code,
    };
    if (answer.out.length > 0) reply.text = answer.out.join("\n");
    if (answer.err.length > 0) reply.error = answer.err.join("\n");
    return reply;
  },
};
