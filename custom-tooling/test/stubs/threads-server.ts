/**
 * Fake T3 MCP endpoint for the custom-tooling threads parity checks.
 *
 *     node threads-server.ts PORT MODE_FILE [LOG_FILE]
 *
 * Speaks just enough of the MCP streamable-HTTP wire: initialize,
 * notifications/initialized, tools/call answered as plain JSON on POST /mcp.
 * Serves a fixed world: two machines behind one linked environment id, a
 * settled and an unsettled thread, a thread with tool-call items and a long
 * item for the char cap, scheduled tasks bound to threads, one project per
 * machine, one project per bot run, and one bad project for the exit-2 path.
 * Launch, send, snooze, rename and configure answer so `bots` can run its
 * provisioning and wake paths here too.
 *
 * The read verbs only look; the write verbs change the world, so the world
 * can be put back between a Python run and a TypeScript run:
 *
 *   POST /reset  restore the world below and forget the recorded arguments
 *   GET  /last   {"calls": {tool: arguments}} for the last call of each tool,
 *                which proves the arguments a write verb sent, not just its
 *                printed output
 *
 * The mode file (rewritten by the tests before each phase) holds tokens; the
 * first one selects a failure and any other one switches a single answer:
 *
 *   happy        everything answers
 *   asus-down    every call carrying the asus environment id fails as a tool
 *                error, the way homelab reports a machine that does not answer
 *   unlinked     the link list is empty, so asus has no route
 *   all-down     every tool call fails, which is the exit-1 path
 *   launch-fail  t3_thread_launch answers a tool error, the failed-create path
 *   send-fail    t3_thread_send answers a tool error, the failed-wake path
 *   send-late-fail like send-fail, but t3_thread_configure still answers,
 *                so the write fails after a successful reconfigure
 *   wait-timeout t3_thread_wait reports a run that is still going
 *   pending      thread lists carry pendingBackgroundTasks on three threads
 *   queued-stale AAA11111 lists as queued with its old updatedAt
 *   bot-model-current the two seeded bot threads list with the off-peak bot
 *                model, so a bot wake finds the role model already applied
 *   configure-fail t3_thread_configure answers a tool error
 *   configure-hang t3_thread_configure holds its answer for 12 seconds
 *
 * Every tools/call is appended to LOG_FILE, one JSON object per line, when a
 * third argument names one; the bots checks diff two runs of that log.
 *
 * Prints the chosen port as its first line, then serves until killed.
 *
 * Ported from the Python stub with the same routes, bodies and recording.
 * Bodies and log lines go through pyJsonDumps so the bytes match Python's
 * json.dumps the way the original wrote them. Arguments are recorded
 * verbatim, clientRequestId included; the masking of that id is the test
 * harness's job, as it was for the Python stub.
 */

import fs from "node:fs";
import http from "node:http";
import { asRecord } from "../../src/json-order.ts";
import { pyJsonDumps, pyRepr } from "../../src/py-text.ts";

type Rec = Record<string, unknown>;

const ASUS_ENV = "env-asus-test";
const HOME_ENV = "env-homelab-test";

