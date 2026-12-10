import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolDef } from "./service.ts";
import { notifyRequest, NotifyFailure } from "./notify.ts";
import { bare, short, splitThreadRef, tail, THREAD_MACHINES } from "./thread-refs.ts";
import {
  collapseWhitespace,
  formatAction,
  formatUsage,
  formatWidth,
  wrapGreedy,
} from "./argparse.ts";
import { oneLine, pyRepr } from "./py-text.ts";

/**
 * threads - live thread lists and reads through homelab's one MCP session.
 *
 * Reached as `custom-tooling threads ps ...` and
 * `custom-tooling threads read ...`. Byte-for-byte parity with bin/threads
 * for these two verbs: same argv, same stdout, same stderr, same status.
 * Nothing else of `threads` moves in this slice.
 *
 * The service reaches T3 over the MCP streamable-HTTP endpoint. The entry
 * is the thread's own T3_MCP_URL plus T3_MCP_BEARER_TOKEN when a run
 * supplies both, else {"url", "token"} from
 * ~/.pi/user/t3mcp/config.json, defaulting the url to
 * http://localhost:3773. The bearer never reaches a log or an assertion;
 * tests point at a stub with a fake bearer they make up.
 */

const SELF = "~/.pi/agent/bin/threads";
const END = 2 ** 31 - 1;
const SHORT = 8;
const TAIL_CHARS = 2000;
const FULL_CHARS = 20000;
const READ_ITEMS = 100;
const LINK_HELP = "turn Linked environments on in T3 Settings, under Labs, then retry";
const DEFAULT_URL = "http://localhost:3773";
// homelab first, asus second, the order threads.py uses.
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

/* The help screens. Width follows the terminal the human CLI sees, the way
 * shutil does for the Python CLIs; the service default of 80 matches a
 * width-less Pi tool call. The layout itself is argparse.ts. */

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
  "the thread is snoozed, and inbox otherwise. A schedule column shows a bound " +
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

/* Command-line parsing with argparse's error routing: a bad value or a
 * missing required argument fails with the verb's usage, while an unknown
 * flag or a stray positional fails with the top usage. */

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

type Parsed =
  | { help: "top" | "ps" | "read" | "notify" }
  | { verb: string; ps?: ParsedPs; read?: ParsedRead; notify?: ParsedNotify };

