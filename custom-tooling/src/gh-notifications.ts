/** GitHub notifications poller: the service-side catch-all for repos
 * DuskyElf does not admin, where no webhook can be installed.
 *
 * Every 15 minutes it reads GET /notifications, posts any new batch into
 * the evt-gitbot-github channel through the discord service backend the
 * way bot-cli posts, then wakes the gitbot thread with one pointer line.
 * Notification ids and their updated_at stamps seen so far live in
 * github-notifications.json in the discord state dir, so a restart
 * resumes dedupe instead of rewaking, and a new stamp on a seen id
 * posts again. The first successful poll against a fresh state file
 * only primes that file and wakes nobody: the backlog is DuskyElf's
 * to read on GitHub. A carried-over id from the old bare-id format
 * carries no stamp, so its first sight under this format baselines
 * that stamp quietly instead of posting the backlog on deploy.
 *
 * Auth stays in gh's own store. Production spawns `gh api /notifications`
 * as a subprocess found on the service PATH; no token is read, stored,
 * or logged here, and no request header is ever written. When
 * CUSTOM_TOOLING_GH_NOTIFICATIONS_URL names an endpoint, the poller
 * GETs that instead with no credentials: the seam the suite stub uses.
 *
 * CUSTOM_TOOLING_GH_POLL=0 turns the loop off. Default is on. A failed
 * poll logs once per failure streak, never wakes gitbot, never marks
 * ids seen, and the loop keeps its cadence.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { exchange, stateDir } from "./discord-ipc.ts";
import { sendToBotThread } from "./tools-bots.ts";
import { asRecord } from "./json-order.ts";
import { oneLine } from "./py-text.ts";

const BOT = "gitbot";
export const ENDPOINT_NAME = "evt-gitbot-github";
const DEFAULT_INTERVAL_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
const GH_TIMEOUT_MS = 30_000;
const MAX_SEEN = 1000;
const MAX_MESSAGE_CHARS = 1900;
const MAX_TITLE_CHARS = 300;

/** First line of every batch post, owned here so the discord service can
 * tell a poller self-post from a real external delivery by content. */
const GH_POLL_POST_PREFIX = "GitHub notifications (poll): ";

/** True when text is a batch post this poller made. The poller posts
 * through the bound inbound webhook, so the gateway hands its own post
 * back on the inbound path. Content decides, never timing. */
export function isGhPollPost(text: string): boolean {
  return text.trimStart().startsWith(GH_POLL_POST_PREFIX);
}

function log(line: string): void {
  process.stderr.write(`custom-tooling: github-poll: ${line}\n`);
}

class PollFailure extends Error {}

interface NotificationItem {
  id: string;
  repo: string;
  title: string;
  url: string;
  reason: string;
  updatedAt: string;
}

function errText(error: unknown): string {
  return oneLine(error instanceof Error ? error.message : String(error)).slice(0, 200);
}

interface SeenEntry {
  id: string;
  /** The updated_at stamp last posted or baselined for this id, or
   * null for a carried-over bare id whose stamp is unknown yet. */
  updatedAt: string | null;
}

function trimSeen(entries: SeenEntry[]): SeenEntry[] {
  const byId = new Map<string, SeenEntry>();
  for (const entry of entries) {
    if (!entry.id) continue;
    byId.delete(entry.id);
    byId.set(entry.id, entry);
  }
  return [...byId.values()].slice(-MAX_SEEN);
}

function seenFromById(byId: Map<string, string | null>): SeenEntry[] {
  return trimSeen([...byId.entries()].map(([id, updatedAt]) => ({ id, updatedAt })));
}

function stateFile(): string {
  return path.join(stateDir(), "github-notifications.json");
}

function intervalMs(): number {
  const raw = (process.env.CUSTOM_TOOLING_GH_POLL_INTERVAL_MS || "").trim();
  if (/^[0-9]+$/.test(raw)) {
    const value = Number.parseInt(raw, 10);
    if (value >= 50) return value;
  }
  return DEFAULT_INTERVAL_MS;
}