const HOME_PROJECT: Rec = {
  id: "proj-home",
  title: "Test Project",
  workspaceRoot: "/tmp/threads-test",
};
// The project `bots create` asks for by default, so a launch resolves it.
const BOTS_PROJECT: Rec = {
  id: "proj-bots",
  title: "homelab agent",
  workspaceRoot: "/tmp/threads-bots",
};
// The thread a launch answers with, already in the list so a later send
// resolves it. One id for every launch keeps two runs comparable.
const LAUNCH_THREAD: Rec = {
  threadId: "mcp:thread:home:LAUNCH01",
  title: "Launched bot",
  link: "t3-thread://homelab/thread:home:LAUNCH01",
  updatedAt: "2026-12-09T08:00:00.000Z",
  projectId: "proj-bots",
  status: "idle",
  settled: false,
  snoozed: true,
  snoozedUntil: "9999-12-31T23:59:59.000Z",
  providerInstanceId: "pi",
  model: "opencode-go/test-model",
};
// Two bot threads the tests seed routes.json with, so refresh wakes them.
// Alpha keeps the old fixed date, so a wake to it is over the 30 minute
// fresh-start gap. Beta is stamped at server start, 10 minutes old, so a
// wake to it keeps its session.
const BOT_THREADS: Rec[] = [
  { ...LAUNCH_THREAD, threadId: "mcp:thread:home:BOT00001", title: "Bots alpha" },
  {
    ...LAUNCH_THREAD,
    threadId: "mcp:thread:home:BOT00002",
    title: "Bots beta",
    updatedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
  },
];
const ASUSB_PROJECT: Rec = {
  id: "proj-asus",
  title: "Asus Project",
  workspaceRoot: "/tmp/threads-asus",
};

const LONG_TEXT = "L".repeat(3000);

const HOME_ITEMS: Rec[] = [
  {
    type: "user_message",
    text: "first question",
    createdBy: "user",
    updatedAt: "2026-11-01T10:00:00.000Z",
  },
  { type: "assistant_message", text: "first answer" },
  { type: "command_execution", text: "ran the tests" },
  {
    type: "user_message",
    text: "second question",
    createdBy: "user",
    updatedAt: "2026-11-02T10:00:00.000Z",
  },
  { type: "reasoning", text: "thinking it over" },
  {
    type: "assistant_message",
    text: "second answer",
    runId: "run-1",
  },
  { type: "file_change", text: "touched a file" },
  { type: "web_search", text: "looked it up" },
  {
    type: "user_message",
    text: LONG_TEXT,
    createdBy: "user",
    updatedAt: "2026-12-05T12:00:00.000Z",
  },
  { type: "dynamic_tool", text: "dynamic call" },
  {
    type: "assistant_message",
    text: "third answer",
    runId: "run-1",
  },
  {
    type: "user_message",
    text: "last word",
    createdBy: "user",
    updatedAt: "2026-12-05T11:00:00.000Z",
  },
];

const HOME_THREADS: Rec[] = [
  {
    threadId: "mcp:thread:home:AAA11111",
    title: "Unsettled job",
    updatedAt: "2026-12-09T10:00:00.000Z",
    projectId: "proj-home",
    status: "running",
    settled: false,
    snoozed: true,
    snoozedUntil: "9999-12-31T23:59:59.000Z",
    link: "t3-thread://homelab/thread:home:AAA11111",
    providerInstanceId: "pi",
    model: "opencode-go/test-model",
  },
  {
    threadId: "mcp:thread:home:SET00001",
    title: "Settled chore",
    updatedAt: "2026-12-08T10:00:00.000Z",
    projectId: "proj-home",
    status: "completed",
    settled: true,
    snoozed: false,
    providerInstanceId: "pi",
    model: "opencode-go/test-model",
  },
  {
    threadId: "mcp:thread:home:DEADBEEF0A",
    title: "Alpha task",
    updatedAt: "2026-12-07T10:00:00.000Z",
    projectId: "proj-home",
    status: "idle",
    settled: false,
    snoozed: true,
    snoozedUntil: "2026-12-20T00:00:00.000Z",
  },
  {
    threadId: "mcp:thread:home:DEADBEEF0B",
    title: "Beta task",
    updatedAt: "2026-12-07T09:00:00.000Z",
    projectId: "proj-home",
    status: "idle",
    settled: false,
    snoozed: false,
    providerInstanceId: "pi",
  },
  LAUNCH_THREAD,
  ...BOT_THREADS,
  {
    threadId: "mcp:thread:home:NOPROJ01",
    title: "No project task",
    updatedAt: "2026-12-01T09:00:00.000Z",
    status: "idle",
    settled: false,
    snoozed: false,
  },
];

