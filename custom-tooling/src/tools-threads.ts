import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolDef } from "./service.ts";
import { bare, short, splitThreadRef, tail, THREAD_MACHINES } from "./thread-refs.ts";
import {
  collapseWhitespace,
  formatAction,
  formatUsage,
  formatWidth,
  wrapGreedy,
} from "./argparse.ts";
import { oneLine, pyRepr } from "./py-text.ts";
import { envValue } from "./env-scope.ts";
import { routesPath } from "./discord-ipc.ts";
import { botForSessionT3Thread } from "./bot-sessions.ts";
import { ModelRolesError, resolveRole, ROLES, type Role } from "./model-roles.ts";

/**
 * threads - every `threads` verb, through homelab's one MCP session.
 *
 * Reached as `custom-tooling threads <verb> ...`. Argv, stdout, stderr
 * and status are fixed for callers, for ps, activity, projects, start,
 * schedule, wait, read, send, notify-me, stop, settle, snooze and inbox.
 *
 * The service reaches T3 over the MCP streamable-HTTP endpoint. The entry
 * is the thread's own T3_MCP_URL plus T3_MCP_BEARER_TOKEN when a run
 * supplies both, else {"url", "token"} from
 * ~/.pi/user/t3mcp/config.json, defaulting the url to
 * http://localhost:3773. The bearer never reaches a log or an assertion;
 * tests point at a stub with a fake bearer they make up.
 */

const END = 2 ** 31 - 1;
const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const EXIT_RUNNING = 3;
const MACHINES = ["homelab", "asus"];
const WAIT_SECONDS = 120;
// A send wakes the thread, and task creation follows in seconds. A stopped
// thread can only bind on its next run, so polling longer just holds the CLI.
const SCHEDULE_WAIT_SECONDS = 18;
const SCHEDULE_POLL_SECONDS = 2;
// T3 has no snooze without a wake time, so a launched thread asks for a date
// no run will outlast. `threads inbox` wakes it early.
const SNOOZE_UNTIL = "9999-12-31T23:59:59.000Z";
const ACTIVITY_THREADS = 3;
const ACTIVITY_ITEMS = 10;
const ACTIVITY_PAGES = 5;
const MIN_EVERY_MS = 60_000;
// A run in one of these states has ended; a missing status counts too.
const FINISHED_STATUSES = new Set<string | null>([null, "completed", "idle"]);
const NOTIFY_STATE = path.join(os.homedir(), ".pi", "agent", ".tmp", "threads");
const SCHEDULE_HELP =
  "SCHEDULE is 30m or 1h30m for an interval, 09:00 for every day at " +
  "homelab's local time, mon-fri@09:00 or mon,wed,fri@18:00 for " +
  "weekdays, or 2026-12-01T09:00:00+05:30 for one run";
// A task created disabled while its first run binds a thread carries this
// phrase in its pointer; a later `threads schedule` repairs the setup.
const SETUP_MARKER = "threads schedule is still setting up this task";
const SHORT = 8;
const TAIL_CHARS = 2000;
const FULL_CHARS = 20000;
const READ_ITEMS = 100;
const LINK_HELP = "turn Linked environments on in T3 Settings, under Labs, then retry";
const DEFAULT_URL = "http://localhost:3773";
// homelab first, asus second.
const [HOME, PEER] = THREAD_MACHINES;

const NO_ENV_TOOLS = new Set([
  "t3_environment_links",
  "t3_attachment_prepare_upload",
  "t3_attachment_discard",
  "t3_thread_send_attachments",
  "t3_theme_read",
  "t3_theme_set",
  "list_issues",
  "read_issue",
  "create_issue",
  "comment_on_issue",
  "set_issue_state",
  "link_issue",
  "unlink_issue",
  "list_thread_issues",
]);

const TOOL_TYPES = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
]);

class Failure extends Error {}
class Usage extends Error {}
class Miss {}
class Failed {
  error: Failure;
  constructor(error: Failure) {
    this.error = error;
  }
}
class Problem {
  message: string;
  constructor(message: string) {
    this.message = message;
  }
}

/* The help screens. Width follows the terminal the human CLI sees; the
 * service default of 80 matches a width-less Pi tool call. The layout
 * itself is argparse.ts. */

const VERBS = [
  "ps",
  "activity",
  "projects",
  "start",
  "schedule",
  "wait",
  "read",
  "send",
  "notify-me",
  "stop",
  "settle",
  "snooze",
  "inbox",
];

const VERB_HELP: Array<[string, string]> = [
  ["ps", "unsettled threads on both machines, newest update first"],
  ["activity", "the newest user message on either machine"],
  ["projects", "list, add, or remove projects"],
  ["start", "start a thread that asks to be snoozed and print its id"],
  ["schedule", "bind a thread to a prompt file on a schedule"],
  ["wait", "wait for a thread and print its answer"],
  ["read", "print a thread's activity, oldest first"],
  ["send", "give a thread more work"],
  ["notify-me", "run a command when a thread finishes, without waiting here"],
  ["stop", "stop a thread's running turn"],
  ["settle", "take a finished thread off the list"],
  ["snooze", "hide a thread from the inbox until `threads inbox` wakes it"],
  ["inbox", "wake a thread into the user's inbox"],
];

const TOP_DESCRIPTION =
  "Orchestrate T3 Code threads through homelab's one MCP session, which reaches " +
  "asus through its link.";

const TOP_EPILOG =
  "Exit status is 0 when the work finished, 1 when the command failed or a waited " +
  "run did not finish, 2 for a usage mistake, and 3 when a waited thread is still " +
  "running. A snooze warning after a delivered start or send does not change that status.";

const PS_DESCRIPTION =
  "Unsettled top-level threads on homelab and asus, newest update first, with the " +
  "project each one is in. A row reads working while its run is live, snoozed when " +
  "the thread is snoozed, and inbox otherwise. When background tasks are still " +
  "pending on a thread, its state carries the count, as in snoozed (2 pending). " +
  "A schedule column shows a bound " +
  "task's cadence and next run. --include-settled also shows settled.";

const READ_DESCRIPTION =
  "Print a thread's activity trail, oldest first, with its messages, reasoning, " +
  "commands and the rest. --no-toolcalls leaves out commands and other tool calls.";

const CHOICES = `{${VERBS.join(",")}}`;

function topUsage(wide: number): string {
  return formatUsage("threads", ["[-h]", "[--json]"], [`${CHOICES} ...`], wide);
}

function psUsage(wide: number): string {
  return formatUsage(
    "threads ps",
    ["[-h]", "[--json]", "[--project PROJECT]", "[--limit LIMIT]", "[--search SEARCH]", "[--include-settled]"],
    [],
    wide,
  );
}

function readUsage(wide: number): string {
  return formatUsage(
    "threads read",
    ["[-h]", "[--json]", "[--limit LIMIT]", "[--no-toolcalls]", "[--full [C]]"],
    ["id"],
    wide,
  );
}

function topHelp(wide: number): string {
  const usage = topUsage(wide);
  const desc = wrapGreedy(collapseWhitespace(TOP_DESCRIPTION), wide).join("\n");
  const invocations = [CHOICES, ...VERB_HELP.map(([name]) => `  ${name}`), "-h, --help", "--json"];
  const actionMaxLength = Math.max(...invocations.map((inv) => inv.length)) + 2;
  let positional =
    "positional arguments:\n" + formatAction(CHOICES, "", actionMaxLength, wide);
  for (const [name, text] of VERB_HELP) positional += formatAction(`  ${name}`, text, actionMaxLength, wide);
  const options =
    "options:\n" +
    formatAction("-h, --help", "show this help message and exit", actionMaxLength, wide) +
    formatAction("--json", "print the tool payloads", actionMaxLength, wide);
  const epilog = wrapGreedy(collapseWhitespace(TOP_EPILOG), wide).join("\n");
  return [usage, desc, positional, options, epilog].join("\n\n").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "") + "\n";
}

function psHelp(wide: number): string {
  const usage = psUsage(wide);
  const desc = wrapGreedy(collapseWhitespace(PS_DESCRIPTION), wide).join("\n");
  const rows: Array<[string, string]> = [
    ["-h, --help", "show this help message and exit"],
    ["--json", "print the tool payloads"],
    ["--project PROJECT", "only this project, by name or path"],
    ["--limit LIMIT", "show only this many threads; all by default"],
    ["--search SEARCH", "only titles containing this text"],
    ["--include-settled", "include settled threads"],
  ];
  const actionMaxLength = Math.max(...rows.map(([inv]) => inv.length)) + 2;
  const options =
    "options:\n" + rows.map(([inv, text]) => formatAction(inv, text, actionMaxLength, wide)).join("");
  return [usage, desc, options].join("\n\n").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "") + "\n";
}

function notifyUsage(wide: number): string {
  return formatUsage(
    "threads notify-me",
    ["[-h]", "[--json]", "[--list]", "[--cancel ID]"],
    ["[id]", "..."],
    wide,
  );
}

const NOTIFY_DESCRIPTION =
  "Register CMD to run once when ID's current run finishes. CMD is everything " +
  "after `--`, stored as one shell command string; quote shell syntax as one " +
  "argument. The local watcher writes a 0600 registry under " +
  "~/.pi/agent/.tmp/threads and runs CMD through sh -c with the final message on " +
  "stdin and THREAD_* variables in the environment. A thread already done fires " +
  "once on the next tick. --list shows registrations without their commands, and " +
  "--cancel ID removes one.";

function notifyHelp(wide: number): string {
  const usage = notifyUsage(wide);
  const desc = wrapGreedy(collapseWhitespace(NOTIFY_DESCRIPTION), wide).join("\n");
  const positionals: Array<[string, string]> = [
    ["id", "thread id prefix, with an optional machine"],
    ["command", "-- followed by the shell command to run once"],
  ];
  const rows: Array<[string, string]> = [
    ["-h, --help", "show this help message and exit"],
    ["--json", "print the tool payloads"],
    ["--list", "list registrations"],
    ["--cancel ID", "cancel a registration by id prefix"],
  ];
  const actionMaxLength = Math.max(...positionals.map(([inv]) => inv.length), ...rows.map(([inv]) => inv.length)) + 2;
  const positional =
    "positional arguments:\n" +
    positionals.map(([inv, text]) => formatAction(inv, text, actionMaxLength, wide)).join("");
  const options = "options:\n" + rows.map(([inv, text]) => formatAction(inv, text, actionMaxLength, wide)).join("");
  return [usage, desc, positional, options].join("\n\n").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "") + "\n";
}

function readHelp(wide: number): string {
  const usage = readUsage(wide);
  const desc = wrapGreedy(collapseWhitespace(READ_DESCRIPTION), wide).join("\n");
  const rows: Array<[string, string]> = [
    ["-h, --help", "show this help message and exit"],
    ["--json", "print the tool payloads"],
    ["--limit LIMIT", "items to print, 100 at most (default 10)"],
    ["--no-toolcalls", "leave out tool calls; keep reasoning and approvals"],
    [
      "--full [C]",
      "do not cut long items: each carries 2000 characters without this, 20000 with it bare, or --full=C up to 20000",
    ],
  ];
  const actionMaxLength = Math.max(2, ...rows.map(([inv]) => inv.length)) + 2;
  const positional = "positional arguments:\n" + formatAction("id", "", actionMaxLength, wide);
  const options =
    "options:\n" + rows.map(([inv, text]) => formatAction(inv, text, actionMaxLength, wide)).join("");
  return [usage, desc, positional, options].join("\n\n").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "") + "\n";
}

/* argparse's own tests, in the order argparse applies them: a help flag
 * anywhere before an earlier error wins, a token that looks like a negative
 * number is a value, and a long option may be abbreviated when unique. */

interface ParsedNotify {
  id?: string;
  /** Everything after the id, verbatim: argparse's REMAINDER. */
  command: string[];
  list: boolean;
  cancel?: string;
  /** Whether a `--` was consumed as the separator; the reserved-word check
   * only fires when it was not. */
  hasSeparator: boolean;
}

function isHelpToken(token: string): boolean {
  if (token === "-h" || token === "--help") return true;
  return token.length > 1 && token.startsWith("-") && !token.startsWith("--") && token.includes("h");
}

function looksLikeOption(token: string): boolean {
  if (token === "--") return true;
  if (token.length < 2 || !token.startsWith("-") || token === "-") return false;
  return !/^-\d/.test(token);
}

function matchLong(token: string, options: string[]): string | null {
  const body = token.slice(2);
  const exact = options.find((name) => name === body);
  if (exact) return exact;
  const prefixed = options.filter((name) => name.startsWith(body));
  if (prefixed.length === 1) return prefixed[0]!;
  return null;
}

function pythonInt(text: string, func: string, cap: number | null, flag: string): number {
  if (!/^[+-]?[0-9]([0-9_]*[0-9])?$/.test(text.trim())) {
    throw { verb: true, message: `argument ${flag}: invalid ${func} value: '${text}'` };
  }
  const value = Number(text.trim().replace(/_/g, ""));
  if (value < 1) throw { verb: true, message: `argument ${flag}: must be 1 or more` };
  if (cap !== null && value > cap) {
    throw { verb: true, message: `argument ${flag}: ${cap} at most` };
  }
  return value;
}

/* Command-line parsing with argparse's error routing: a bad value or a
 * missing required argument fails with the verb's usage, while an unknown
 * flag or a stray positional fails with the top usage. One table per verb
 * keeps the flags, the help text and the parse in step. */

interface OptSpec {
  long: string;
  kind: "flag" | "value" | "optional";
  dest: string;
  type?: "positive" | "items" | "chars" | "seconds";
  choices?: string[];
  group?: string;
  const?: unknown;
}

interface VerbForm {
  prog: string;
  usageOptions: string[];
  usagePositionals: string[];
  description?: string;
  epilog?: string;
  positionals: Array<[string, string]>;
  options: Array<[string, string]>;
  specs: OptSpec[];
  required: string[];
  max: number;
  remainder?: boolean;
  defaults: Record<string, unknown>;
}

class ArgError extends Error {
  usage: "top" | "verb";
  prog: string;
  constructor(message: string, usage: "top" | "verb", prog: string) {
    super(message);
    this.usage = usage;
    this.prog = prog;
  }
}

interface ParsedVerb {
  values: Record<string, unknown>;
  positionals: string[];
  command: string[];
  help: boolean;
}

const FLAG = (long: string, dest: string, group?: string): OptSpec => ({ long, kind: "flag", dest, group });
const VALUE = (long: string, dest: string, extra: Partial<OptSpec> = {}): OptSpec => ({
  long,
  kind: "value",
  dest,
  ...extra,
});

const JSON_OPTION: [string, string] = ["--json", "print the tool payloads"];
const HELP_OPTION: [string, string] = ["-h, --help", "show this help message and exit"];
const NOTIFY_OPTION: [string, string] = [
  "--notify-me CMD",
  "run CMD once when the thread finishes, without waiting here",
];
const NOTIFY_FLAG: OptSpec = { long: "notify-me", kind: "value", dest: "notifyMe" };
const NOTIFY_BOT_OPTION: [string, string] = [
  "--notify-bot BOT",
  "on finish, post a mention in BOT's own channel through bot-cli",
];
const NOTIFY_BOT_FLAG: OptSpec = { long: "notify-bot", kind: "value", dest: "notifyBot" };

const ROLE_CHOICES = `{${ROLES.join(",")}}`;

