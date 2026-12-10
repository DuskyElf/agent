import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolDef } from "./service.ts";

/**
 * atproto - index DuskyElf's Bluesky world from the public API, no login.
 *
 * Reached as `custom-tooling atproto refresh`.
 * Byte-for-byte parity with `python3 tooling/atproto.py`: same argv, same
 * stdout summary line, same single `atproto: ...` stderr line and exit 1 on
 * any failure, same rewrite of notes/state/atproto-index.md including its
 * stamp line. Credentials come from ~/.pi/user/atproto.env or $ATPROTO_KEYS,
 * read per run, never printed. Tests point the public appview and the index
 * at a stub through CUSTOM_TOOLING_ATPROTO_URL / CUSTOM_TOOLING_ATPROTO_INDEX.
 */

const FOLLOW_PAGE = 100;
const FEED_LIMIT = 5;
const OWN_LIMIT = 50;
const WORKERS = 4;
const TIMEOUT_MS = 20000;
const MOVING_DAYS = 14;
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const BIO_CHARS = 120;
const EXCERPT_CHARS = 140;
const ERROR_CHARS = 80;
const DEFAULT_HANDLE = "duskyelf.com";
const USER_AGENT = "atproto-index/1 (+https://duskyelf.com)";
const DEFAULT_BASE_URL = "https://public.api.bsky.app/xrpc";

const TOP_HELP = [
  "usage: atproto [-h] {refresh} ...",
  "",
  "Index DuskyElf's Bluesky world from the public API, no login.",
  "",
  "positional arguments:",
  "  {refresh}",
  "    refresh   rewrite notes/state/atproto-index.md",
  "",
  "options:",
  "  -h, --help  show this help message and exit",
].join("\n");

const REFRESH_HELP = [
  "usage: atproto refresh [-h]",
  "",
  "Rewrite notes/state/atproto-index.md from public reads and print one line.",
  "",
  "options:",
  "  -h, --help  show this help message and exit",
].join("\n");

const TOP_USAGE = "usage: atproto [-h] {refresh} ...";

class XrpcError extends Error {}
class SettingsError extends Error {}

function repoRoot(): string {
  // The notes tree is the installed one, never the module's: the service runs
  // from a store copy of custom-tooling/, so a path built from import.meta
  // lands under /nix/store, where there are no notes to write.
  const fromEnv = (process.env.CUSTOM_TOOLING_REPO || "").trim();
  return fromEnv.length > 0 ? fromEnv : path.join(os.homedir(), ".pi", "agent");
}

function baseUrl(): string {
  return (
    process.env.CUSTOM_TOOLING_ATPROTO_URL ||
    process.env.ATPROTO_BASE_URL ||
    DEFAULT_BASE_URL
  );
}

function indexPath(): string {
  return (
    process.env.CUSTOM_TOOLING_ATPROTO_INDEX ||
    process.env.ATPROTO_INDEX_PATH ||
    path.join(repoRoot(), "notes", "state", "atproto-index.md")
  );
}

function keysPath(): string {
  return process.env.ATPROTO_KEYS || path.join(os.homedir(), ".pi", "user", "atproto.env");
}

function flatten(text: unknown): string {
  return String(text ?? "")
    .split(/\s+/)
    .filter((part) => part.length > 0)
    .join(" ");
}

function tableText(text: unknown): string {
  return flatten(text).replace(/\|/g, "/");
}