const ASUS_THREADS: Rec[] = [
  {
    threadId: "mcp:thread:asus:ASUS1111",
    title: "Asus job",
    updatedAt: "2026-12-09T09:00:00.000Z",
    projectId: "proj-asus",
    status: "idle",
    settled: false,
    snoozed: false,
    providerInstanceId: "pi",
    model: "opencode-go/test-model",
  },
];

const SETUP_MARKER = "threads schedule is still setting up this task";

const HOME_TASKS: Rec[] = [
  {
    scheduledTaskId: "scheduled-task:aaaa1111",
    title: "morning",
    prompt: "run the morning check",
    schedule: { type: "fixed_time", timeOfDay: "09:00" },
    boundThreadId: "thread:home:AAA11111",
    enabled: true,
    projectId: "proj-home",
    lastRunStatus: "succeeded",
    nextRunAt: "2026-12-11T03:30:00.000Z",
  },
  {
    scheduledTaskId: "scheduled-task:bbbb2222",
    title: "evening",
    prompt: "run the evening check",
    schedule: { type: "interval", everyMs: 3600000 },
    boundThreadId: "thread:home:SET00001",
    enabled: false,
    projectId: "proj-home",
    lastRunStatus: "succeeded",
  },
  {
    scheduledTaskId: "scheduled-task:cccc3333",
    title: "stuck",
    prompt: `run the stuck check. ${SETUP_MARKER}`,
    schedule: { type: "fixed_time", timeOfDay: "07:15", weekdays: [1, 2, 3, 4, 5] },
    boundThreadId: "thread:home:DEADBEEF0B",
    enabled: true,
    projectId: "proj-home",
    lastRunStatus: "failed",
  },
  {
    scheduledTaskId: "scheduled-task:dddd4444",
    title: "brief",
    prompt: "run the brief",
    schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
    boundThreadId: "thread:home:AAA11111",
    enabled: true,
    projectId: "proj-home",
    lastRunStatus: "failed",
    nextRunAt: "2026-12-11T03:30:00.000Z",
  },
  {
    scheduledTaskId: "scheduled-task:eeee5555",
    title: "other",
    prompt: "run the other check",
    schedule: { type: "fixed_time", timeOfDay: "18:00" },
    boundThreadId: "thread:home:DEADBEEF0B",
    enabled: true,
    projectId: "proj-home",
    lastRunStatus: "succeeded",
    nextRunAt: "2026-12-10T12:30:00.000Z",
  },
  {
    scheduledTaskId: "scheduled-task:ffff6666",
    title: "blocked one",
    prompt: "run the blocked check",
    schedule: { type: "once", runAt: "2026-12-31T03:30:00+00:00" },
    enabled: true,
    blockedByPolicy: true,
    projectId: "proj-home",
  },
];

const READ_ITEMS: Map<string, Rec[]> = new Map([
  ["mcp:thread:home:AAA11111", HOME_ITEMS],
  [
    "mcp:thread:home:SET00001",
    [
      {
        type: "user_message",
        text: "done long ago",
        createdBy: "user",
        updatedAt: "2026-11-20T10:00:00.000Z",
      },
    ],
  ],
  ["mcp:thread:home:DEADBEEF0A", [{ type: "user_message", text: "alpha says hi" }]],
  ["mcp:thread:home:DEADBEEF0B", [{ type: "assistant_message", text: "beta replies" }]],
  [
    "mcp:thread:asus:ASUS1111",
    [
      {
        type: "user_message",
        text: "asus says hi",
        createdBy: "user",
        updatedAt: "2026-12-04T00:00:00.000Z",
      },
    ],
  ],
]);

const WORKING_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

const MODE_FILE = process.argv[3] ?? "";
const LOG_FILE = process.argv[4] ?? "";

/** Python str(): None reads "None", booleans read True and False. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  return String(value);
}

/** Python repr() of a JSON value, for the bad-action refusal. */
function pyReprValue(value: unknown): string {
  if (typeof value === "string") return pyRepr(value);
  return pyStr(value);
}