const RUNTIME_MODES = [
  "read-only",
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

const MACHINE_CHOICES = [HOME, PEER];

const ID_OPTION: [string, string] = ["id", ""];

const FORMS: Record<string, VerbForm> = {
  ps: {
    prog: "threads ps",
    usageOptions: [
      "[-h]",
      "[--json]",
      "[--project PROJECT]",
      "[--limit LIMIT]",
      "[--search SEARCH]",
      "[--include-settled]",
    ],
    usagePositionals: [],
    description: PS_DESCRIPTION,
    positionals: [],
    options: [
      HELP_OPTION,
      JSON_OPTION,
      ["--project PROJECT", "only this project, by name or path"],
      ["--limit LIMIT", "show only this many threads; all by default"],
      ["--search SEARCH", "only titles containing this text"],
      ["--include-settled", "include settled threads"],
    ],
    specs: [
      VALUE("project", "project"),
      VALUE("limit", "limit", { type: "positive" }),
      VALUE("search", "search"),
      FLAG("include-settled", "includeSettled"),
      FLAG("json", "json"),
    ],
    required: [],
    max: 0,
    defaults: { json: false, includeSettled: false },
  },
  activity: {
    prog: "threads activity",
    usageOptions: ["[-h]", "[--json]", "[--minutes N]"],
    usagePositionals: [],
    description:
      "Print the newest user-authored item across homelab and asus as its age, " +
      "machine and short thread id, and time. A machine that fails is named on " +
      "stderr and the other still answers; with no user item the line is " +
      "unknown. --minutes N prints fresh or stale for that many minutes in " +
      "place of the age.",
    positionals: [],
    options: [
      HELP_OPTION,
      JSON_OPTION,
      ["--minutes N", "print fresh or stale instead of the age"],
    ],
    specs: [VALUE("minutes", "minutes", { type: "positive" }), FLAG("json", "json")],
    required: [],
    max: 0,
    defaults: { json: false },
  },
  projects: {
    prog: "threads projects",
    usageOptions: ["[-h]", "[--json]", "{list,add,remove}", "..."],
    usagePositionals: [],
    description:
      "List every project on both machines, or register a directory as a project " +
      "with `projects add PATH`. `projects remove PROJECT` deletes the " +
      "registration and leaves the folder on disk.",
    positionals: [
      ["{list,add,remove}", ""],
      ["  list", "every project on both machines"],
      ["  add", "register a directory as a project"],
      ["  remove", "delete a project registration; the folder stays"],
    ],
    options: [HELP_OPTION, JSON_OPTION],
    specs: [FLAG("json", "json")],
    required: [],
    max: 1,
    defaults: { json: false },
  },
  "projects list": {
    prog: "threads projects list",
    usageOptions: ["[-h]", "[--json]"],
    usagePositionals: [],
    positionals: [],
    options: [HELP_OPTION, JSON_OPTION],
    specs: [FLAG("json", "json")],
    required: [],
    max: 0,
    defaults: { json: false },
  },
  "projects add": {
    prog: "threads projects add",
    usageOptions: [
      "[-h]",
      "[--json]",
      "[--title TITLE]",
      "[--create]",
      "[--server {homelab,asus}]",
    ],
    usagePositionals: ["path"],
    description:
      "Register a directory on one machine, titled by its name unless --title is " +
      "given. PATH must exist on the target machine unless --create makes it, and " +
      "must be absolute for another machine.",
    positionals: [["path", ""]],
    options: [
      HELP_OPTION,
      JSON_OPTION,
      ["--title TITLE", "project title; the folder name by default"],
      ["--create", "make PATH when it is missing"],
      ["--server {homelab,asus}", "machine to register it on; homelab is the default"],
    ],
    specs: [
      VALUE("title", "title"),
      FLAG("create", "create"),
      VALUE("server", "server", { choices: MACHINE_CHOICES }),
      FLAG("json", "json"),
    ],
    required: ["path"],
    max: 1,
    defaults: { json: false, create: false, server: HOME },
  },
  "projects remove": {
    prog: "threads projects remove",
    usageOptions: ["[-h]", "[--json]", "[--force]", "[--server {homelab,asus}]"],
    usagePositionals: ["project"],
    description:
      "Delete a project registration on one machine. The folder on disk stays. A " +
      "project that still has threads needs --force to delete it.",
    positionals: [["project", "project to remove, by name or path"]],
    options: [
      HELP_OPTION,
      JSON_OPTION,
      ["--force", "remove even when the project has threads"],
      ["--server {homelab,asus}", "machine to remove it from; homelab is the default"],
    ],
    specs: [
      FLAG("force", "force"),
      VALUE("server", "server", { choices: MACHINE_CHOICES }),
      FLAG("json", "json"),
    ],
    required: ["project"],
    max: 1,
    defaults: { json: false, force: false, server: HOME },
  },
  start: {
    prog: "threads start",
    usageOptions: [
      "[-h]",
      "[--json]",
      "[--task TASK]",
      "[--project PROJECT",
      "|",
      "--scratch]",
      "[--server {homelab,asus}]",
      `[--role ${ROLE_CHOICES}]`,
      "[--mode {read-only,approval-required,auto-accept-edits,auto,full-access}]",
      "[--wait]",
      "[--notify-me CMD]",
    ],
    usagePositionals: ["title"],
    description:
      "Start a thread and print its id. It asks T3 to snooze it, out of the user's " +
      "inbox, until `threads inbox` wakes it. T3 still surfaces a pending approval. " +
      "--role picks the model role: fast_worker by default, bot for a bot thread, " +
      "deep_worker for heavy work, reviewer for a fresh-context audit, visual for " +
      "frontend and computer-use work. --notify-me " +
      "registers a command for the thread's completion and does not wait for the " +
      "run. --notify-bot registers a channel post mentioning BOT instead.",
    positionals: [["title", ""]],
    options: [
      HELP_OPTION,
      JSON_OPTION,
      ["--task TASK", "first prompt, or - for stdin"],
      ["--project PROJECT", "project to work in, by name or path"],
      ["--scratch", "no project; the default"],
      ["--server {homelab,asus}", "machine to start it on; homelab is the default"],
      [`--role ${ROLE_CHOICES}`, "model role for the thread; fast_worker is the default"],
      [
        "--mode {read-only,approval-required,auto-accept-edits,auto,full-access}",
        "runtime mode; full access is the default, and approval-required is the " +
          "lowest because T3 has no read-only launch",
      ],
      ["--wait", "wait for the first run"],
      NOTIFY_OPTION,
      NOTIFY_BOT_OPTION,
    ],
    specs: [
      VALUE("task", "task"),
      VALUE("project", "project", { group: "where" }),
      FLAG("scratch", "scratch", "where"),
      VALUE("server", "server", { choices: MACHINE_CHOICES }),
      VALUE("role", "role", { choices: [...ROLES] }),
      VALUE("mode", "mode", { choices: RUNTIME_MODES }),
      FLAG("wait", "wait"),
      NOTIFY_FLAG,
      NOTIFY_BOT_FLAG,
      FLAG("json", "json"),
    ],
    required: ["title"],
    max: 1,
    defaults: { json: false, scratch: false, server: HOME, role: "fast_worker", wait: false },
  },
  schedule: {
    prog: "threads schedule",
    usageOptions: [
      "[-h]",
      "[--json]",
      "[--project PROJECT]",
      "[--server {homelab,asus}]",
      "[--wait]",
      "[--list]",
      "[--all]",
      "[--cancel ID]",
      "[--disable ID]",
      "[--enable ID]",
      "[--word]",
    ],
    usagePositionals: ["[id]", "[prompt]", "[schedule]"],
    description:
      "Bind the thread at ID to the file at PROMPT as a T3 scheduled task, titled " +
      "by the file stem. The prompt path resolves against the thread's own project " +
      "workspaceRoot, and an absolute path passes through. The thread binds itself " +
      "with bindToCurrentThread, so the command sends it the exact schedule_task " +
      "arguments; when ID is the thread the command runs in, it calls schedule_task " +
      "there directly instead. --wait polls the task list instead of waiting on the " +
      "thread's own run, and returns at once on the direct path. Re-running the " +
      "same title in the same project updates the task. --list shows tasks bound " +
      "to the current thread, or every task with --all, with their short ids, " +
      "and --cancel deletes one by title or id. --disable pauses " +
      "one by title or id and --enable resumes it; both keep its prompt, schedule, " +
      "title and thread binding and flip enabled only. --word makes the task " +
      "prompt the file stem alone, the wake word a bot's own schedule uses, " +
      "instead of the pointer text.",
    epilog:
      `${SCHEDULE_HELP}. Ex: threads schedule abc12345 ` +
      "notes/schedules/morning-brief.md 09:00.",
    positionals: [
      ["id", "thread to bind, by id prefix with optional machine"],
      ["prompt", "prompt file, relative to the thread project root"],
      ["schedule", "30m, 1h30m, 09:00, mon-fri@09:00, or 2026-12-01T09:00:00+05:30"],
    ],
    options: [
      HELP_OPTION,
      JSON_OPTION,
      [
        "--project PROJECT",
        "project for the prompt file and task; the thread project by default",
      ],
      ["--server {homelab,asus}", "machine holding the thread; homelab is the default"],
      ["--wait", "poll for the task, then report; returns at once on the direct path"],
      ["--list", "list scheduled tasks bound to the current thread"],
      ["--all", "with --list, show tasks for every thread"],
      ["--cancel ID", "delete a task by title, short id, or full id"],
      [
        "--disable ID",
        "pause a task by title, short id, or full id; keeps its prompt, schedule, " +
          "title and thread",
      ],
      [
        "--enable ID",
        "resume a task by title, short id, or full id; keeps its prompt, schedule, " +
          "title and thread",
      ],
      [
        "--word",
        "wake a bot with the word alone: the task prompt is the file stem",
      ],
    ],
    specs: [
      VALUE("project", "project"),
      VALUE("server", "server", { choices: MACHINE_CHOICES }),
      FLAG("wait", "wait"),
      FLAG("list", "list"),
      FLAG("all", "all"),
      VALUE("cancel", "cancel"),
      VALUE("disable", "disable"),
      VALUE("enable", "enable"),
      FLAG("word", "word"),
      FLAG("json", "json"),
    ],
    required: [],
    max: 3,
    defaults: { json: false, wait: false, list: false, all: false, server: HOME, word: false },
  },
  wait: {
    prog: "threads wait",
    usageOptions: ["[-h]", "[--json]", "[--timeout TIMEOUT]"],
    usagePositionals: ["id"],
    description:
      "Wait for a thread's run to finish, then print its last answer. A timeout " +
      "prints the last activity item instead and exits 3.",
    positionals: [ID_OPTION],
    options: [
      HELP_OPTION,
      JSON_OPTION,
      ["--timeout TIMEOUT", "seconds to wait (default 120)"],
    ],
    specs: [
      VALUE("timeout", "timeout", { type: "seconds" }),
      FLAG("json", "json"),
    ],
    required: ["id"],
    max: 1,
    defaults: { json: false, timeout: WAIT_SECONDS },
  },
  read: {
    prog: "threads read",
    usageOptions: ["[-h]", "[--json]", "[--limit LIMIT]", "[--no-toolcalls]", "[--full [C]]"],
    usagePositionals: ["id"],
    description: READ_DESCRIPTION,
    positionals: [ID_OPTION],
    options: [
      HELP_OPTION,
      JSON_OPTION,
      ["--limit LIMIT", "items to print, 100 at most (default 10)"],
      ["--no-toolcalls", "leave out tool calls; keep reasoning and approvals"],
      [
        "--full [C]",
        "do not cut long items: each carries 2000 characters without this, 20000 " +
          "with it bare, or --full=C up to 20000",
      ],
    ],
    specs: [
      VALUE("limit", "limit", { type: "items" }),
      FLAG("no-toolcalls", "noToolcalls"),
      { long: "full", kind: "optional", dest: "full", type: "chars", const: FULL_CHARS },
      FLAG("json", "json"),
    ],
    required: ["id"],
    max: 1,
    defaults: { json: false, noToolcalls: false, limit: 10 },
  },
  send: {
    prog: "threads send",
    usageOptions: ["[-h]", "[--json]", "[--fresh]", "[--wait]", "[--notify-me CMD]", "[--notify-bot BOT]"],
    usagePositionals: ["id", "[message]"],
    description:
      "Send a message and print the thread id. --notify-me CMD registers a one-shot " +
      "completion command and does not wait for the run. --notify-bot BOT registers " +
      "a channel post mentioning BOT instead.",
    positionals: [["id", ""], ["message", "text, or - for stdin"]],
    options: [
      HELP_OPTION,
      JSON_OPTION,
      ["--fresh", "drop the earlier context"],
      ["--wait", "wait for the run"],
      NOTIFY_OPTION,
      NOTIFY_BOT_OPTION,
    ],
    specs: [
      FLAG("fresh", "fresh"),
      FLAG("wait", "wait"),
      NOTIFY_FLAG,
      NOTIFY_BOT_FLAG,
      FLAG("json", "json"),
    ],
    required: ["id"],
    max: 2,
    defaults: { json: false, fresh: false, wait: false },
  },
  "notify-me": {
    prog: "threads notify-me",
    usageOptions: ["[-h]", "[--json]", "[--list]", "[--cancel ID]", "[--notify-bot BOT]"],
    usagePositionals: ["[id]", "..."],
    description:
      "Register CMD to run once when ID's current run finishes. CMD is everything " +
      "after `--`, stored as one shell command string; quote shell syntax as one " +
      "argument. --notify-bot BOT instead registers a channel post mentioning " +
      "BOT in BOT's own channel when the run finishes, with the thread ref and " +
      "a snippet, and takes no CMD. The local watcher writes a 0600 registry under " +
      "~/.pi/agent/.tmp/threads and runs CMD through sh -c with the final message " +
      "on stdin and THREAD_* variables in the environment. A thread already done " +
      "fires once on the next tick. --list shows registrations without their " +
      "commands, and --cancel ID removes one.",
    positionals: [
      ["id", "thread id prefix, with an optional machine"],
      ["command", "-- followed by the shell command to run once"],
    ],
    options: [
      HELP_OPTION,
      JSON_OPTION,
      ["--list", "list registrations"],
      ["--cancel ID", "cancel a registration by id prefix"],
      NOTIFY_BOT_OPTION,
    ],
    specs: [
      FLAG("list", "list"),
      NOTIFY_BOT_FLAG,
      VALUE("cancel", "cancel"),
      FLAG("json", "json"),
    ],
    required: [],
    max: 1,
    remainder: true,
    defaults: { json: false, list: false },
  },
  stop: {
    prog: "threads stop",
    usageOptions: ["[-h]", "[--json]", "[--reason REASON]"],
    usagePositionals: ["id"],
    positionals: [ID_OPTION],
    options: [
      HELP_OPTION,
      JSON_OPTION,
      ["--reason REASON", "why it stopped"],
    ],
    specs: [VALUE("reason", "reason"), FLAG("json", "json")],
    required: ["id"],
    max: 1,
    defaults: { json: false },
  },
  settle: {
    prog: "threads settle",
    usageOptions: ["[-h]", "[--json]", "[--reopen]"],
    usagePositionals: ["id"],
    positionals: [ID_OPTION],
    options: [
      HELP_OPTION,
      JSON_OPTION,
      ["--reopen", "put it back"],
    ],
    specs: [FLAG("reopen", "reopen"), FLAG("json", "json")],
    required: ["id"],
    max: 1,
    defaults: { json: false, reopen: false },
  },
  snooze: {
    prog: "threads snooze",
    usageOptions: ["[-h]", "[--json]"],
    usagePositionals: ["id"],
    description:
      "Snooze a thread with the far-future wake time a launch uses. A scheduled " +
      "run's pointer asks it to run this at the end, because T3 wakes a thread on " +
      "each scheduled message.",
    positionals: [ID_OPTION],
    options: [HELP_OPTION, JSON_OPTION],
    specs: [FLAG("json", "json")],
    required: ["id"],
    max: 1,
    defaults: { json: false },
  },
  inbox: {
    prog: "threads inbox",
    usageOptions: ["[-h]", "[--json]"],
    usagePositionals: ["id"],
    description:
      "Unsnooze a thread, reopening it if settled, so it shows in the user's " +
      "inbox. Launches start snoozed; this is how a thread asks for the user's " +
      "attention.",
    positionals: [ID_OPTION],
    options: [HELP_OPTION, JSON_OPTION],
    specs: [FLAG("json", "json")],
    required: ["id"],
    max: 1,
    defaults: { json: false },
  },
};

function formUsage(form: VerbForm, wide: number): string {
  return formatUsage(form.prog, form.usageOptions, form.usagePositionals, wide);
}

function formHelp(form: VerbForm, wide: number): string {
  const blocks: string[] = [formUsage(form, wide)];
  if (form.description) {
    blocks.push(wrapGreedy(collapseWhitespace(form.description), wide).join("\n"));
  }
  const invocations = [...form.positionals, ...form.options]
    .map(([invocation]) => invocation.length)
    .filter((length) => length > 0);
  const actionMaxLength = Math.max(2, ...invocations) + 2;
  if (form.positionals.length > 0) {
    blocks.push(
      "positional arguments:\n" +
        form.positionals
          .map(([invocation, text]) => formatAction(invocation, text, actionMaxLength, wide))
          .join(""),
    );
  }
  blocks.push(
    "options:\n" +
      form.options
        .map(([invocation, text]) => formatAction(invocation, text, actionMaxLength, wide))
        .join(""),
  );
  if (form.epilog) {
    blocks.push(wrapGreedy(collapseWhitespace(form.epilog), wide).join("\n"));
  }
  return (
    blocks.join("\n\n").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "") + "\n"
  );
}

function formFor(prog: string): VerbForm {
  const form = FORMS[prog];
  if (!form) throw new Error(`no form for ${prog}`);
  return form;
}

const VERB_FORMS = ["ps", "activity", "projects", "start", "schedule", "wait", "read", "send", "notify-me", "stop", "settle", "snooze", "inbox"];

function pyFloat(text: string): number | null {
  const cleaned = text.trim().replace(/_/g, "");
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(cleaned)) return null;
  return Number(cleaned);
}

function convertValue(
  spec: OptSpec,
  flag: string,
  text: string,
  fail: (message: string) => never,
): unknown {
  if (spec.choices) {
    if (!spec.choices.includes(text)) {
      fail(
        `argument ${flag}: invalid choice: '${text}' (choose from ${spec.choices
          .map((choice) => `'${choice}'`)
          .join(", ")})`,
      );
    }
    return text;
  }
  try {
    switch (spec.type) {
      case "positive":
        return pythonInt(text, "positive", null, flag);
      case "items":
        return pythonInt(text, "activity_items", READ_ITEMS, flag);
      case "chars":
        return pythonInt(text, "chars", FULL_CHARS, flag);
      case "seconds": {
        const value = pyFloat(text);
        if (value === null) fail(`argument ${flag}: invalid seconds value: '${text}'`);
        if (!(value! > 0)) fail(`argument ${flag}: must be more than 0`);
        return value;
      }
      default:
        return text;
    }
  } catch (error) {
    if (error !== null && typeof error === "object" && "message" in (error as Record<string, unknown>)) {
      fail((error as { message: string }).message);
    }
    throw error;
  }
}

function parseVerbForm(form: VerbForm, tail: string[]): ParsedVerb {
  const fail = (message: string): never => {
    throw new ArgError(message, "verb", form.prog);
  };
  const values: Record<string, unknown> = { ...form.defaults };
  const positionals: string[] = [];
  const command: string[] = [];
  const extras: string[] = [];
  const seenGroup: Record<string, string> = {};
  const longs = [...form.specs.map((spec) => spec.long), "help"];
  let i = 0;
  let endOfOptions = false;
  while (i < tail.length) {
    const token = tail[i]!;
    if (form.remainder && positionals.length >= 1) {
      // REMAINDER: the rest is the command, with one leading separator eaten.
      const rest = tail.slice(i);
      if (rest[0] === "--") rest.shift();
      command.push(...rest);
      break;
    }
    if (!endOfOptions && token === "--") {
      endOfOptions = true;
      i++;
      continue;
    }
    if (!endOfOptions && token.startsWith("--") && token.length > 2) {
      const eq = token.indexOf("=");
      const head = eq < 0 ? token : token.slice(0, eq);
      const matched = matchLong(head, longs);
      if (matched === null) {
        extras.push(token);
        i++;
        continue;
      }
      if (matched === "help") {
        if (eq >= 0) fail(`argument -h/--help: ignored explicit argument '${token.slice(eq + 1)}'`);
        return { values, positionals, command, help: true };
      }
      const spec = form.specs.find((item) => item.long === matched)!;
      const flag = `--${matched}`;
      const explicit = eq < 0 ? null : token.slice(eq + 1);
      if (spec.kind === "flag") {
        if (explicit !== null) fail(`argument ${flag}: ignored explicit argument '${explicit}'`);
        if (spec.group !== undefined) noteGroup(spec.group, flag);
        values[spec.dest] = true;
      } else if (spec.kind === "value") {
        let text = explicit;
        if (text === null) {
          const next = tail[i + 1];
          if (next === undefined || looksLikeOption(next)) {
            fail(`argument ${flag}: expected one argument`);
          }
          text = next!;
          i++;
        }
        if (spec.group !== undefined) noteGroup(spec.group, flag);
        values[spec.dest] = convertValue(spec, flag, text, fail);
      } else {
        let text = explicit;
        if (text === null) {
          const next = tail[i + 1];
          if (next !== undefined && !looksLikeOption(next)) {
            text = next;
            i++;
          }
        }
        values[spec.dest] = text === null ? spec.const ?? null : convertValue(spec, flag, text, fail);
      }
      i++;
      continue;
    }
    if (!endOfOptions && token.startsWith("-") && token.length > 1 && !/^-\d/.test(token)) {
      if (isHelpToken(token)) return { values, positionals, command, help: true };
      extras.push(token);
      i++;
      continue;
    }
    if (positionals.length < form.max) positionals.push(token);
    else extras.push(token);
    i++;
  }
  if (positionals.length < form.required.length) {
    fail(
      `the following arguments are required: ${form.required
        .slice(positionals.length)
        .join(", ")}`,
    );
  }
  if (extras.length > 0) {
    throw new ArgError(`unrecognized arguments: ${extras.join(" ")}`, "top", "threads");
  }
  return { values, positionals, command, help: false };

  function noteGroup(group: string, flag: string): void {
    const other = seenGroup[group];
    if (other !== undefined) fail(`argument ${flag}: not allowed with argument ${other}`);
    seenGroup[group] = flag;
  }
}

type Parsed =
  | { help: string }
  | {
      verb: string;
      form: string;
      values: Record<string, unknown>;
      positionals: string[];
      command: string[];
    };

interface ParsedPs {
  json: boolean;
  project?: string;
  limit?: number;
  search?: string;
  includeSettled: boolean;
}

interface ParsedRead {
  json: boolean;
  id: string;
  limit: number;
  noToolcalls: boolean;
  full: number | null;
}