function parseThreads(argv: string[], wide: number): Parsed {
  const failTop = (message: string): never => {
    throw { top: true, message: `${topUsage(wide)}\nthreads: error: ${message}` };
  };
  const failPs = (message: string): never => {
    throw { top: false, message: `${psUsage(wide)}\nthreads ps: error: ${message}` };
  };
  const failRead = (message: string): never => {
    throw { top: false, message: `${readUsage(wide)}\nthreads read: error: ${message}` };
  };
  const invalidChoice = (verb: string): never => {
    failTop(
      `argument command: invalid choice: '${verb}' (choose from ${VERBS.map((v) => `'${v}'`).join(", ")})`,
    );
  };

  // The verb comes first, the way argparse reads the command: a help
  // flag where the verb stands is the top help, and anything else there
  // is either the verb or an invalid choice, even with --help later.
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
  if (!VERBS.includes(verb)) invalidChoice(verb);
  if (verb === "notify-me") {
    if (leadingExtras.length > 0) failTop(`unrecognized arguments: ${leadingExtras.join(" ")}`);
    const parsed = parseNotify(rest.slice(1), wide, failTop, failNotify(wide), argv.includes("--"));
    if ("help" in parsed) return { help: "notify" };
    return { verb, notify: parsed.notify };
  }
  if (verb !== "ps" && verb !== "read") return { verb };
  if (leadingExtras.length > 0) failTop(`unrecognized arguments: ${leadingExtras.join(" ")}`);
  {
    const tail = rest.slice(1);

  if (verb === "ps") {
    const options = ["project", "limit", "search", "include-settled", "json", "help"];
    let project: string | undefined;
    let limit: number | undefined;
    let search: string | undefined;
    let includeSettled = false;
    const extras: string[] = [];
    const positionals: string[] = [];
    let i = 0;
    while (i < tail.length) {
      const token = tail[i]!;
      if (token === "--") {
        for (let j = i + 1; j < tail.length; j++) positionals.push(tail[j]!);
        break;
      }
      if (isHelpToken(token)) return { help: "ps" };
      if (token.startsWith("--") && token.length > 2) {
        const eq = token.indexOf("=");
        const matched = matchLong(eq < 0 ? token : token.slice(0, eq), options);
        if (matched === null) {
          extras.push(token);
          i++;
          continue;
        }
        if (matched === "help") {
          if (eq >= 0) failPs(`argument -h/--help: ignored explicit argument '${token.slice(eq + 1)}'`);
          return { help: "ps" };
        }
        if (matched === "json") {
          if (eq >= 0) failPs(`argument --json: ignored explicit argument '${token.slice(eq + 1)}'`);
          json = true;
          i++;
          continue;
        }
        if (matched === "include-settled") {
          if (eq >= 0) failPs(`argument --include-settled: ignored explicit argument '${token.slice(eq + 1)}'`);
          includeSettled = true;
          i++;
          continue;
        }
        let taken = eq < 0 ? null : token.slice(eq + 1);
        if (taken === null) {
          const next = tail[i + 1];
          if (next === undefined || looksLikeOption(next)) {
            failPs(`argument --${matched}: expected one argument`);
          }
          taken = next;
          i++;
        }
        try {
          if (matched === "project") project = taken;
          else if (matched === "search") search = taken;
          else limit = pythonInt(taken!, "positive", null, "--limit");
        } catch (error) {
          if (error !== null && typeof error === "object" && "message" in (error as Record<string, unknown>)) {
            failPs((error as { message: string }).message);
          }
          throw error;
        }
        i++;
        continue;
      }
      if (token.startsWith("-") && token.length > 1) {
        extras.push(token);
        i++;
        continue;
      }
      positionals.push(token);
      i++;
    }
    if (positionals.length > 0) extras.push(...positionals);
    if (extras.length > 0) failTop(`unrecognized arguments: ${extras.join(" ")}`);
    return { verb, ps: { json, project, limit, search, includeSettled } };
  }

  const options = ["limit", "no-toolcalls", "full", "json", "help"];
  let limit = 10;
  let noToolcalls = false;
  let full: number | null = null;
  const positionals: string[] = [];
  const extras: string[] = [];
  let i = 0;
  while (i < tail.length) {
    const token = tail[i]!;
    if (token === "--") {
      for (let j = i + 1; j < tail.length; j++) positionals.push(tail[j]!);
      break;
    }
      if (isHelpToken(token)) return { help: "read" };
    if (token.startsWith("--") && token.length > 2) {
      const eq = token.indexOf("=");
      const matched = matchLong(eq < 0 ? token : token.slice(0, eq), options);
      if (matched === null) {
        extras.push(token);
        i++;
        continue;
      }
      if (matched === "help") {
        if (eq >= 0) failRead(`argument -h/--help: ignored explicit argument '${token.slice(eq + 1)}'`);
        return { help: "read" };
      }
      if (matched === "json") {
        if (eq >= 0) failRead(`argument --json: ignored explicit argument '${token.slice(eq + 1)}'`);
        json = true;
        i++;
        continue;
      }
      if (matched === "no-toolcalls") {
        if (eq >= 0) failRead(`argument --no-toolcalls: ignored explicit argument '${token.slice(eq + 1)}'`);
        noToolcalls = true;
        i++;
        continue;
      }
      let taken = eq < 0 ? null : token.slice(eq + 1);
      if (taken === null) {
        const next = tail[i + 1];
        if (next !== undefined && !looksLikeOption(next)) {
          taken = next;
          i++;
        }
      }
      try {
        if (taken === null) full = FULL_CHARS;
        else if (matched === "limit") limit = pythonInt(taken, "activity_items", READ_ITEMS, "--limit");
        else full = pythonInt(taken, "chars", FULL_CHARS, "--full");
      } catch (error) {
        if (error !== null && typeof error === "object" && "message" in (error as Record<string, unknown>)) {
          failRead((error as { message: string }).message);
        }
        throw error;
      }
      i++;
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      extras.push(token);
      i++;
      continue;
    }
    positionals.push(token);
    i++;
  }
  if (positionals.length === 0) failRead("the following arguments are required: id");
  if (positionals.length > 1 || extras.length > 0) {
    failTop(`unrecognized arguments: ${[...positionals.slice(1), ...extras].join(" ")}`);
  }
  return { verb, read: { json, id: positionals[0]!, limit, noToolcalls, full } };
  }
}