function cut(text: unknown, limit: number): string {
  const flat = flatten(text);
  const chars = [...flat];
  if (chars.length <= limit) return flat;
  return chars.slice(0, limit).join("").trimEnd() + "…";
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatStamp(millis: number): string {
  const ist = new Date(millis + IST_OFFSET_MS);
  return (
    `${ist.getUTCFullYear()}-${pad2(ist.getUTCMonth() + 1)}-${pad2(ist.getUTCDate())}` +
    `T${pad2(ist.getUTCHours())}:${pad2(ist.getUTCMinutes())}:${pad2(ist.getUTCSeconds())}+05:30`
  );
}

function formatDay(millis: number): string {
  const ist = new Date(millis + IST_OFFSET_MS);
  return `${ist.getUTCFullYear()}-${pad2(ist.getUTCMonth() + 1)}-${pad2(ist.getUTCDate())}`;
}

function momentOf(stamp: unknown): number | null {
  if (typeof stamp !== "string" || !stamp) return null;
  let text = stamp.replace(/Z/g, "+00:00");
  if (!/[+-]\d{2}:?\d{2}$/.test(text) && !/[+-]\d{4}$/.test(text) && !/[+-]\d{2}$/.test(text)) {
    text += "+00:00";
  }
  const millis = Date.parse(text);
  return Number.isNaN(millis) ? null : millis;
}

function dayOf(stamp: unknown): string {
  const moment = momentOf(stamp);
  return moment === null ? "-" : formatDay(moment);
}

function errorNote(body: string): string {
  const slice = body.slice(0, 400);
  let text = "";
  try {
    const payload = JSON.parse(slice) as Record<string, unknown>;
    const message = payload.message ?? payload.error ?? "";
    text = typeof message === "string" ? message : String(message ?? "");
  } catch {
    text = slice;
  }
  return flatten(text).slice(0, ERROR_CHARS) || "-";
}

async function xrpc(method: string, params?: Record<string, string | number>): Promise<unknown> {
  const query = new URLSearchParams();
  if (params) {
    for (const [key, value] of Object.entries(params)) query.append(key, String(value));
  }
  const url = query.size > 0 ? `${baseUrl()}/${method}?${query.toString()}` : `${baseUrl()}/${method}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new XrpcError(`timed out ${method}`);
    }
    const detail = error instanceof Error ? error.message || error.name : String(error ?? "");
    throw new XrpcError(`${detail} ${method}`);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    let body = "";
    try {
      body = await response.text();
    } catch {
      body = "";
    }
    throw new XrpcError(`HTTP ${response.status} ${method}: ${errorNote(body)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(await response.text());
  } catch {
    throw new XrpcError(`not json ${method}`);
  }
  return data;
}

function readEnv(file: string): Record<string, string> {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return {};
    const detail = error instanceof Error ? error.message : String(error ?? "");
    throw new SettingsError(`cannot read ${file}: ${detail}`);
  }
  const values: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const at = trimmed.indexOf("=");
    let key = trimmed.slice(0, at).trim();
    if (key.startsWith("export ")) key = key.slice("export ".length).trim();
    const value = trimmed
      .slice(at + 1)
      .trim()
      .replace(/^['"]+|['"]+$/g, "");
    values[key] = value;
  }
  return values;
}

type Fetch = (method: string, params?: Record<string, string | number>) => Promise<unknown>;

interface Follow {
  handle?: string;
  did?: string;
  displayName?: string;
  description?: string;
}

function followActor(follow: Follow): string {
  return follow.handle || follow.did || "";
}

async function listFollows(actor: string, fetch: Fetch = xrpc): Promise<Follow[]> {
  const follows: Follow[] = [];
  let cursor = "";
  for (;;) {
    const params: Record<string, string | number> = { actor, limit: FOLLOW_PAGE };
    if (cursor) params.cursor = cursor;
    const payload = (await fetch("app.bsky.graph.getFollows", params)) as {
      follows?: Follow[];
      cursor?: string;
    };
    follows.push(...(payload.follows ?? []));
    cursor = payload.cursor || "";
    if (!cursor) return follows;
  }
}

interface PostRow {
  handle: string;
  name: string;
  bio: string;
  uri: string;
  url: string;
  text: string;
  created: string;
  moment: number | null;
}

function postRow(item: Record<string, unknown>): PostRow {
  const post = (item.post ?? {}) as Record<string, unknown>;
  const author = (post.author ?? {}) as Record<string, unknown>;
  const record = (post.record ?? {}) as Record<string, unknown>;
  const handle = typeof author.handle === "string" ? author.handle : "";
  const uri = typeof post.uri === "string" ? post.uri : "";
  const rkey = uri ? uri.split("/").pop() || "" : "";
  const url = handle && rkey ? `https://bsky.app/profile/${handle}/post/${rkey}` : uri;
  const created =
    typeof record.createdAt === "string"
      ? record.createdAt
      : typeof post.indexedAt === "string"
        ? post.indexedAt
        : "";
  return {
    handle,
    name: flatten(author.displayName) || handle,
    bio: flatten(author.description),
    uri,
    url,
    text: flatten(record.text),
    created,
    moment: momentOf(created),
  };
}

async function listFeed(actor: string, limit: number, fetch: Fetch = xrpc): Promise<PostRow[]> {
  const payload = (await fetch("app.bsky.feed.getAuthorFeed", { actor, limit })) as {
    feed?: Array<Record<string, unknown>>;
  };
  const rows = (payload.feed ?? [])
    .filter((item) => !(item.reason as unknown))
    .map(postRow);
  rows.sort((a, b) => {
    const at = a.moment ?? Number.NEGATIVE_INFINITY;
    const bt = b.moment ?? Number.NEGATIVE_INFINITY;
    if (at !== bt) return bt - at;
    if (a.uri < b.uri) return 1;
    if (a.uri > b.uri) return -1;
    return 0;
  });
  return rows;
}

async function getProfile(actor: string, fetch: Fetch = xrpc): Promise<Record<string, unknown>> {
  return (await fetch("app.bsky.actor.getProfile", { actor })) as Record<string, unknown>;
}

function profileCounts(profile: unknown): string {
  if (typeof profile !== "object" || profile === null) return "";
  const parts: string[] = [];
  const entries: Array<[string, string]> = [
    ["followersCount", "followers"],
    ["followsCount", "follows"],
    ["postsCount", "posts"],
  ];
  for (const [key, word] of entries) {
    const value = (profile as Record<string, unknown>)[key];
    if (typeof value === "number" && Number.isInteger(value)) parts.push(`${value} ${word}`);
  }
  return parts.join(", ");
}

function followRow(follow: Follow, posts: PostRow[], failure: string | null): string {
  const handle = follow.handle || follow.did || "-";
  const name = tableText(follow.displayName) || handle;
  const bio = cut(tableText(follow.description) || "-", BIO_CHARS) || "-";
  if (failure !== null) {
    const note = cut(tableText(failure), ERROR_CHARS) || "-";
    return `${handle} | ${name} | ${bio} | error: ${note} | -`;
  }
  const newest = posts.length > 0 ? dayOf(posts[0]!.created) : "-";
  return `${handle} | ${name} | ${bio} | ${posts.length} | ${newest}`;
}

async function runPool(tasks: Array<() => Promise<void>>, limit: number): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    for (;;) {
      const at = next++;
      if (at >= tasks.length) return;
      await tasks[at]!();
    }
  });
  await Promise.all(workers);
}