/** Python int(): truncates a float, parses an integer string, throws otherwise. */
function pyInt(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10);
  }
  throw new Error("not an integer");
}

function asRec(value: unknown): Rec {
  return asRecord(value) ?? {};
}

/** Append one call to LOG_FILE, so a test can diff two runs. */
function record(name: unknown, arguments_: unknown): void {
  if (!LOG_FILE) return;
  try {
    fs.appendFileSync(LOG_FILE, pyJsonDumps({ tool: name ?? null, arguments: arguments_ }) + "\n", "utf-8");
  } catch {
    // The Python stub ignored a log file it could not append to.
  }
}

interface World {
  threads: Record<string, Rec[]>;
  projects: Record<string, Rec[]>;
  tasks: Record<string, Rec[]>;
  read: Map<unknown, Rec[]>;
  readEmptySeen: boolean;
  last: Map<unknown, unknown>;
  launched: number;
}

function freshWorld(): World {
  const read = new Map<unknown, Rec[]>();
  for (const [key, items] of READ_ITEMS) {
    read.set(key, items.map((item) => ({ ...item })));
  }
  return {
    threads: {
      homelab: HOME_THREADS.map((thread) => ({ ...thread })),
      asus: ASUS_THREADS.map((thread) => ({ ...thread })),
    },
    projects: {
      homelab: [{ ...HOME_PROJECT }, { ...BOTS_PROJECT }],
      asus: [{ ...ASUSB_PROJECT }],
    },
    tasks: {
      homelab: HOME_TASKS.map((task) => ({ ...task })),
      asus: [],
    },
    read,
    readEmptySeen: false,
    last: new Map(),
    launched: 0,
  };
}

let world: World = freshWorld();

/** Mode tokens, or null when the file cannot be read. */
function modeTokens(): string[] | null {
  try {
    return fs
      .readFileSync(MODE_FILE, "utf-8")
      .split(/\s+/)
      .filter((token) => token.length > 0);
  } catch {
    return null;
  }
}

function mode(): string {
  const tokens = modeTokens();
  if (tokens === null) return "happy";
  return tokens[0] ?? "happy";
}

function flags(): Set<string> {
  const tokens = modeTokens();
  if (tokens === null) return new Set(["happy"]);
  return new Set(tokens);
}

function machineOf(arguments_: Rec): string {
  return arguments_["environmentId"] === ASUS_ENV ? "asus" : "homelab";
}

function downFor(arguments_: Rec, current: string): boolean {
  if (current === "all-down") return true;
  return current === "asus-down" && arguments_["environmentId"] === ASUS_ENV;
}

function threadById(machine: string, threadId: unknown): Rec | null {
  const wanted = pyStr(threadId).replace(/^mcp:/, "");
  for (const thread of world.threads[machine] ?? []) {
    const id = thread["threadId"];
    if (id === threadId) return thread;
    if (typeof id === "string" && id.replace(/^mcp:/, "") === wanted) return thread;
  }
  return null;
}

function taskById(machine: string, taskId: unknown): Rec | null {
  for (const task of world.tasks[machine] ?? []) {
    if (task["scheduledTaskId"] === taskId) return task;
  }
  return null;
}

function send(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  session: string | null = null,
): void {
  const body = Buffer.from(pyJsonDumps(payload), "utf-8");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Content-Length": String(body.length),
  };
  if (session !== null) headers["mcp-session-id"] = session;
  res.writeHead(status, headers);
  res.end(body);
}

function result(res: http.ServerResponse, ident: unknown, value: unknown): void {
  send(res, 200, { jsonrpc: "2.0", id: ident ?? null, result: value }, "stub-session");
}

function tool(res: http.ServerResponse, ident: unknown, payload: unknown, isError = false): void {
  result(res, ident, {
    content: [{ type: "text", text: pyJsonDumps(payload) }],
    isError,
  });
}