/* notify-me, the one verb whose command is a verbatim tail. Argparse reaches
 * it as `id` (nargs="?") then `command` (REMAINDER): options parse until the
 * id, one `--` there is consumed as the separator, and everything after the
 * id is the command word for word. */

function failNotify(wide: number): (message: string) => never {
  return (message: string): never => {
    throw { top: false, message: `${notifyUsage(wide)}\nthreads notify-me: error: ${message}` };
  };
}

function parseNotify(
  tail: string[],
  wide: number,
  failTop: (message: string) => never,
  failVerb: (message: string) => never,
  /** `--` appears anywhere in argv, the way threads.py records it. */
  hasSeparatorInArgv: boolean,
): { notify: ParsedNotify } | { help: "notify" } {
  const options = ["help", "json", "list", "cancel"];
  let id: string | undefined;
  let list = false;
  let cancel: string | undefined;
  let separatorBeforeId = false;
  let optionsOver = false;
  const extras: string[] = [];
  let i = 0;
  while (i < tail.length && id === undefined) {
    const token = tail[i]!;
    if (!optionsOver && token === "--") {
      // Everything after the separator is positional, the id included.
      optionsOver = true;
      separatorBeforeId = true;
      i++;
      continue;
    }
    if (!optionsOver && isHelpToken(token)) return { help: "notify" };
    if (!optionsOver && token.startsWith("--") && token.length > 2) {
      const eq = token.indexOf("=");
      const matched = matchLong(eq < 0 ? token : token.slice(0, eq), options);
      if (matched === null) {
        extras.push(token);
        i++;
        continue;
      }
      if (matched === "help") {
        if (eq >= 0) failVerb(`argument -h/--help: ignored explicit argument '${token.slice(eq + 1)}'`);
        return { help: "notify" };
      }
      if (matched === "json") {
        if (eq >= 0) failVerb(`argument --json: ignored explicit argument '${token.slice(eq + 1)}'`);
        i++;
        continue;
      }
      if (matched === "list") {
        if (eq >= 0) failVerb(`argument --list: ignored explicit argument '${token.slice(eq + 1)}'`);
        list = true;
        i++;
        continue;
      }
      let taken = eq < 0 ? null : token.slice(eq + 1);
      if (taken === null) {
        const next = tail[i + 1];
        if (next === undefined || looksLikeOption(next)) failVerb(`argument --${matched}: expected one argument`);
        taken = next!;
        i++;
      }
      cancel = taken;
      i++;
      continue;
    }
    if (!optionsOver && token.startsWith("-") && token.length > 1) {
      extras.push(token);
      i++;
      continue;
    }
    id = token;
    i++;
  }
  if (extras.length > 0) failTop(`unrecognized arguments: ${extras.join(" ")}`);
  let command = tail.slice(i);
  if (!separatorBeforeId && command.length > 0 && command[0] === "--") {
    // The separator right after the id is the one argparse drops; a second
    // one stays in the command.
    command = command.slice(1);
  }
  return { notify: { id, command, list, cancel, hasSeparator: hasSeparatorInArgv } };
}

