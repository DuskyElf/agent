/**
 * webhook - inbound webhook endpoints for waking bots from outside events.
 *
 * Reached as `custom-tooling webhook create NAME [--bot BOT]`,
 * `custom-tooling webhook list [--json]` and
 * `custom-tooling webhook delete NAME [--bot BOT]`. One channel per
 * endpoint under the Events category, named evt-<bot>-<name>, with a
 * thread per event handled inside the discord service.
 *
 * The webhook URL is a live credential. The discord service stores it
 * under ~/.pi/user/webhooks/ with mode 600 for DuskyElf to read himself.
 * No verb ever prints it to a caller or a chat. There is no url command,
 * and list never carries a URL or a token part.
 *
 * Speaks the discord service socket over $DISCORD_STATE/ipc.sock, the way
 * bot-cli and bots reach their provision ops.
 */
import fs from "node:fs";
import path from "node:path";
import type { ToolContext, ToolDef, ToolReply } from "./service.ts";
import { exchange, routesPath, ServiceDown } from "./discord-ipc.ts";
import { envValue } from "./env-scope.ts";
import { formatUsage, formatWidth, helpScreen } from "./tools-bot-cli.ts";
import { oneLine } from "./py-text.ts";

const PROG = "webhook";
const SUPERBOT = "superbot";

const VERBS = ["create", "list", "delete"] as const;
type Verb = (typeof VERBS)[number];

function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** The endpoint and channel name for one bot and short name. */
function endpointName(bot: string, name: string): string {
  return `evt-${slugify(bot)}-${slugify(name)}`;
}

function wakeFileFor(bot: string, endpoint: string): string {
  return `notes/personal/schedules/${bot}/${endpoint}.md`;
}

function refusal(line: string, exitCode = 1): ToolReply {
  return { ok: false, error: line, exitCode };
}

function usageError(verb: Verb, message: string, wide: number): ToolReply {
  return refusal(`${usageFor(verb, wide)}\n${PROG} ${verb}: error: ${message}`, 2);
}

function usageFor(verb: Verb, wide: number): string {
  if (verb === "create") return formatUsage(`${PROG} create`, ["[--bot BOT]"], ["NAME"], wide);
  if (verb === "delete") return formatUsage(`${PROG} delete`, ["[--bot BOT]"], ["NAME"], wide);
  return formatUsage(`${PROG} list`, ["[--json]"], [], wide);
}

function mainUsage(wide: number): string {
  return formatUsage(PROG, ["[-h]"], [`{${VERBS.join(",")}} ...`], wide);
}

function helpFor(verb: Verb, wide: number): string {
  if (verb === "create") {
    return helpScreen(
      `${PROG} create`,
      "create a webhook endpoint for a bot and store its url as a secret, never printed",
      ["[--bot BOT]"],
      ["NAME"],
      [["NAME", "the short endpoint name; the channel is evt-<bot>-<name>"]],
      [
        ["-h, --help", "show this help message and exit"],
        ["--bot BOT", "the bot to bind the endpoint to, default the calling bot"],
      ],
      wide,
    );
  }
  if (verb === "delete") {
    return helpScreen(
      `${PROG} delete`,
      "delete a webhook endpoint and its channel",
      ["[--bot BOT]"],
      ["NAME"],
      [["NAME", "the short endpoint name used at create"]],
      [
        ["-h, --help", "show this help message and exit"],
        ["--bot BOT", "the bot the endpoint belongs to, default the calling bot"],
      ],
      wide,
    );
  }
  return helpScreen(
    `${PROG} list`,
    "list webhook endpoints, with no urls",
    ["[--json]"],
    [],
    [],
    [
      ["-h, --help", "show this help message and exit"],
      ["--json", "print full ids as JSON instead of plain lines"],
    ],
    wide,
  );
}

function mainHelp(wide: number): string {
  const rows = [
    ["create NAME [--bot BOT]", "create an endpoint and store its url as a secret"],
    ["list [--json]", "list endpoints with channel refs and times"],
    ["delete NAME [--bot BOT]", "delete an endpoint and its channel"],
  ] as const;
  return [
    mainUsage(wide),
    "Inbound webhook endpoints that wake a bot from an outside event.",
    "positional arguments:\n" +
      rows.map(([inv, text]) => `  ${inv.padEnd(28)}${text}`).join("\n"),
    "options:\n  -h, --help            show this help message and exit",
  ].join("\n\n") + "\n";
}

/* Caller identity. The call carries the calling thread id by name (the
 * client and the Pi extension forward T3CODE_THREAD_ID on webhook calls,
 * scoped to one dispatch). routes.json maps that thread to its bot, the
 * same proof whoami uses. Anything else proves nothing. */
function callerBot(): string | null {
  const threadId = (envValue("T3CODE_THREAD_ID") || "").trim();
  if (!threadId) return null;
  try {
    const routes = JSON.parse(fs.readFileSync(routesPath(), "utf-8")) as Record<string, unknown>;
    const bots = routes.bots;
    if (typeof bots !== "object" || bots === null || Array.isArray(bots)) return null;
    for (const [name, entry] of Object.entries(bots as Record<string, unknown>)) {
      if (!name.trim()) continue;
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const bound = (entry as Record<string, unknown>).thread_id;
      if (typeof bound === "string" && bound.trim() === threadId) return name.trim();
    }
  } catch {
    return null;
  }
  return null;
}