function notificationsUrl(): string {
  return (process.env.CUSTOM_TOOLING_GH_NOTIFICATIONS_URL || "").trim();
}

/** The gh binary on the service PATH, or "" when it is not reachable. */
function ghBinary(): string {
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "gh");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not in this directory; keep looking.
    }
  }
  return "";
}

function strOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : value === undefined || value === null ? "" : String(value).trim();
}

/** One GitHub notification object, or null when it carries no id. The
 * title loses its @ signs so a title can never ping the channel. */
function toItem(raw: unknown): NotificationItem | null {
  const entry = asRecord(raw);
  if (entry === null) return null;
  const id = strOf(entry.id);
  if (!id) return null;
  const repo = asRecord(entry.repository);
  const subject = asRecord(entry.subject);
  const title = oneLine(strOf(subject?.title)).replace(/@/g, "").slice(0, MAX_TITLE_CHARS);
  return {
    id,
    repo: strOf(repo?.full_name),
    title: title || "(no title)",
    url: strOf(subject?.url),
    reason: strOf(entry.reason),
    updatedAt: strOf(entry.updated_at),
  };
}

function parseItems(body: unknown): NotificationItem[] {
  if (!Array.isArray(body)) {
    throw new PollFailure("notifications answered with a body that is not a list");
  }
  const items: NotificationItem[] = [];
  for (const raw of body) {
    const item = toItem(raw);
    if (item !== null) items.push(item);
  }
  return items;
}

async function fetchViaUrl(url: string): Promise<NotificationItem[]> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    throw new PollFailure(`notifications endpoint unreachable: ${errText(error)}`);
  }
  if (!response.ok) throw new PollFailure(`notifications endpoint answered HTTP ${response.status}`);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new PollFailure("notifications endpoint answered with bad JSON");
  }
  return parseItems(body);
}

function runGh(bin: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      ["api", "/notifications?per_page=100"],
      { timeout: GH_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve(stdout);
          return;
        }
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          reject(new PollFailure("gh is not on the service PATH"));
          return;
        }
        const killed = (error as { killed?: boolean }).killed ?? false;
        if (killed) {
          reject(new PollFailure("gh api /notifications timed out"));
          return;
        }
        const status = typeof error.code === "number" ? error.code : "unknown";
        const detail = oneLine(stderr || error.message).slice(0, 200);
        reject(new PollFailure(`gh api /notifications failed (exit ${status}): ${detail}`));
      },
    );
  });
}

async function fetchNotifications(): Promise<NotificationItem[]> {
  const url = notificationsUrl();
  if (url) return fetchViaUrl(url);
  const bin = ghBinary();
  if (!bin) throw new PollFailure("gh is not on the service PATH");
  const stdout = await runGh(bin);
  let body: unknown;
  try {
    body = JSON.parse(stdout);
  } catch {
    throw new PollFailure("gh api /notifications answered with bad JSON");
  }
  return parseItems(body);
}

interface SeenState {
  primed: boolean;
  seen: SeenEntry[];
}

function loadSeen(): SeenState {
  let raw: unknown = null;
  try {
    raw = JSON.parse(fs.readFileSync(stateFile(), "utf-8"));
  } catch {
    // A missing file is the fresh case. A corrupt one primes again,
    // quietly, rather than waking the whole backlog.
    return { primed: false, seen: [] };
  }
  const entry = asRecord(raw);
  const list = entry?.seen;
  if (!Array.isArray(list)) return { primed: false, seen: [] };
  const seen: SeenEntry[] = [];
  for (const item of list) {
    if (typeof item === "string") {
      // Old bare-id format. The stamp is unknown, so the first sight
      // under the new format baselines it instead of posting.
      const id = item.trim();
      if (id) seen.push({ id, updatedAt: null });
      continue;
    }
    const record = asRecord(item);
    if (record === null) continue;
    const id = strOf(record.id);
    if (!id) continue;
    const stamp = record.updated_at;
    seen.push({ id, updatedAt: typeof stamp === "string" ? stamp.trim() : null });
  }
  return { primed: true, seen: trimSeen(seen) };
}