async function buildIndex(
  handle: string,
  fetch: Fetch = xrpc,
  nowMillis: number = Date.now(),
): Promise<{ text: string; follows: number; errors: number }> {
  let profile: Record<string, unknown> | null = null;
  try {
    profile = await getProfile(handle, fetch);
  } catch {
    profile = null;
  }
  const follows = await listFollows(handle, fetch);
  follows.sort((a, b) => {
    const x = followActor(a);
    const y = followActor(b);
    if (x < y) return -1;
    if (x > y) return 1;
    return 0;
  });

  let errors = 0;
  let ownPosts: PostRow[] = [];
  let ownError = "";
  try {
    ownPosts = await listFeed(handle, OWN_LIMIT, fetch);
  } catch (error) {
    ownPosts = [];
    ownError = error instanceof Error ? error.message : String(error ?? "");
    errors += 1;
  }

  const results = new Map<string, PostRow[]>();
  const failures = new Map<string, string>();
  await runPool(
    follows.map((follow) => async () => {
      const key = followActor(follow);
      try {
        results.set(key, await listFeed(key, FEED_LIMIT, fetch));
      } catch (error) {
        failures.set(key, error instanceof Error ? error.message : String(error ?? ""));
      }
    }),
    WORKERS,
  );
  errors += failures.size;

  const counts = profileCounts(profile);
  const reads = [`${follows.length} follows x ${FEED_LIMIT} posts`];
  if (counts) reads.unshift("profile");
  const unread: string[] = counts ? [] : ["profile"];
  if (ownError) unread.push("my own posts");
  else reads.push("my own posts");
  const stamp =
    `${formatStamp(nowMillis)} | public reads: ${reads.join(", ")} | ` +
    `not read: ${[...unread, "likes", "colibri"].join(", ")}`;

  const lines = [
    stamp,
    "",
    `generated: ${formatStamp(nowMillis)}`,
    "",
    "## scope",
    "",
    "Public reads only, no auth: " +
      (counts ? `his profile (${counts}), ` : "his profile was not read this pass, ") +
      `his last ${OWN_LIMIT} posts, his ${follows.length} follows with their last ` +
      `${FEED_LIMIT} posts each, and everything they posted in the last ${MOVING_DAYS} ` +
      "days; `posts` in the follows table counts the fetched window, not a total. " +
      "Likes and colibri are not read, both need a session.",
    "",
    "## my recent posts",
    "",
  ];
  if (ownError) lines.push(`error: ${cut(tableText(ownError), ERROR_CHARS)}`);
  else if (ownPosts.length === 0) lines.push("(nothing)");
  for (const post of ownPosts) {
    lines.push(`${dayOf(post.created)} ${post.text || "(no text)"} (${post.url})`);
  }

  lines.push("", "## follows", "");
  if (follows.length === 0) lines.push("(nobody)");
  for (const follow of follows) {
    const key = followActor(follow);
    const failure = failures.has(key) ? failures.get(key)! : null;
    lines.push(followRow(follow, results.get(key) ?? [], failure));
  }

  const since = nowMillis - MOVING_DAYS * 24 * 60 * 60 * 1000;
  const moving = [...results.values()]
    .flat()
    .filter((post) => post.moment !== null && (post.moment as number) >= since)
    .sort((a, b) => {
      const diff = (b.moment as number) - (a.moment as number);
      if (diff !== 0) return diff;
      if (a.handle !== b.handle) return a.handle < b.handle ? 1 : -1;
      if (a.uri < b.uri) return 1;
      if (a.uri > b.uri) return -1;
      return 0;
    });

  lines.push("", "## moving", "");
  if (moving.length === 0) lines.push(`(nothing in the last ${MOVING_DAYS} days)`);
  for (const post of moving) {
    const excerpt = cut(post.text, EXCERPT_CHARS) || "(no text)";
    lines.push(`${dayOf(post.created)} ${post.handle}: ${excerpt} (${post.url})`);
  }

  return { text: lines.join("\n") + "\n", follows: follows.length, errors };
}