function toolError(res: http.ServerResponse, ident: unknown, code: string, message: string): void {
  tool(res, ident, { code, message }, true);
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const TOOL_NAMES = [
  "t3_environment_links",
  "t3_thread_list",
  "t3_project_list",
  "t3_project_create",
  "t3_project_delete",
  "t3_thread_launch",
  "t3_thread_read",
  "t3_thread_send",
  "t3_thread_wait",
  "t3_thread_organize",
  "t3_thread_interrupt",
  "t3_thread_update",
  "t3_thread_configure",
  "list_scheduled_tasks",
  "schedule_task",
  "delete_scheduled_task",
];

/** The words the tool answers with, one branch per tool the CLI calls. */
function routed(
  res: http.ServerResponse,
  ident: unknown,
  name: unknown,
  arguments_: Rec,
  machine: string,
  current: string,
): void {
  if (name === "t3_environment_links") {
    let links: Rec[] = [];
    if (current !== "unlinked") {
      links = [
        {
          label: "asus",
          environmentId: ASUS_ENV,
          status: "reachable",
          access: "full",
        },
      ];
    }
    tool(res, ident, { links, environmentId: HOME_ENV });
    return;
  }

  if (name === "t3_project_list") {
    const projects = (world.projects[machine] ?? []).map((project) => ({ ...project }));
    tool(res, ident, { projects });
    return;
  }

  if (name === "t3_project_create") {
    const root = (arguments_["workspaceRoot"] as string) || "";
    const project: Rec = {
      id: `proj-new-${(world.projects[machine] ?? []).length + 1}`,
      title: (arguments_["title"] as string) || "",
      workspaceRoot: root,
    };
    world.projects[machine]?.push(project);
    tool(res, ident, { ...project });
    return;
  }

  if (name === "t3_project_delete") {
    const wanted = arguments_["projectId"];
    const project = (world.projects[machine] ?? []).find(
      (item) => item["id"] === wanted && !item["deletedAt"],
    );
    if (project === undefined) {
      toolError(res, ident, "no_project", `no project ${pyStr(wanted)}`);
      return;
    }
    const held = (world.threads[machine] ?? []).filter(
      (thread) => thread["projectId"] === wanted,
    );
    if (held.length > 0 && !arguments_["force"]) {
      toolError(res, ident, "project_has_threads", "project still has threads; pass force");
      return;
    }
    project["deletedAt"] = "2026-12-10T00:00:00.000Z";
    tool(res, ident, { deleted: true, projectId: wanted ?? null, hadThreads: held.length > 0 });
    return;
  }

  if (name === "t3_thread_launch") {
    if (current === "launch-fail") {
      toolError(res, ident, "launch_failed", "the stub refused the launch");
      return;
    }
    const projectId = (arguments_["projectId"] as string) || null;
    if (
      projectId &&
      !(world.projects[machine] ?? []).some(
        (project) => project["id"] === projectId && !project["deletedAt"],
      )
    ) {
      toolError(res, ident, "no_project", `no project ${projectId}`);
      return;
    }
    // The bots project always gets the same seeded thread, so two
    // provisioning runs are comparable; anything else gets a new id.
    if (projectId === BOTS_PROJECT["id"]) {
      tool(res, ident, {
        threadId: LAUNCH_THREAD["threadId"],
        link: LAUNCH_THREAD["link"],
        status: "starting",
      });
      return;
    }
    world.launched += 1;
    const ordinal = world.launched;
    const threadId = `mcp:thread:home:NEW0000${ordinal}`;
    const modelSelection = asRec(arguments_["modelSelection"] || {});
    const thread: Rec = {
      threadId,
      title: (arguments_["title"] as string) || "",
      updatedAt: "2026-12-10T00:00:00.000Z",
      projectId: projectId ?? null,
      status: "starting",
      settled: false,
      snoozed: false,
      link: `t3-thread://homelab/thread:home:NEW0000${ordinal}`,
      providerInstanceId: modelSelection["provider"] ?? null,
      model: modelSelection["model"] ?? null,
    };
    world.threads[machine]?.push(thread);
    tool(res, ident, { threadId, link: thread["link"], status: "starting" });
    return;
  }

  if (name === "t3_thread_configure") {
    if (flags().has("configure-fail")) {
      toolError(res, ident, "configure_failed", "the stub refused the configure");
      return;
    }
    if (current === "send-fail") {
      toolError(res, ident, "send_failed", "the stub refused the write");
      return;
    }
    const thread = threadById(machine, arguments_["threadId"]);
    if (thread === null) {
      toolError(res, ident, "no_thread", `no thread ${pyStr(arguments_["threadId"])}`);
      return;
    }
    tool(res, ident, { threadId: thread["threadId"], ok: true });
    return;
  }

  if (name === "t3_thread_send") {
    if (current === "send-fail" || current === "send-late-fail") {
      toolError(res, ident, "send_failed", "the stub refused the write");
      return;
    }
    const thread = threadById(machine, arguments_["threadId"]);
    if (thread === null) {
      toolError(res, ident, "no_thread", `no thread ${pyStr(arguments_["threadId"])}`);
      return;
    }
    tool(res, ident, {
      threadId: thread["threadId"],
      runId: "run-2",
      link: (thread["link"] as string) || "",
    });
    return;
  }

  if (name === "t3_thread_wait") {
    if (flags().has("wait-timeout")) {
      tool(res, ident, {
        threadId: arguments_["threadId"] ?? null,
        status: "running",
        timedOut: true,
      });
      return;
    }
    tool(res, ident, {
      threadId: arguments_["threadId"] ?? null,
      status: "completed",
      runId: "run-1",
      timedOut: false,
    });
    return;
  }

  if (name === "t3_thread_organize") {
    const thread = threadById(machine, arguments_["threadId"]);
    if (thread === null) {
      toolError(res, ident, "no_thread", `no thread ${pyStr(arguments_["threadId"])}`);
      return;
    }
    const action = arguments_["action"];
    if (action === "snooze" && flags().has("snooze-fails")) {
      toolError(res, ident, "cannot_snooze", "snooze is off for the test");
      return;
    }
    if (action === "snooze") {
      thread["snoozed"] = true;
      thread["snoozedUntil"] = arguments_["snoozedUntil"] ?? null;
    } else if (action === "unsnooze") {
      thread["snoozed"] = false;
      delete thread["snoozedUntil"];
    } else if (action === "settle") {
      thread["settled"] = true;
    } else if (action === "unsettle") {
      thread["settled"] = false;
    } else {
      toolError(res, ident, "bad_action", `no organize action ${pyReprValue(action)}`);
      return;
    }
    tool(res, ident, {
      threadId: thread["threadId"],
      action: action ?? null,
      settled: thread["settled"] ?? null,
      snoozed: thread["snoozed"] ?? null,
    });
    return;
  }

  if (name === "t3_thread_interrupt") {
    const thread = threadById(machine, arguments_["threadId"]);
    if (thread === null) {
      toolError(res, ident, "no_thread", `no thread ${pyStr(arguments_["threadId"])}`);
      return;
    }
    if (WORKING_STATUSES.has(thread["status"] as string)) {
      thread["status"] = "idle";
      tool(res, ident, { threadId: thread["threadId"], status: "stopped" });
    } else {
      tool(res, ident, { threadId: thread["threadId"], status: "no_active_run" });
    }
    return;
  }

  if (name === "t3_thread_update") {
    const thread = threadById(machine, arguments_["threadId"]);
    if (thread === null) {
      toolError(res, ident, "no_thread", `no thread ${pyStr(arguments_["threadId"])}`);
      return;
    }
    if (arguments_["action"] === "rename") {
      thread["title"] = (arguments_["title"] as string) || thread["title"];
    }
    tool(res, ident, { threadId: thread["threadId"], title: thread["title"] ?? null });
    return;
  }

  if (name === "t3_thread_list") {
    let threads = (world.threads[machine] ?? []).map((thread) => ({ ...thread }));
    if (flags().has("bot-model-current")) {
      for (const thread of threads) {
        if (
          thread["threadId"] === "mcp:thread:home:BOT00001" ||
          thread["threadId"] === "mcp:thread:home:BOT00002"
        ) {
          thread["providerInstanceId"] = "pi";
          thread["model"] = "opencode-go/bot-offpeak";
        }
      }
    }
    if (arguments_["settled"] === false) {
      threads = threads.filter((thread) => !thread["settled"]);
    }
    if (arguments_["projectId"]) {
      threads = threads.filter((thread) => thread["projectId"] === arguments_["projectId"]);
    }
    if (arguments_["titleContains"]) {
      threads = threads.filter((thread) =>
        String(thread["title"] ?? "").includes(String(arguments_["titleContains"])),
      );
    }
    if (arguments_["limit"] !== undefined && arguments_["limit"] !== null) {
      try {
        threads = threads.slice(0, pyInt(arguments_["limit"]));
      } catch {
        // Python left the list alone when int() refused the limit.
      }
    }
    if (flags().has("queued-stale")) {
      for (const thread of threads) {
        if (thread["threadId"] === "mcp:thread:home:AAA11111") thread["status"] = "queued";
      }
    }
    if (flags().has("pending")) {
      for (const thread of threads) {
        if (thread["threadId"] === "mcp:thread:home:AAA11111") thread["pendingBackgroundTasks"] = 2;
        else if (thread["threadId"] === "mcp:thread:home:DEADBEEF0A") thread["pendingBackgroundTasks"] = ["bg-a", "bg-b", "bg-c"];
        else if (thread["threadId"] === "mcp:thread:home:DEADBEEF0B") thread["pendingBackgroundTasks"] = 0;
      }
    }
    tool(res, ident, { threads });
    return;
  }

  if (name === "list_scheduled_tasks") {
    let tasks = (world.tasks[machine] ?? []).map((task) => ({ ...task }));
    if (arguments_["projectId"]) {
      tasks = tasks.filter((task) => task["projectId"] === arguments_["projectId"]);
    }
    tool(res, ident, { tasks });
    return;
  }

  if (name === "schedule_task") {
    const tasks = world.tasks[machine] ?? [];
    const wanted = arguments_["scheduledTaskId"];
    let existing = wanted ? taskById(machine, wanted) : null;
    if (existing === null) {
      const newId = `scheduled-task:task-new-${tasks.length + 1}`;
      existing = { scheduledTaskId: newId, projectId: arguments_["projectId"] ?? null };
      tasks.push(existing);
      world.tasks[machine] = tasks;
    }
    for (const key of ["title", "prompt", "enabled", "schedule", "boundThreadId"]) {
      if (key in arguments_) existing[key] = arguments_[key];
    }
    if (arguments_["bindToCurrentThread"]) {
      existing["boundThreadId"] = "thread:home:AAA11111";
    }
    tool(res, ident, { ...existing });
    return;
  }

  if (name === "delete_scheduled_task") {
    const wanted = arguments_["scheduledTaskId"];
    const existing = taskById(machine, wanted);
    if (existing === null) {
      toolError(res, ident, "no_task", `no task ${pyStr(wanted)}`);
      return;
    }
    const tasks = world.tasks[machine] ?? [];
    const index = tasks.indexOf(existing);
    if (index >= 0) tasks.splice(index, 1);
    tool(res, ident, { deleted: true, scheduledTaskId: wanted ?? null });
    return;
  }

  if (name === "t3_thread_read") {
    const wanted = arguments_["threadId"];
    let items = (world.read.get(wanted) ?? []).map((item) => ({ ...item }));
    // The read-empty flags stand in for a running thread whose tail
    // page comes back with no items while the thread plainly has
    // activity: read-empty does it once, read-empty-always every time.
    if (
      items.length > 0 &&
      (flags().has("read-empty-always") ||
        (flags().has("read-empty") && !world.readEmptySeen))
    ) {
      world.readEmptySeen = true;
      tool(res, ident, { items: [], thread: { itemCount: items.length } });
      return;
    }
    if ("limit" in arguments_) {
      try {
        items = items.slice(0, pyInt(arguments_["limit"]));
      } catch {
        // Python left the items alone when int() refused the limit.
      }
    }
    let cap: number;
    try {
      cap = pyInt("maxCharsPerItem" in arguments_ ? arguments_["maxCharsPerItem"] : 20000);
    } catch {
      cap = 20000;
    }
    const cut: Rec[] = [];
    for (const item of items) {
      const text = typeof item["text"] === "string" ? (item["text"] as string) : "";
      const chars = Array.from(text);
      if (chars.length > cap) {
        const shortened =
          cap >= 0 ? chars.slice(0, cap).join("") : chars.slice(0, cap).join("");
        cut.push({ ...item, text: shortened, textTruncated: true });
      } else {
        cut.push(item);
      }
    }
    tool(res, ident, { items: cut });
    return;
  }

  toolError(res, ident, "unknown_tool", "no such stub tool");
}

async function handlePost(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (req.url === "/reset") {
    req.resume();
    world = freshWorld();
    send(res, 200, { ok: true });
    return;
  }
  if (req.url !== "/mcp") {
    req.resume();
    send(res, 404, { error: "no such stub route" });
    return;
  }
  const raw = await readBody(req);
  let message: unknown;
  try {
    message = JSON.parse(raw.length > 0 ? raw.toString("utf-8") : "null") as unknown;
  } catch {
    send(res, 400, { error: "not json" });
    return;
  }
  if (typeof message !== "object" || message === null || Array.isArray(message)) {
    send(res, 400, { error: "not an object" });
    return;
  }
  const messageRec = message as Rec;
  const method = messageRec["method"];
  const ident = messageRec["id"] ?? null;
  const params = asRec(messageRec["params"] || {});
  const current = mode();

  if (method === "initialize") {
    result(res, ident, {
      protocolVersion: "2025-11-25",
      capabilities: {},
      serverInfo: { name: "stub-threads", version: "0" },
    });
    return;
  }

  if (method === "notifications/initialized") {
    res.writeHead(202, { "Content-Length": "0" });
    res.end();
    return;
  }

  if (method === "tools/list") {
    result(res, ident, {
      tools: TOOL_NAMES.map((name) => ({
        name,
        description: name,
        inputSchema: { type: "object" },
      })),
    });
    return;
  }

  if (method !== "tools/call") {
    send(res, 200, {
      jsonrpc: "2.0",
      id: ident,
      error: { code: -32601, message: "no such stub method" },
    });
    return;
  }

  const name = params["name"] ?? null;
  const arguments_: Rec = asRec(params["arguments"] || {});
  if (downFor(arguments_, current)) {
    toolError(res, ident, "unreachable", "asus is down for the test");
    return;
  }
  const machine = machineOf(arguments_);
  world.last.set(name, { machine, arguments: arguments_ });
  record(name, arguments_);

  if (name === "t3_thread_configure" && flags().has("configure-hang")) {
    await new Promise((resolve) => setTimeout(resolve, 12_000));
  }
  routed(res, ident, name, arguments_, machine, current);
}

const server = http.createServer((req, res) => {
  if (req.method === "GET") {
    req.resume();
    if (req.url === "/last") {
      send(res, 200, { calls: world.last });
      return;
    }
    send(res, 405, { error: "method not allowed" });
    return;
  }
  if (req.method === "DELETE") {
    req.resume();
    send(res, 200, {});
    return;
  }
  if (req.method === "POST") {
    void handlePost(req, res).catch(() => req.socket.destroy());
    return;
  }
  req.resume();
  send(res, 405, { error: "method not allowed" });
});

const port = process.argv[2] !== undefined ? Number.parseInt(process.argv[2], 10) : 0;
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  console.log(typeof address === "object" && address !== null ? address.port : port);
});