type Target =
  | { ok: true; bot: string }
  | { ok: false; reply: ToolReply };

/** The bot an endpoint binds to. --bot wins when given, else the caller.
 * A resolved caller may only act for itself or, as superbot, for any bot.
 * No resolved caller and no --bot is the exit 2 case naming --bot. */
function resolveTarget(verb: Verb, explicit: string | undefined, wide: number): Target {
  const caller = callerBot();
  if (explicit !== undefined) {
    const bot = explicit.trim();
    if (!bot || bot.split(/\s+/).filter(Boolean).length !== 1 || !slugify(bot)) {
      return { ok: false, reply: usageError(verb, "--bot needs a bot name", wide) };
    }
    if (caller !== null && caller !== bot && caller !== SUPERBOT) {
      return {
        ok: false,
        reply: refusal(
          `${PROG}: ${caller} cannot ${verb} a webhook for ${bot}; only ${bot} itself or ${SUPERBOT} may`,
          2,
        ),
      };
    }
    return { ok: true, bot };
  }
  if (caller !== null) return { ok: true, bot: caller };
  return {
    ok: false,
    reply: refusal(
      `${PROG}: cannot tell which bot is calling; pass --bot BOT`,
      2,
    ),
  };
}

/* The discord service socket. */

function refused(answer: Record<string, unknown>, what: string): string {
  const error = answer.error;
  if (typeof error === "string" && error.length > 0) return error;
  return `discord: the service refused the ${what}`;
}

async function backend(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const answer = await exchange(request);
  if (answer.ok !== true) throw new Error(refused(answer, String(request.op ?? "request")));
  return answer;
}

function backendRefusal(error: unknown): ToolReply {
  if (error instanceof ServiceDown) return refusal(error.message);
  const detail = error instanceof Error ? error.message : String(error ?? "");
  return refusal(oneLine(detail || `${PROG}: the backend refused the request`).slice(0, 300));
}

function wakeFileExists(wakeFile: string, cwd: string | undefined): boolean {
  const bases = [cwd, process.cwd()].filter((base): base is string => Boolean(base));
  const seen = new Set<string>();
  for (const base of bases) {
    const full = path.resolve(base, wakeFile);
    if (seen.has(full)) continue;
    seen.add(full);
    try {
      if (fs.statSync(full).isFile()) return true;
    } catch {
      // A missing wake file is the warning case, not a refusal.
    }
  }
  return false;
}

/* Argument parsing. One shape per verb. */

interface Parsed {
  help?: boolean;
  error?: ToolReply;
  name?: string;
  bot?: string;
  json?: boolean;
}

function parseVerb(verb: Verb, tail: string[], wide: number): Parsed {
  const positionals: string[] = [];
  let bot: string | undefined;
  let json = false;
  for (let i = 0; i < tail.length; i++) {
    const token = tail[i]!;
    if (token === "-h" || token === "--help") return { help: true };
    if (verb !== "list" && (token === "--bot" || token.startsWith("--bot="))) {
      let value: string;
      if (token.startsWith("--bot=")) {
        value = token.slice("--bot=".length);
      } else {
        const next = tail[i + 1];
        if (next === undefined) {
          return { error: usageError(verb, "argument --bot: expected one argument", wide) };
        }
        value = next;
        i++;
      }
      if (!value.trim()) {
        return { error: usageError(verb, "argument --bot: expected one argument", wide) };
      }
      bot = value;
      continue;
    }
    if (verb === "list" && token === "--json") {
      json = true;
      continue;
    }
    if (token.startsWith("-") && token !== "-") {
      return { error: usageError(verb, `unrecognized arguments: ${token}`, wide) };
    }
    positionals.push(token);
  }
  if (verb === "list") {
    if (positionals.length > 0) {
      return { error: usageError(verb, `unrecognized arguments: ${positionals.join(" ")}`, wide) };
    }
    return { json };
  }
  if (positionals.length === 0) {
    return { error: usageError(verb, "the following arguments are required: NAME", wide) };
  }
  if (positionals.length > 1) {
    return { error: usageError(verb, `unrecognized arguments: ${positionals.slice(1).join(" ")}`, wide) };
  }
  const name = positionals[0]!;
  if (!slugify(name)) {
    return { error: usageError(verb, `bad endpoint name ${name}`, wide) };
  }
  return { name, bot };
}

/* The verbs. */