function writeIndex(text: string, file?: string): void {
  const target = file ?? indexPath();
  const directory = path.dirname(path.resolve(target));
  fs.mkdirSync(directory, { recursive: true });
  const stamp = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  const temp = path.join(directory, `.atproto-index-${stamp}`);
  try {
    fs.writeFileSync(temp, text, "utf-8");
    fs.chmodSync(temp, 0o644);
    fs.renameSync(temp, target);
  } catch (error) {
    try {
      fs.unlinkSync(temp);
    } catch {
      // No temp left behind to clean up.
    }
    throw error;
  }
}

function label(file: string): string {
  const absolute = path.resolve(file);
  const root = repoRoot();
  if (absolute.startsWith(root + path.sep)) return path.relative(root, absolute);
  return absolute;
}

export const atprotoTool: ToolDef = {
  name: "atproto",
  description: "Index DuskyElf's Bluesky world from the public API, no login.",
  usage: "atproto refresh",
  help: () => TOP_HELP,
  run: async (args: string[]) => {
    if (args.includes("-h") || args.includes("--help")) {
      return { ok: true, text: args[0] === "refresh" ? REFRESH_HELP : TOP_HELP };
    }
    if (args.length === 0) {
      return {
        ok: false,
        error: `${TOP_USAGE}\natproto: error: the following arguments are required: command`,
        exitCode: 2,
      };
    }
    if (args[0] !== "refresh") {
      return {
        ok: false,
        error:
          `${TOP_USAGE}\natproto: error: argument command: invalid choice: ` +
          `'${args[0]}' (choose from 'refresh')`,
        exitCode: 2,
      };
    }
    if (args.length > 1) {
      return {
        ok: false,
        error: `${TOP_USAGE}\natproto: error: unrecognized arguments: ${args.slice(1).join(" ")}`,
        exitCode: 2,
      };
    }
    let warning: string | undefined;
    let settings: Record<string, string> = {};
    try {
      settings = readEnv(keysPath());
    } catch (error) {
      warning = `atproto: ${error instanceof Error ? error.message : String(error ?? "")}`;
      settings = {};
    }
    const handle = settings.BSKY_HANDLE || DEFAULT_HANDLE;
    const target = indexPath();
    try {
      const { text, follows, errors } = await buildIndex(handle);
      writeIndex(text, target);
      const summary = `${follows} follows, ${errors} feed errors, wrote ${label(target)}`;
      return warning === undefined
        ? { ok: true, text: summary }
        : { ok: true, text: summary, error: warning };
    } catch (error) {
      const fatal = `atproto: ${error instanceof Error ? error.message : String(error ?? "")}`;
      return {
        ok: false,
        error: warning === undefined ? fatal : `${warning}\n${fatal}`,
        exitCode: 1,
      };
    }
  },
};