function parseThreads(argv: string[]): Parsed {
  const failTop = (message: string): never => {
    throw new ArgError(message, "top", "threads");
  };
  if (argv.length > 0 && isHelpToken(argv[0]!)) return { help: "top" };
  let json = false;
  const leadingExtras: string[] = [];
  let at = 0;
  while (at < argv.length) {
    const token = argv[at]!;
    if (token === "--json") {
      json = true;
      at++;
      continue;
    }
    if (token === "--") {
      at++;
      break;
    }
    if (token.startsWith("-") && token.length > 1) {
      leadingExtras.push(token);
      at++;
      continue;
    }
    break;
  }
  const rest = argv.slice(at);
  if (rest.length === 0) failTop("the following arguments are required: command");
  const verb = rest[0]!;
  if (!VERB_FORMS.includes(verb)) {
    failTop(
      `argument command: invalid choice: '${verb}' (choose from ${VERB_FORMS.map((name) => `'${name}'`).join(", ")})`,
    );
  }
  const tail = rest.slice(1);
  if (verb === "projects") {
    // The projects subparser: its own flags, then a sub-verb of its own.
    const form = formFor("projects");
    let index = 0;
    let subJson = json;
    const extras: string[] = [...leadingExtras];
    while (index < tail.length) {
      const token = tail[index]!;
      if (token === "--") {
        index++;
        break;
      }
      if (isHelpToken(token)) return { help: "projects" };
      if (token.startsWith("--") && token.length > 2) {
        const eq = token.indexOf("=");
        const matched = matchLong(eq < 0 ? token : token.slice(0, eq), ["json", "help"]);
        if (matched === "help") {
          if (eq >= 0) {
            throw new ArgError(
              `argument -h/--help: ignored explicit argument '${token.slice(eq + 1)}'`,
              "verb",
              form.prog,
            );
          }
          return { help: "projects" };
        }
        if (matched === "json") {
          if (eq >= 0) {
            throw new ArgError(
              `argument --json: ignored explicit argument '${token.slice(eq + 1)}'`,
              "verb",
              form.prog,
            );
          }
          subJson = true;
          index++;
          continue;
        }
      }
      if (token.startsWith("-") && token.length > 1) {
        extras.push(token);
        index++;
        continue;
      }
      break;
    }
    const after = tail.slice(index);
    if (after.length === 0) {
      if (extras.length > 0) failTop(`unrecognized arguments: ${extras.join(" ")}`);
      return { verb, form: "projects", values: { json: subJson }, positionals: [], command: [] };
    }
    const sub = after[0]!;
    if (!["list", "add", "remove"].includes(sub)) {
      throw new ArgError(
        `argument project_command: invalid choice: '${sub}' (choose from 'list', 'add', 'remove')`,
        "verb",
        form.prog,
      );
    }
    const subForm = formFor(`projects ${sub}`);
    const parsed = parseVerbForm(subForm, after.slice(1));
    if (parsed.help) return { help: `projects ${sub}` };
    if (extras.length > 0) failTop(`unrecognized arguments: ${extras.join(" ")}`);
    parsed.values.json = Boolean(parsed.values.json) || subJson;
    return {
      verb,
      form: `projects ${sub}`,
      values: parsed.values,
      positionals: parsed.positionals,
      command: parsed.command,
    };
  }
  if (verb !== "ps" && verb !== "read" && leadingExtras.length > 0) {
    failTop(`unrecognized arguments: ${leadingExtras.join(" ")}`);
  }
  const form = formFor(verb);
  const parsed = parseVerbForm(form, tail);
  if (parsed.help) return { help: verb };
  if (leadingExtras.length > 0) failTop(`unrecognized arguments: ${leadingExtras.join(" ")}`);
  parsed.values.json = Boolean(parsed.values.json) || json;
  return { verb, form: verb, values: parsed.values, positionals: parsed.positionals, command: parsed.command };
}

function helpFor(name: string, wide: number): string {
  if (name === "top") return topHelp(wide);
  return formHelp(formFor(name), wide);
}

function argErrorText(error: ArgError, wide: number): string {
  const usage = error.usage === "top" ? topUsage(wide) : formUsage(formFor(nameOfProg(error.prog)), wide);
  return `${usage}\n${error.prog}: error: ${error.message}`;
}

function nameOfProg(prog: string): string {
  return prog.replace(/^threads /, "");
}
/* The MCP streamable-HTTP transport. One handshake per tool call, the way
 * t3mcp.run_mcp opens a session of its own for every call. */

interface McpEntry {
  name: string;
  url: string;
  token: string;
  tokenSource: string;
}

function configPath(): string {
  return path.join(os.homedir(), ".pi", "user", "t3mcp", "config.json");
}

function homeEntry(): McpEntry {
  const file = configPath();
  let config: unknown;
  try {
    config = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") config = {};
    else throw new Failure(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new Failure(`${file} is not a t3mcp config`);
  }
  let entry = config as Record<string, unknown>;
  if (!("token" in entry) && !("url" in entry)) {
    const servers = entry.servers;
    const home = typeof servers === "object" && servers !== null ? (servers as Record<string, unknown>)[HOME] : null;
    entry = (typeof home === "object" && home !== null ? home : {}) as Record<string, unknown>;
  }
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw new Failure(`${file} has a ${HOME} entry that is not an object`);
  }
  const url = entry.url;
  const resolvedUrl = url === undefined || url === "" ? DEFAULT_URL : url;
  if (typeof resolvedUrl !== "string") throw new Failure(`${file} has a ${HOME} url that is not text`);
  const token = entry.token;
  if (typeof token !== "string" || !token) {
    throw new Failure(`${file} has no token for ${resolvedUrl}; a T3 MCP bearer token belongs there`);
  }
  return { name: HOME, url: resolvedUrl, token, tokenSource: "config" };
}

function threadEntry(): McpEntry | null {
  const url = envValue("T3_MCP_URL");
  const token = envValue("T3_MCP_BEARER_TOKEN");
  if (!url || !token) return null;
  return { name: "thread", url: url.endsWith("/mcp") ? url.slice(0, -4) : url, token, tokenSource: "thread" };
}

function expiredMessage(entry: McpEntry): string {
  if (entry.tokenSource === "thread") {
    return "the thread's own MCP token was refused; a new run gets a fresh one";
  }
  return `the session for ${entry.name} was refused; the bearer token in ${configPath()} may have expired`;
}

async function postMcp(url: string, body: unknown, token: string, session: string | null): Promise<{ status: number; headers: Headers; text: string }> {
  const headers: Record<string, string> = {
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  };
  if (session) headers["mcp-session-id"] = session;
  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

function pickPayload(text: string): { result?: unknown; error?: { code?: unknown; message?: unknown } } {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed) as { result?: unknown; error?: { code?: unknown; message?: unknown } };
  for (const line of trimmed.split("\n")) {
    const clean = line.startsWith(":") ? "" : line.replace(/^data:\s?/, "").trim();
    if (!clean || !clean.startsWith("{")) continue;
    try {
      return JSON.parse(clean) as { result?: unknown; error?: { code?: unknown; message?: unknown } };
    } catch {
      // Later events may parse instead.
    }
  }
  throw new Failure("the MCP server answered with something that is not JSON");
}

function renderContent(result: Record<string, unknown>): string {
  const parts: string[] = [];
  const content = Array.isArray(result.content) ? result.content : [];
  for (const item of content) {
    if (typeof item !== "object" || item === null) continue;
    const entry = item as Record<string, unknown>;
    if (entry.type === "text") parts.push(typeof entry.text === "string" ? entry.text : "");
    else if (entry.type === "image") {
      const size = typeof entry.data === "string" ? Math.floor((entry.data.length * 3) / 4) : 0;
      parts.push(`[${entry.mimeType} image, about ${size} bytes, omitted]`);
    } else parts.push(`[${String(entry.type)} content omitted]`);
  }
  if (result.structuredContent !== undefined && result.structuredContent !== null && parts.length === 0) {
    parts.push(JSON.stringify(result.structuredContent, null, 2));
  }
  return parts.join("\n");
}

function messageOf(text: string): string {
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      const record = body as Record<string, unknown>;
      const message = record.message ?? record.error;
      if (message) {
        const code = record.code;
        return code === undefined || code === null ? String(message) : `${code}: ${message}`;
      }
    }
  } catch {
    // Not JSON; fall through to the plain text.
  }
  return oneLine(text) || "no message";
}