function saveSeen(seen: SeenEntry[]): void {
  const file = stateFile();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  const stored = seen.slice(-MAX_SEEN).map((entry) => ({ id: entry.id, updated_at: entry.updatedAt }));
  fs.writeFileSync(tmp, JSON.stringify({ seen: stored }, null, 1) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // The write mode stands.
  }
}

/** The channel post for one batch: the per-item payload gitbot reads as
 * data, capped to one Discord message. Items past the cap stay unseen
 * and post on the next poll. */
function batchText(fresh: NotificationItem[]): { text: string; shown: NotificationItem[] } {
  const lines = [`${GH_POLL_POST_PREFIX}${fresh.length} new`];
  const shown: NotificationItem[] = [];
  for (const item of fresh) {
    const block = [
      `- id ${item.id}`,
      `  repo: ${item.repo || "(unknown repo)"}`,
      `  title: ${item.title}`,
      `  url: ${item.url || "(no url)"}`,
      `  reason: ${item.reason || "(no reason)"}`,
      `  updated_at: ${item.updatedAt || "(no stamp)"}`,
    ].join("\n");
    if (lines.join("\n").length + block.length + 1 > MAX_MESSAGE_CHARS && shown.length > 0) break;
    lines.push(block);
    shown.push(item);
  }
  if (shown.length < fresh.length) lines.push(`- ...and ${fresh.length - shown.length} more coming on the next poll`);
  return { text: lines.join("\n"), shown };
}

/** The wake line: source, channel message, count, titles only. */
function wakeLine(channelId: string, messageId: string, fresh: NotificationItem[]): string {
  const titles = fresh
    .map((item) => item.title)
    .join("; ")
    .slice(0, 160)
    .trimEnd();
  const where = messageId ? ` message ${messageId}` : "";
  return `GitHub notifications poll: ${fresh.length} new. Source poll, channel #${ENDPOINT_NAME} (${channelId})${where}. Titles: ${titles}. Read the channel message for the payload.`;
}

/** The evt channel id from the inbound registry, through the discord
 * backend list op, which carries names and ids only, never a URL. */
async function eventChannelId(): Promise<string> {
  let answer: Record<string, unknown>;
  try {
    answer = await exchange({ op: "provision.list_inbound_webhooks" });
  } catch (error) {
    throw new PollFailure(`discord backend unreachable: ${errText(error)}`);
  }
  if (answer.ok !== true) {
    throw new PollFailure(`discord backend refused the endpoint list: ${oneLine(strOf(answer.error) || "refused").slice(0, 200)}`);
  }
  const webhooks = Array.isArray(answer.webhooks) ? answer.webhooks : [];
  for (const raw of webhooks) {
    const entry = asRecord(raw);
    if (entry === null) continue;
    if (strOf(entry.bot) === BOT && strOf(entry.name) === ENDPOINT_NAME) {
      const channelId = strOf(entry.channel_id);
      if (/^[0-9]+$/.test(channelId)) return channelId;
      throw new PollFailure(`endpoint ${ENDPOINT_NAME} carries no channel id`);
    }
  }
  throw new PollFailure(`endpoint ${ENDPOINT_NAME} is not registered`);
}

/** Post the batch through the discord backend send op, the way bot-cli
 * posts. Returns the channel message id. */
async function postBatch(channelId: string, text: string): Promise<string> {
  let answer: Record<string, unknown>;
  try {
    answer = await exchange({ op: "send", channel: channelId, bot: BOT, text, reply_to: null, files: [] });
  } catch (error) {
    throw new PollFailure(`discord backend unreachable: ${errText(error)}`);
  }
  if (answer.ok !== true) {
    throw new PollFailure(`discord backend refused the channel post: ${oneLine(strOf(answer.error) || "refused").slice(0, 200)}`);
  }
  return strOf(answer.id);
}