async function commandCreate(
  name: string,
  bot: string,
  cwd: string | undefined,
): Promise<ToolReply> {
  const endpoint = endpointName(bot, name);
  let answer: Record<string, unknown>;
  try {
    answer = await backend({ op: "provision.create_inbound_webhook", name: endpoint, bot });
  } catch (error) {
    return backendRefusal(error);
  }
  const secretPath = answer.secret_path;
  if (typeof secretPath !== "string" || !secretPath.trim()) {
    return refusal(`${PROG}: the backend answer was malformed`);
  }
  const storedName = typeof answer.name === "string" && answer.name.trim() ? answer.name.trim() : endpoint;
  const wakeFile =
    typeof answer.wake_file === "string" && answer.wake_file.trim()
      ? answer.wake_file.trim()
      : wakeFileFor(bot, storedName);
  const lines = [
    `created ${storedName} for ${bot} in #${storedName}`,
    `secret stored at ${secretPath.trim()}`,
    "the url is never printed here. DuskyElf retrieves it himself.",
  ];
  const reply: ToolReply = { ok: true, text: lines.join("\n"), exitCode: 0 };
  if (!wakeFileExists(wakeFile, cwd)) {
    reply.error = `${PROG}: warning: no wake file at ${wakeFile}`;
  }
  return reply;
}

interface WebhookRow {
  name: string;
  bot: string;
  channel_id: string;
  webhook_id: string;
  channel_name: string;
  wake_file: string;
  created_at: string;
  last_wake_at: number | null;
}

function shortTime(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    const iso = new Date(value).toISOString();
    return `${iso.slice(0, 10)} ${iso.slice(11, 16)}Z`;
  }
  if (typeof value === "string" && value.trim()) {
    const text = value.trim();
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text)) {
      return `${text.slice(0, 10)} ${text.slice(11, 16)}Z`;
    }
    return text;
  }
  return "never";
}

function createdTime(value: unknown): string {
  const text = shortTime(value);
  return text === "never" ? "never" : text;
}

async function commandList(json: boolean): Promise<ToolReply> {
  let answer: Record<string, unknown>;
  try {
    answer = await backend({ op: "provision.list_inbound_webhooks" });
  } catch (error) {
    return backendRefusal(error);
  }
  const raw = answer.webhooks;
  if (!Array.isArray(raw)) return refusal(`${PROG}: the backend answer was malformed`);
  const rows: WebhookRow[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    const str = (field: string): string => (typeof entry[field] === "string" ? (entry[field] as string).trim() : "");
    if (!str("name") || !str("bot")) continue;
    rows.push({
      name: str("name"),
      bot: str("bot"),
      channel_id: str("channel_id"),
      webhook_id: str("webhook_id"),
      channel_name: str("channel_name") || str("name"),
      wake_file: str("wake_file"),
      created_at: str("created_at"),
      last_wake_at:
        typeof entry.last_wake_at === "number" && Number.isFinite(entry.last_wake_at)
          ? entry.last_wake_at
          : null,
    });
  }
  rows.sort((a, b) => (a.name === b.name ? a.bot.localeCompare(b.bot) : a.name.localeCompare(b.name)));
  if (json) {
    return { ok: true, text: JSON.stringify(rows, null, 1), exitCode: 0 };
  }
  if (rows.length === 0) return { ok: true, text: "no webhooks", exitCode: 0 };
  const lines = rows.map(
    (row) =>
      `${row.name} ${row.bot} #${row.channel_name} created ${createdTime(row.created_at)} last ${shortTime(row.last_wake_at)}`,
  );
  return { ok: true, text: lines.join("\n"), exitCode: 0 };
}

async function commandDelete(name: string, bot: string): Promise<ToolReply> {
  const endpoint = endpointName(bot, name);
  try {
    await backend({ op: "provision.delete_inbound_webhook", name: endpoint });
  } catch (error) {
    return backendRefusal(error);
  }
  return { ok: true, text: `deleted ${endpoint} for ${bot}`, exitCode: 0 };
}

async function runWebhook(args: string[], ctx?: ToolContext): Promise<ToolReply> {
  const wide = formatWidth(ctx?.width);
  if (args.length === 0) {
    return refusal(`${mainUsage(wide)}\n${PROG}: error: the following arguments are required: command`, 2);
  }
  const [first, ...rest] = args as [string, ...string[]];
  if (first === "-h" || first === "--help") {
    return { ok: true, text: mainHelp(wide), exitCode: 0 };
  }
  if (!(VERBS as readonly string[]).includes(first)) {
    return refusal(
      `${mainUsage(wide)}\n${PROG}: error: argument command: invalid choice: '${first}' (choose from {${VERBS.join(", ")}})`,
      2,
    );
  }
  const verb = first as Verb;
  const parsed = parseVerb(verb, rest, wide);
  if (parsed.help) return { ok: true, text: helpFor(verb, wide), exitCode: 0 };
  if (parsed.error) return parsed.error;
  if (verb === "list") return commandList(parsed.json === true);
  const target = resolveTarget(verb, parsed.bot, wide);
  if (!target.ok) return target.reply;
  if (verb === "create") return commandCreate(parsed.name!, target.bot, ctx?.cwd);
  return commandDelete(parsed.name!, target.bot);
}

export const webhookTool: ToolDef = {
  name: PROG,
  description: "Inbound webhook endpoints that wake a bot from an outside event.",
  usage: "webhook {create,list,delete} ...",
  helpThroughRun: true,
  help: () => mainHelp(78),
  run: (args: string[], ctx?: ToolContext) => runWebhook(args, ctx),
};