async function toolCall(entry: McpEntry, tool: string, args: Record<string, unknown>): Promise<unknown> {
  const endpoint = `${entry.url.replace(/\/$/, "")}/mcp`;
  let session: string | null = null;
  try {
    const init = await postMcp(
      endpoint,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "custom-tooling", version: "1" },
        },
      },
      entry.token,
      null,
    );
    if (init.status === 401) throw new Failure(expiredMessage(entry));
    if (init.status === 403) {
      throw new Failure(
        `${entry.name} refused the call (403). Linked environments may be off on that machine (Settings, Labs).`,
      );
    }
    if (init.status < 200 || init.status >= 300) {
      throw new Failure(`${entry.name} MCP call failed: ${init.status} ${oneLine(init.text).slice(0, 200)}`);
    }
    const found = init.headers.get("mcp-session-id");
    if (found) session = found;
    const parsed = pickPayload(init.text) as { result?: unknown; error?: { code?: unknown; message?: unknown } };
    if (parsed.error !== undefined) {
      throw new Failure(`${entry.name} MCP call failed: ${parsed.error?.code}: ${parsed.error?.message}`);
    }
    await postMcp(endpoint, { jsonrpc: "2.0", method: "notifications/initialized" }, entry.token, session);
    const called = await postMcp(
      endpoint,
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } },
      entry.token,
      session,
    );
    if (called.status === 401) throw new Failure(expiredMessage(entry));
    if (called.status === 403) {
      throw new Failure(
        `${entry.name} refused the call (403). Linked environments may be off on that machine (Settings, Labs).`,
      );
    }
    if (called.status < 200 || called.status >= 300) {
      throw new Failure(`${entry.name} MCP call failed: ${called.status} ${oneLine(called.text).slice(0, 200)}`);
    }
    const answer = pickPayload(called.text);
    if (answer.error !== undefined && answer.error !== null) {
      throw new Failure(`${entry.name} MCP call failed: ${answer.error?.code}: ${answer.error?.message}`);
    }
    const result = answer.result as Record<string, unknown>;
    if (typeof result !== "object" || result === null) {
      throw new Failure(`${entry.name} MCP call failed: the tool answer was malformed`);
    }
    if (result.isError) throw new Failure(`${tool}: ${messageOf(renderContent(result))}`);
    const content = renderContent(result);
    try {
      return JSON.parse(content);
    } catch {
      return result.structuredContent !== undefined && result.structuredContent !== null
        ? result.structuredContent
        : content;
    }
  } catch (error) {
    if (error instanceof Failure) throw error;
    const detail = error instanceof Error ? error.message : String(error ?? "");
    if (/forbidden/i.test(detail)) throw new Failure(`${entry.name} refused the call: ${detail}`);
    throw new Failure(`${entry.name} MCP call failed: ${oneLine(detail).slice(0, 300)}`);
  } finally {
    if (session) {
      try {
        await fetch(`${entry.url.replace(/\/$/, "")}/mcp`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${entry.token}`, "mcp-session-id": session },
        });
      } catch {
        // The session ends with the calls; a goodbye failure changes nothing.
      }
    }
  }
}

function notLinked(label: string): Failure {
  return new Failure(`${label} is not linked to ${HOME}; ${LINK_HELP}`);
}

interface Route {
  name: string;
  entry: McpEntry | null;
  env: string | null;
}

function argsFor(env: string | null, tool: string, args: Record<string, unknown>): Record<string, unknown> {
  if (!env || NO_ENV_TOOLS.has(tool)) return args;
  if ("environmentId" in args) return args;
  return { ...args, environmentId: env };
}

async function callOn(entry: McpEntry, tool: string, args: Record<string, unknown>, env: string | null): Promise<unknown> {
  return toolCall(entry, tool, argsFor(env, tool, args));
}

/* The thread model. */

function label(machine: string, threadId: string): string {
  return `${machine}/${short(threadId)}`;
}

function table(rows: Array<Array<unknown>>): string[] {
  if (rows.length === 0) return [];
  const widths = (rows[0] as unknown[]).map((_, index) => Math.max(...rows.map((row) => [...String(row[index])].length)));
  return rows.map((row) =>
    row.map((part, index) => String(part).padEnd(widths[index]!)).join("  ").replace(/\s+$/, ""),
  );
}

const WORKING_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

function modelOf(thread: Record<string, unknown>): string {
  const provider = thread.providerInstanceId;
  const model = thread.model;
  if (provider && model) return `${provider}/${model}`;
  return (provider as string) || "-";
}

function isWorking(thread: Record<string, unknown>): boolean {
  return typeof thread.status === "string" && WORKING_STATUSES.has(thread.status);
}

function stateOf(thread: Record<string, unknown>): string {
  if (thread.settled) return "settled";
  if (isWorking(thread)) return "working";
  if (thread.snoozed) return "snoozed";
  return "inbox";
}

/** Pending background tasks on a thread, as a count. The list payload may
 * carry the count itself or the tasks; either reads the same here. */
function pendingCount(thread: Record<string, unknown>): number {
  const pending = thread.pendingBackgroundTasks;
  if (typeof pending === "number" && Number.isFinite(pending)) return Math.max(0, Math.trunc(pending));
  if (Array.isArray(pending)) return pending.length;
  return 0;
}

function stateCell(thread: Record<string, unknown>): string {
  const state = stateOf(thread);
  const pending = pendingCount(thread);
  return pending > 0 ? `${state} (${pending} pending)` : state;
}

function projectsOf(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  const projects = Array.isArray(payload.projects) ? payload.projects : [];
  return projects.filter(
    (project) => typeof project === "object" && project !== null && !(project as Record<string, unknown>).deletedAt && !(project as Record<string, unknown>).archivedAt,
  ) as Array<Record<string, unknown>>;
}

function pickProject(
  projects: Array<Record<string, unknown>>,
  query: string,
  machine: string,
): { project?: Record<string, unknown>; problem?: string } {
  let needle = query.trim().toLowerCase();
  if (needle.endsWith("/") && needle !== "/") needle = needle.slice(0, -1);
  const exact = (project: Record<string, unknown>): boolean => {
    if (String(project.title || "").trim().toLowerCase() === needle) return true;
    const root = String(project.workspaceRoot || "").replace(/\/+$/, "").toLowerCase();
    return !!root && root === needle.replace(/\/+$/, "");
  };
  const matches = projects.filter(
    (project) =>
      String(project.title || "").toLowerCase().includes(needle) ||
      String(project.workspaceRoot || "").toLowerCase().includes(needle),
  );
  const exactMatches = matches.filter(exact);
  if (exactMatches.length === 1) return { project: exactMatches[0] };
  if (matches.length === 1) return { project: matches[0] };
  if (matches.length === 0) {
    return {
      problem:
        `no project on ${machine} matches ${pyRepr(query)}; it has:\n` +
        projects.map((project) => `  ${project.title}  ${project.workspaceRoot}`).join("\n"),
    };
  }
  return {
    problem:
      `${matches.length} projects on ${machine} match ${pyRepr(query)}:\n` +
      matches.map((project) => `  ${project.title}  ${project.workspaceRoot}`).join("\n") +
      "\npass more of the name or path",
  };
}

function durationText(milliseconds: number): string {
  let seconds = Math.max(0, Math.floor(Number(milliseconds))) / 1000;
  seconds = Math.floor(seconds);
  const parts: string[] = [];
  const units: Array<[string, number]> = [["d", 86400], ["h", 3600], ["m", 60], ["s", 1]];
  for (const [unit, size] of units) {
    if (seconds >= size) {
      parts.push(`${Math.floor(seconds / size)}${unit}`);
      seconds %= size;
    }
  }
  return parts.join("") || "0s";
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function weekdaysText(days: number[] | null | undefined): string {
  const ordered = [...new Set(days || [])].sort((a, b) => a - b);
  if (ordered.length === 0 || ordered.length === 7) return "daily";
  if (ordered.length === 5 && ordered.join(",") === "1,2,3,4,5") return "weekdays";
  if (ordered.length === 2 && ordered.join(",") === "0,6") return "weekends";
  const parts: string[] = [];
  let index = 0;
  while (index < ordered.length) {
    let end = index;
    while (end + 1 < ordered.length && ordered[end + 1] === ordered[end]! + 1) end++;
    if (end - index >= 2) {
      parts.push(`${WEEKDAYS[ordered[index]!]!}-${WEEKDAYS[ordered[end]!]!}`);
      index = end + 1;
    } else {
      parts.push(WEEKDAYS[ordered[index]!]!);
      index++;
    }
  }
  return parts.join(",");
}

function scheduleText(schedule: Record<string, unknown>): string {
  const kind = schedule.type;
  if (kind === "interval") return `every ${durationText(Number(schedule.everyMs) || 0)}`;
  if (kind === "fixed_time") return `${weekdaysText(schedule.weekdays as number[] | undefined)} ${schedule.timeOfDay || "?"}`;
  if (kind === "once") return `once ${schedule.runAt || "?"}`;
  if (kind === "webhook") return "webhook";
  return (kind as string) || "?";
}

function momentOf(iso: unknown): number | null {
  if (typeof iso !== "string" || !iso) return null;
  const millis = Date.parse(iso.replace(/Z/g, "+00:00"));
  return Number.isNaN(millis) ? null : millis;
}

function relativeTime(iso: unknown): string {
  const when = momentOf(iso);
  if (when === null) return "?";
  const seconds = (when - Date.now()) / 1000;
  if (seconds <= 0) return "due";
  if (seconds >= 86400) return `${Math.floor(seconds / 86400)}d`;
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)}m`;
  return "<1m";
}

function scheduleCell(task: Record<string, unknown> | null | undefined): string {
  if (!task) return "-";
  const text = scheduleText((task.schedule as Record<string, unknown>) || {});
  if (typeof task.prompt === "string" && task.prompt.includes("threads schedule is still setting up this task")) {
    return `${text} (setup failed)`;
  }
  if (task.blockedByPolicy) return `${text} (blocked)`;
  if (!(task.enabled ?? true)) return `${text} (paused)`;
  const marks: string[] = [];
  if (task.lastRunStatus === "failed") marks.push("failed");
  if (task.nextRunAt) {
    const distance = relativeTime(task.nextRunAt);
    marks.push(distance === "due" ? "due" : `in ${distance}`);
  }
  return marks.length > 0 ? `${text} (${marks.join(", ")})` : text;
}

function itemLine(item: Record<string, unknown>): string {
  const kind = String(item.type || "item");
  const name = kind === "user_message" ? "user" : kind === "assistant_message" ? "assistant" : kind;
  const text = String(item.text ?? item.title ?? "").trim();
  return `${name}: ${text}${item.textTruncated ? " [...]" : ""}`;
}


function ambiguous(machine: string, prefix: string, matches: Array<Record<string, unknown>>, verb: string): string {
  let width = SHORT;
  const longest = Math.max(...matches.map((thread) => [...tail(String(thread.threadId))].length));
  while (
    width < longest &&
    new Set(matches.map((thread) => short(String(thread.threadId), width))).size < matches.length
  ) {
    width++;
  }
  const candidates = matches.map((thread) => short(String(thread.threadId), width));
  const lines = [`${matches.length} threads on ${machine} match ${prefix}:`];
  matches.slice(0, 10).forEach((thread, index) => {
    lines.push(`  ${machine}/${candidates[index]}  ${thread.title || "(untitled)"}`);
  });
  if (candidates.length > 10) lines.push(`  and ${candidates.length - 10} more`);
  lines.push(`rerun as: custom-tooling threads ${verb} ${machine}/${candidates[0]}${verb === "send" ? " -" : ""}`);
  return lines.join("\n");
}

async function threadsOf(
  entry: McpEntry,
  args: Record<string, unknown>,
  limit?: number,
): Promise<Record<string, unknown>> {
  const threads: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  let cursor: unknown = null;
  let merged: Record<string, unknown> | null = null;
  for (;;) {
    const query: Record<string, unknown> = { ...args };
    if (cursor !== null && cursor !== undefined) query.cursor = cursor;
    const page = (await toolCall(entry, "t3_thread_list", argsFor(null, "t3_thread_list", query))) as Record<string, unknown>;
    if (merged === null) merged = { ...page };
    for (const thread of (page.threads as Array<Record<string, unknown>>) || []) {
      if (seen.has(String(thread.threadId))) continue;
      seen.add(String(thread.threadId));
      threads.push(thread);
    }
    if (limit !== undefined && threads.length >= limit) break;
    cursor = page.nextCursor;
    if (cursor === null || cursor === undefined) break;
  }
  merged!["threads"] = limit !== undefined ? threads.slice(0, limit) : threads;
  merged!["nextCursor"] = null;
  merged!["total"] = (merged!["threads"] as unknown[]).length;
  return merged!;
}

async function allThreads(entry: McpEntry, env: string | null): Promise<Array<Record<string, unknown>>> {
  const payload = await threadsOf(entry, argsFor(env, "t3_thread_list", { allProjects: true, includeSubagents: true, limit: 100 }));
  return (payload.threads as Array<Record<string, unknown>>) || [];
}

async function projectsOn(entry: McpEntry, env: string | null): Promise<Array<Record<string, unknown>>> {
  const projects: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  let cursor: unknown = null;
  for (;;) {
    const query: Record<string, unknown> = { limit: 100 };
    if (cursor !== null && cursor !== undefined) query.cursor = cursor;
    const page = (await callOn(entry, "t3_project_list", query, env)) as Record<string, unknown>;
    for (const project of (page.projects as Array<Record<string, unknown>>) || []) {
      if (seen.has(String(project.id))) continue;
      seen.add(String(project.id));
      projects.push(project);
    }
    cursor = page.nextCursor;
    if (cursor === null || cursor === undefined) return projects;
  }
}

async function resolveOn(
  entry: McpEntry,
  env: string | null,
  machine: string,
  prefix: string,
  verb: string,
): Promise<{ thread?: Record<string, unknown>; problem?: Problem; miss?: boolean }> {
  const wanted = prefix.startsWith("mcp:") ? prefix.slice(4) : prefix;
  const matches = (await allThreads(entry, env)).filter(
    (thread) => bare(String(thread.threadId)).startsWith(wanted) || tail(String(thread.threadId)).startsWith(wanted),
  );
  if (matches.length === 0) return { miss: true };
  if (matches.length > 1) return { problem: new Problem(ambiguous(machine, wanted, matches, verb)) };
  return { thread: matches[0] };
}

/* ps */

interface FetchAnswer {
  problem?: Problem;
  page?: Record<string, unknown>;
  titles?: Record<string, string>;
}

async function fetchThreads(
  name: string,
  entry: McpEntry,
  env: string | null,
  opts: ParsedPs,
): Promise<FetchAnswer> {
  const pageSize = opts.limit !== undefined ? Math.min(opts.limit, 100) : 100;
  const args: Record<string, unknown> = { limit: pageSize, includeSubagents: false };
  if (!opts.includeSettled) args.settled = false;
  if (opts.search) args.titleContains = opts.search;

  let projects: Array<Record<string, unknown>> = [];
  let titleError: string | null = null;
  try {
    projects = await projectsOn(entry, env);
  } catch (error) {
    if (opts.project !== undefined) throw error;
    projects = [];
    titleError = error instanceof Failure ? error.message : String(error ?? "");
  }
  const titles: Record<string, string> = {};
  for (const project of projects) {
    if (!(project as Record<string, unknown>).deletedAt) titles[String(project.id)] = String(project.title || "");
  }
  const routed = argsFor(env, "t3_thread_list", args);
  if (opts.project === undefined) {
    routed.allProjects = true;
  } else {
    const live = projectsOf({ projects });
    const { project, problem } = pickProject(live, opts.project, name);
    if (problem !== undefined) return { problem: new Problem(problem) };
    routed.projectId = project!.id;
  }
  const page = await threadsOf(entry, routed, opts.limit);
  let scheduled: Array<Record<string, unknown>> = [];
  let scheduledError: string | null = null;
  const taskArgs: Record<string, unknown> = {};
  if (typeof routed.projectId === "string") taskArgs.projectId = routed.projectId;
  try {
    const payload = (await callOn(entry, "list_scheduled_tasks", taskArgs, env)) as Record<string, unknown>;
    scheduled = (payload.tasks as Array<Record<string, unknown>>) || [];
  } catch (error) {
    scheduledError = error instanceof Failure ? error.message : String(error ?? "");
  }
  page["scheduledTasks"] = scheduled;
  if (titleError !== null) page["projectError"] = titleError;
  if (scheduledError !== null) page["scheduledError"] = scheduledError;
  return { page, titles };
}

async function commandPs(opts: ParsedPs, stderr: string[], cache: RoutesCache): Promise<{ text: string; exitCode: number }> {
  if (opts.project !== undefined && !opts.project.trim()) {
    throw new Usage("--project needs a name or path");
  }
  const states = await loadRoutes(cache);
  const routes = states.filter((route) => route.entry !== null) as Array<{ name: string; entry: McpEntry; env: string | null }>;
  const answers = await Promise.all(
    routes.map(async (route) => {
      try {
        return { name: route.name, answer: await fetchThreads(route.name, route.entry, route.env, opts) } as const;
      } catch (error) {
        if (error instanceof Failure) return { name: route.name, answer: error } as const;
        const detail = error instanceof Error ? `${error.constructor.name}: ${error.message}` : String(error ?? "");
        return { name: route.name, answer: new Failure(detail) } as const;
      }
    }),
  );

  const found: Array<[string, string, Record<string, unknown>, Record<string, string>]> = [];
  const problems: Array<[string, string, string, string, string, string]> = [];
  const payload: Record<string, unknown> = {};
  const misses: string[] = [];
  const scheduled = new Map<string, Record<string, unknown>>();
  let answered = false;
  for (const { name, answer } of answers) {
    if (answer instanceof Failure) {
      payload[name] = { error: answer.message };
      problems.push([name, "no answer", "-", "", "", "-"]);
      continue;
    }
    if (answer.problem) {
      payload[name] = { error: answer.problem.message };
      misses.push(answer.problem.message);
      problems.push([name, "no project", "-", "", "", "no match"]);
      continue;
    }
    const page = answer.page!;
    payload[name] = page;
    if (page.projectError) stderr.push(`threads: ${name}: project titles unavailable: ${page.projectError}`);
    if (page.scheduledError) stderr.push(`threads: ${name}: schedules unavailable: ${page.scheduledError}`);
    for (const task of (page.scheduledTasks as Array<Record<string, unknown>>) || []) {
      if (task.boundThreadId) scheduled.set(`${name}\n${bare(String(task.boundThreadId))}`, task);
    }
    answered = true;
    for (const thread of (page.threads as Array<Record<string, unknown>>) || []) {
      found.push([String(thread.updatedAt || ""), name, thread, answer.titles!]);
    }
  }
  for (const state of states) {
    if (state.entry === null) {
      problems.push([state.name, "not linked", "-", "", "", LINK_HELP]);
      payload[state.name] = { error: notLinked(state.name).message };
    }
  }
  found.sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0));
  const sliced = opts.limit !== undefined ? found.slice(0, opts.limit) : found;
  const rows: Array<[string, string, string, string, string, string]> = sliced.map(([_, name, thread, titles]) => [
    label(name, String(thread.threadId)),
    stateCell(thread),
    scheduleCell(scheduled.get(`${name}\n${bare(String(thread.threadId))}`)),
    titles[String(thread.projectId)] || "-",
    modelOf(thread),
    String(thread.title || "(untitled)"),
  ]);
  for (const problem of problems) rows.push(problem);
  const failed = answers.some(({ answer }) => answer instanceof Failure);
  if (misses.length > 0 && !answered && !failed) {
    if (opts.json) return { text: JSON.stringify(payload, null, 2), exitCode: 2 };
    throw new Usage(misses.join("\n\n"));
  }
  if (opts.json) return { text: JSON.stringify(payload, null, 2), exitCode: answered ? 0 : 1 };
  for (const { answer } of answers) {
    if (answer instanceof Failure) stderr.push(`threads: ${answer.message}`);
    else if ((answer as FetchAnswer).problem) stderr.push(`threads: ${(answer as FetchAnswer).problem!.message}`);
  }
  const lines = table(rows);
  if (!answered) return { text: lines.join("\n"), exitCode: 1 };
  if (found.length === 0) {
    const empty = opts.includeSettled ? "no threads" : "no unsettled threads";
    lines.push(opts.project ? `${empty} in ${opts.project}` : empty);
  }
  return { text: lines.join("\n"), exitCode: 0 };
}

export interface RoutesCache {
  base?: McpEntry;
  ids?: Record<string, string>;
  home?: McpEntry;
  links?: Record<string, string>;
}

async function loadRoutes(cache: RoutesCache): Promise<Route[]> {
  if (cache.base === undefined || cache.ids === undefined) {
    const self = threadEntry() ?? homeEntry();
    const base = self.tokenSource === "thread" ? { ...self, name: HOME } : self;
    const ids: Record<string, string> = {};
    try {
      const payload = (await toolCall(base, "t3_environment_links", {})) as Record<string, unknown>;
      for (const link of (payload.links as Array<Record<string, unknown>>) || []) {
        if (link.label && link.environmentId) ids[String(link.label)] = String(link.environmentId);
      }
    } catch (error) {
      if (error instanceof Failure) throw error;
      throw new Failure(`${HOME} MCP call failed: ${error instanceof Error ? error.message : String(error ?? "")}`);
    }
    cache.base = base;
    cache.ids = ids;
  }
  const base = cache.base;
  const ids = cache.ids;
  return ids[PEER]
    ? [
        { name: HOME, entry: base, env: null },
        { name: PEER, entry: { ...base, name: PEER }, env: ids[PEER]! },
      ]
    : [
        { name: HOME, entry: base, env: null },
        { name: PEER, entry: null, env: null },
      ];
}

function routeTarget(target: string, entries: Route[]): { tries: Array<Route & { prefix: string }>; fixed: boolean } {
  const [machine, prefix] = splitThreadRef(target);
  const known = new Map(entries.filter((entry) => entry.entry !== null).map((entry) => [entry.name, entry]));
  if (machine !== null) {
    const hit = known.get(machine);
    if (hit?.entry) return { tries: [{ ...hit, prefix }], fixed: true };
    throw notLinked(machine);
  }
  if (prefix.includes("/")) {
    const head = prefix.split("/", 1)[0]!;
    throw new Usage(`${head} is not a machine threads drives; use homelab or asus`);
  }
  return { tries: entries.filter((entry) => entry.entry !== null).map((entry) => ({ ...entry, prefix })) as Array<Route & { prefix: string }>, fixed: false };
}

async function onReadAgent(
  target: string,
  verb: string,
  action: (entry: McpEntry, env: string | null, machine: string, thread: Record<string, unknown>) => Promise<unknown>,
  cache: RoutesCache,
): Promise<{ machine: string; thread: Record<string, unknown>; value: unknown }> {
  const states = await loadRoutes(cache);
  const { tries, fixed } = routeTarget(target, states);
  const problems: string[] = [];
  let failed = false;
  for (const { name, entry, env, prefix } of tries) {
    let answer: unknown;
    try {
      const resolved = await resolveOn(entry!, env, name, prefix, verb);
      if (resolved.problem) throw new Usage(resolved.problem.message);
      if (resolved.miss || !resolved.thread) {
        problems.push(`no thread on ${name} matches ${prefix}`);
        continue;
      }
      try {
        answer = await action(entry!, env, name, resolved.thread);
      } catch (error) {
        if (error instanceof Failure) throw new Failed(new Failure(`${name}: ${error.message}`));
        throw new Failed(
          new Failure(`${name} failed: ${oneLine(error instanceof Error ? `${error.constructor.name}: ${error.message}` : String(error ?? ""))}`),
        );
      }
      return { machine: name, thread: resolved.thread, value: answer };
    } catch (error) {
      if (error instanceof Failed) throw error.error;
      if (error instanceof Usage) throw error;
      if (error instanceof Failure) {
        if (fixed) throw error;
        failed = true;
        problems.push(error.message);
        continue;
      }
      throw error;
    }
  }
  if (failed) throw new Failure(problems.join("\n"));
  throw new Usage(problems.join("\n"));
}

async function commandRead(opts: ParsedRead, stdin: string | undefined, cache: RoutesCache): Promise<{ text: string; exitCode: number }> {
  let id = opts.id;
  if (id === "-") id = (stdin ?? "").trim();
  if (!id.trim()) throw new Usage("the id read nothing; pass one, or pipe it to -");
  const cap = opts.full ?? TAIL_CHARS;
  const fetchPage = async (limit: number) => {
    try {
      return await onReadAgent(
        id,
        "read",
        async (entry, env, _machine, thread) =>
          (await callOn(
            entry,
            "t3_thread_read",
            {
              threadId: thread.threadId,
              view: "activity",
              limit,
              maxCharsPerItem: cap,
              beforePosition: END,
            },
            env,
          )) as Record<string, unknown>,
        cache,
      );
    } catch (error) {
      if (error instanceof Usage) throw new Failure(error.message);
      throw error;
    }
  };
  const itemsOf = (value: Record<string, unknown>): Array<Record<string, unknown>> =>
    Array.isArray(value?.items) ? (value.items as Array<Record<string, unknown>>) : [];
  const hasActivity = (value: Record<string, unknown>): boolean => {
    const thread = value?.thread as Record<string, unknown> | undefined;
    const count = thread?.itemCount;
    return (
      (typeof count === "number" && count > 0) ||
      value?.hasMore === true ||
      value?.earlierPosition != null
    );
  };
  let settled = await fetchPage(opts.noToolcalls ? READ_ITEMS : opts.limit);
  let payload = settled.value as Record<string, unknown>;
  if (!opts.noToolcalls && itemsOf(payload).length === 0 && hasActivity(payload)) {
    // A running thread can answer a tail page with no items even though
    // the payload itself says the thread has activity (the own-thread
    // report). One full-page retry, sliced back to the limit the caller
    // asked for, beats printing nothing and calling it success. A retry
    // that is still empty while the thread has activity fails loud.
    settled = await fetchPage(READ_ITEMS);
    payload = settled.value as Record<string, unknown>;
    const items = itemsOf(payload);
    if (items.length === 0 && hasActivity(payload)) {
      throw new Failure(
        `read returned no items for ${label(settled.machine, String(settled.thread.threadId))} even though the thread has activity`,
      );
    }
    payload = { ...payload, items: items.slice(-opts.limit) };
  }
  if (opts.noToolcalls) {
    const kept = itemsOf(payload).filter(
      (item) => !TOOL_TYPES.has(String(item.type)),
    );
    payload = { ...payload, items: kept.slice(-opts.limit) };
  }
  if (opts.json) return { text: JSON.stringify(payload, null, 2), exitCode: 0 };
  return { text: itemsOf(payload).map(itemLine).join("\n"), exitCode: 0 };
}

/* The write verbs: activity, projects, start, wait, send, notify-me, stop,
 * settle, snooze, inbox and schedule. */

interface Sink {
  out: string[];
  err: string[];
}

function emitJson(sink: Sink, payload: unknown): void {
  sink.out.push(JSON.stringify(payload, null, 2));
}


/* JSON spacing for a string that reaches a server verbatim: ", " between
 * items and ": " after keys, rather than JSON.stringify's compact form. */
function pyJsonDumps(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(pyJsonDumps).join(", ")}]`;
  const entries = Object.entries(value as Record<string, unknown>).map(
    ([key, item]) => `${JSON.stringify(key)}: ${pyJsonDumps(item)}`,
  );
  return `{${entries.join(", ")}}`;
}

function shlexQuote(word: string): string {
  if (word.length > 0 && /^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replace(/'/g, `'"'"'`)}'`;
}

function shlexJoin(words: string[]): string {
  return words.map(shlexQuote).join(" ");
}

function momentMs(iso: unknown): number | null {
  if (typeof iso !== "string" || !iso) return null;
  let text = iso;
  const hasZone = /(Z|[+-]\d{2}:\d{2})$/.test(text);
  if (!hasZone) text += "Z";
  const millis = Date.parse(text);
  return Number.isNaN(millis) ? null : millis;
}

function ageText(iso: unknown): string {
  const when = momentMs(iso);
  if (when === null) return "?";
  const seconds = Math.max(0, (Date.now() - when) / 1000);
  if (seconds >= 86400) return `${Math.floor(seconds / 86400)}d`;
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)}m`;
  return "<1m";
}

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

function nextText(iso: unknown): string {
  const when = momentMs(iso);
  if (when === null) return "-";
  const at = new Date(when + IST_OFFSET_MS);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())} ${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())} IST`;
}

/* The scheduling tokens: 30m, 1h30m, 09:00, mon-fri@09:00, an ISO stamp. */

const WEEKDAY_NUMBERS: Record<string, number> = Object.fromEntries(
  WEEKDAYS.map((name, number) => [name, number]),
);

function parseWeekdays(text: string): number[] | null {
  let names = text.trim().toLowerCase();
  if (!names) throw new Usage("@ needs a weekday list before it; write mon-fri@09:00");
  if (["daily", "all", "everyday", "every-day"].includes(names)) return null;
  if (names === "weekdays") names = "mon-fri";
  else if (names === "weekends") names = "sat,sun";
  const days = new Set<number>();
  for (const part of names.split(",")) {
    const piece = part.trim();
    const dash = piece.indexOf("-");
    if (dash >= 0) {
      const start = piece.slice(0, dash);
      const end = piece.slice(dash + 1);
      if (!(start in WEEKDAY_NUMBERS) || !(end in WEEKDAY_NUMBERS)) {
        throw new Usage(`${pyRepr(piece)} is not a weekday range; use mon-fri`);
      }
      let number = WEEKDAY_NUMBERS[start]!;
      const stop = WEEKDAY_NUMBERS[end]!;
      for (;;) {
        days.add(number);
        if (number === stop) break;
        number = (number + 1) % 7;
      }
    } else {
      if (!(piece in WEEKDAY_NUMBERS)) {
        throw new Usage(`${pyRepr(piece)} is not a weekday; use mon, tue, and the rest`);
      }
      days.add(WEEKDAY_NUMBERS[piece]!);
    }
  }
  const ordered = [...days].sort((a, b) => a - b);
  return ordered.length === 7 ? null : ordered;
}