/** Start the poll loop beside the other service components. Returns
 * null when CUSTOM_TOOLING_GH_POLL=0. The first poll runs at once and
 * only primes a fresh state file; later polls run on the interval. */
export function startGhNotificationsPoller(): { close: () => Promise<void> } | null {
  if ((process.env.CUSTOM_TOOLING_GH_POLL || "").trim() === "0") return null;
  let stopped = false;
  let running: Promise<void> | null = null;
  let lastFailure: string | null = null;
  let state = loadSeen();

  const noteFailure = (error: unknown): void => {
    const message = error instanceof PollFailure ? error.message : errText(error);
    // The streak key stops at the first colon, so churn in the detail
    // tail of one outage still logs once.
    const key = message.split(":")[0]!.trim();
    if (lastFailure !== key) {
      lastFailure = key;
      log(`${message}; retrying on the next poll`);
    }
  };

  const noteSuccess = (): void => {
    if (lastFailure !== null) {
      lastFailure = null;
      log("recovered");
    }
  };

  const pollOnce = async (): Promise<void> => {
    const items = await fetchNotifications();
    if (!state.primed) {
      state = { primed: true, seen: trimSeen(items.map((item) => ({ id: item.id, updatedAt: item.updatedAt }))) };
      saveSeen(state.seen);
      log(`primed ${state.seen.length} notification(s) without waking`);
      noteSuccess();
      return;
    }
    // Work on a copy keyed by id. Nothing below touches state until a
    // batch is posted or a carried-over id baselines, so a failed post
    // leaves the next poll facing the same fresh items.
    const seenById = new Map<string, string | null>(state.seen.map((entry) => [entry.id, entry.updatedAt]));
    let baselined = false;
    const fresh: NotificationItem[] = [];
    const freshIds = new Set<string>();
    for (const item of items) {
      if (freshIds.has(item.id)) continue;
      if (seenById.has(item.id)) {
        const seenStamp = seenById.get(item.id) ?? null;
        if (seenStamp === null) {
          // Carried-over bare id: record this stamp as the baseline
          // quietly. Posting here would wake gitbot for the whole
          // backlog the old format already triaged.
          seenById.set(item.id, item.updatedAt);
          baselined = true;
          continue;
        }
        if (seenStamp === item.updatedAt) continue;
      }
      // Unseen id, or a seen id whose stamp moved. Post it.
      freshIds.add(item.id);
      fresh.push(item);
    }
    if (fresh.length === 0) {
      if (baselined) {
        state = { primed: true, seen: seenFromById(seenById) };
        saveSeen(state.seen);
      }
      noteSuccess();
      return;
    }
    const channelId = await eventChannelId();
    const batch = batchText(fresh);
    const messageId = await postBatch(channelId, batch.text);
    // The shown batch is in the channel now. Mark only those items
    // seen, with their stamps, before waking, so a failed wake never
    // reposts the same batch on the next poll, and items past the
    // message cap still post later with their stamps. Baselined
    // carried-over stamps ride along in the same save.
    for (const item of batch.shown) {
      seenById.delete(item.id);
      seenById.set(item.id, item.updatedAt);
    }
    state = { primed: true, seen: seenFromById(seenById) };
    saveSeen(state.seen);
    await sendToBotThread(BOT, wakeLine(channelId, messageId, batch.shown));
    log(`posted ${batch.shown.length} new notification(s) to #${ENDPOINT_NAME}${messageId ? ` message ${messageId}` : ""} and woke ${BOT}`);
    noteSuccess();
  };

  const tick = (): void => {
    if (stopped || running !== null) return;
    running = pollOnce()
      .catch(noteFailure)
      .finally(() => {
        running = null;
      });
  };

  tick();
  const timer = setInterval(tick, intervalMs());
  timer.unref?.();

  return {
    close: async () => {
      stopped = true;
      clearInterval(timer);
      if (running !== null) await running.catch(() => undefined);
    },
  };
}