/** shlex.join: one shell word per argument, boundaries preserved. */
function shlexJoin(words: string[]): string {
  return words
    .map((word) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word) && word.length > 0 ? word : `'${word.replace(/'/g, `'"'"'`)}'`))
    .join(" ");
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
  const url = process.env.T3_MCP_URL;
  const token = process.env.T3_MCP_BEARER_TOKEN;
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

/* The thread model, in the same words as tooling/threads.py. */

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

function stateOf(thread: Record<string, unknown>): string {
  if (thread.settled) return "settled";
  if (typeof thread.status === "string" && WORKING_STATUSES.has(thread.status)) return "working";
  if (thread.snoozed) return "snoozed";
  return "inbox";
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
  lines.push(`rerun as: ${SELF} ${verb} ${machine}/${candidates[0]}${verb === "send" ? " -" : ""}`);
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
    stateOf(thread),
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

interface RoutesCache {
  base?: McpEntry;
  ids?: Record<string, string>;
}

async function loadRoutes(cache: RoutesCache): Promise<Route[]> {
  if (cache.base === undefined || cache.ids === undefined) {
    const self = threadEntry() ?? homeEntry();
    const base = self.tokenSource === "thread" ? { ...self, name: HOME } : self;
    let ids: Record<string, string> = {};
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

async function onAgent(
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
  const fetch = opts.noToolcalls ? READ_ITEMS : opts.limit;
  let payload: Record<string, unknown>;
  try {
    const settled = await onAgent(
      id,
      "read",
      async (entry, env, _machine, thread) =>
        (await callOn(
          entry,
          "t3_thread_read",
          {
            threadId: thread.threadId,
            view: "activity",
            limit: fetch,
            maxCharsPerItem: cap,
            beforePosition: END,
          },
          env,
        )) as Record<string, unknown>,
      cache,
    );
    payload = settled.value as Record<string, unknown>;
  } catch (error) {
    if (error instanceof Usage) throw new Failure(error.message);
    throw error;
  }
  if (opts.noToolcalls) {
    const kept = ((payload.items as Array<Record<string, unknown>>) || []).filter(
      (item) => !TOOL_TYPES.has(String(item.type)),
    );
    payload = { ...payload, items: kept.slice(-opts.limit) };
  }
  if (opts.json) return { text: JSON.stringify(payload, null, 2), exitCode: 0 };
  return { text: ((payload.items as Array<Record<string, unknown>>) || []).map(itemLine).join("\n"), exitCode: 0 };
}

/* notify-me: the daemon owns the registry, so this only sends a request and
 * prints what it answers. Nothing here polls T3, runs the command, or prints
 * the command string. */

async function commandNotify(
  opts: ParsedNotify,
  stdin: string | undefined,
): Promise<{ text: string; exitCode: number }> {
  const id = opts.id === "-" ? (stdin ?? "").trim() : opts.id;
  if (id !== undefined && !id.trim()) throw new Usage("the id read nothing; pass one, or pipe it to -");
  try {
    if (opts.list) {
      if (id !== undefined || opts.command.length > 0 || opts.cancel !== undefined) {
        throw new Usage("notify-me --list takes no id, command, or --cancel");
      }
      const answer = await notifyRequest("list");
      const rows = ((answer.registrations as Array<Record<string, unknown>>) || []).map((item) => [
        String(item.id ?? "").slice(0, SHORT),
        String(item.target ?? ""),
        String(item.state ?? ""),
        String(item.createdAt ?? ""),
      ]);
      return { text: rows.length === 0 ? "no completion notifications" : table(rows).join("\n"), exitCode: 0 };
    }
    if (opts.cancel !== undefined) {
      if (id !== undefined || opts.command.length > 0) throw new Usage("notify-me --cancel ID takes no command");
      const answer = await notifyRequest("cancel", { id: opts.cancel });
      return { text: `cancelled completion notification ${String(answer.id ?? "").slice(0, SHORT)}`, exitCode: 0 };
    }
    if (id === undefined) throw new Usage("notify-me needs ID -- CMD, --list, or --cancel ID");
    if (
      !opts.hasSeparator &&
      opts.command.length > 0 &&
      (opts.command[0] === "--list" || opts.command[0] === "--cancel")
    ) {
      throw new Usage("notify-me options go before ID; --list and --cancel are reserved");
    }
    if (opts.command.length === 0) throw new Usage("notify-me needs -- followed by a command");
    // One quoted argument is the shell text the user wrote. Several words are
    // joined with quoting so their argument boundaries survive.
    const command = opts.command.length === 1 ? opts.command[0]! : shlexJoin(opts.command);
    if (!id.trim()) throw new Usage("notify-me needs a thread id");
    if (!command.trim()) throw new Usage("notify-me needs a command");
    const answer = await notifyRequest("register", { target: id.trim(), command, waitForWorking: false });
    return {
      text: `registered completion notification ${String(answer.id ?? "").slice(0, SHORT)} for ${id}`,
      exitCode: 0,
    };
  } catch (error) {
    if (error instanceof NotifyFailure) throw new Failure(error.message);
    throw error;
  }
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

/* The library surface another tool calls, the same entry points
 * tooling/threads.py gives bots.py: start_thread, send_text, retitle,
 * model_for and the configure step a refresh runs first. */

const SNOOZE_UNTIL = "9999-12-31T23:59:59.000Z";

function modelsPath(): string {
  const override = process.env.THREADS_MODELS || "";
  const raw = override || path.join(os.homedir(), ".pi", "user", "threads", "models.env");
  return raw.replace(/^~(?=$|\/)/, os.homedir());
}

const MODELS_EXAMPLE = "~/.pi/agent/tooling/examples/models.example";

/** Every NAME=value in the models file, read at every launch. */
function readModels(file: string): Map<string, string> {
  const models = new Map<string, string>();
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      const create = fs.existsSync(path.dirname(file)) ? "" : `create ${path.dirname(file)} and `;
      throw new Failure(`no models file at ${file}; ${create}copy ${MODELS_EXAMPLE} to ${file}`);
    }
    throw new Failure(`could not read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const at = line.indexOf("=");
    const name = line.slice(0, at).trim().replace(/^export /, "");
    models.set(name, line.slice(at + 1).trim().replace(/^['"]+|['"]+$/g, ""));
  }
  return models;
}

/** The provider and model a launch asks for on this machine. */
function modelFor(machine: string, heavy: boolean): { provider: string; model: string } {
  const file = modelsPath();
  const key = `${machine.toUpperCase()}_${heavy ? "HEAVY" : "LIGHT"}`;
  const value = readModels(file).get(key);
  if (value === undefined) {
    throw new Failure(`${file} has no ${key}; ${MODELS_EXAMPLE} lists the start keys`);
  }
  if (!value) throw new Failure(`${file}: ${key} is empty; ${MODELS_EXAMPLE} shows the shape`);
  const at = value.indexOf("/");
  const provider = at < 0 ? "" : value.slice(0, at);
  const model = at < 0 ? "" : value.slice(at + 1);
  if (at < 0 || !provider || !model) {
    throw new Failure(`${file}: ${key}=${pyRepr(value)} is not provider/model; ${MODELS_EXAMPLE} shows the shape`);
  }
  return { provider, model };
}

/** t3_thread_launch arguments; throws Usage on a blank project or task. */
function startArguments(
  machine: string,
  title: string,
  task: string | null,
  project: string | null,
  heavy: boolean,
): Record<string, unknown> {
  const args: Record<string, unknown> = {
    title,
    modelSelection: modelFor(machine, heavy),
    clientRequestId: crypto.randomUUID(),
    runtimeMode: "full-access",
  };
  if (project !== null && !project.trim()) throw new Usage("--project needs a name or path");
  if (task !== null) {
    if (!task.trim()) throw new Usage("--task read nothing; leave it out to start an idle thread");
    args.message = task;
  }
  return args;
}

/** Launch a snoozed thread and return its id, the Python start_thread. */
export async function startThread(
  project: string | null,
  title: string,
  task: string | null,
  heavy: boolean,
): Promise<string> {
  const machine = HOME;
  const entry = homeEntry();
  const args = startArguments(machine, title, task, project, heavy);
  // Everything below runs inside the session, so a mistake that is not a
  // transport Failure leaves as run_mcp's one-line wrap, the way t3mcp does.
  let started: Record<string, unknown>;
  try {
    if (project) {
      const projects = projectsOf({ projects: await projectsOn(entry, null) });
      const picked = pickProject(projects, project, machine);
      if (picked.problem !== undefined) throw new Usage(picked.problem);
      args.projectId = picked.project!.id;
    } else {
      args.scratch = true;
    }
    started = (await toolCall(entry, "t3_thread_launch", args)) as Record<string, unknown>;
    try {
      await toolCall(entry, "t3_thread_organize", {
        threadId: started.threadId,
        action: "snooze",
        snoozedUntil: SNOOZE_UNTIL,
      });
    } catch (error) {
      if (error instanceof Failure) {
        throw new Failure(`could not snooze ${label(machine, String(started.threadId))}: ${error.message}`);
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof Failure) throw error;
    const text = error instanceof Error ? error.message : String(error ?? "");
    throw new Failure(`${HOME} MCP call failed: ${text}`);
  }
  return String(started.threadId);
}

/** Deliver one message through the same path as `threads send`. */
export async function sendText(threadId: string, message: string, fresh: boolean): Promise<unknown> {
  if (!threadId.trim()) throw new Usage("send_text needs a thread id");
  if (!message.trim()) throw new Usage("send_text needs a message; it read nothing");
  const cache: RoutesCache = {};
  const settled = await onAgent(
    threadId,
    "send",
    async (entry, env, _machine, thread) => {
      const args: Record<string, unknown> = { threadId: thread.threadId, message };
      if (fresh) args.freshContext = true;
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

/** Rename a thread's title; the update answer. */
export async function retitleThread(threadId: string, title: string): Promise<unknown> {
  const cache: RoutesCache = {};
  const settled = await onAgent(
    threadId,
    "rename",
    async (entry, env) =>
      callOn(entry, "t3_thread_update", { threadId, action: "rename", title }, env),
    cache,
  );
  return settled.value;
}

/** Point the thread at this machine's launch model before a fresh send. */
export async function configureModel(threadId: string): Promise<unknown> {
  const cache: RoutesCache = {};
  const settled = await onAgent(
    threadId,
    "refresh",
    async (entry, env, machine, thread) =>
      callOn(
        entry,
        "t3_thread_configure",
        { threadId: thread.threadId, modelSelection: modelFor(machine, true) },
        env,
      ),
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

export const threadsTool: ToolDef = {
  name: "threads",
  description: "List and read T3 Code threads on homelab and asus, and register a completion command.",
  usage:
    "threads ps [--project P] [--limit N] [--search Q] [--include-settled] | threads read ID [--limit N] [--no-toolcalls] [--full[=C]] [--json] | threads notify-me ID -- CMD | threads notify-me --list | threads notify-me --cancel ID",
  helpThroughRun: true,
  help: async () => topHelp(80),
  run: async (args: string[], ctx?: { stdin?: string; width?: number }) => {
    const wide = formatWidth(ctx?.width);
    const fail = (message: string, exitCode: number): Reply => ({ ok: false, error: message, exitCode });
    let parsed: Parsed;
    try {
      parsed = parseThreads(args, wide);
    } catch (error) {
      if (error !== null && typeof error === "object" && "message" in (error as Record<string, unknown>)) {
        return fail((error as { message: string }).message, 2);
      }
      return fail(error instanceof Error ? error.message : String(error), 2);
    }
    if ("help" in parsed) {
      if (parsed.help === "ps") return { ok: true, text: psHelp(wide), exitCode: 0 };
      if (parsed.help === "read") return { ok: true, text: readHelp(wide), exitCode: 0 };
      if (parsed.help === "notify") return { ok: true, text: notifyHelp(wide), exitCode: 0 };
      return { ok: true, text: topHelp(wide), exitCode: 0 };
    }
    if (parsed.verb !== "ps" && parsed.verb !== "read" && parsed.verb !== "notify-me") {
      return fail(`threads: ${parsed.verb} is not in this slice; custom-tooling routes ps, read and notify-me`, 1);
    }
    const stderr: string[] = [];
    const cache: RoutesCache = {};
    try {
      if (parsed.verb === "notify-me") {
        const { text, exitCode } = await commandNotify(parsed.notify!, ctx?.stdin);
        const reply: Reply = { ok: exitCode === 0, exitCode };
        if (text) reply.text = text;
        return reply;
      }
      if (parsed.verb === "ps") {
        const { text, exitCode } = await commandPs(parsed.ps!, stderr, cache);
        const reply: Reply = { ok: exitCode === 0, exitCode };
        if (text) reply.text = text;
        if (stderr.length > 0) reply.error = stderr.join("\n");
        return reply;
      }
      const { text, exitCode } = await commandRead(parsed.read!, ctx?.stdin, cache);
      const reply: Reply = { ok: exitCode === 0, exitCode };
      if (text) reply.text = text;
      if (stderr.length > 0) reply.error = stderr.join("\n");
      return reply;
    } catch (error) {
      if (error instanceof Usage) return fail(`threads: ${error.message}`, 2);
      if (error instanceof Failure) return fail(`threads: ${error.message}`, 1);
      return fail(`threads: ${error instanceof Error ? error.message : String(error)}`, 1);
    }
  },
};