function parseEvery(text: string): number | null {
  if (!/^(?:\d+[smhd])+$/.test(text)) return null;
  const units: Record<string, number> = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
  let total = 0;
  for (const match of text.matchAll(/(\d+)([smhd])/g)) {
    total += Number(match[1]) * units[match[2]!]!;
  }
  return total;
}

const CLOCK = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const RUN_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

function parseClock(text: string): string | null {
  const match = CLOCK.exec(text.trim());
  if (match === null) return null;
  return `${String(Number(match[1])).padStart(2, "0")}:${match[2]}`;
}

function parseRunAt(text: string): string | null {
  const raw = text.trim();
  if (!RUN_AT.test(raw)) return null;
  const millis = Date.parse(raw);
  if (Number.isNaN(millis)) return null;
  const when = new Date(millis);
  if (Number.isNaN(when.getTime())) return null;
  const pad = (value: number): string => String(value).padStart(2, "0");
  // The components above are UTC, so the zone has to say UTC. Keeping the
  // caller's offset here reads the UTC clock as local twice: a 16:50+05:30
  // input came back as 11:20+05:30, five and a half hours early, and the
  // guard below then called a future time past.
  return (
    `${when.getUTCFullYear()}-${pad(when.getUTCMonth() + 1)}-${pad(when.getUTCDate())}` +
    `T${pad(when.getUTCHours())}:${pad(when.getUTCMinutes())}:${pad(when.getUTCSeconds())}Z`
  );
}

function parseSchedule(text: string): Record<string, unknown> {
  const raw = text.trim();
  if (raw.startsWith("once@")) {
    const runAt = parseRunAt(raw.slice(5));
    if (runAt === null) {
      throw new Usage(`${pyRepr(raw.slice(5))} is not an ISO time with an offset; ${SCHEDULE_HELP}`);
    }
    return { type: "once", runAt };
  }
  if (raw.includes("@")) {
    const at = raw.indexOf("@");
    const names = raw.slice(0, at);
    const clockText = raw.slice(at + 1);
    const clock = parseClock(clockText);
    if (clock === null) throw new Usage(`${pyRepr(clockText)} is not a time; write 09:00`);
    const days = parseWeekdays(names);
    const schedule: Record<string, unknown> = { type: "fixed_time", timeOfDay: clock };
    if (days !== null) schedule.weekdays = days;
    return schedule;
  }
  const clock = parseClock(raw);
  if (clock !== null) return { type: "fixed_time", timeOfDay: clock };
  const runAt = parseRunAt(raw);
  if (runAt !== null) return { type: "once", runAt };
  const every = parseEvery(raw);
  if (every !== null) {
    if (every < MIN_EVERY_MS) throw new Usage(`${raw} is less than a minute; T3's floor is 1m`);
    return { type: "interval", everyMs: every };
  }
  throw new Usage(`${pyRepr(text)} is not a schedule; ${SCHEDULE_HELP}`);
}

/* The completion watcher: one JSON request to the local daemon. The daemon
 * owns the registry and runs the command; this side only speaks its socket. */

function notifyStateDir(): string {
  const override = process.env.THREADS_NOTIFY_STATE_DIR;
  return override ? override : NOTIFY_STATE;
}

function notifyRequest(op: string, payload: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const socketPath = path.join(notifyStateDir(), "notify.sock");
  // A service from a scratch state dir serves no watcher unless
  // THREADS_NOTIFY_STATE_DIR names one, so its clients have nowhere to
  // connect. Refuse here instead of falling back to the shared home
  // directory, where a live daemon would answer for a registry this
  // instance must not touch. The text names the missing socket the way a
  // failed connect would.
  if (process.env.CUSTOM_TOOLING_STATE_DIR && !process.env.THREADS_NOTIFY_STATE_DIR) {
    return Promise.reject(
      new Failure(`threads-notify-service is not answering at ${socketPath}: [Errno 2] No such file or directory`),
    );
  }
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let buffer = "";
    let settled = false;
    const fail = (message: string): void => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Failure(message));
    };
    const timer = setTimeout(
      () => fail(`threads-notify-service is not answering at ${socketPath}: timed out`),
      2000,
    );
    sock.on("connect", () => {
      sock.write(pyJsonDumps({ op, ...payload }) + "\n");
    });
    sock.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf-8");
      const at = buffer.indexOf("\n");
      if (at < 0) return;
      clearTimeout(timer);
      settled = true;
      sock.end();
      let answer: unknown;
      try {
        answer = JSON.parse(buffer.slice(0, at));
      } catch (error) {
        reject(new Failure(`threads-notify-service sent a bad reply: ${(error as Error).message}`));
        return;
      }
      if (typeof answer !== "object" || answer === null || !(answer as Record<string, unknown>).ok) {
        const detail =
          typeof answer === "object" && answer !== null
            ? (answer as Record<string, unknown>).error
            : null;
        reject(new Failure(oneLine(detail || "unknown watcher error")));
        return;
      }
      resolve(answer as Record<string, unknown>);
    });
    sock.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      // Keep the errno words for the cases a missing daemon produces.
      if (error.code === "ENOENT") fail(`threads-notify-service is not answering at ${socketPath}: [Errno 2] No such file or directory`);
      else if (error.code === "ECONNREFUSED") fail(`threads-notify-service is not answering at ${socketPath}: [Errno 111] Connection refused`);
      else if (error.code === "ETIMEDOUT") fail(`threads-notify-service is not answering at ${socketPath}: timed out`);
      else fail(`threads-notify-service is not answering at ${socketPath}: ${error.message}`);
    });
  });
}

/* Structured bot notify: the service builds the command, never the worker.
 * On finish the watcher runs it through sh -c with THREAD_* in the
 * environment and the final message on stdin. It posts through bot-cli
 * to the bot's own channel mentioning the bot, with a short snippet of
 * the final text, never the whole report. A failed post falls back to a
 * note in the worker thread itself. */
function loadDiscordRoutes(): Record<string, unknown> | null {
  try {
    const raw = JSON.parse(fs.readFileSync(routesPath(), "utf-8")) as Record<string, unknown>;
    return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw : null;
  } catch {
    return null;
  }
}

/* The bot a T3 thread id belongs to as its main thread or as one of
 * its open session threads, or null. Routes keeps each bot's main
 * thread, and the session file keeps the rest. A session thread is
 * the same bot as its main thread, so it answers with that bot too. */
export function botForThreadId(threadIdRaw: string): string | null {
  const threadId = (threadIdRaw || "").trim();
  if (!threadId) return null;
  const sessionBot = botForSessionT3Thread(threadId);
  if (sessionBot !== null) return sessionBot;
  const bots = loadDiscordRoutes()?.bots;
  if (typeof bots !== "object" || bots === null || Array.isArray(bots)) return null;
  for (const [name, entry] of Object.entries(bots as Record<string, unknown>)) {
    if (!name.trim() || typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const bound = (entry as Record<string, unknown>).thread_id;
    if (typeof bound === "string" && bound.trim() === threadId) return name.trim();
  }
  return null;
}

function notifyCallerBot(): string | null {
  return botForThreadId(envValue("T3CODE_THREAD_ID") || "");
}

/* The prefix of the bound-origin token a --notify-bot completion post
 * carries after its thread ref. tools-bots parses it back. */
export const NOTIFY_THREAD_PREFIX = "notify-thread:";

/* The thread that bound this notify, when that thread is any bot's
 * main or open session thread. The client forwards
 * T3CODE_THREAD_ID on threads calls, so the binding thread's id is
 * here at bind time. A bot binding for another bot (superbot does)
 * binds its own thread too. Any other caller (a human thread, no
 * caller at all) binds no origin, and the completion wake falls back
 * to the notified bot's main thread as it always has. */
function notifyOriginThread(): string | null {
  const threadId = (envValue("T3CODE_THREAD_ID") || "").trim();
  if (!threadId) return null;
  return botForThreadId(threadId) !== null ? threadId : null;
}

function botNotifyChannel(botRaw: string): string {
  const bot = (botRaw || "").trim();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(bot)) throw new Usage("notify-bot needs a bot name");
  const caller = notifyCallerBot();
  if (caller !== null && caller !== bot && caller !== "superbot") {
    throw new Usage(`${caller} cannot notify ${bot}; only ${bot} itself or superbot may`);
  }
  const channels = loadDiscordRoutes()?.channels;
  if (typeof channels === "object" && channels !== null && !Array.isArray(channels)) {
    for (const entry of Object.values(channels as Record<string, unknown>)) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      const members = Array.isArray(record.bots) ? record.bots : [];
      if (record.kind === "bot" && members.includes(bot)) {
        const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : bot;
        return name;
      }
    }
  }
  throw new Usage(`notify-bot: bot ${bot} has no channel of its own`);
}

function botNotifyCommand(botRaw: string, target: string, channel: string, originThread: string | null = null): string {
  const bot = botRaw.trim();
  const client = shlexQuote(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "custom-tooling"));
  // The post carries the short ref, machine/short id, from the target when
  // it names a machine. A bare target takes the machine from THREAD_MACHINE,
  // which the notify daemon sets from the thread's own machine at run time.
  // The short part comes from short(), the same rule label() uses. When the
  // binding thread is known, its id rides along as a notify-thread token
  // right after the ref, so the mention wake in tools-bots can send this
  // one completion to that exact thread instead of the bot's main thread.
  // The token's slot is fixed, ahead of the status and the snippet, so
  // nothing in the finished text can impersonate it. The id is checked
  // here, where the shell string is built and the other words are quoted:
  // only word characters and colons may ride inside the double quotes.
  const [machine, rest] = splitThreadRef(target);
  const ref = `${machine ?? "$THREAD_MACHINE"}/${short(rest)}`;
  const originId =
    originThread !== null && /^[A-Za-z0-9:_-]+$/.test(originThread) ? originThread : null;
  const origin = originId ? ` ${NOTIFY_THREAD_PREFIX}${originId}` : "";
  const text = `"@${bot} ${ref}${origin} $THREAD_STATUS $(head -c 160 | tr '\\n' ' ')"`;
  const post = `${client} bot-cli ${bot} ${channel} send ${text}`;
  const fail = `${client} threads send ${shlexQuote(target)} ${shlexQuote(`notify post failed for ${bot}, see the service log`)}`;
  return `${post} || ${fail}`;
}

function notifyRegister(target: string, command: string, waitForWorking = false): Promise<string> {
  if (typeof target !== "string" || !target.trim()) throw new Usage("notify-me needs a thread id");
  if (typeof command !== "string" || !command.trim()) throw new Usage("notify-me needs a command");
  return notifyRequest("register", {
    target: target.trim(),
    command,
    waitForWorking: Boolean(waitForWorking),
  }).then((answer) => String(answer.id));
}

async function registerRequested(command: string | undefined, target: string): Promise<Failure | null> {
  if (!command) return null;
  try {
    await notifyRegister(target, command, true);
  } catch (error) {
    if (error instanceof Failure) return error;
    throw error;
  }
  return null;
}

async function commandNotify(
  values: Record<string, unknown>,
  positionals: string[],
  command: string[],
  argv: string[],
  sink: Sink,
): Promise<number> {
  const id = positionals[0];
  let notifyBot = values.notifyBot as string | undefined;
  if (notifyBot === undefined && command[0] === "--notify-bot") {
    if (command.length !== 2) throw new Usage("notify-me --notify-bot BOT takes no command");
    notifyBot = command[1];
    command = [];
  } else if (notifyBot === undefined && typeof command[0] === "string" && command[0].startsWith("--notify-bot=")) {
    if (command.length !== 1) throw new Usage("notify-me --notify-bot BOT takes no command");
    notifyBot = command[0].slice("--notify-bot=".length);
    command = [];
  }
  if (values.list) {
    if (id !== undefined || command.length > 0 || values.cancel !== undefined || notifyBot !== undefined) {
      throw new Usage("notify-me --list takes no id, command, --cancel, or --notify-bot");
    }
    const answer = await notifyRequest("list");
    const rows = ((answer.registrations as Array<Record<string, unknown>>) || []).map((item) => [
      String(item.id).slice(0, SHORT),
      String(item.target),
      String(item.state),
      String(item.createdAt),
    ]);
    if (rows.length === 0) sink.out.push("no completion notifications");
    else sink.out.push(...table(rows));
    return EXIT_OK;
  }
  if (values.cancel !== undefined) {
    if (id !== undefined || command.length > 0 || notifyBot !== undefined) {
      throw new Usage("notify-me --cancel ID takes no command");
    }
    const answer = await notifyRequest("cancel", { id: String(values.cancel) });
    sink.out.push(`cancelled completion notification ${String(answer.id).slice(0, SHORT)}`);
    return EXIT_OK;
  }
  if (id === undefined) {
    throw new Usage("notify-me needs ID -- CMD, ID --notify-bot BOT, --list, or --cancel ID");
  }
  if (notifyBot !== undefined) {
    if (command.length > 0) throw new Usage("notify-me --notify-bot takes no command");
    const channel = botNotifyChannel(notifyBot);
    const registration = await notifyRegister(id, botNotifyCommand(notifyBot, id, channel, notifyOriginThread()));
    sink.out.push(`registered completion notification ${registration.slice(0, SHORT)} for ${id}`);
    return EXIT_OK;
  }
  if (!argv.includes("--") && command.length > 0 && (command[0] === "--list" || command[0] === "--cancel")) {
    throw new Usage("notify-me options go before ID; --list and --cancel are reserved");
  }
  if (command.length === 0) throw new Usage("notify-me needs -- followed by a command");
  const text = command.length === 1 ? command[0]! : shlexJoin(command);
  const registration = await notifyRegister(id, text);
  sink.out.push(`registered completion notification ${registration.slice(0, SHORT)} for ${id}`);
  return EXIT_OK;
}

/* The models file a launch asks for its provider and model from. */

function modelFor(role: Role): { provider: string; model: string } {
  try {
    return resolveRole(role);
  } catch (error) {
    if (error instanceof ModelRolesError) throw new Failure(error.message);
    throw error;
  }
}

function accessMode(requested: string | undefined): string {
  const mode = requested || "full-access";
  if (!RUNTIME_MODES.includes(mode)) {
    throw new Usage(`${mode} is not a runtime mode; use one of ${RUNTIME_MODES.join(", ")}`);
  }
  if (mode === "read-only") {
    throw new Usage("T3 has no read-only launch mode; the lowest is approval-required");
  }
  return mode;
}

/* Paths: the same expansion, resolution and existence rules as pathlib. */

function expandUser(text: string): string {
  if (text === "~") return os.homedir();
  if (text.startsWith("~/")) return path.join(os.homedir(), text.slice(2));
  return text;
}

function resolvePath(text: string): string {
  const absolute = path.resolve(text);
  try {
    return fs.realpathSync(absolute);
  } catch {
    return absolute;
  }
}

function localMachine(): string | null {
  const name = os.hostname().split(".")[0]!.toLowerCase();
  return (MACHINES as readonly string[]).includes(name) ? name : null;
}

function projectRoot(machine: string, raw: string, create: boolean, cwd: string): string {
  const here = localMachine();
  if (machine !== here) {
    if (!path.isAbsolute(raw)) {
      const note = here ? "" : "; this host is not homelab or asus";
      throw new Usage(`PATH must be absolute for ${machine}${note}`);
    }
    return raw;
  }
  const expanded = expandUser(raw);
  const root = resolvePath(path.isAbsolute(expanded) ? expanded : path.join(cwd, expanded));
  let exists = false;
  let isDir = false;
  try {
    const stat = fs.statSync(root);
    exists = true;
    isDir = stat.isDirectory();
  } catch {
    exists = false;
  }
  if (exists && !isDir) throw new Usage(`${root} is not a directory`);
  if (!exists && !create) throw new Usage(`no directory at ${root}; pass --create to make it`);
  return root;
}

function promptPath(raw: string, root: string): string {
  const expanded = expandUser(raw);
  return resolvePath(path.isAbsolute(expanded) ? expanded : path.join(root, expanded));
}

function stemOf(raw: string): string {
  // pathlib's stem: drop the last suffix, where a trailing dot is no suffix
  // and a leading dot does not start one.
  const base = path.basename(raw);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

function pointerNames(promptFile: string): string {
  return `Read \`${promptFile}\` `;
}

function pointerPrompt(
  promptFile: string,
  root: string,
  threadId: string | null = null,
  once = false,
  setup = false,
): string {
  let text =
    `${pointerNames(promptFile)}and carry out what it says. It is the source of truth; ` +
    `read it before acting. The project root is \`${root}\`; T3 runs an unbound ` +
    "task in a worktree, which is the working directory.";
  if (once) text += " This is a one-time scheduled run.";
  else if (threadId) {
    text +=
      ` This is scheduled thread ${threadId}. After the prompt's work, call the custom-tooling tool with args ["threads", "snooze", "${threadId}"] unless you need the user; if you do, call it with args ["threads", "inbox", "${threadId}"] instead.`;
  } else if (setup) {
    text +=
      " This is a scheduled run; threads schedule is still setting up this " +
      "task and snoozes the thread.";
  } else text += " This is a scheduled run.";
  return text;
}

/* Scheduled tasks: title matching, bindings and summaries. */

function titleMatches(tasks: Array<Record<string, unknown>>, title: string, projectId: string): Array<Record<string, unknown>> {
  const needle = title.trim().toLowerCase();
  return tasks.filter(
    (task) =>
      task.projectId === projectId && String(task.title || "").toLowerCase() === needle,
  );
}

function boundToThread(task: Record<string, unknown> | null | undefined, threadId: string): boolean {
  const bound = task?.boundThreadId;
  return Boolean(bound) && bare(String(bound)) === bare(threadId);
}

function boundElsewhere(task: Record<string, unknown> | null | undefined, threadId: string): string | null {
  const bound = task?.boundThreadId;
  if (bound && !boundToThread(task, threadId)) return String(bound);
  return null;
}

async function scheduledTasksTitled(
  entry: McpEntry,
  projectId: string,
  title: string,
  env: string | null,
): Promise<Array<Record<string, unknown>>> {
  const payload = (await callOn(entry, "list_scheduled_tasks", { projectId }, env)) as Record<string, unknown>;
  return titleMatches((payload.tasks as Array<Record<string, unknown>>) || [], title, projectId);
}

async function waitForBoundTask(
  entry: McpEntry,
  projectId: string,
  title: string,
  threadId: string,
  env: string | null,
): Promise<Record<string, unknown> | null> {
  const deadline = Date.now() + SCHEDULE_WAIT_SECONDS * 1000;
  for (;;) {
    const matches = await scheduledTasksTitled(entry, projectId, title, env);
    for (const match of matches) {
      if (boundToThread(match, threadId) || boundElsewhere(match, threadId)) return match;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return matches[0] ?? null;
    await new Promise((resolve) => setTimeout(resolve, Math.min(SCHEDULE_POLL_SECONDS * 1000, remaining)));
  }
}

function taskMatches(tasks: Array<Record<string, unknown>>, wanted: string, projectId?: string): Array<Record<string, unknown>> {
  const needle = wanted.trim().toLowerCase();
  const wantedId = wanted.trim();
  const candidates = tasks.filter((task) => projectId === undefined || task.projectId === projectId);
  const byTitle = candidates.filter((task) => String(task.title || "").toLowerCase() === needle);
  if (byTitle.length > 0) return byTitle;
  if (wantedId.startsWith("scheduled-task:")) {
    return candidates.filter((task) => task.scheduledTaskId === wantedId);
  }
  if (/^[0-9a-f]{8}$/.test(needle)) {
    return candidates.filter((task) =>
      String(task.scheduledTaskId || "").split(":").pop()!.startsWith(needle),
    );
  }
  return [];
}

function taskShort(taskId: string): string {
  const last = taskId.split(":").pop() || "";
  return last.slice(0, SHORT);
}

function taskSummary(
  task: Record<string, unknown>,
  threadId: string,
  fallbackLink: string,
): Record<string, unknown> {
  return {
    scheduledTaskId: task.scheduledTaskId ?? null,
    boundThreadId: task.boundThreadId || threadId,
    nextRunAt: task.nextRunAt ?? null,
    link: task.link || fallbackLink,
    title: task.title || "",
  };
}

function reportScheduled(machine: string, summary: Record<string, unknown>, sink: Sink): void {
  sink.out.push(`scheduled ${label(machine, String(summary.boundThreadId))}  ${summary.title}`.replace(/\s+$/, ""));
  if (summary.link) sink.out.push(String(summary.link));
}

/* The write verbs over the MCP session, one call per tool. */

async function snoozeThread(entry: McpEntry, threadId: string, env: string | null): Promise<unknown> {
  return callOn(
    entry,
    "t3_thread_organize",
    { threadId, action: "snooze", snoozedUntil: SNOOZE_UNTIL },
    env,
  );
}

async function waitRun(
  entry: McpEntry,
  threadId: string,
  seconds: number,
  env: string | null,
): Promise<[Record<string, unknown>, Array<Record<string, unknown>>]> {
  const deadline = Date.now() + seconds * 1000;
  let waited: Record<string, unknown> = {};
  for (;;) {
    const remaining = Math.max(1.0, (deadline - Date.now()) / 1000);
    waited = (await callOn(entry, "t3_thread_wait", { threadId, timeoutMs: Math.trunc(remaining * 1000) }, env)) as Record<string, unknown>;
    if (!waited.timedOut || waited.next) break;
    if (Date.now() >= deadline) break;
  }
  const status = waited.status === undefined ? null : waited.status;
  if (waited.timedOut || !FINISHED_STATUSES.has(status as string | null)) {
    return [waited, await lastActivity(entry, threadId, env)];
  }
  const payload = (await callOn(
    entry,
    "t3_thread_read",
    { threadId, view: "messages", limit: 10, maxCharsPerItem: TAIL_CHARS, beforePosition: END },
    env,
  )) as Record<string, unknown>;
  const items = (payload.items as Array<Record<string, unknown>>) || [];
  let assistant = items.filter((item) => item.type === "assistant_message");
  const runId = waited.runId;
  if (runId) assistant = assistant.filter((item) => item.runId === runId);
  if (assistant.length > 0) return [waited, assistant.slice(-1)];
  return [waited, await lastActivity(entry, threadId, env)];
}

async function lastActivity(
  entry: McpEntry,
  threadId: string,
  env: string | null,
): Promise<Array<Record<string, unknown>>> {
  const payload = (await callOn(
    entry,
    "t3_thread_read",
    { threadId, view: "activity", limit: 5, maxCharsPerItem: TAIL_CHARS, beforePosition: END },
    env,
  )) as Record<string, unknown>;
  const items = ((payload.items as Array<Record<string, unknown>>) || []).filter(
    (item) => item.type !== "checkpoint",
  );
  return items.slice(-1);
}

function exitOf(waited: Record<string, unknown> | null, error: Failure | null, notifyError: Failure | null): number {
  if (error !== null || notifyError !== null) return EXIT_FAILED;
  if (waited === null) return EXIT_OK;
  if (waited.timedOut) return EXIT_RUNNING;
  const status = waited.status === undefined ? null : waited.status;
  return FINISHED_STATUSES.has(status as string | null) ? EXIT_OK : EXIT_FAILED;
}

function printItems(sink: Sink, items: Array<Record<string, unknown>>): void {
  for (const item of items) sink.out.push(itemLine(item));
}

function reportWait(
  machine: string,
  threadId: string,
  waited: Record<string, unknown>,
  items: Array<Record<string, unknown>>,
  sink: Sink,
): number {
  const running = Boolean(waited.timedOut);
  const status = waited.status || "done";
  sink.out.push(`${label(machine, threadId)}  ${running ? "still running" : status}`);
  printItems(sink, items);
  return exitOf(waited, null, null);
}

async function newestUserInThread(
  entry: McpEntry,
  threadId: string,
  env: string | null,
): Promise<Record<string, unknown> | null> {
  let position: unknown = END;
  for (let page = 0; page < ACTIVITY_PAGES; page++) {
    const payload = (await callOn(
      entry,
      "t3_thread_read",
      {
        threadId,
        view: "activity",
        limit: ACTIVITY_ITEMS,
        maxCharsPerItem: 1,
        beforePosition: position,
      },
      env,
    )) as Record<string, unknown>;
    const items = (payload.items as Array<Record<string, unknown>>) || [];
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index]!;
      if (item.createdBy === "user") return item;
    }
    const earlier = payload.earlierPosition;
    if (earlier === undefined || earlier === null || earlier === position || items.length === 0) return null;
    position = earlier;
  }
  return null;
}

interface NewestUser {
  threadId: string;
  itemId: unknown;
  at: unknown;
  when: number;
}

async function newestUserItem(entry: McpEntry, env: string | null): Promise<NewestUser | null> {
  const page = (await callOn(
    entry,
    "t3_thread_list",
    { allProjects: true, includeSubagents: false, limit: ACTIVITY_THREADS },
    env,
  )) as Record<string, unknown>;
  let newest: NewestUser | null = null;
  for (const thread of ((page.threads as Array<Record<string, unknown>>) || []).slice(0, ACTIVITY_THREADS)) {
    const item = await newestUserInThread(entry, String(thread.threadId), env);
    if (item === null) continue;
    const when = momentMs(item.updatedAt);
    if (when !== null && (newest === null || when > newest.when)) {
      newest = { threadId: String(thread.threadId), itemId: item.itemId, at: item.updatedAt, when };
    }
  }
  return newest;
}

async function commandActivity(values: Record<string, unknown>, sink: Sink, cache: RoutesCache): Promise<number> {
  const states = await routedEntries(cache);
  const routes = states.filter((route) => route.entry !== null) as Array<{
    name: string;
    entry: McpEntry;
    env: string | null;
  }>;
  const failures: Array<[string, string]> = states
    .filter((route) => route.entry === null)
    .map((route) => [route.name, notLinked(route.name).message]);
  const payload: Record<string, unknown> = {};
  for (const [name, message] of failures) payload[name] = { error: message };
  const answers = await Promise.all(
    routes.map(async (route) => {
      try {
        return { name: route.name, item: await newestUserItem(route.entry, route.env) };
      } catch (error) {
        if (error instanceof Failure) return { name: route.name, error };
        return {
          name: route.name,
          error: new Failure(`${(error as Error)?.constructor?.name}: ${(error as Error)?.message ?? String(error)}`),
        };
      }
    }),
  );
  let newest: { name: string; found: NewestUser; seconds: number } | null = null;
  for (const answer of answers) {
    if ("error" in answer && answer.error) {
      failures.push([answer.name, answer.error.message]);
      payload[answer.name] = { error: answer.error.message };
      continue;
    }
    const found = (answer as { item: NewestUser | null }).item;
    if (found === null) {
      payload[answer.name] = null;
      continue;
    }
    const seconds = Math.max(0, (Date.now() - found.when) / 1000);
    payload[answer.name] = {
      threadId: found.threadId,
      itemId: found.itemId ?? null,
      at: found.at,
      ageSeconds: Math.trunc(seconds),
    };
    if (newest === null || found.when > newest.found.when) newest = { name: answer.name, found, seconds };
  }
  if (values.json) {
    emitJson(sink, payload);
    return EXIT_OK;
  }
  for (const [name, message] of failures) {
    const where = message.includes(name) ? "" : `${name}: `;
    sink.err.push(`threads: ${where}${message}`);
  }
  if (newest === null) {
    sink.out.push("unknown");
    return EXIT_OK;
  }
  const minutes = values.minutes as number | undefined;
  const state =
    minutes !== undefined
      ? newest.seconds <= minutes * 60
        ? "fresh"
        : "stale"
      : ageText(newest.found.at);
  sink.out.push(`${state} ${label(newest.name, newest.found.threadId)} ${String(newest.found.at)}`);
  return EXIT_OK;
}

async function commandProjects(values: Record<string, unknown>, sink: Sink, cache: RoutesCache): Promise<number> {
  const states = await routedEntries(cache);
  const routes = states.filter((route) => route.entry !== null) as Array<{
    name: string;
    entry: McpEntry;
    env: string | null;
  }>;
  const answers = await Promise.all(
    routes.map(async (route) => {
      try {
        return { name: route.name, projects: await projectsOn(route.entry, route.env) };
      } catch (error) {
        if (error instanceof Failure) return { name: route.name, error };
        return {
          name: route.name,
          error: new Failure(`${(error as Error)?.constructor?.name}: ${(error as Error)?.message ?? String(error)}`),
        };
      }
    }),
  );
  const payload: Record<string, unknown> = {};
  const rows: Array<[string, string, string]> = [];
  const empty: string[] = [];
  const notes: string[] = [];
  let answered = false;
  for (const answer of answers) {
    if ("error" in answer && answer.error) {
      payload[answer.name] = { error: answer.error.message };
      sink.err.push(`threads: ${answer.error.message}`);
      continue;
    }
    const projects = projectsOf({ projects: (answer as { projects: Array<Record<string, unknown>> }).projects });
    payload[answer.name] = { projects };
    answered = true;
    if (projects.length === 0) {
      empty.push(answer.name);
      continue;
    }
    for (const project of projects) {
      rows.push([answer.name, String(project.title || ""), String(project.workspaceRoot || "")]);
    }
  }
  for (const state of states) {
    if (state.entry === null) {
      const message = notLinked(state.name).message;
      payload[state.name] = { error: message };
      notes.push(message);
    }
  }
  if (values.json) {
    emitJson(sink, payload);
    return answered ? EXIT_OK : EXIT_FAILED;
  }
  for (const note of notes) sink.err.push(`threads: ${note}`);
  sink.out.push(...table(rows));
  for (const name of empty) sink.out.push(`${name} has no projects`);
  return answered ? EXIT_OK : EXIT_FAILED;
}

async function commandProjectAdd(
  values: Record<string, unknown>,
  positionals: string[],
  sink: Sink,
  cache: RoutesCache,
  cwd: string,
): Promise<number> {
  const machineRoute = await picked(values.server as string | undefined, cache);
  const raw = positionals[0]!;
  if (!raw.trim()) throw new Usage("PATH is empty");
  const root = projectRoot(machineRoute.name, raw, Boolean(values.create), cwd);
  let title: string;
  if (values.title === undefined) {
    title = path.basename(root);
    if (!title) throw new Usage(`${root} has no name; pass --title`);
  } else {
    title = String(values.title).trim();
    if (!title) throw new Usage("--title is empty");
  }
  const args: Record<string, unknown> = { title, workspaceRoot: root };
  if (values.create) args.createWorkspaceRootIfMissing = true;
  const project = (await callOn(machineRoute.entry, "t3_project_create", args, machineRoute.env)) as Record<string, unknown>;
  if (values.json) {
    emitJson(sink, project);
    return EXIT_OK;
  }
  sink.out.push(
    `added ${machineRoute.name} project ${project.title || title}  ${project.workspaceRoot || root}`,
  );
  return EXIT_OK;
}

async function commandProjectRemove(values: Record<string, unknown>, positionals: string[], sink: Sink, cache: RoutesCache): Promise<number> {
  const machineRoute = await picked(values.server as string | undefined, cache);
  const wanted = positionals[0]!;
  if (!wanted.trim()) throw new Usage("PROJECT is empty");
  const projects = (await projectsOn(machineRoute.entry, machineRoute.env)).filter(
    (project) => !project.deletedAt,
  );
  const { project, problem } = pickProject(projects, wanted, machineRoute.name);
  if (problem !== undefined) throw new Usage(problem);
  const args: Record<string, unknown> = { projectId: project!.id };
  if (values.force) args.force = true;
  const deleted = (await callOn(machineRoute.entry, "t3_project_delete", args, machineRoute.env)) as Record<string, unknown>;
  if (values.json) {
    emitJson(sink, deleted);
    return EXIT_OK;
  }
  sink.out.push(
    `removed ${machineRoute.name} project ${project!.title || project!.id}  ${project!.workspaceRoot || ""}`.replace(/\s+$/, ""),
  );
  return EXIT_OK;
}

function startedLine(machine: string, started: Record<string, unknown>): string {
  return `started ${label(machine, String(started.threadId))}  ${started.link || ""}`.replace(/\s+$/, "");
}

function startArguments(
  title: string,
  task: string | undefined,
  project: string | undefined,
  role: Role,
  mode: string,
  stdin: string | undefined,
): Record<string, unknown> {
  const args: Record<string, unknown> = {
    title,
    modelSelection: modelFor(role),
    clientRequestId: crypto.randomUUID(),
  };
  args.runtimeMode = mode;
  if (project !== undefined && !project.trim()) throw new Usage("--project needs a name or path");
  if (task !== undefined) {
    const text = textOf(task, stdin);
    if (!text.trim()) throw new Usage("--task read nothing; leave it out to start an idle thread");
    args.message = text;
  }
  return args;
}

function textOf(value: string | undefined, stdin: string | undefined): string {
  if (value === "-") return stdin ?? "";
  return value ?? "";
}

async function launchSnoozed(
  entry: McpEntry,
  env: string | null,
  machine: string,
  args: Record<string, unknown>,
  project: string | undefined,
  onStarted: ((started: Record<string, unknown>) => Promise<void>) | null,
): Promise<{ started: Record<string, unknown>; warning: Failure | null }> {
  if (project) {
    const projects = projectsOf({ projects: await projectsOn(entry, env) });
    const { project: pickedProject, problem } = pickProject(projects, project, machine);
    if (problem !== undefined) throw new Usage(problem);
    args.projectId = pickedProject!.id;
  } else {
    args.scratch = true;
  }
  const started = (await callOn(entry, "t3_thread_launch", args, env)) as Record<string, unknown>;
  if (onStarted !== null) await onStarted(started);
  let warning: Failure | null = null;
  try {
    await snoozeThread(entry, String(started.threadId), env);
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    warning = new Failure(`could not snooze ${label(machine, String(started.threadId))}: ${error.message}`);
  }
  return { started, warning };
}

async function commandStart(
  values: Record<string, unknown>,
  positionals: string[],
  sink: Sink,
  cache: RoutesCache,
  stdin: string | undefined,
): Promise<number> {
  const machineRoute = await picked(values.server as string | undefined, cache);
  const mode = accessMode(values.mode as string | undefined);
  const args = startArguments(
    positionals[0]!,
    values.task as string | undefined,
    values.project as string | undefined,
    values.role as Role,
    mode,
    stdin,
  );
  const notifyCommand = values.notifyMe as string | undefined;
  const notifyBot = values.notifyBot as string | undefined;
  if (notifyCommand && notifyBot) throw new Usage("start takes only one of --notify-me and --notify-bot");
  const notifyChannel = notifyBot !== undefined ? botNotifyChannel(notifyBot) : null;
  let notifyError: Failure | null = null;
  const announce = async (started: Record<string, unknown>): Promise<void> => {
    if (!values.json) sink.out.push(startedLine(machineRoute.name, started));
    if (notifyCommand || notifyBot) {
      const target = `${machineRoute.name}/${String(started.threadId)}`;
      const command = notifyCommand ?? botNotifyCommand(notifyBot!, target, notifyChannel!, notifyOriginThread());
      notifyError = await registerRequested(command, target);
    }
  };
  const launched = await launchSnoozed(
    machineRoute.entry,
    machineRoute.env,
    machineRoute.name,
    args,
    values.project as string | undefined,
    announce,
  );
  const started = launched.started;
  const warning = launched.warning;
  if (!values.wait) {
    if (values.json) {
      const payload: Record<string, unknown> = { launch: started };
      if (notifyError !== null) payload.notifyError = (notifyError as Failure).message;
      if (warning !== null) payload.snoozeError = (warning as Failure).message;
      emitJson(sink, payload);
      return exitOf(null, null, notifyError);
    }
    if (warning !== null) sink.err.push(`threads: ${(warning as Failure).message}`);
    if (notifyError !== null) sink.err.push(`threads: ${(notifyError as Failure).message}`);
    return notifyError !== null ? EXIT_FAILED : EXIT_OK;
  }
  let waited: Record<string, unknown> | null = null;
  let items: Array<Record<string, unknown>> = [];
  let error: Failure | null = null;
  try {
    [waited, items] = await waitRun(machineRoute.entry, String(started.threadId), WAIT_SECONDS, machineRoute.env);
  } catch (caught) {
    if (caught instanceof Failure) error = new Failure(`wait failed: ${caught.message}`);
    else throw caught;
  }
  if (values.json) {
    const payload: Record<string, unknown> = { launch: started };
    if (notifyError !== null) payload.notifyError = (notifyError as Failure).message;
    if (waited !== null) {
      payload.wait = waited;
      payload.items = items;
    }
    if (warning !== null) payload.snoozeError = (warning as Failure).message;
    if (error !== null) payload.error = (error as Failure).message;
    emitJson(sink, payload);
    return exitOf(waited, error, notifyError);
  }
  if (warning !== null) sink.err.push(`threads: ${(warning as Failure).message}`);
  if (error !== null) {
    sink.err.push(`threads: ${(error as Failure).message}`);
    return EXIT_FAILED;
  }
  if (notifyError !== null) sink.err.push(`threads: ${(notifyError as Failure).message}`);
  const status = reportWait(machineRoute.name, String(started.threadId), waited!, items, sink);
  return notifyError !== null ? EXIT_FAILED : status;
}

async function commandWait(values: Record<string, unknown>, positionals: string[], sink: Sink, cache: RoutesCache): Promise<number> {
  const machineRoute = await onAgent(
    positionals[0]!,
    "wait",
    async (entry, env, _machine, thread) =>
      waitRun(entry, String(thread.threadId), values.timeout as number, env),
    cache,
  ).catch((error) => {
    if (error instanceof Usage) throw new Failure(error.message);
    throw error;
  });
  const [waited, items] = machineRoute.value as [Record<string, unknown>, Array<Record<string, unknown>>];
  if (values.json) {
    emitJson(sink, { wait: waited, items });
    return exitOf(waited, null, null);
  }
  return reportWait(machineRoute.machine, String(machineRoute.thread.threadId), waited, items, sink);
}

function sendArguments(thread: Record<string, unknown>, message: string, fresh: boolean): Record<string, unknown> {
  const args: Record<string, unknown> = { threadId: thread.threadId, message };
  if (fresh) args.freshContext = true;
  return args;
}

async function commandSend(
  values: Record<string, unknown>,
  positionals: string[],
  sink: Sink,
  cache: RoutesCache,
  stdin: string | undefined,
): Promise<number> {
  const given = positionals[1];
  const message = given === undefined || given === "-" ? stdin ?? "" : given;
  if (!message.trim()) throw new Usage("send needs a message; it read nothing");
  const notifyCommand = values.notifyMe as string | undefined;
  const notifyBot = values.notifyBot as string | undefined;
  if (notifyCommand && notifyBot) throw new Usage("send takes only one of --notify-me and --notify-bot");
  const notifyChannel = notifyBot !== undefined ? botNotifyChannel(notifyBot) : null;
  let notifyError: Failure | null = null;
  const answer = await onAgent(
    positionals[0]!,
    "send",
    async (entry, env, machine, thread) => {
      const args = sendArguments(thread, message, Boolean(values.fresh));
      const mine = thread.snoozedUntil === SNOOZE_UNTIL;
      const sent = (await callOn(entry, "t3_thread_send", args, env)) as Record<string, unknown>;
      if (!values.json) sink.out.push(`sent ${label(machine, String(thread.threadId))}`);
      if (notifyCommand || notifyBot) {
        const target = `${machine}/${String(thread.threadId)}`;
        const command = notifyCommand ?? botNotifyCommand(notifyBot!, target, notifyChannel!, notifyOriginThread());
        notifyError = await registerRequested(command, target);
      }
      let warning: Failure | null = null;
      if (mine) {
        try {
          await snoozeThread(entry, String(thread.threadId), env);
        } catch (error) {
          if (!(error instanceof Failure)) throw error;
          warning = new Failure(
            `sent ${label(machine, String(thread.threadId))} but could not snooze it: ${error.message}`,
          );
        }
      }
      if (!values.wait) return { sent, waited: null, items: [], error: null, warning };
      try {
        const [waited, items] = await waitRun(entry, String(thread.threadId), WAIT_SECONDS, env);
        return { sent, waited, items, error: null, warning };
      } catch (error) {
        if (!(error instanceof Failure)) throw error;
        return { sent, waited: null, items: [], error: new Failure(`wait failed: ${error.message}`), warning };
      }
    },
    cache,
  );
  const result = answer.value as {
    sent: Record<string, unknown>;
    waited: Record<string, unknown> | null;
    items: Array<Record<string, unknown>>;
    error: Failure | null;
    warning: Failure | null;
  };
  if (values.json) {
    const payload: Record<string, unknown> = { send: result.sent };
    if (notifyError !== null) payload.notifyError = (notifyError as Failure).message;
    if (result.waited !== null) {
      payload.wait = result.waited;
      payload.items = result.items;
    }
    if (result.warning !== null) payload.snoozeError = result.warning.message;
    if (result.error !== null) payload.error = result.error.message;
    emitJson(sink, payload);
    return exitOf(result.waited, result.error, notifyError);
  }
  if (result.warning !== null) sink.err.push(`threads: ${result.warning.message}`);
  if (result.error !== null) {
    sink.err.push(`threads: ${result.error.message}`);
    return EXIT_FAILED;
  }
  if (notifyError !== null) sink.err.push(`threads: ${(notifyError as Failure).message}`);
  if (!values.wait) return notifyError !== null ? EXIT_FAILED : EXIT_OK;
  const status = reportWait(
    answer.machine,
    String(answer.thread.threadId),
    result.waited!,
    result.items,
    sink,
  );
  return notifyError !== null ? EXIT_FAILED : status;
}

async function commandStop(values: Record<string, unknown>, positionals: string[], sink: Sink, cache: RoutesCache): Promise<number> {
  const answer = await onAgent(
    positionals[0]!,
    "stop",
    async (entry, env, _machine, thread) => {
      const args: Record<string, unknown> = { threadId: thread.threadId, stop: true };
      if (values.reason) args.reason = values.reason;
      return (await callOn(entry, "t3_thread_interrupt", args, env)) as Record<string, unknown>;
    },
    cache,
  );
  const payload = answer.value as Record<string, unknown>;
  if (values.json) {
    emitJson(sink, payload);
    return EXIT_OK;
  }
  if (payload.status === "no_active_run") {
    sink.out.push(`nothing was running on ${label(answer.machine, String(answer.thread.threadId))}`);
  } else {
    sink.out.push(`stopped ${label(answer.machine, String(answer.thread.threadId))}`);
  }
  return EXIT_OK;
}

async function commandSettle(values: Record<string, unknown>, positionals: string[], sink: Sink, cache: RoutesCache): Promise<number> {
  const actionName = values.reopen ? "unsettle" : "settle";
  const answer = await onAgent(
    positionals[0]!,
    "settle",
    async (entry, env, _machine, thread) =>
      (await callOn(entry, "t3_thread_organize", { threadId: thread.threadId, action: actionName }, env)) as Record<string, unknown>,
    cache,
  );
  if (values.json) {
    emitJson(sink, answer.value);
    return EXIT_OK;
  }
  const word = values.reopen ? "reopened" : "settled";
  sink.out.push(`${word} ${label(answer.machine, String(answer.thread.threadId))}`);
  return EXIT_OK;
}

async function commandSnooze(values: Record<string, unknown>, positionals: string[], sink: Sink, cache: RoutesCache): Promise<number> {
  const answer = await onAgent(
    positionals[0]!,
    "snooze",
    async (entry, env, _machine, thread) => snoozeThread(entry, String(thread.threadId), env),
    cache,
  );
  if (values.json) {
    emitJson(sink, answer.value);
    return EXIT_OK;
  }
  sink.out.push(`snoozed ${label(answer.machine, String(answer.thread.threadId))}`);
  return EXIT_OK;
}

async function commandInbox(values: Record<string, unknown>, positionals: string[], sink: Sink, cache: RoutesCache): Promise<number> {
  const answer = await onAgent(
    positionals[0]!,
    "inbox",
    async (entry, env, _machine, thread) => {
      if (thread.settled) {
        await callOn(entry, "t3_thread_organize", { threadId: thread.threadId, action: "unsettle" }, env);
      }
      return (await callOn(entry, "t3_thread_organize", { threadId: thread.threadId, action: "unsnooze" }, env)) as Record<string, unknown>;
    },
    cache,
  );
  if (values.json) {
    emitJson(sink, answer.value);
    return EXIT_OK;
  }
  sink.out.push(`in the inbox ${label(answer.machine, String(answer.thread.threadId))}`);
  return EXIT_OK;
}

async function commandSchedule(
  values: Record<string, unknown>,
  positionals: string[],
  sink: Sink,
  cache: RoutesCache,
): Promise<number> {
  const modes: Array<[string, boolean]> = [
    ["--list", Boolean(values.list)],
    ["--cancel", values.cancel !== undefined],
    ["--disable", values.disable !== undefined],
    ["--enable", values.enable !== undefined],
  ];
  const chosen = modes.filter(([, on]) => on).map(([name]) => name);
  if (chosen.length > 1) throw new Usage(`${chosen.join(" and ")} are separate; pick one`);
  if (values.word && chosen.length > 0) throw new Usage(`${chosen[0]} takes no --word`);
  if (values.all && !values.list) throw new Usage("--all goes with --list");
  if (values.list) return commandScheduleList(values, positionals, sink, cache);
  if (values.cancel !== undefined) return commandScheduleCancel(values, positionals, sink, cache);
  if (values.disable !== undefined) return commandScheduleSetEnabled(values, positionals, sink, cache, false);
  if (values.enable !== undefined) return commandScheduleSetEnabled(values, positionals, sink, cache, true);
  const threadRef = positionals[0];
  const prompt = positionals[1];
  const scheduleTextValue = positionals[2];
  if (threadRef === undefined || prompt === undefined || scheduleTextValue === undefined) {
    throw new Usage("schedule needs ID PROMPT and SCHEDULE, or --list / --cancel ID");
  }
  if (!threadRef.trim()) throw new Usage("ID needs a thread id");
  if (!prompt.trim()) throw new Usage("PROMPT needs a file");
  const schedule = parseSchedule(scheduleTextValue);
  if (schedule.type === "once") {
    const when = momentMs(schedule.runAt);
    if (when !== null && when <= Date.now()) throw new Usage(`${String(schedule.runAt)} is not in the future`);
  }
  const [threadMachine, threadPrefix] = splitThreadRef(threadRef);
  const machineRoute = await picked((threadMachine || values.server) as string | undefined, cache);
  const selfEntry = threadEntry();
  const selfId = envValue("T3CODE_THREAD_ID") || null;

  const setup = async (): Promise<
    | { problem: string }
    | { thread: Record<string, unknown>; project: Record<string, unknown>; args: Record<string, unknown>; sent: unknown; direct: boolean }
  > => {
    const rawRef = threadRef.trim();
    const prefix = threadPrefix;
    if (!prefix) return { problem: "ID needs a thread id" };
    const resolved = await resolveOn(machineRoute.entry, machineRoute.env, machineRoute.name, prefix, "schedule");
    if (resolved.problem) return { problem: resolved.problem.message };
    if (resolved.miss || !resolved.thread) return { problem: `no thread on ${machineRoute.name} matches ${rawRef}` };
    const thread = resolved.thread;
    if (thread.settled) {
      return {
        problem: `thread ${label(machineRoute.name, String(thread.threadId))} is settled; start a fresh thread first`,
      };
    }
    let live: Array<Record<string, unknown>>;
    try {
      live = await projectsOn(machineRoute.entry, machineRoute.env);
    } catch (error) {
      if (error instanceof Failure) return { problem: error.message };
      throw error;
    }
    const projects = projectsOf({ projects: live });
    let project: Record<string, unknown> | undefined;
    if (values.project !== undefined) {
      if (!String(values.project).trim()) return { problem: "--project needs a name or path" };
      const pickedProject = pickProject(projects, String(values.project), machineRoute.name);
      if (pickedProject.problem !== undefined) return { problem: pickedProject.problem };
      project = pickedProject.project;
    } else {
      const pid = thread.projectId;
      project = projects.find((item) => item.id === pid);
      if (project === undefined) {
        return {
          problem: `no project on ${machineRoute.name} holds thread ${label(machineRoute.name, String(thread.threadId))}; pass --project`,
        };
      }
    }
    const rootText = project!.workspaceRoot;
    if (!rootText) {
      return {
        problem: `no project root on ${machineRoute.name} for ${project!.title || project!.id}`,
      };
    }
    const root = resolvePath(expandUser(String(rootText)));
    const rawPrompt = prompt.trim();
    const pathText = promptPath(rawPrompt, root);
    const title = stemOf(rawPrompt).trim();
    if (!title) return { problem: "PROMPT needs a file name; it has no stem" };
    const threadId = bare(String(thread.threadId));
    const pointer = values.word ? title : pointerPrompt(pathText, root, threadId);
    const args: Record<string, unknown> = {
      projectId: project!.id,
      title,
      prompt: pointer,
      schedule,
      freshSession: false,
      bindToCurrentThread: true,
      enabled: true,
    };
    const matches = await scheduledTasksTitled(machineRoute.entry, String(project!.id), title, machineRoute.env);
    if (matches.length > 1) {
      return {
        problem: `${matches.length} scheduled tasks in ${project!.title || project!.id} are titled ${pyRepr(title)}; cancel one first`,
      };
    }
    const elsewhere = boundElsewhere(matches[0] ?? null, threadId);
    if (elsewhere) {
      return {
        problem: `task ${pyRepr(title)} is already bound to ${label(machineRoute.name, elsewhere)}; cancel it first`,
      };
    }
    if (matches.length > 0) args.scheduledTaskId = matches[0]!.scheduledTaskId;
    if (selfId && bare(String(thread.threadId)) === bare(selfId)) {
      if (!selfEntry) {
        return {
          problem:
            `thread ${label(machineRoute.name, String(thread.threadId))} is this thread, but no thread MCP session reached the service; ` +
            "call the raw MCP schedule_task tool with bindToCurrentThread true and these arguments:\n" +
            pyJsonDumps(args),
        };
      }
      return { thread, project: project!, args, sent: null, direct: true };
    }
    const text =
      "Call schedule_task with exactly these arguments " +
      "and report back the scheduledTaskId and nextRunAt:\n" +
      pyJsonDumps(args);
    const sent = await callOn(
      machineRoute.entry,
      "t3_thread_send",
      { threadId: thread.threadId, message: text, mode: "auto" },
      machineRoute.env,
    );
    return { thread, project: project!, args, sent, direct: false };
  };

  const answer = await setup();
  if ("problem" in answer) throw new Usage(answer.problem);
  const { thread, project, args, sent, direct } = answer;
  const threadId = String(thread.threadId);
  if (direct) {
    const task = await callOn(selfEntry!, "schedule_task", args, null);
    if (typeof task !== "object" || task === null || Array.isArray(task)) {
      throw new Failure(`schedule_task: unexpected answer ${oneLine(JSON.stringify(task))}`);
    }
    const summary = taskSummary(task as Record<string, unknown>, threadId, String(thread.link || ""));
    if (values.json) {
      emitJson(sink, {
        threadId,
        projectId: project.id,
        taskArguments: args,
        task: {
          scheduledTaskId: summary.scheduledTaskId,
          boundThreadId: summary.boundThreadId,
          nextRunAt: summary.nextRunAt,
          link: summary.link,
        },
      });
      return EXIT_OK;
    }
    reportScheduled(machineRoute.name, summary, sink);
    return EXIT_OK;
  }
  let link = "";
  if (typeof sent === "object" && sent !== null) {
    const found = (sent as Record<string, unknown>).link;
    if (found) link = String(found);
  }
  if (!link) link = String(thread.link || "");
  if (values.json) {
    emitJson(sink, { threadId, projectId: project.id, taskArguments: args, send: sent });
    if (!values.wait) return EXIT_OK;
  } else {
    sink.out.push(`sent ${label(machineRoute.name, threadId)}`);
    if (link) sink.out.push(link);
    if (!values.wait) return EXIT_OK;
  }
  const found = await waitForBoundTask(
    machineRoute.entry,
    String(project.id),
    String(args.title),
    threadId,
    machineRoute.env,
  );
  const title = String(args.title);
  const elsewhere = boundElsewhere(found, threadId);
  if (elsewhere) {
    throw new Usage(
      `task ${pyRepr(title)} is bound to ${label(machineRoute.name, elsewhere)}; cancel it first`,
    );
  }
  if (values.json) {
    emitJson(sink, { task: found });
    return EXIT_OK;
  }
  const threadLabel = label(machineRoute.name, threadId);
  if (boundToThread(found, threadId)) {
    reportScheduled(machineRoute.name, taskSummary(found!, threadId, link), sink);
    return EXIT_OK;
  }
  if (found === null) {
    sink.out.push(
      `no task titled ${pyRepr(title)} appeared in ${SCHEDULE_WAIT_SECONDS}s; ` +
        `${threadLabel} may still bind it in this run, or on its next run`,
    );
  } else {
    sink.out.push(
      `task ${pyRepr(title)} exists without a binding to ${threadLabel}; ` +
        "it may bind in this run, or on its next run",
    );
  }
  return EXIT_OK;
}

async function commandScheduleList(
  values: Record<string, unknown>,
  positionals: string[],
  sink: Sink,
  cache: RoutesCache,
): Promise<number> {
  if (positionals.length > 0) throw new Usage("--list takes no ID PROMPT or SCHEDULE");
  if (values.project !== undefined && !String(values.project).trim()) {
    throw new Usage("--project needs a name or path");
  }
  const entry = homeOf(cache);
  const env = null;
  let titleError: string | null = null;
  let allProjects: Array<Record<string, unknown>> = [];
  try {
    allProjects = await projectsOn(entry, env);
  } catch (error) {
    if (values.project !== undefined) throw error;
    if (!(error instanceof Failure)) throw error;
    titleError = error.message;
  }
  const titles: Record<string, string> = {};
  for (const project of allProjects) {
    if (!project.deletedAt) titles[String(project.id)] = String(project.title || "");
  }
  const args: Record<string, unknown> = {};
  if (values.project !== undefined) {
    const { project, problem } = pickProject(projectsOf({ projects: allProjects }), String(values.project), HOME);
    if (problem !== undefined) throw new Usage(problem);
    args.projectId = project!.id;
  }
  const tasks = (((await callOn(entry, "list_scheduled_tasks", args, env)) as Record<string, unknown>)
    .tasks as Array<Record<string, unknown>>) || [];
  if (titleError !== null) sink.err.push(`threads: project titles unavailable: ${titleError}`);
  if (values.json) {
    emitJson(sink, { tasks });
    return EXIT_OK;
  }
  // Plain --list defaults to tasks bound to this thread. When this call
  // carries no current thread id, showing every task with a line saying so
  // beats filtering to the wrong thread.
  const selfId = (envValue("T3CODE_THREAD_ID") || "").trim() || null;
  let header: string | null = null;
  let shown = tasks;
  if (!values.all) {
    if (selfId !== null) {
      const [, selfPrefixRaw] = splitThreadRef(selfId);
      const wanted = selfPrefixRaw.startsWith("mcp:") ? selfPrefixRaw.slice(4) : selfPrefixRaw;
      shown = tasks.filter(
        (task) =>
          task.boundThreadId &&
          (bare(String(task.boundThreadId)).startsWith(wanted) ||
            tail(String(task.boundThreadId)).startsWith(wanted)),
      );
      header = `scheduled tasks for ${HOME}/${short(selfPrefixRaw)}`;
    } else {
      header = "all scheduled tasks (current thread unknown)";
    }
  }
  const rows: Array<Array<string>> = [];
  const ordered = [...shown].sort((left, right) => {
    const leftKey = String(left.nextRunAt || "9999");
    const rightKey = String(right.nextRunAt || "9999");
    if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
    const leftTitle = String(left.title || "");
    const rightTitle = String(right.title || "");
    return leftTitle < rightTitle ? -1 : leftTitle > rightTitle ? 1 : 0;
  });
  for (const task of ordered) {
    let state: string;
    if (String(task.prompt || "").includes(SETUP_MARKER)) state = "setup failed";
    else if (task.blockedByPolicy) state = "blocked";
    else if (!(task.enabled ?? true)) state = "paused";
    else if (task.lastRunStatus === "failed") state = "failed";
    else if (task.lastRunStatus === "running") state = "running";
    else state = "ready";
    rows.push([
      taskShort(String(task.scheduledTaskId || "")),
      String(task.title || "(untitled)"),
      scheduleText((task.schedule as Record<string, unknown>) || {}),
      nextText(task.nextRunAt),
      state,
      task.boundThreadId ? label(HOME, String(task.boundThreadId)) : "-",
      titles[String(task.projectId)] || "-",
    ]);
  }
  if (header !== null) sink.out.push(header);
  if (rows.length === 0) {
    sink.out.push("no scheduled tasks");
    return EXIT_OK;
  }
  rows.unshift(["task", "title", "schedule", "next", "state", "thread", "project"]);
  sink.out.push(...table(rows));
  return EXIT_OK;
}

async function commandScheduleCancel(
  values: Record<string, unknown>,
  positionals: string[],
  sink: Sink,
  cache: RoutesCache,
): Promise<number> {
  if (positionals.length > 0) throw new Usage("--cancel takes a task title or id, not ID PROMPT or SCHEDULE");
  if (values.project !== undefined && String(values.project).trim()) {
    throw new Usage("--cancel looks a task up by title or id; leave --project out");
  }
  const wanted = String(values.cancel).trim();
  if (!wanted) throw new Usage("--cancel needs a title or task id");
  const entry = homeOf(cache);
  const tasks = (((await callOn(entry, "list_scheduled_tasks", {}, null)) as Record<string, unknown>)
    .tasks as Array<Record<string, unknown>>) || [];
  const matches = taskMatches(tasks, wanted);
  const task = singleTask(matches, wanted);
  const deleted = await callOn(entry, "delete_scheduled_task", { scheduledTaskId: task.scheduledTaskId }, null);
  if (values.json) {
    emitJson(sink, { deleted, task });
    return EXIT_OK;
  }
  sink.out.push(`cancelled ${task.scheduledTaskId}  ${task.title || ""}`.replace(/\s+$/, ""));
  return EXIT_OK;
}

async function commandScheduleSetEnabled(
  values: Record<string, unknown>,
  positionals: string[],
  sink: Sink,
  cache: RoutesCache,
  enabled: boolean,
): Promise<number> {
  const verb = enabled ? "--enable" : "--disable";
  const word = enabled ? "resumed" : "paused";
  if (positionals.length > 0) throw new Usage(`${verb} takes a task title or id, not ID PROMPT or SCHEDULE`);
  if (values.project !== undefined && String(values.project).trim()) {
    throw new Usage(`${verb} looks a task up by title or id; leave --project out`);
  }
  const wanted = String(enabled ? values.enable : values.disable).trim();
  if (!wanted) throw new Usage(`${verb} needs a title or task id`);
  const entry = homeOf(cache);
  const tasks = (((await callOn(entry, "list_scheduled_tasks", {}, null)) as Record<string, unknown>)
    .tasks as Array<Record<string, unknown>>) || [];
  const matches = taskMatches(tasks, wanted);
  const task = singleTask(matches, wanted);
  const args: Record<string, unknown> = { scheduledTaskId: task.scheduledTaskId, enabled };
  for (const key of ["title", "prompt", "schedule"]) {
    if (key in task) args[key] = task[key];
  }
  const updated = await callOn(entry, "schedule_task", args, null);
  if (values.json) {
    emitJson(sink, { updated, task });
    return EXIT_OK;
  }
  sink.out.push(`${word} ${task.scheduledTaskId}  ${task.title || ""}`.replace(/\s+$/, ""));
  return EXIT_OK;
}

function singleTask(matches: Array<Record<string, unknown>>, wanted: string): Record<string, unknown> {
  if (matches.length === 0) throw new Usage(`no scheduled task matches ${pyRepr(wanted)}`);
  if (matches.length > 1) {
    const lines = [`${matches.length} scheduled tasks match ${pyRepr(wanted)}:`];
    for (const task of matches) lines.push(`  ${task.scheduledTaskId}  ${task.title}`);
    lines.push("pass a short id to choose one");
    throw new Usage(lines.join("\n"));
  }
  return matches[0]!;
}

/* Routing for the write verbs: homelab's config entry is the only session.
 * The thread's own token is not consulted here; only `schedule` reads it,
 * for its direct path. */

function homeOf(cache: RoutesCache): McpEntry {
  if (cache.home === undefined) cache.home = homeEntry();
  return cache.home;
}

async function linkIdsOf(cache: RoutesCache): Promise<Record<string, string>> {
  if (cache.links === undefined) {
    const payload = (await toolCall(homeOf(cache), "t3_environment_links", {})) as Record<string, unknown>;
    const found: Record<string, string> = {};
    for (const link of (payload.links as Array<Record<string, unknown>>) || []) {
      if (link.label && link.environmentId) found[String(link.label)] = String(link.environmentId);
    }
    cache.links = found;
  }
  return cache.links;
}

async function routedEntries(cache: RoutesCache): Promise<Route[]> {
  const home = homeOf(cache);
  const env = (await linkIdsOf(cache))[PEER];
  if (!env) {
    return [
      { name: HOME, entry: home, env: null },
      { name: PEER, entry: null, env: null },
    ];
  }
  return [
    { name: HOME, entry: home, env: null },
    { name: PEER, entry: { ...home, name: PEER }, env },
  ];
}

async function picked(
  server: string | undefined,
  cache: RoutesCache,
): Promise<{ name: string; entry: McpEntry; env: string | null }> {
  if (server !== undefined && !(MACHINES as readonly string[]).includes(server)) {
    throw new Usage(`${server} is not a machine threads drives; use homelab or asus`);
  }
  const name = server || HOME;
  const entry = homeOf(cache);
  if (name === HOME) return { name, entry, env: null };
  const env = (await linkIdsOf(cache))[name];
  if (!env) throw notLinked(name);
  return { name, entry: { ...entry, name }, env };
}


async function routeTo(
  target: string,
  cache: RoutesCache,
): Promise<{ tries: Array<Route & { prefix: string }>; fixed: boolean }> {
  const [machine, prefix] = splitThreadRef(target);
  const entries = (await routedEntries(cache)).filter((entry) => entry.entry !== null) as Array<
    Route & { entry: McpEntry }
  >;
  const known = new Map(entries.map((entry) => [entry.name, entry]));
  if (machine !== null) {
    const hit = known.get(machine);
    if (hit?.entry) return { tries: [{ ...hit, prefix }], fixed: true };
    throw notLinked(machine);
  }
  if (prefix.includes("/")) {
    const head = prefix.split("/", 1)[0]!;
    throw new Usage(`${head} is not a machine threads drives; use homelab or asus`);
  }
  return { tries: entries.map((entry) => ({ ...entry, prefix })), fixed: false };
}

async function onAgent(
  target: string,
  verb: string,
  action: (
    entry: McpEntry,
    env: string | null,
    machine: string,
    thread: Record<string, unknown>,
  ) => Promise<unknown>,
  cache: RoutesCache,
): Promise<{ machine: string; thread: Record<string, unknown>; value: unknown }> {
  const { tries, fixed } = await routeTo(target, cache);
  const problems: string[] = [];
  let failed = false;
  for (const { name, entry, env, prefix } of tries) {
    let value: unknown;
    try {
      const resolved = await resolveOn(entry!, env, name, prefix, verb);
      if (resolved.problem) throw new Usage(resolved.problem.message);
      if (resolved.miss || !resolved.thread) {
        problems.push(`no thread on ${name} matches ${prefix}`);
        continue;
      }
      try {
        value = await action(entry!, env, name, resolved.thread);
      } catch (error) {
        if (error instanceof Failure) throw new Failed(new Failure(`${name}: ${error.message}`));
        const detail =
          error instanceof Error ? `${error.constructor.name}: ${error.message}` : String(error ?? "");
        throw new Failed(new Failure(`${name} failed: ${oneLine(detail)}`));
      }
      return { machine: name, thread: resolved.thread, value };
    } catch (error) {
      if (error instanceof Failed) throw error.error;
      if (error instanceof Usage) throw error;
      if (error instanceof Failure) {
        if (fixed) throw error;
        failed = true;
        problems.push(error.message);
        continue;
      }
      throw error;
    }
  }
  if (failed) throw new Failure(problems.join("\n"));
  throw new Usage(problems.join("\n"));
}

/* The completion daemon's view of T3. One module-level route cache keeps the
 * link list, the way threads.links() caches it for the life of the process. */

const NOTIFY_ROUTES: RoutesCache = {};
const NOTIFY_READ_ITEMS = 20;

export interface NotifyMachineLists {
  snapshots: Record<string, Array<Record<string, unknown>>>;
  /** A machine that did not answer, and the line to log about it. */
  failures: Record<string, string>;
}

/** One whole thread list per machine. A failed machine reads as an empty list
 * and is named in failures, so the daemon never treats its silence as an
 * absence. A homelab failure that no link could answer is thrown instead. */
export async function machineSnapshots(): Promise<NotifyMachineLists> {
  const states = await loadRoutes(NOTIFY_ROUTES);
  const snapshots: Record<string, Array<Record<string, unknown>>> = {};
  const failures: Record<string, string> = {};
  await Promise.all(
    states.map(async (state) => {
      if (state.entry === null) {
        snapshots[state.name] = [];
        failures[state.name] = notLinked(state.name).message;
        return;
      }
      try {
        snapshots[state.name] = await allThreads(state.entry, state.env);
      } catch (error) {
        snapshots[state.name] = [];
        failures[state.name] =
          error instanceof Failure
            ? error.message
            : `${(error as Error)?.constructor?.name ?? "Error"}: ${error instanceof Error ? error.message : String(error)}`;
      }
    }),
  );
  return { snapshots, failures };
}

/** The last assistant message of the finished run, or the last item. Strict
 * mode returns an empty string when the run left no assistant message
 * instead of falling back to another run's text. */
export async function machineFinalMessage(
  machine: string,
  thread: Record<string, unknown>,
  strict: boolean,
): Promise<string> {
  const states = await loadRoutes(NOTIFY_ROUTES);
  const route = states.find((state) => state.name === machine);
  if (!route || route.entry === null) throw notLinked(machine);
  const payload = (await callOn(
    route.entry,
    "t3_thread_read",
    {
      threadId: thread.threadId,
      view: "messages",
      limit: NOTIFY_READ_ITEMS,
      maxCharsPerItem: FULL_CHARS,
      beforePosition: END,
    },
    route.env,
  )) as Record<string, unknown>;
  const items = (payload.items as Array<Record<string, unknown>>) || [];
  let assistant = items.filter((item) => item.type === "assistant_message");
  const runId = thread.latestRunId;
  if (runId) {
    const fromRun = assistant.filter((item) => item.runId === runId);
    if (fromRun.length > 0) assistant = fromRun;
    else if (strict) return "";
  }
  const pool = assistant.length > 0 ? assistant : items;
  const chosen = pool.slice(-1);
  if (chosen.length === 0) return "";
  return String(chosen[0]!.text || chosen[0]!.title || "");
}

/* The library surface another tool calls: startThread, sendText,
 * retitleThread and modelFor. sendText takes an optional role and
 * reconfigures the thread to that role's current model inside the same
 * resolved send, so a bot wake follows a peak switch live. Each one is
 * the verb's own path underneath, so a bot and a human cannot drift
 * apart. */

/** Launch a snoozed thread and return its id. */
export async function startThread(
  project: string | null,
  title: string,
  task: string | null,
  role: Role,
): Promise<string> {
  const machine = HOME;
  const entry = homeEntry();
  const args = startArguments(
    title,
    task ?? undefined,
    project ?? undefined,
    role,
    "full-access",
    undefined,
  );
  let outcome: { started: Record<string, unknown>; warning: Failure | null };
  try {
    outcome = await launchSnoozed(entry, null, machine, args, project ?? undefined, null);
  } catch (error) {
    if (error instanceof Failure) throw error;
    const text = error instanceof Error ? error.message : String(error ?? "");
    throw new Failure(`${HOME} MCP call failed: ${text}`);
  }
  if (outcome.warning !== null) throw outcome.warning;
  return String(outcome.started.threadId);
}

/** Deliver one message through the same path as `threads send`. When
 * role is given, the thread is reconfigured to that role's current model
 * first, inside the same resolved send, so a wake sent after a peak
 * switch runs on the new model. A configure refusal propagates and the
 * message is not sent. */
export async function sendText(threadId: string, message: string, fresh: boolean, cache: RoutesCache = {}, role?: Role): Promise<unknown> {
  if (!threadId.trim()) throw new Usage("send_text needs a thread id");
  if (!message.trim()) throw new Usage("send_text needs a message; it read nothing");
  const settled = await onAgent(
    threadId,
    "send",
    async (entry, env, _machine, thread) => {
      if (role !== undefined) {
        await callOn(
          entry,
          "t3_thread_configure",
          { threadId: thread.threadId, modelSelection: modelFor(role) },
          env,
        );
      }
      const args: Record<string, unknown> = { threadId: thread.threadId, message };
      // Bot wakes pass fresh=false. A wake after a gap of over 30 minutes
      // starts a new session instead, so the bot rereads notes/bots.md and
      // its state file rather than continuing a long idle conversation.
      // A thread already showing a working or queued run keeps its
      // session however old updatedAt reads, so a second wake queued
      // behind the first fresh-context wake does not force another one.
      // The stale read comes from the same resolved snapshot the
      // configure above ran against, so freshness is unaffected by it.
      const updatedAt = momentMs(thread.updatedAt);
      const stale = updatedAt !== null && Date.now() - updatedAt > 30 * 60 * 1000;
      if (fresh || (stale && !isWorking(thread))) args.freshContext = true;
      const sent = await callOn(entry, "t3_thread_send", args, env);
      if (thread.snoozedUntil === SNOOZE_UNTIL) {
        try {
          await callOn(entry, "t3_thread_organize", {
            threadId: thread.threadId,
            action: "snooze",
            snoozedUntil: SNOOZE_UNTIL,
          }, env);
        } catch {
          // The message is already delivered; a failed re-snooze stays silent.
        }
      }
      return sent;
    },
    cache,
  );
  return settled.value;
}

/** Interrupt one thread's active run. The stop verb's own call. */
export async function interruptThread(threadId: string): Promise<unknown> {
  const settled = await onAgent(
    threadId,
    "stop",
    async (entry, env, _machine, thread) =>
      callOn(entry, "t3_thread_interrupt", { threadId: thread.threadId, stop: true }, env),
    {},
  );
  return settled.value;
}

/** Settle one thread. The settle verb's own call. */
export async function settleThread(threadId: string): Promise<unknown> {
  const settled = await onAgent(
    threadId,
    "settle",
    async (entry, env, _machine, thread) =>
      callOn(entry, "t3_thread_organize", { threadId: thread.threadId, action: "settle" }, env),
    {},
  );
  return settled.value;
}

/** Rename a thread's title; the update answer. */
export async function retitleThread(threadId: string, title: string, cache: RoutesCache = {}): Promise<unknown> {
  const settled = await onAgent(
    threadId,
    "rename",
    async (entry, env, _machine, thread) =>
      callOn(entry, "t3_thread_update", { threadId: thread.threadId, action: "rename", title }, env),
    cache,
  );
  return settled.value;
}

/* Tool surface. */

interface Reply {
  ok: boolean;
  text?: string;
  error?: string;
  exitCode: number;
}

const ID_VERBS = new Set([
  "schedule",
  "wait",
  "read",
  "send",
  "stop",
  "settle",
  "snooze",
  "inbox",
  "notify-me",
]);

function psOptions(values: Record<string, unknown>): ParsedPs {
  return {
    json: Boolean(values.json),
    project: values.project as string | undefined,
    limit: values.limit as number | undefined,
    search: values.search as string | undefined,
    includeSettled: Boolean(values.includeSettled),
  };
}

function readOptions(values: Record<string, unknown>, id: string): ParsedRead {
  return {
    json: Boolean(values.json),
    id,
    limit: values.limit as number,
    noToolcalls: Boolean(values.noToolcalls),
    full: (values.full as number | undefined) ?? null,
  };
}

export const threadsTool: ToolDef = {
  name: "threads",
  description:
    "Orchestrate T3 Code threads on homelab and asus: list, read, start, send, wait, schedule, stop, settle, snooze, inbox, projects, activity, and register a completion command.",
  usage: "threads <verb> ...; threads --help lists the verbs",
  helpThroughRun: true,
  help: async () => topHelp(80),
  run: async (args: string[], ctx?: { stdin?: string; width?: number; cwd?: string }) => {
    const wide = formatWidth(ctx?.width);
    const fail = (message: string, exitCode: number): Reply => ({ ok: false, error: message, exitCode });
    let parsed: Parsed;
    try {
      parsed = parseThreads(args);
    } catch (error) {
      if (error instanceof ArgError) return fail(argErrorText(error, wide), EXIT_USAGE);
      return fail(error instanceof Error ? error.message : String(error), EXIT_USAGE);
    }
    if ("help" in parsed) return { ok: true, text: helpFor(parsed.help, wide), exitCode: 0 };
    if (ID_VERBS.has(parsed.verb) && parsed.positionals.length > 0) {
      // A lone `-` reads the id from stdin. An id blank either way refuses.
      if (parsed.positionals[0] === "-") {
        const id = (ctx?.stdin ?? "").trim();
        if (!id) return fail("threads: the id read nothing; pass one, or pipe it to -", EXIT_USAGE);
        parsed.positionals[0] = id;
      } else if (!parsed.positionals[0]!.trim()) {
        return fail("threads: the id read nothing; pass one, or pipe it to -", EXIT_USAGE);
      }
    }
    const sink: Sink = { out: [], err: [] };
    const cache: RoutesCache = {};
    const values = parsed.values;
    const positionals = parsed.positionals;
    let status = EXIT_OK;
    try {
      switch (parsed.verb) {
        case "ps": {
          const answer = await commandPs(psOptions(values), sink.err, cache);
          if (answer.text) sink.out.push(answer.text);
          status = answer.exitCode;
          break;
        }
        case "read": {
          const answer = await commandRead(readOptions(values, positionals[0]!), ctx?.stdin, cache);
          if (answer.text) sink.out.push(answer.text);
          status = answer.exitCode;
          break;
        }
        case "activity":
          status = await commandActivity(values, sink, cache);
          break;
        case "projects":
          if (parsed.form === "projects add") {
            status = await commandProjectAdd(values, positionals, sink, cache, ctx?.cwd ?? process.cwd());
          } else if (parsed.form === "projects remove") {
            status = await commandProjectRemove(values, positionals, sink, cache);
          } else {
            status = await commandProjects(values, sink, cache);
          }
          break;
        case "start":
          status = await commandStart(values, positionals, sink, cache, ctx?.stdin);
          break;
        case "schedule":
          status = await commandSchedule(values, positionals, sink, cache);
          break;
        case "wait":
          status = await commandWait(values, positionals, sink, cache);
          break;
        case "send":
          status = await commandSend(values, positionals, sink, cache, ctx?.stdin);
          break;
        case "notify-me":
          status = await commandNotify(values, positionals, parsed.command, args, sink);
          break;
        case "stop":
          status = await commandStop(values, positionals, sink, cache);
          break;
        case "settle":
          status = await commandSettle(values, positionals, sink, cache);
          break;
        case "snooze":
          status = await commandSnooze(values, positionals, sink, cache);
          break;
        case "inbox":
          status = await commandInbox(values, positionals, sink, cache);
          break;
        default:
          return fail(`threads: ${parsed.verb} is not routed`, EXIT_FAILED);
      }
      const reply: Reply = { ok: status === 0, exitCode: status };
      if (sink.out.length > 0) reply.text = sink.out.join("\n");
      if (sink.err.length > 0) reply.error = sink.err.join("\n");
      return reply;
    } catch (error) {
      if (error instanceof Usage) return fail(`threads: ${error.message}`, EXIT_USAGE);
      if (error instanceof Failure) return fail(`threads: ${error.message}`, 1);
      return fail(`threads: ${error instanceof Error ? error.message : String(error)}`, 1);
    }
  },
};
