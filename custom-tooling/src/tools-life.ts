import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ToolContext, ToolDef, ToolReply } from "./service.ts";

/**
 * life - the user's day: calendar events and Google to-dos.
 *
 * Reached as `custom-tooling life today ...`. Argv, stdout, stderr and
 * status are fixed for callers. The tool sits on Google's own GWSCLI:
 * `$GWSCLI` is the one binary, and every flag and
 * JSON field this tool touches lives in GWS.
 *
 * Events and to-dos are two backends with two vocabularies, kept apart
 * here: events read `recurrence`
 * and `recurringEventId` and write `--recurrenceData` with an RRULE string;
 * to-dos end a series with `--recurrenceRule` carrying a JSON object and
 * `--updateSeries`, and have no repeat flag of their own.
 */

// ---- dates, JSON and quoted strings ------------------------------------

const DAY_SECONDS = 86400;

interface DateParts {
  y: number;
  m: number;
  d: number;
}

interface Stamp {
  y: number;
  m: number;
  d: number;
  hh: number;
  mm: number;
  ss: number;
  us: number;
}

/** A date outside the supported year range, 1 to 9999; a usage mistake. */
class PyArithmetic extends Error {}

/** Text that does not parse in the given format. */
class PyValue extends Error {}

function isLeap(y: number): boolean {
  return y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
}

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function daysInMonth(y: number, m: number): number {
  return m === 2 && isLeap(y) ? 29 : MONTH_DAYS[m - 1]!;
}

/** Days since 1970-01-01 for a civil date (Howard Hinnant's algorithm). */
function daysFromCivil(y: number, m: number, d: number): number {
  const year = m <= 2 ? y - 1 : y;
  const era = Math.floor(year / 400);
  const yoe = year - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function civilFromDays(z: number): DateParts {
  const shifted = z + 719468;
  const era = Math.floor(shifted / 146097);
  const doe = shifted - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return { y: m <= 2 ? y + 1 : y, m, d };
}

function checkYear(y: number): void {
  if (!(y >= 1 && y <= 9999)) throw new PyArithmetic("year out of range");
}

function stamp(y: number, m: number, d: number, hh = 0, mm = 0, ss = 0, us = 0): Stamp {
  checkYear(y);
  return { y, m, d, hh, mm, ss, us };
}

function dateOf(s: Stamp): DateParts {
  return { y: s.y, m: s.m, d: s.d };
}

function midnight(part: DateParts): Stamp {
  return stamp(part.y, part.m, part.d);
}

function addDays(s: Stamp, days: number): Stamp {
  const moved = civilFromDays(daysFromCivil(s.y, s.m, s.d) + days);
  checkYear(moved.y);
  return { y: moved.y, m: moved.m, d: moved.d, hh: s.hh, mm: s.mm, ss: s.ss, us: s.us };
}

function addMinutes(s: Stamp, minutes: number): Stamp {
  const total = daysFromCivil(s.y, s.m, s.d) * 1440 + s.hh * 60 + s.mm + minutes;
  const day = Math.floor(total / 1440);
  const rest = total - day * 1440;
  const moved = civilFromDays(day);
  checkYear(moved.y);
  return {
    y: moved.y,
    m: moved.m,
    d: moved.d,
    hh: Math.floor(rest / 60),
    mm: rest % 60,
    ss: s.ss,
    us: s.us,
  };
}

function compareStamps(a: Stamp, b: Stamp): number {
  const order = [a.y, a.m, a.d, a.hh, a.mm, a.ss, a.us];
  const other = [b.y, b.m, b.d, b.hh, b.mm, b.ss, b.us];
  for (let at = 0; at < order.length; at++) {
    if (order[at]! !== other[at]!) return order[at]! < other[at]! ? -1 : 1;
  }
  return 0;
}

/** Seconds from A to B. */
function secondsBetween(a: Stamp, b: Stamp): number {
  const days = daysFromCivil(b.y, b.m, b.d) - daysFromCivil(a.y, a.m, a.d);
  const clock = b.hh * 3600 + b.mm * 60 + b.ss - (a.hh * 3600 + a.mm * 60 + a.ss);
  return days * DAY_SECONDS + clock + (b.us - a.us) / 1e6;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function pad4(value: number): string {
  const text = String(Math.abs(value));
  return "0".repeat(Math.max(0, 4 - text.length)) + text;
}

function isoDate(part: DateParts): string {
  return `${pad4(part.y)}-${pad2(part.m)}-${pad2(part.d)}`;
}

/** The handful of strftime tokens this tool writes. */
function strftime(s: Stamp, format: string): string {
  const hour24 = s.hh;
  const tokens: Record<string, string> = {
    Y: pad4(s.y),
    m: pad2(s.m),
    d: pad2(s.d),
    H: pad2(hour24),
    M: pad2(s.mm),
    S: pad2(s.ss),
  };
  let out = "";
  for (let at = 0; at < format.length; at++) {
    const ch = format[at]!;
    if (ch === "%" && at + 1 < format.length) {
      const name = format[at + 1]!;
      out += tokens[name] ?? `%${name}`;
      at++;
      continue;
    }
    out += ch;
  }
  return out;
}

/** strptime's own field shapes, so the same strings parse on both sides. */
const STRPTIME_FIELDS: Record<string, string> = {
  Y: "\\d\\d\\d\\d",
  m: "1[0-2]|0[1-9]|[1-9]",
  d: "3[0-1]|[1-2]\\d|0[1-9]|[1-9]| [1-9]",
  H: "2[0-3]|[0-1]\\d|\\d",
  M: "[0-5]\\d|\\d",
  S: "[0-5]\\d|\\d",
};

const STRPTIME_CACHE = new Map<string, RegExp>();

function strptimePattern(format: string): RegExp {
  const cached = STRPTIME_CACHE.get(format);
  if (cached) return cached;
  let pattern = "^";
  const names: string[] = [];
  for (let at = 0; at < format.length; at++) {
    const ch = format[at]!;
    if (ch === "%" && at + 1 < format.length) {
      const name = format[at + 1]!;
      const field = STRPTIME_FIELDS[name];
      if (field === undefined) throw new PyValue(`bad directive %${name}`);
      pattern += `(${field})`;
      names.push(name);
      at++;
      continue;
    }
    pattern += /\s/.test(ch) ? "\\s+" : ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  const built = new RegExp(pattern, "i");
  STRPTIME_CACHE.set(format, built);
  return built;
}

/** datetime.strptime for the formats this tool names. */
function strptime(text: string, format: string): Stamp {
  const pattern = strptimePattern(format);
  const match = pattern.exec(text);
  if (!match) throw new PyValue(`time data ${pyRepr(text)} does not match format ${pyRepr(format)}`);
  const found: Record<string, number> = {};
  let at = 1;
  for (const ch of format.match(/%./g) ?? []) {
    const name = ch[1]!;
    found[name] = parseInt(match[at]!.trim(), 10);
    at++;
  }
  const rest = text.slice(match[0].length);
  if (rest.length > 0) throw new PyValue(`unconverted data remains: ${rest}`);
  const y = found.Y ?? 1900;
  const m = found.m ?? 1;
  const d = found.d ?? 1;
  const hh = found.H ?? 0;
  const mm = found.M ?? 0;
  const ss = found.S ?? 0;
  if (m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) {
    throw new PyValue("day is out of range for month");
  }
  return stamp(y, m, d, hh, mm, ss, 0);
}

const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?\s*(Z|[+-]\d{2}:\d{2}(?::\d{2})?)?)?$/;

/** datetime.fromisoformat for the shapes gwscli and LIFE_NOW write. */
function fromIsoformat(text: string): Stamp {
  const match = ISO_RE.exec(text.trim());
  if (!match) throw new PyValue(`Invalid isoformat string: ${pyRepr(text)}`);
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) {
    throw new PyValue("day is out of range for month");
  }
  const hh = match[4] === undefined ? 0 : Number(match[4]);
  const mm = match[5] === undefined ? 0 : Number(match[5]);
  const ss = match[6] === undefined ? 0 : Number(match[6]);
  const us = match[7] === undefined ? 0 : Number(match[7].padEnd(6, "0"));
  const zone = match[8];
  let out = stamp(y, m, d, hh, mm, ss, us);
  if (zone !== undefined) {
    let offset = 0;
    if (zone !== "Z") {
      const sign = zone.startsWith("-") ? -1 : 1;
      const hours = Number(zone.slice(1, 3));
      const minutes = Number(zone.slice(4, 6));
      const seconds = zone.length > 6 ? Number(zone.slice(7, 9)) : 0;
      offset = sign * (hours * 3600 + minutes * 60 + seconds);
    }
    const epoch = daysFromCivil(out.y, out.m, out.d) * DAY_SECONDS +
      out.hh * 3600 + out.mm * 60 + out.ss - offset;
    out = localStamp(epoch * 1000);
  }
  return out;
}

/** A wall-clock stamp in the host zone for an epoch in milliseconds. */
function localStamp(ms: number): Stamp {
  const when = new Date(ms);
  return stamp(
    when.getFullYear(),
    when.getMonth() + 1,
    when.getDate(),
    when.getHours(),
    when.getMinutes(),
    when.getSeconds(),
    when.getMilliseconds() * 1000,
  );
}

/** Float formatting for `%g`, the way the timeout line prints it. */
function pyG(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const text = value.toPrecision(6);
  if (text.includes("e")) return String(value);
  const trimmed = text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
  return trimmed;
}

/** Quoted form of a string: the quote, the escapes and the printable test. */
function pyRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (ch === "\\") out += "\\\\";
    else if (ch === quote) out += `\\${ch}`;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, "0")}`;
    else if (code >= 0x80 && code <= 0x9f) out += `\\x${code.toString(16).padStart(2, "0")}`;
    else if (code === 0xa0) out += "\\xa0";
    else out += ch;
  }
  return out + quote;
}

/** JSON text with ASCII escaping and `", "` and `": "` separators. */
function pyJson(value: unknown, indent: number | null): string {
  const write = (node: unknown, depth: number): string => {
    if (node === null || node === undefined) return "null";
    if (node === true) return "true";
    if (node === false) return "false";
    if (typeof node === "number") {
      if (Number.isInteger(node)) return String(node);
      return pyFloat(node);
    }
    if (typeof node === "string") return jsonString(node);
    if (Array.isArray(node)) {
      if (node.length === 0) return "[]";
      const parts = node.map((item) => write(item, depth + 1));
      if (indent === null) return `[${parts.join(", ")}]`;
      const pad = " ".repeat(indent * (depth + 1));
      return `[\n${parts.map((part) => pad + part).join(",\n")}\n${" ".repeat(indent * depth)}]`;
    }
    const entries = Object.entries(node as Record<string, unknown>).filter(
      ([, item]) => item !== undefined,
    );
    if (entries.length === 0) return "{}";
    const parts = entries.map(([key, item]) => `${jsonString(key)}: ${write(item, depth + 1)}`);
    if (indent === null) return `{${parts.join(", ")}}`;
    const pad = " ".repeat(indent * (depth + 1));
    return `{\n${parts.map((part) => pad + part).join(",\n")}\n${" ".repeat(indent * depth)}}`;
  };
  return write(value, 0);
}

/** Float text for a JSON answer, with a decimal point on whole numbers. */
function pyFloat(value: number): string {
  const text = String(value);
  if (!text.includes(".") && !text.includes("e") && !text.includes("E")) return `${text}.0`;
  return text.replace(/e([+-])(\d)$/, "e$10$2");
}

function jsonString(text: string): string {
  let out = '"';
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else if (code < 0x7f) out += ch;
    else if (code <= 0xffff) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else {
      const shifted = code - 0x10000;
      const high = 0xd800 + (shifted >> 10);
      const low = 0xdc00 + (shifted & 0x3ff);
      out += `\\u${high.toString(16)}\\u${low.toString(16)}`;
    }
  }
  return out + '"';
}

/** JSON decode failure. The message sentences are part of the refusal text. */
class JsonDecodeError extends Error {}

function pyJsonLoads(text: string): unknown {
  let at = 0;

  const fail = (message: string, pos: number): never => {
    let line = 1;
    let start = 0;
    for (let i = 0; i < pos && i < text.length; i++) {
      if (text[i] === "\n") {
        line++;
        start = i + 1;
      }
    }
    throw new JsonDecodeError(`${message}: line ${line} column ${pos - start + 1} (char ${pos})`);
  };

  const skipWhitespace = () => {
    while (at < text.length && " \t\n\r".includes(text[at]!)) at++;
  };

  const expectValue = (): unknown => {
    skipWhitespace();
    if (at >= text.length) fail("Expecting value", at);
    const ch = text[at]!;
    if (ch === "{") return object();
    if (ch === "[") return array();
    if (ch === '"') return string();
    if (text.startsWith("true", at)) {
      at += 4;
      return true;
    }
    if (text.startsWith("false", at)) {
      at += 5;
      return false;
    }
    if (text.startsWith("null", at)) {
      at += 4;
      return null;
    }
    const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(at));
    if (number && number[0].length > 0) {
      at += number[0].length;
      return Number(number[0]);
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) fail("Expecting value", at);
    if (ch === "'") fail("Expecting property name enclosed in double quotes", at);
    return fail("Expecting value", at);
  };

  const string = (): string => {
    const start = at;
    at++;
    let out = "";
    while (true) {
      if (at >= text.length) fail("Unterminated string starting at", start);
      const ch = text[at]!;
      if (ch === '"') {
        at++;
        return out;
      }
      if (ch === "\\") {
        const next = text[at + 1];
        if (next === undefined) fail("Unterminated string starting at", start);
        if (next === "u") {
          const digits = text.slice(at + 2, at + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(digits)) fail("Invalid \\uXXXX escape", at);
          out += String.fromCharCode(parseInt(digits, 16));
          at += 6;
          continue;
        }
        const escapes: Record<string, string> = {
          '"': '"',
          "\\": "\\",
          "/": "/",
          b: "\b",
          f: "\f",
          n: "\n",
          r: "\r",
          t: "\t",
        };
        const mapped = escapes[next];
        if (mapped === undefined) fail("Invalid \\escape", at);
        out += mapped!;
        at += 2;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20) fail("Invalid control character at", at);
      out += ch;
      at++;
    }
  };

  const array = (): unknown[] => {
    at++;
    const out: unknown[] = [];
    skipWhitespace();
    if (text[at] === "]") {
      at++;
      return out;
    }
    while (true) {
      out.push(expectValue());
      skipWhitespace();
      if (text[at] === ",") {
        at++;
        continue;
      }
      if (text[at] === "]") {
        at++;
        return out;
      }
      return fail("Expecting ',' delimiter", at);
    }
  };

  const object = (): Record<string, unknown> => {
    at++;
    const out: Record<string, unknown> = {};
    skipWhitespace();
    if (text[at] === "}") {
      at++;
      return out;
    }
    while (true) {
      skipWhitespace();
      if (text[at] !== '"') fail("Expecting property name enclosed in double quotes", at);
      const key = string();
      skipWhitespace();
      if (text[at] !== ":") fail("Expecting ':' delimiter", at);
      at++;
      out[key] = expectValue();
      skipWhitespace();
      if (text[at] === ",") {
        at++;
        continue;
      }
      if (text[at] === "}") {
        at++;
        return out;
      }
      return fail("Expecting ',' delimiter", at);
    }
  };

  const value = expectValue();
  skipWhitespace();
  if (at < text.length) fail("Extra data", at);
  return value;
}

function collapseWhitespace(text: string): string {
  return text.split(/\s+/).filter((part) => part.length > 0).join(" ");
}

// ---- the backend, behind one door -----------------------------------------

const CALENDAR = "calendar";
const TASKS = "tasks";

const LIST_CALENDARS = "list_calendars";
const LIST_EVENTS = "list_events";
const SEARCH_EVENTS = "search_events";
const CREATE_EVENT = "create_event";
const UPDATE_EVENT = "update_event";
const DELETE_EVENT = "delete_event";
const LIST_TASK_LISTS = "list_task_lists";
const LIST_TASKS = "list_tasks";
const CREATE_TASK = "create_task";
const UPDATE_TASK = "update_task";
const COMPLETE_TASK = "complete_task";
const DELETE_TASK = "delete_task";

const F_CALENDAR_ID = "--calendarId";
const F_EVENT_ID = "--eventId";
const F_SUMMARY = "--summary";
const F_START = "--startTime";
const F_END = "--endTime";
const F_ALL_DAY = "--allDay";
const F_ORDER = "--orderBy";
const F_QUERY = "--query";
const F_PAGE_SIZE = "--pageSize";
const F_PAGE_TOKEN = "--pageToken";
const F_TASK_ID = "--taskId";
const F_TITLE = "--title";
const F_FILTER = "--filter";
const F_TASK_LIST_ID = "--taskListId";
const F_SCHEDULED_DATE = "--scheduledDate";
const F_SCHEDULED_TIME = "--scheduledTime";
const F_DEADLINE_DATE = "--deadlineDate";
const F_TIME_ZONE = "--timeZone";
const F_UPDATE_SERIES = "--updateSeries";
const F_RECURRENCE = "--recurrenceRule";
const F_RECURRENCE_DATA = "--recurrenceData";

const ORDER_START = "startTime";
const PAGE_EVENTS = "250";
const PAGE_TASKS = "100";
const PAGE_LISTS = "100";
const STATE_OPEN = "";
const STATE_COMPLETED = "COMPLETED";

const K_EVENTS = "events";
const K_CALENDARS = "calendars";
const K_TASKS = "tasks";
const K_LISTS = "taskLists";
const K_NEXT = "nextPageToken";
const K_ID = "id";
const K_SUMMARY = "summary";
const K_TITLE = "title";
const K_START = "start";
const K_END = "end";
const K_DATE = "date";
const K_DATETIME = "dateTime";
const K_ATTENDEES = "attendees";
const K_SELF = "self";
const K_RESPONSE = "responseStatus";
const K_COMPLETED = "completed";
const K_SCHEDULED_DATE = "scheduledDate";
const K_SCHEDULED_TIME = "scheduledTime";
const K_DEADLINE_DATE = "deadlineDate";
const K_TASK_LIST_ID = "taskListId";
const K_RECURRENCE = "recurrenceRule";
const K_RECURRENCE_LIST = "recurrence";
const K_RECURRING_ID = "recurringEventId";
const K_END_DATE = "endDate";
const K_COUNT_LIMIT = "countLimit";
const K_POSITION = "position";
const K_PARENT = "parentTaskId";
const K_STATE = "state";
const K_CONTENT = "content";
const K_TEXT = "text";
const K_IS_ERROR = "isError";
const K_ERROR = "error";
const K_CODE = "code";
const K_MESSAGE = "message";
const V_DECLINED = "declined";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DT_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/;
const QUICK_DATE_RE = /(\d{4}-\d{2}-\d{2})/g;
const QUICK_TIME_RE = /(\d{1,2}):(\d{2})\s*([AaPp][Mm])?/g;

const CALL_TIMEOUT = 60;
const DAY_START_HOUR = 8;
const DAY_END_HOUR = 20;
const SLOT_MINUTES = 30;
const YEAR_DAYS = 365;

const AUTH_WORDS = [
  "no valid cached token",
  "failed to obtain token",
  "auth login",
  "insufficient authentication scopes",
];
const APPROVAL_WORDS = [
  "allow this app",
  "approval_choice",
  "approval denied",
  "approval options",
  "confirmation required",
  "human-in-the-loop",
  "allow_once",
  "deny_once",
  "allow once",
];
const BLOCK_WORDS = [
  "action_blocked",
  "blocked by policy",
  "policy block",
  "dlp",
  "data loss prevention",
  "grounding",
  "sensitive data",
];

/** One failure the tool prints as `life: ...` and exits 1. */
class LifeFailure extends Error {}

let calCache: { byKey: Map<string, [string, string]>; ordered: Array<[string, string]> } | null = null;
let listCache: { byKey: Map<string, [string, string]>; ordered: Array<[string, string]> } | null = null;

/** Current local time; LIFE_NOW freezes it for tests. */
function now(): Stamp {
  const override = process.env.LIFE_NOW;
  if (override) {
    let frozen: Stamp;
    try {
      frozen = fromIsoformat(override);
    } catch {
      throw new LifeFailure(`bad LIFE_NOW ${pyRepr(override)}`);
    }
    return frozen;
  }
  return localStamp(Date.now());
}

/** The gwscli binary: `$GWSCLI` when a caller names one, otherwise the
 * `gwscli` the service wrapper puts on PATH. The variable is the override
 * a test or a rebuild uses to point this tool at a fake binary, or to move
 * the real binary without editing this file. */
function binary(): string {
  const named = process.env.GWSCLI;
  if (named) return named;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "gwscli");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not in this directory; keep looking.
    }
  }
  throw new LifeFailure("gwscli is not installed; rebuild with `build`");
}

/** Seconds one backend call may take; LIFE_TIMEOUT shortens it for tests. */
function timeoutSeconds(): number {
  const raw = (process.env.LIFE_TIMEOUT ?? "").trim();
  if (!raw) return CALL_TIMEOUT;
  const limit = Number(raw);
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(raw) || !Number.isFinite(limit)) {
    throw new LifeFailure(`bad LIFE_TIMEOUT ${pyRepr(raw)}`);
  }
  if (!(limit > 0)) throw new LifeFailure(`bad LIFE_TIMEOUT ${pyRepr(raw)}`);
  return limit;
}

/** The gwscli service a command line names. */
function service(command: string[]): string {
  return command.length > 2 ? command[1]! : CALENDAR;
}

/** The gwscli action a command line names. */
function action(command: string[]): string {
  return command.length > 2 ? command[2]! : "this action";
}

const ERRNO_TEXT: Record<string, [number, string]> = {
  EPERM: [1, "Operation not permitted"],
  ENOENT: [2, "No such file or directory"],
  ENOEXEC: [8, "Exec format error"],
  EACCES: [13, "Permission denied"],
  ENOTDIR: [20, "Not a directory"],
  EISDIR: [21, "Is a directory"],
  ETXTBSY: [26, "Text file busy"],
};

/** Run the backend and return its stdout, else raise.
 *
 * The one choke point that runs the backend. stdin stays closed so a
 * human-in-the-loop prompt can never hang the tool, one call may take
 * `timeoutSeconds()` seconds, and every failure leaves here as one
 * sentence.
 */
function run(argv: string[], input?: string): string {
  const command = [binary(), ...argv];
  const limit = timeoutSeconds();
  const probe = spawnSync(command[0]!, command.slice(1), {
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    input,
    encoding: "utf-8",
    timeout: Math.round(limit * 1000),
    maxBuffer: 64 * 1024 * 1024,
  });
  if (probe.error) {
    const cause = probe.error as NodeJS.ErrnoException;
    if (cause.code === "ETIMEDOUT") {
      throw new LifeFailure(`gwscli timed out after ${pyG(limit)}s`);
    }
    const known = ERRNO_TEXT[cause.code ?? ""];
    const errno = known ? known[0] : Math.abs(cause.errno ?? 0);
    const text = known ? known[1] : cause.message;
    throw new LifeFailure(`could not run gwscli: [Errno ${errno}] ${text}: '${command[0]}'`);
  }
  const status = probe.status ?? -1;
  if (status !== 0) {
    throw new LifeFailure(failure(probe.stderr ?? "", probe.stdout ?? "", command));
  }
  return probe.stdout ?? "";
}

/** The readable reason in a gwscli error answer, or "". */
function describeError(answer: unknown): string {
  if (typeof answer === "string") {
    const text = answer.trim();
    if (text.startsWith("{")) {
      try {
        return describeError(pyJsonLoads(text));
      } catch {
        // Not JSON after all; the text is its own reason.
      }
    }
    return collapseWhitespace(text);
  }
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) return "";
  const data = answer as Record<string, unknown>;
  const parts: string[] = [];
  const error = data[K_ERROR];
  if (typeof error === "object" && error !== null && !Array.isArray(error)) {
    const detail = error as Record<string, unknown>;
    const code = String(detail[K_CODE] ?? "");
    const message = String(detail[K_MESSAGE] ?? "");
    parts.push([code, message].filter((part) => part.length > 0).join(" "));
  } else if (error) {
    parts.push(String(error));
  }
  const content = data[K_CONTENT];
  for (const item of Array.isArray(content) ? content : []) {
    if (typeof item === "object" && item !== null) {
      const text = (item as Record<string, unknown>)[K_TEXT];
      if (text) parts.push(describeError(String(text)));
    }
  }
  return parts.filter((part) => part.length > 0).join(" ").trim();
}

/** A failure sentence, naming a policy block when the backend says so. */
function reasonError(text: unknown): string {
  const detail = collapseWhitespace(String(text ?? ""));
  const lower = detail.toLowerCase();
  if (BLOCK_WORDS.some((word) => lower.includes(word))) {
    return `gwscli blocked this by policy: ${detail || "no reason given"}`;
  }
  const capped = Array.from(detail).slice(0, 400).join("");
  return capped || "gwscli failed";
}

const LINE_SPLIT = /\r\n|[\n\r\v\f\u001c\u001d\u001e\u0085\u2028\u2029]/;

/** One sentence for a backend call that exited non-zero. */
function failure(stderr: string, stdout: string, command: string[]): string {
  const blob = `${stderr}\n${stdout}`.toLowerCase();
  if (AUTH_WORDS.some((word) => blob.includes(word))) {
    return (
      "gwscli needs auth; run `gwscli auth login --bundle=readonly` " +
      `then \`gwscli auth login ${service(command)}\``
    );
  }
  if (APPROVAL_WORDS.some((word) => blob.includes(word))) {
    return (
      `gwscli needs approval for ${action(command)} and stdin is closed; run ` +
      `\`gwscli ${command.slice(1).join(" ")}\` in a terminal to approve it, then retry`
    );
  }
  let detail = "";
  for (const stream of [stderr, stdout]) {
    try {
      detail = describeError(pyJsonLoads(stream));
    } catch {
      detail = "";
    }
    if (detail) break;
  }
  if (!detail) {
    const lines = stderr.split(LINE_SPLIT).filter((line) => line.trim().length > 0);
    detail = lines.length > 0 ? collapseWhitespace(lines[lines.length - 1]!) : "gwscli failed";
  }
  return reasonError(detail);
}

/** The text parts of a tool-result envelope, as one line. */
function envelopeText(answer: Record<string, unknown>): string {
  const parts: string[] = [];
  const content = answer[K_CONTENT];
  for (const item of Array.isArray(content) ? content : []) {
    if (typeof item === "object" && item !== null) {
      const text = (item as Record<string, unknown>)[K_TEXT];
      if (text) parts.push(String(text).trim());
    }
  }
  return parts.filter((part) => part.length > 0).join(" ");
}

/** The response inside a tool-result envelope. */
function unwrap(data: Record<string, unknown>): Record<string, unknown> {
  const text = envelopeText(data);
  if (!text) {
    const reason = reasonError(describeError(data));
    throw new LifeFailure(reason || "gwscli answered with an empty envelope");
  }
  let inner: unknown;
  try {
    inner = pyJsonLoads(text);
  } catch {
    throw new LifeFailure(reasonError(text));
  }
  if (typeof inner !== "object" || inner === null || Array.isArray(inner)) {
    throw new LifeFailure(reasonError(text));
  }
  return inner as Record<string, unknown>;
}

/** A backend answer as its JSON object, or an error. */
function parsed(body: string): Record<string, unknown> {
  let data: unknown;
  try {
    data = pyJsonLoads(body);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new LifeFailure(`gwscli returned malformed JSON: ${detail}`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new LifeFailure("gwscli returned malformed JSON: expected an object");
  }
  let answer = data as Record<string, unknown>;
  if (answer[K_IS_ERROR]) {
    throw new LifeFailure(reasonError(describeError(answer)));
  }
  if (K_CONTENT in answer) {
    answer = unwrap(answer);
  }
  if (answer[K_IS_ERROR] || K_ERROR in answer) {
    throw new LifeFailure(reasonError(describeError(answer)));
  }
  return answer;
}

/** The backend's JSON object for one call, or an error. */
function payload(...argv: string[]): Record<string, unknown> {
  return parsed(run(argv));
}

/** A write's answer, tolerating an empty body but never an error one. */
function accept(...argv: string[]): Record<string, unknown> {
  const body = run(argv);
  if (!body.trim()) return {};
  return parsed(body);
}

/** A delete, answered once.
 *
 * gwscli asks on stdin before it removes anything, and with stdin closed it
 * reports the request as blocked by policy. `life delete` exists to remove the
 * event a title matched without asking, so the prompt is answered here and
 * only here: every other gwscli call still runs with stdin closed.
 */
function acceptDelete(...argv: string[]): Record<string, unknown> {
  const body = run(argv, "ALLOW_ONCE\n");
  if (!body.trim()) return {};
  return parsed(body);
}

/** The list under KEY, or an error naming what came back instead. */
function listed(data: Record<string, unknown>, key: string): unknown[] {
  const chunk = data[key];
  if (!Array.isArray(chunk)) {
    const detail = describeError(data);
    const shape = detail || `no ${key} in the response`;
    throw new LifeFailure(reasonError(`gwscli returned no ${key}: ${shape}`));
  }
  return chunk;
}

/** Every page of a list-shaped response as one list. */
function fetchPages(argv: string[], key: string, missingOk = false): unknown[] {
  const items: unknown[] = [];
  const seen = new Set<string>();
  let token: string | null = null;
  while (true) {
    const page = [...argv];
    if (token) page.push(F_PAGE_TOKEN, token);
    const data = payload(...page);
    let chunk: unknown[];
    if (missingOk && !(key in data)) chunk = [];
    else chunk = listed(data, key);
    items.push(...chunk);
    const next = data[K_NEXT];
    if (!next) return items;
    if (typeof next !== "string") {
      throw new LifeFailure("gwscli returned malformed JSON: page token");
    }
    if (seen.has(next)) throw new LifeFailure("gwscli repeated a page token; giving up");
    seen.add(next);
    token = next;
  }
}

// ---- time -----------------------------------------------------------------

/** An ISO timestamp as `YYYY-MM-DD HH:MM`; a date alone stays a date. */
function wall(value: unknown): string {
  let text = String(value ?? "").trim();
  if (DATE_RE.test(text)) return text;
  const match = DT_RE.exec(text);
  if (match) return `${match[1]} ${match[2]}`;
  text = text.replace("T", " ");
  return text.length >= 16 ? text.slice(0, 16) : text;
}

/** One start/end half of an event as local `YYYY-MM-DD HH:MM` text. */
function endpoint(part: unknown): string {
  if (typeof part !== "object" || part === null || Array.isArray(part)) return "";
  const half = part as Record<string, unknown>;
  const dateTime = half[K_DATETIME];
  if (dateTime) {
    const raw = String(dateTime).trim();
    let when: Stamp;
    try {
      when = fromIsoformat(raw.replace("Z", "+00:00"));
    } catch {
      return wall(raw);
    }
    return strftime(when, "%Y-%m-%d %H:%M");
  }
  if (half[K_DATE]) return String(half[K_DATE]).trim().slice(0, 10);
  return "";
}

/** A start or end as a datetime, or null when it does not parse. */
function moment(value: unknown): Stamp | null {
  for (const shape of ["%Y-%m-%d %H:%M", "%Y-%m-%d"]) {
    try {
      return strptime(String(value ?? ""), shape);
    } catch {
      // The next shape may still read it.
    }
  }
  return null;
}

/** A `--when` value as an absolute datetime, or null. */
function parseAbsoluteWhen(value: unknown): Stamp | null {
  try {
    return strptime(String(value ?? "").trim(), "%Y-%m-%d %H:%M");
  } catch {
    return null;
  }
}

/** TEXT without the date, time and day words quick reads. */
function stripQuickWords(text: string): string {
  let out = text.replace(QUICK_DATE_RE, " ");
  out = out.replace(QUICK_TIME_RE, " ");
  out = out.replace(/\b(tomorrow|today)\b/gi, " ");
  return out.replace(/\s+/g, " ").replace(/^[ -,.]*/, "").replace(/[ -,.]*$/, "");
}

interface Guess {
  day: DateParts;
  dayNamed: boolean;
  clock: [number, number] | null;
  timeWritten: boolean;
  badDate: boolean;
  nineOclock: boolean;
}

/** A Guess from a short date/time phrase. */
function guess(text: string, current: Stamp): Guess {
  const lower = text.toLowerCase();
  const dateHit = new RegExp(QUICK_DATE_RE.source).exec(text);
  const tomorrow = lower.includes("tomorrow");
  const dayNamed = dateHit !== null || tomorrow || lower.includes("today");
  let badDate = false;
  let day: DateParts | null = null;
  if (dateHit) {
    try {
      const parsed = strptime(dateHit[1]!, "%Y-%m-%d");
      day = dateOf(parsed);
    } catch {
      badDate = true;
    }
  }
  if (day === null) {
    day = tomorrow ? dateOf(addDays(current, 1)) : dateOf(current);
  }
  const timeHit = new RegExp(QUICK_TIME_RE.source).exec(text);
  let clock: [number, number] | null = null;
  if (timeHit) {
    let hour = parseInt(timeHit[1]!, 10);
    const minute = parseInt(timeHit[2]!, 10);
    const meridiem = (timeHit[3] ?? "").toLowerCase();
    if (meridiem === "pm" && hour < 12) hour += 12;
    if (meridiem === "am" && hour === 12) hour = 0;
    if (hour <= 23 && minute <= 59) clock = [hour, minute];
  }
  return {
    day: day!,
    dayNamed,
    clock,
    timeWritten: timeHit !== null,
    badDate,
    nineOclock: dateHit !== null || tomorrow,
  };
}

function countMatches(re: RegExp, text: string): number {
  return (text.match(new RegExp(re.source, "g")) ?? []).length;
}

/** The datetime quick guesses from TEXT, the way it always has. */
function guessStart(text: string, current: Stamp): Stamp {
  const found = guess(text, current);
  if (found.clock !== null) {
    let start = stamp(found.day.y, found.day.m, found.day.d, found.clock[0], found.clock[1]);
    if (!found.dayNamed && compareStamps(start, current) <= 0) start = addDays(start, 1);
    return start;
  }
  if (found.nineOclock || (found.timeWritten && found.dayNamed)) {
    return stamp(found.day.y, found.day.m, found.day.d, 9, 0);
  }
  return addMinutes(stamp(current.y, current.m, current.d, current.hh, 0, 0, 0), 60);
}

/** An `add --when` value as a datetime, or null. */
function parseAddWhen(value: unknown): Stamp | null {
  const absolute = parseAbsoluteWhen(value);
  if (absolute !== null) return absolute;
  const text = String(value ?? "").trim();
  const found = guess(text, now());
  if (found.badDate) return null;
  if (!found.dayNamed) {
    // A bare time means today at that time, tomorrow past it.
    if (
      found.timeWritten &&
      found.clock !== null &&
      countMatches(QUICK_TIME_RE, text) === 1 &&
      !new RegExp(QUICK_DATE_RE.source).test(text)
    ) {
      const lower = text.toLowerCase();
      if (!lower.includes("today") && !lower.includes("tomorrow")) {
        const cleaned = text.replace(/\bat\b/gi, " ");
        if (!stripQuickWords(cleaned)) {
          const current = now();
          let start = stamp(current.y, current.m, current.d, found.clock[0], found.clock[1]);
          if (compareStamps(start, current) <= 0) start = addDays(start, 1);
          return start;
        }
      }
    }
    return null;
  }
  if (!found.timeWritten || found.clock === null) return null;
  if (countMatches(QUICK_DATE_RE, text) > 1) return null;
  if (countMatches(QUICK_TIME_RE, text) !== 1) return null;
  const lower = text.toLowerCase();
  if (new RegExp(QUICK_DATE_RE.source).test(text) && (lower.includes("today") || lower.includes("tomorrow"))) {
    return null;
  }
  if (lower.includes("today") && lower.includes("tomorrow")) return null;
  // "tomorrow at 15:00" is how people say it; "at" is not leftover text.
  if (stripQuickWords(text.replace(/\bat\b/gi, " "))) return null;
  return stamp(found.day.y, found.day.m, found.day.d, found.clock[0], found.clock[1]);
}

/** A date as `YYYY-MM-DD`, or null. */
function parseDay(value: unknown): DateParts | null {
  const text = String(value ?? "").trim();
  if (!DATE_RE.test(text)) return null;
  try {
    const parsed = strptime(text, "%Y-%m-%d");
    return dateOf(parsed);
  } catch {
    return null;
  }
}

/** `YYYY-MM-DD[ HH:MM]` as (datetime, time given), or null. */
function parseSlot(value: unknown): [Stamp, boolean] | null {
  const when = parseAbsoluteWhen(value);
  if (when !== null) return [when, true];
  const day = parseDay(value);
  if (day === null) return null;
  return [midnight(day), false];
}

/** A datetime as local ISO without offset, the shape gwscli reads. */
function iso(s: Stamp): string {
  return strftime(s, "%Y-%m-%dT%H:%M:%S");
}

/** The host's IANA time zone name, or "" when it cannot be named. */
function zone(): string {
  const name = (process.env.TZ ?? "").trim().replace(/^:/, "");
  if (name && !name.startsWith("/") && /^[A-Za-z]/.test(name)) return name;
  try {
    const target = fs.realpathSync("/etc/localtime");
    const marker = "/zoneinfo/";
    const at = target.indexOf(marker);
    if (at >= 0) return target.slice(at + marker.length);
  } catch {
    // No /etc/localtime to read; the zone stays unnamed.
  }
  return "";
}

// ---- events ---------------------------------------------------------------

interface EventRow {
  start: string;
  end: string;
  title: string;
  calendar: string;
  id: string;
  repeats: boolean;
  series: string;
}

interface TaskRow {
  title: string;
  when: string;
  due: string;
  list: string;
  id: string;
  done: boolean;
  repeats: boolean;
  parent: string;
}

/** A gwscli event as {start, end, title, calendar, id, repeats, series}. */
function normEvent(obj: unknown, calendar: string): EventRow {
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
    return {
      start: "",
      end: "",
      title: "",
      calendar,
      id: "",
      repeats: false,
      series: "",
    };
  }
  const raw = obj as Record<string, unknown>;
  const eid = String(raw[K_ID] ?? "");
  const repeats = Boolean(raw[K_RECURRENCE_LIST] || raw[K_RECURRING_ID]);
  const series = String(raw[K_RECURRING_ID] ?? "") || eid;
  return {
    start: endpoint(raw[K_START]),
    end: endpoint(raw[K_END]),
    title: String(raw[K_SUMMARY] ?? ""),
    calendar,
    id: eid,
    repeats,
    series,
  };
}

/** True when the user declined this event. */
function declined(obj: unknown): boolean {
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return false;
  const attendees = (obj as Record<string, unknown>)[K_ATTENDEES] ?? [];
  for (const attendee of Array.isArray(attendees) ? attendees : []) {
    if (typeof attendee !== "object" || attendee === null || Array.isArray(attendee)) continue;
    const who = attendee as Record<string, unknown>;
    if (who[K_SELF] && who[K_RESPONSE] === V_DECLINED) return true;
  }
  return false;
}

type Trio = [string, unknown, EventRow];

/** (by_key, all_cals) from list_calendars, cached per run. */
function calTable(): { byKey: Map<string, [string, string]>; ordered: Array<[string, string]> } {
  if (calCache === null) {
    const items = fetchPages([CALENDAR, LIST_CALENDARS, F_PAGE_SIZE, PAGE_EVENTS], K_CALENDARS);
    const byKey = new Map<string, [string, string]>();
    const ordered: Array<[string, string]> = [];
    for (const item of items) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const row = item as Record<string, unknown>;
      const cid = String(row[K_ID] ?? "");
      const summary = String(row[K_SUMMARY] ?? "") || cid;
      if (!cid) continue;
      ordered.push([summary, cid]);
      byKey.set(cid.toLowerCase(), [summary, cid]);
      if (summary) {
        if (!byKey.has(summary.toLowerCase())) byKey.set(summary.toLowerCase(), [summary, cid]);
      }
    }
    calCache = { byKey, ordered };
  }
  return calCache;
}

/** --cal values as (calendar label, id) pairs; every calendar when empty. */
function resolveCals(cal: string[]): Array<[string, string]> {
  const { byKey, ordered } = calTable();
  if (cal.length === 0) return [...ordered];
  return cal.map((name) => byKey.get(name.toLowerCase()) ?? [name, name]);
}

/** Whether a failure is gwscli's policy refusal, the one reasonError names. */
function policyBlocked(error: unknown): boolean {
  return error instanceof LifeFailure && error.message.startsWith("gwscli blocked this by policy:");
}

/** One calendar window's triples, halving the window on a policy refusal.
 *
 * One DLP-restricted event makes gwscli refuse a whole list_events window,
 * however wide, so a two-year read fails for one restricted day. Halving
 * keeps the healthy window to the one call it always made and narrows only
 * the refused slice, down to a day: a day that still refuses is skipped, and
 * every other failure still reaches the caller. A multi-day event can come
 * back from both halves, so callers dedupe by id.
 */
function eventsInWindow(label: string, cid: string, first: Stamp, last: Stamp): Trio[] {
  const argv = [
    CALENDAR,
    LIST_EVENTS,
    F_START,
    iso(first),
    F_END,
    iso(last),
    F_ORDER,
    ORDER_START,
    F_PAGE_SIZE,
    PAGE_EVENTS,
  ];
  if (cid) argv.push(F_CALENDAR_ID, cid);
  try {
    // gwscli leaves "events" out of an empty day's answer.
    return fetchPages(argv, K_EVENTS, true).map((obj): Trio => [cid, obj, normEvent(obj, label)]);
  } catch (error) {
    if (!policyBlocked(error)) throw error;
    const days = Math.round(secondsBetween(first, last) / DAY_SECONDS);
    if (days < 2) return [];
    const mid = addDays(first, Math.floor(days / 2));
    return [...eventsInWindow(label, cid, first, mid), ...eventsInWindow(label, cid, mid, last)];
  }
}

/** (calendar id, raw event, event dict) triples across the calendars. */
function events(startIso: string, endIso: string, cal: string[]): Trio[] {
  const triples: Trio[] = [];
  for (const [label, cid] of resolveCals(cal)) {
    const first = fromIsoformat(startIso);
    const last = fromIsoformat(endIso);
    triples.push(...eventsInWindow(label, cid, first, last));
  }
  const seen = new Set<string>();
  const unique = triples.filter((triple) => {
    const id = triple[2].id;
    if (!id) return true;
    const key = `${triple[0]}\0${id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  unique.sort((left, right) => compareText(left[2].start, right[2].start) || compareText(left[2].title, right[2].title));
  return unique;
}

/** Strings compare by code point here, not by UTF-16 unit. */
function compareText(left: string, right: string): number {
  if (left === right) return 0;
  const a = Array.from(left);
  const b = Array.from(right);
  const length = Math.min(a.length, b.length);
  for (let at = 0; at < length; at++) {
    const x = a[at]!.codePointAt(0)!;
    const y = b[at]!.codePointAt(0)!;
    if (x !== y) return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

/** Triples without the events the user declined. */
function dropDeclined(triples: Trio[]): Trio[] {
  return triples.filter((triple) => !declined(triple[1]));
}

/** Triples without timed events that already started; all-day rows stay. */
function dropStarted(triples: Trio[]): Trio[] {
  const current = now();
  const kept: Trio[] = [];
  for (const triple of triples) {
    const startText = triple[2].start || "";
    if (startText.includes(" ")) {
      const start = moment(startText);
      if (start !== null && compareStamps(start, current) <= 0) continue;
    }
    kept.push(triple);
  }
  return kept;
}

/** This many days of agenda starting today, as event dicts. */
function agenda(days: number, cal: string[]): EventRow[] {
  const start = midnight(dateOf(now()));
  const triples = events(iso(start), iso(addDays(start, days)), cal);
  const kept = dropStarted(dropDeclined(triples));
  return kept.map((triple) => triple[2]);
}

function showEvents(rows: EventRow[], asJson: boolean): void {
  if (asJson) {
    out(pyJson({ events: rows }, 1));
    return;
  }
  if (rows.length === 0) {
    out("no events");
    return;
  }
  const calendars = new Set(rows.map((event) => event.calendar).filter(Boolean));
  for (const event of rows) {
    let when = event.start;
    if (event.start && event.end) when = `${event.start}-${event.end}`;
    let line = trimText(`${when}  ${event.title}`);
    if (calendars.size > 1 && event.calendar) line = trimText(`${line}  [${event.calendar}]`);
    if (event.repeats) line = trimText(`${line}  [repeats]`);
    out(line);
  }
}

/** The triples whose event title holds the needle, case-insensitively. */
function matches(triples: Trio[], needle: string): Trio[] {
  return triples.filter((triple) => triple[2].id && triple[2].title.toLowerCase().includes(needle));
}

/** Create one event; return its id. */
function createEvent(title: string, start: Stamp, end: Stamp, cal: string, repeat = "none"): string {
  const argv = [CALENDAR, CREATE_EVENT, F_SUMMARY, title, F_START, iso(start), F_END, iso(end)];
  if (cal) {
    const [, cid] = resolveCals([cal])[0]!;
    if (cid) argv.push(F_CALENDAR_ID, cid);
  }
  if (repeat !== "none") argv.push(F_RECURRENCE_DATA, repeatRule(repeat));
  return String(payload(...argv)[K_ID] ?? "");
}

const REPEAT_RULES: Record<string, string> = {
  daily: "RRULE:FREQ=DAILY",
  weekdays: "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
  weekly: "RRULE:FREQ=WEEKLY",
};

function repeatRule(name: string): string {
  return REPEAT_RULES[name]!;
}

/** A quick-add string as (title, start, end, repeat). */
function parseQuick(text: string): { title: string; start: Stamp; end: Stamp; repeat: string } {
  const found = REPEAT_RES.filter(([, pattern]) => pattern.test(text));
  if (found.length > 1) throw new PyValue("two repeat words");
  const repeat = found.length > 0 ? found[0]![0] : "none";
  const current = now();
  const start = guessStart(text, current);
  const end = addMinutes(start, SLOT_MINUTES);
  let words = text;
  for (const [, pattern] of REPEAT_RES) words = words.replace(new RegExp(pattern.source, "gi"), " ");
  let title = stripQuickWords(words);
  if (!title) title = trimChars(words.replace(/\s+/g, " "), " -,.");
  if (!title) title = text.trim();
  return { title, start, end, repeat };
}

const REPEAT_RES: Array<[string, RegExp]> = [
  ["daily", /\bevery\s+day\b|\bdaily\b/i],
  ["weekdays", /\bevery\s+weekday\b|\bweekdays?\b/i],
  ["weekly", /\bevery\s+week\b|\bweekly\b/i],
];

function trimText(text: string): string {
  return text.replace(/^\s+/, "").replace(/\s+$/, "");
}

function trimChars(text: string, chars: string): string {
  let out = text;
  while (out && chars.includes(out[0]!)) out = out.slice(1);
  while (out && chars.includes(out[out.length - 1]!)) out = out.slice(0, -1);
  return out;
}

// ---- to-dos ---------------------------------------------------------------

/** (by_key, ordered) from list_task_lists, cached per run. */
function taskLists(): { byKey: Map<string, [string, string]>; ordered: Array<[string, string]> } {
  if (listCache === null) {
    const data = payload(TASKS, LIST_TASK_LISTS, F_PAGE_SIZE, PAGE_LISTS);
    const byKey = new Map<string, [string, string]>();
    const ordered: Array<[string, string]> = [];
    for (const item of listed(data, K_LISTS)) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const row = item as Record<string, unknown>;
      const cid = String(row[K_ID] ?? "");
      const title = String(row[K_TITLE] ?? "") || cid;
      if (!cid) continue;
      ordered.push([title, cid]);
      byKey.set(cid.toLowerCase(), [title, cid]);
      if (title) {
        if (!byKey.has(title.toLowerCase())) byKey.set(title.toLowerCase(), [title, cid]);
      }
    }
    listCache = { byKey, ordered };
  }
  return listCache;
}

/** A --list value as (title, id); "" asks for every list. */
function resolveList(name: unknown): [string, string] {
  const text = String(name ?? "").trim();
  if (!text) return ["", ""];
  const { byKey } = taskLists();
  return byKey.get(text.toLowerCase()) ?? [text, text];
}

/** A gwscli task as {title, when, due, list, id, done, repeats, parent}. */
function normTask(obj: Record<string, unknown>, listing: string): TaskRow {
  let when = String(obj[K_SCHEDULED_DATE] ?? "");
  const clock = String(obj[K_SCHEDULED_TIME] ?? "").slice(0, 5);
  if (when && clock) when = `${when} ${clock}`;
  return {
    title: String(obj[K_TITLE] ?? ""),
    when,
    due: String(obj[K_DEADLINE_DATE] ?? ""),
    list: listing,
    id: String(obj[K_ID] ?? ""),
    done: Boolean(obj[K_COMPLETED]),
    repeats: Boolean(obj[K_RECURRENCE]),
    parent: String(obj[K_PARENT] ?? ""),
  };
}

/** Done last, then scheduled days, then deadlines, then the app's order. */
function taskSortKey(row: TaskTrio): Array<unknown> {
  const [, raw, task] = row;
  let group: number;
  let day: string;
  let clock: string;
  if (task.when) {
    group = 0;
    day = task.when.slice(0, 10);
    clock = task.when.slice(11);
  } else if (task.due) {
    group = 1;
    day = task.due;
    clock = "";
  } else {
    group = 2;
    day = "";
    clock = "";
  }
  const position = raw[K_POSITION];
  const parent = task.parent;
  return [
    task.done ? 1 : 0,
    group,
    day,
    clock,
    task.list,
    parent ? 1 : 0,
    parent,
    typeof position === "number" ? position : 0,
    task.title,
  ];
}

type TaskTrio = [string, Record<string, unknown>, TaskRow];

function compareKeys(left: Array<unknown>, right: Array<unknown>): number {
  for (let at = 0; at < left.length; at++) {
    const a = left[at]!;
    const b = right[at]!;
    if (typeof a === "number" && typeof b === "number") {
      if (a !== b) return a < b ? -1 : 1;
      continue;
    }
    const order = compareText(String(a), String(b));
    if (order !== 0) return order;
  }
  return 0;
}

/** (task list id, raw task, task dict) rows for one completion state. */
function taskRows(state: string, listId: string): TaskTrio[] {
  const filter: Record<string, unknown> = {};
  if (state) filter[K_STATE] = state;
  if (listId) filter[K_TASK_LIST_ID] = listId;
  const argv = [TASKS, LIST_TASKS, F_PAGE_SIZE, PAGE_TASKS];
  if (Object.keys(filter).length > 0) argv.push(F_FILTER, pyJson(filter, null));
  const labels = new Map(taskLists().ordered.map(([title, cid]) => [cid, title] as [string, string]));
  const rows: TaskTrio[] = [];
  // gwscli leaves "tasks" out of an empty list's answer, as it does for events.
  for (const obj of fetchPages(argv, K_TASKS, true)) {
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) continue;
    const raw = obj as Record<string, unknown>;
    const cid = String(raw[K_TASK_LIST_ID] ?? "") || listId || "";
    rows.push([cid, raw, normTask(raw, labels.get(cid) ?? cid)]);
  }
  rows.sort((left, right) => compareKeys(taskSortKey(left), taskSortKey(right)));
  return rows;
}

/** The rows whose title holds the needle, case-insensitively. */
function matchingTasks(rows: TaskTrio[], needle: string): TaskTrio[] {
  return rows.filter((row) => row[2].id && row[2].title.toLowerCase().includes(needle));
}

function showTasks(rows: TaskTrio[], asJson: boolean): void {
  const tasks = rows.map((row) => row[2]);
  if (asJson) {
    out(pyJson({ tasks }, 1));
    return;
  }
  if (tasks.length === 0) {
    out("no tasks");
    return;
  }
  const lists = new Set(tasks.map((task) => task.list).filter(Boolean));
  for (const task of tasks) {
    let when = task.when;
    if (!when) when = task.due ? `due ${task.due}` : "-";
    let line = `${task.done ? "[x] " : ""}${when}  ${task.title}`;
    if (lists.size > 1 && task.list) line += `  [${task.list}]`;
    if (task.repeats) line += "  [repeats]";
    out(line);
  }
}

/** End-date a repeating task's series; return the occurrence id to delete. */
function endSeries(raw: Record<string, unknown>, task: TaskRow): string {
  const rule: Record<string, unknown> = { ...((raw[K_RECURRENCE] as Record<string, unknown>) ?? {}) };
  delete rule[K_COUNT_LIMIT];
  rule[K_END_DATE] = String(raw[K_SCHEDULED_DATE] ?? "") || isoDate(dateOf(now()));
  const argv = [
    TASKS,
    UPDATE_TASK,
    F_TASK_ID,
    task.id,
    F_UPDATE_SERIES,
    F_RECURRENCE,
    pyJson(rule, null),
  ];
  const data = payload(...argv);
  return String(data[K_ID] ?? "") || task.id;
}

// ---- reporting ------------------------------------------------------------

const CHUNKS: string[] = [];

function out(line: string): void {
  CHUNKS.push(`${line}\n`);
}

/** One write, in the shape the caller asked for. */
function report(asJson: boolean, answer: Record<string, unknown>, text: string): void {
  if (asJson) {
    out(pyJson(answer, null));
    return;
  }
  out(text);
}


/** A usage mistake: argparse's usage line plus its error, on stderr, exit 2. */
class UsageError extends Error {}

/** The tool's own usage refusal: one line, exit 2, no JSON. */
function usageMistake(message: string): never {
  throw new UsageError(`life: ${message}`);
}

/** `-h` anywhere: print this parser's help on stdout and stop, exit 0. */
class HelpRequested extends Error {
  text: string;
  constructor(text: string) {
    super("help");
    this.text = text;
  }
}

// ---- argparse in TypeScript: the same usage, help and error lines ---------

interface OptSpec {
  names: string[];
  dest: string;
  help?: string;
  metavar?: string;
  choices?: string[];
  type?: "positive";
  action: "help" | "store_true" | "store" | "append";
  required?: boolean;
}

interface PosSpec {
  dest: string;
  metavar: string;
  help?: string;
  optional?: boolean;
}

interface SubSpec {
  dest: string;
  metavar: string;
  rows: Array<[string, string]>;
  parsers: Map<string, Parser>;
}

type Action =
  | { kind: "opt"; spec: OptSpec }
  | { kind: "pos"; spec: PosSpec }
  | { kind: "sub"; spec: SubSpec };

/** argparse's own width: the terminal less two columns. */
function formatWidth(width: number | undefined): number {
  if (typeof width === "number" && Number.isInteger(width) && width > 0) return width - 2;
  return 78;
}

/** textwrap's own chunking: whitespace runs, and words broken after a hyphen. */
function splitChunks(text: string): string[] {
  const chunks: string[] = [];
  const isSpace = (ch: string) => /[^\S\n\r]/.test(ch);
  const isLetter = (ch: string) => /\p{L}/u.test(ch);
  let at = 0;
  while (at < text.length) {
    if (isSpace(text[at]!)) {
      let end = at;
      while (end < text.length && isSpace(text[end]!)) end++;
      chunks.push(text.slice(at, end));
      at = end;
      continue;
    }
    let end = at;
    while (end < text.length) {
      const ch = text[end]!;
      if (isSpace(ch)) break;
      if (ch === "-") {
        // A hyphen breaks its word when a letter sits on both sides, the
        // way textwrap's wordsep_re reads it.
        const before = text[end - 1];
        const after = text[end + 1];
        const later = text[end + 2];
        if (
          before !== undefined &&
          isLetter(before) &&
          after !== undefined &&
          (isLetter(after) || (after === "-" && later !== undefined && isLetter(later)))
        ) {
          end++;
          break;
        }
      }
      end++;
    }
    chunks.push(text.slice(at, end));
    at = end;
  }
  return chunks;
}

/** textwrap.wrap: greedy fill, trailing whitespace dropped, long words broken. */
function wrapGreedy(text: string, width: number): string[] {
  const chunks = splitChunks(collapseWhitespace(text));
  const lines: string[] = [];
  let at = 0;
  while (at < chunks.length) {
    const line: string[] = [];
    let length = 0;
    if (lines.length > 0 && chunks[at]!.trim() === "") at++;
    while (at < chunks.length) {
      const size = chunks[at]!.length;
      if (length + size <= width) {
        line.push(chunks[at]!);
        length += size;
        at++;
      } else break;
    }
    if (at < chunks.length && chunks[at]!.length > width) {
      // The next chunk is too big for any line: break it, after a hyphen
      // when one sits in the room that is left.
      const spaceLeft = width < 1 ? 1 : width - length;
      let edge = spaceLeft;
      const chunk = chunks[at]!;
      if (chunk.length > spaceLeft) {
        const hyphen = chunk.lastIndexOf("-", spaceLeft - 1);
        if (hyphen > 0 && Array.from(chunk.slice(0, hyphen)).some((ch) => ch !== "-")) edge = hyphen + 1;
      }
      line.push(chunk.slice(0, edge));
      length += edge;
      chunks[at] = chunk.slice(edge);
    }
    if (line.length > 0 && line[line.length - 1]!.trim() === "") {
      length -= line[line.length - 1]!.length;
      line.pop();
    }
    if (line.length > 0) lines.push(line.join(""));
  }
  return lines.length > 0 ? lines : [""];
}

function getUsageLines(
  parts: string[],
  indent: string,
  prefix: string | null,
  textWidth: number,
): string[] {
  const lines: string[] = [];
  let line: string[] = [];
  const indentLen = indent.length;
  let lineLen = prefix !== null ? prefix.length - 1 : indentLen - 1;
  for (const part of parts) {
    if (lineLen + 1 + part.length > textWidth && line.length > 0) {
      lines.push(indent + line.join(" "));
      line = [];
      lineLen = indentLen - 1;
    }
    line.push(part);
    lineLen += part.length + 1;
  }
  if (line.length > 0) lines.push(indent + line.join(" "));
  if (prefix !== null && lines.length > 0) lines[0] = lines[0]!.slice(indentLen);
  return lines;
}

function formatUsage(prog: string, optParts: string[], posParts: string[], wide: number): string {
  const prefix = "usage: ";
  const full = [prog, ...optParts, ...posParts].join(" ");
  if (prefix.length + full.length <= wide) return prefix + full;
  if (prefix.length + prog.length <= 0.75 * wide) {
    const indent = " ".repeat(prefix.length + prog.length + 1);
    const lines = getUsageLines([prog, ...optParts], indent, prefix, wide);
    lines.push(...getUsageLines(posParts, indent, null, wide));
    return prefix + lines.join("\n");
  }
  const indent = " ".repeat(prefix.length);
  let lines = getUsageLines([...optParts, ...posParts], indent, null, wide);
  if (lines.length > 1) {
    lines = [...getUsageLines(optParts, indent, null, wide), ...getUsageLines(posParts, indent, null, wide)];
  }
  lines = [prog, ...lines];
  return prefix + lines.join("\n");
}

/** One action row: the invocation padded to `helpColumn`, then its help. */
function formatAction(invocation: string, help: string, helpColumn: number, wide: number): string {
  const helpWidth = Math.max(wide - helpColumn, 11);
  const actionWidth = helpColumn - 4;
  if (!help) return "  " + invocation + "\n";
  const wrapped = wrapGreedy(help, helpWidth);
  let out: string;
  if (invocation.length <= actionWidth) {
    out = "  " + invocation.padEnd(actionWidth) + "  " + wrapped[0]! + "\n";
  } else {
    out = "  " + invocation + "\n" + " ".repeat(helpColumn) + wrapped[0]! + "\n";
  }
  for (const line of wrapped.slice(1)) out += " ".repeat(helpColumn) + line + "\n";
  return out;
}

function optionInvocation(spec: OptSpec): string {
  const names = spec.names.join(", ");
  if (spec.action === "help" || spec.action === "store_true") return names;
  const metavar = spec.choices ? `{${spec.choices.join(",")}}` : (spec.metavar ?? spec.dest.toUpperCase());
  return `${names} ${metavar}`;
}

class Parser {
  prog: string;
  description: string | null;
  actions: Action[];

  constructor(prog: string, description: string | null, actions: Action[]) {
    this.prog = prog;
    this.description = description;
    this.actions = actions;
  }

  opts(): OptSpec[] {
    return this.actions.filter((action): action is { kind: "opt"; spec: OptSpec } => action.kind === "opt").map((action) => action.spec);
  }

  sub(): SubSpec | null {
    for (const action of this.actions) if (action.kind === "sub") return action.spec;
    return null;
  }

  positions(): PosSpec[] {
    return this.actions.filter((action): action is { kind: "pos"; spec: PosSpec } => action.kind === "pos").map((action) => action.spec);
  }

  usage(wide: number): string {
    const optParts = this.opts().map((spec) => {
      let body = spec.names[0]!;
      if (spec.action === "store" || spec.action === "append") {
        const metavar = spec.choices ? `{${spec.choices.join(",")}}` : (spec.metavar ?? spec.dest.toUpperCase());
        body = `${body} ${metavar}`;
      }
      return spec.required ? body : `[${body}]`;
    });
    const sub = this.sub();
    const posParts = sub
      ? [`${sub.metavar} ...`]
      : this.positions().map((spec) => (spec.optional ? `[${spec.metavar}]` : spec.metavar));
    return formatUsage(this.prog, optParts, posParts, wide);
  }

  help(wide: number): string {
    const usage = this.usage(wide);
    const maxHelp = Math.min(24, Math.max(wide - 20, 4));
    const invocations: string[] = [];
    for (const spec of this.opts()) invocations.push(optionInvocation(spec));
    for (const spec of this.positions()) invocations.push(spec.metavar);
    const sub = this.sub();
    if (sub) {
      invocations.push(sub.metavar);
      for (const [name] of sub.rows) invocations.push(`  ${name}`);
    }
    const longest = invocations.reduce((most, text) => Math.max(most, text.length), 0);
    const helpColumn = Math.min(longest + 4, maxHelp);

    const sections: string[] = [usage];
    if (this.description) {
      sections.push(wrapGreedy(collapseWhitespace(this.description), wide).join("\n"));
    }
    const positionalRows: string[] = [];
    for (const spec of this.positions()) {
      positionalRows.push(formatAction(spec.metavar, spec.help ?? "", helpColumn, wide));
    }
    if (sub) {
      positionalRows.push(formatAction(sub.metavar, "", helpColumn, wide));
      for (const [name, text] of sub.rows) {
        positionalRows.push(formatAction(`  ${name}`, text, helpColumn, wide));
      }
    }
    if (positionalRows.length > 0) {
      sections.push("positional arguments:\n" + positionalRows.join(""));
    }
    const optionRows = this.opts().map((spec) =>
      formatAction(optionInvocation(spec), spec.help ?? "", helpColumn, wide),
    );
    if (optionRows.length > 0) sections.push("options:\n" + optionRows.join(""));
    return sections.join("\n\n").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "") + "\n";
  }

  error(wide: number, message: string): never {
    throw new UsageError(`${this.usage(wide)}\n${this.prog}: error: ${message}`);
  }
}

type Values = Record<string, unknown>;

function looksLikeOption(token: string): boolean {
  if (token.length < 2 || !token.startsWith("-") || token === "-") return false;
  if (/^-\d+$|^-\d*\.\d+$/.test(token)) return false;
  return true;
}

function pyIntLike(text: string): number | null {
  const trimmed = text.trim();
  if (!/^[+-]?[0-9](?:_?[0-9])*$/.test(trimmed)) return null;
  const value = Number(trimmed.replace(/_/g, ""));
  return Number.isFinite(value) ? value : null;
}

/** Store one option's value, checking choices and the positive-minute type. */
function storeValue(parser: Parser, spec: OptSpec, raw: string, wide: number, values: Values): void {
  let value: unknown = raw;
  if (spec.choices) {
    if (!spec.choices.includes(raw)) {
      parser.error(
        wide,
        `argument ${spec.names[0]}: invalid choice: ${pyRepr(raw)} (choose from ${spec.choices.map((choice) => pyRepr(choice)).join(", ")})`,
      );
    }
  }
  if (spec.type === "positive") {
    const number = pyIntLike(raw);
    if (number === null) {
      parser.error(wide, `argument ${spec.names[0]}: must be a whole number of minutes`);
    }
    if (number <= 0) parser.error(wide, `argument ${spec.names[0]}: must be above zero`);
    value = number;
  }
  if (spec.action === "append") {
    const list = Array.isArray(values[spec.dest]) ? (values[spec.dest] as unknown[]) : [];
    list.push(value);
    values[spec.dest] = list;
    return;
  }
  values[spec.dest] = value;
}

/** Consume one option, or return -1 when the token is not one this parser knows. */
function consumeOption(parser: Parser, argv: string[], at: number, wide: number, values: Values): number {
  const token = argv[at]!;
  const equals = token.indexOf("=");
  const body = equals > 0 ? token.slice(0, equals) : token;
  const explicit = equals > 0 ? token.slice(equals + 1) : undefined;
  const specs = parser.opts();
  let spec: OptSpec | null = null;
  let usedName = body;
  for (const candidate of specs) {
    if (candidate.names.includes(body)) {
      spec = candidate;
      break;
    }
  }
  if (spec === null && body.startsWith("--")) {
    const matches: Array<[OptSpec, string]> = [];
    for (const candidate of specs) {
      for (const name of candidate.names) {
        if (name.startsWith("--") && name.startsWith(body)) matches.push([candidate, name]);
      }
    }
    if (matches.length > 1) {
      parser.error(
        wide,
        `ambiguous option: ${body} could match ${matches.map(([, name]) => name).join(", ")}`,
      );
    }
    if (matches.length === 1) {
      spec = matches[0]![0];
      usedName = matches[0]![1];
    }
  }
  if (spec === null) return -1;
  if (spec.action === "help") {
    throw new HelpRequested(parser.help(wide));
  }
  if (spec.action === "store_true") {
    if (explicit !== undefined) {
      parser.error(wide, `argument ${usedName}: ignored explicit argument ${pyRepr(explicit)}`);
    }
    values[spec.dest] = true;
    return 1;
  }
  let raw: string;
  if (explicit !== undefined) {
    raw = explicit;
    storeValue(parser, spec, raw, wide, values);
    return 1;
  }
  const next = argv[at + 1];
  if (next === undefined || (looksLikeOption(next) && next !== "-")) {
    parser.error(wide, `argument ${usedName}: expected one argument`);
  }
  storeValue(parser, spec, next, wide, values);
  return 2;
}

/** One level of argparse: options, at most one positional, then a subcommand. */
function parseLevel(parser: Parser, argv: string[], wide: number, values: Values): string[] {
  const extra: string[] = [];
  const sub = parser.sub();
  const positions = parser.positions();
  let filled = 0;
  let endOpts = false;
  let at = 0;
  while (at < argv.length) {
    const token = argv[at]!;
    if (!endOpts && token === "--") {
      if (sub && at + 1 < argv.length) {
        endOpts = true;
        at++;
        continue;
      }
      if (!sub && positions.length > filled) {
        endOpts = true;
        at++;
        continue;
      }
      extra.push("--");
      at++;
      continue;
    }
    if (!endOpts && looksLikeOption(token)) {
      const used = consumeOption(parser, argv, at, wide, values);
      if (used < 0) {
        extra.push(token);
        at++;
        continue;
      }
      at += used;
      continue;
    }
    if (sub) {
      const child = sub.parsers.get(token);
      if (!child) {
        parser.error(
          wide,
          `argument ${sub.dest}: invalid choice: ${pyRepr(token)} (choose from ${[...sub.parsers.keys()].map((name) => pyRepr(name)).join(", ")})`,
        );
      }
      values[sub.dest] = token;
      extra.push(...parseLevel(child!, argv.slice(at + 1), wide, values));
      return extra;
    }
    if (filled < positions.length) {
      values[positions[filled]!.dest] = token;
      filled++;
      at++;
      continue;
    }
    extra.push(token);
    at++;
  }
  const missing: string[] = [];
  for (const action of parser.actions) {
    if (action.kind === "pos") {
      if (!action.spec.optional && !(action.spec.dest in values)) missing.push(action.spec.metavar);
    } else if (action.kind === "opt") {
      const spec = action.spec;
      if (spec.required && !(spec.dest in values)) missing.push(spec.names[0]!);
    } else if (action.kind === "sub") {
      if (!(action.spec.dest in values)) missing.push(action.spec.dest);
    }
  }
  if (missing.length > 0) {
    parser.error(wide, `the following arguments are required: ${missing.join(", ")}`);
  }
  return extra;
}

// ---- the command line -----------------------------------------------------

const HELP_JSON = "print machine-readable output";
const HELP_CAL = "only this calendar; repeat for several";
const HELP_LIST = "only this task list (a title or an id)";
const HELP_HELP = "show this help message and exit";

const TOP_ROWS: Array<[string, string]> = [
  ["today", "today's agenda"],
  ["week", "the next seven days"],
  ["next", "the next upcoming event"],
  ["calendars", "list the available calendars"],
  ["add", "add a detailed event, once or repeating"],
  ["quick", "add an event from a short guess, once or repeating"],
  ["search", "search events"],
  ["delete", "delete events by title substring, exact title, or event id"],
  ["free", "free slots of 30m or more today"],
  ["reschedule", "move one event, or a whole series with --series"],
  ["tasks", "to-dos on Google Tasks"],
];

const TODO_ROWS: Array<[string, string]> = [
  ["list", "list open to-dos"],
  ["lists", "list task lists"],
  ["add", "add a to-do"],
  ["complete", "mark to-dos done whose title contains the text"],
  ["delete", "delete to-dos whose title contains the text"],
  ["reschedule", "move the first to-do whose title contains the text"],
];

const CHOICES_REPEAT = ["none", "daily", "weekdays", "weekly"];

function helpOpt(): Action {
  return { kind: "opt", spec: { names: ["-h", "--help"], dest: "help", action: "help", help: HELP_HELP } };
}

function jsonOpt(): Action {
  return {
    kind: "opt",
    spec: { names: ["--json"], dest: "json", action: "store_true", help: HELP_JSON },
  };
}

function calOpt(dest: string, help: string): Action {
  return {
    kind: "opt",
    spec: { names: ["--cal"], dest, metavar: "NAME", action: "append", help },
  };
}

function listOpt(): Action {
  return {
    kind: "opt",
    spec: { names: ["--list"], dest: "list", metavar: "NAME", action: "store", help: HELP_LIST },
  };
}

function makeParser(prog: string, description: string | null, actions: Action[]): Parser {
  return new Parser(prog, description, actions);
}

function buildLifeParser(): Parser {
  const tasksList = makeParser(
    "life tasks list",
    "List to-dos from every task list, or from one. Open to-dos come first in date " +
      "order, then to-dos with only a deadline, then the rest, with sub-tasks after " +
      "the top-level ones and siblings in the app's order; finished ones come last " +
      "with --all.",
    [
      helpOpt(),
      { kind: "opt", spec: { names: ["--all"], dest: "all", action: "store_true", help: "include finished to-dos" } },
      listOpt(),
      jsonOpt(),
    ],
  );
  const tasksLists = makeParser("life tasks lists", "List the task lists to-dos live in, in the app's order.", [
    helpOpt(),
    jsonOpt(),
  ]);
  const tasksAdd = makeParser(
    "life tasks add",
    "Add a to-do. --for names the day it is for, with an optional time that also " +
      "reminds at that time; --due names the day it is due by. Both is fine: work on " +
      "it Friday, done by Sunday.",
    [
      helpOpt(),
      { kind: "pos", spec: { dest: "title", metavar: "title" } },
      {
        kind: "opt",
        spec: { names: ["--for"], dest: "scheduled", metavar: "WHEN", action: "store", help: '"YYYY-MM-DD" or "YYYY-MM-DD HH:MM"' },
      },
      { kind: "opt", spec: { names: ["--due"], dest: "due", metavar: "DATE", action: "store", help: "YYYY-MM-DD" } },
      listOpt(),
      jsonOpt(),
    ],
  );
  const tasksComplete = makeParser(
    "life tasks complete",
    "Mark every open to-do whose title contains TEXT, case-insensitively, as done. " +
      "Exits 1 when nothing matches.",
    [helpOpt(), { kind: "pos", spec: { dest: "title", metavar: "title" } }, listOpt(), jsonOpt()],
  );
  const tasksDelete = makeParser(
    "life tasks delete",
    "Delete every to-do whose title contains TEXT, finished ones included. A " +
      "repeating to-do ends its series: the recurrence gets an end date, then this " +
      "occurrence is deleted, because gwscli blocks whole-series deletes. A finished " +
      "occurrence is deleted alone and its series keeps going, because the backend " +
      "cannot end a series from a completed task. Exits 1 when nothing matches.",
    [helpOpt(), { kind: "pos", spec: { dest: "title", metavar: "title" } }, listOpt(), jsonOpt()],
  );
  const tasksReschedule = makeParser(
    "life tasks reschedule",
    "Move one open to-do to a new day. A time keeps its clock time when --when names " +
      "only a day. A repeating to-do moves this occurrence, not the series. Exits 1 " +
      "when nothing matches.",
    [
      helpOpt(),
      { kind: "pos", spec: { dest: "title", metavar: "title" } },
      {
        kind: "opt",
        spec: { names: ["--when"], dest: "when", metavar: "WHEN", action: "store", required: true, help: '"YYYY-MM-DD" or "YYYY-MM-DD HH:MM"' },
      },
      listOpt(),
      jsonOpt(),
    ],
  );
  const tasksTodo = makeParser("life tasks", null, [
    helpOpt(),
    {
      kind: "sub",
      spec: {
        dest: "todo",
        metavar: "{list,lists,add,complete,delete,reschedule}",
        rows: TODO_ROWS,
        parsers: new Map([
          ["list", tasksList],
          ["lists", tasksLists],
          ["add", tasksAdd],
          ["complete", tasksComplete],
          ["delete", tasksDelete],
          ["reschedule", tasksReschedule],
        ]),
      },
    },
  ]);

  const today = makeParser("life today", null, [helpOpt(), jsonOpt(), calOpt("cal", HELP_CAL)]);
  const week = makeParser("life week", null, [helpOpt(), jsonOpt(), calOpt("cal", HELP_CAL)]);
  const next = makeParser("life next", null, [helpOpt(), jsonOpt(), calOpt("cal", HELP_CAL)]);
  const calendars = makeParser("life calendars", null, [helpOpt(), jsonOpt()]);
  const add = makeParser(
    "life add",
    "Add an event. --when takes YYYY-MM-DD HH:MM, tomorrow 15:00, or a bare 18:00 " +
      "for today at that time, tomorrow past it. --repeat writes the series: daily, " +
      "weekdays, weekly, or none.",
    [
      helpOpt(),
      { kind: "pos", spec: { dest: "title", metavar: "title" } },
      {
        kind: "opt",
        spec: { names: ["--when"], dest: "when", metavar: "WHEN", action: "store", required: true, help: '"YYYY-MM-DD HH:MM", "tomorrow 15:00", or "18:00"' },
      },
      { kind: "opt", spec: { names: ["--dur"], dest: "dur", metavar: "DUR", action: "store", required: true, type: "positive", help: "minutes" } },
      { kind: "opt", spec: { names: ["--repeat"], dest: "repeat", action: "store", choices: CHOICES_REPEAT, help: "series kind; none is one event" } },
      jsonOpt(),
      calOpt("cal", HELP_CAL),
    ],
  );
  const quick = makeParser(
    "life quick",
    "Add an event from a guess. Reads a date, a time, today and tomorrow, plus " +
      "daily, weekdays, weekly, every day, every weekday and every week, which leave " +
      "the title; two kinds is a usage mistake.",
    [helpOpt(), { kind: "pos", spec: { dest: "text", metavar: "text" } }, jsonOpt(), calOpt("cal", HELP_CAL)],
  );
  const search = makeParser(
    "life search",
    "Search events. Without --cal this is the semantic primary-calendar search; with " +
      "--cal it matches the title substring across the chosen calendars.",
    [helpOpt(), { kind: "pos", spec: { dest: "query", metavar: "query" } }, jsonOpt(), calOpt("cal", HELP_CAL)],
  );
  const remove = makeParser(
    "life delete",
    "Delete events across the selected calendars within a year either side of " +
      "today, without asking. By default TEXT is a case-insensitive substring and " +
      "every match is deleted. --exact matches the whole title, trimmed on both " +
      "sides, case-insensitively, and deletes every exact match. --id ID deletes " +
      "only the one event with that id in the searched calendars and window, takes " +
      "no title, and deletes nothing and exits 1 when the id is absent or matches " +
      "more than one event. Exits 1 when nothing matches. gwscli can ask for " +
      "approval on stdin for deletes; this tool keeps stdin closed, so an " +
      "approval-gated delete fails with the command to run instead.",
    [
      helpOpt(),
      {
        kind: "pos",
        spec: {
          dest: "title",
          metavar: "title",
          optional: true,
          help: "substring of the event titles to delete; the whole title with --exact; omit with --id",
        },
      },
      { kind: "opt", spec: { names: ["--exact"], dest: "exact", action: "store_true", help: "match the whole title, trimmed, case-insensitively" } },
      { kind: "opt", spec: { names: ["--id"], dest: "eventId", metavar: "ID", action: "store", help: "delete only the event with this id; takes no title" } },
      jsonOpt(),
      calOpt("cal", HELP_CAL),
    ],
  );
  const free = makeParser("life free", null, [helpOpt(), jsonOpt(), calOpt("cal", HELP_CAL)]);
  const move = makeParser(
    "life reschedule",
    "Move one event. TEXT is a case-insensitive substring; the earliest match from " +
      "today on moves. One occurrence moves; --series patches the master so the " +
      "series re-times with its rule untouched. A timed event keeps its length unless " +
      "--dur says otherwise, and keeps its time of day when --when names only a day. " +
      "An all-day event moves whole days, keeping how many. Exits 1 when nothing " +
      "matches.",
    [
      helpOpt(),
      { kind: "pos", spec: { dest: "title", metavar: "title", help: "substring of the event title to move" } },
      {
        kind: "opt",
        spec: { names: ["--when"], dest: "when", metavar: "WHEN", action: "store", required: true, help: '"YYYY-MM-DD[ HH:MM]", or "HH:MM" for today, tomorrow past it' },
      },
      { kind: "opt", spec: { names: ["--dur"], dest: "dur", metavar: "DUR", action: "store", type: "positive", help: "minutes" } },
      { kind: "opt", spec: { names: ["--series"], dest: "series", action: "store_true", help: "move the whole series, not one occurrence" } },
      jsonOpt(),
      calOpt("cal", HELP_CAL),
    ],
  );

  return makeParser("life", "Calendar events and to-dos through gwscli.", [
    helpOpt(),
    jsonOpt(),
    { kind: "opt", spec: { names: ["--cal"], dest: "pre_cal", metavar: "NAME", action: "append", help: "only this calendar; repeat to name several" } },
    {
      kind: "sub",
      spec: {
        dest: "command",
        metavar: "{today,week,next,calendars,add,quick,search,delete,free,reschedule,tasks}",
        rows: TOP_ROWS,
        parsers: new Map([
          ["today", today],
          ["week", week],
          ["next", next],
          ["calendars", calendars],
          ["add", add],
          ["quick", quick],
          ["search", search],
          ["delete", remove],
          ["free", free],
          ["reschedule", move],
          ["tasks", tasksTodo],
        ]),
      },
    },
  ]);
}

// ---- event commands -------------------------------------------------------

function commandToday(values: Values, cal: string[]): void {
  showAgenda(1, cal, Boolean(values.json));
}

function commandWeek(values: Values, cal: string[]): void {
  showAgenda(7, cal, Boolean(values.json));
}

function showAgenda(days: number, cal: string[], asJson: boolean): void {
  const found = agenda(days, cal);
  if (found.length === 0 && !asJson) {
    out("nothing scheduled");
    return;
  }
  showEvents(found, asJson);
}

function commandCalendars(values: Values): void {
  const { ordered } = calTable();
  if (values.json) {
    out(pyJson({ calendars: ordered.map(([summary, id]) => ({ summary, id })) }, 1));
    return;
  }
  for (const [summary] of ordered) out(summary);
}

function commandNext(values: Values, cal: string[]): void {
  const current = now();
  const triples = events(iso(current), iso(addDays(current, 7)), cal);
  const kept = dropStarted(dropDeclined(triples)).map((triple) => triple[2]);
  if (kept.length === 0) {
    if (values.json) out(pyJson({ events: [] }, 1));
    else out("no upcoming events");
    return;
  }
  const event = kept[0]!;
  if (values.json) {
    out(pyJson({ events: [event] }, 1));
    return;
  }
  const start = moment(event.start);
  if (start === null) {
    out(trimText(`${event.start}  ${event.title}`));
    return;
  }
  const minutes = Math.floor(secondsBetween(now(), start) / 60);
  let due: string;
  if (minutes <= 0) due = "now";
  else if (minutes < 60) due = `in ${minutes}m`;
  else if (minutes < 24 * 60) due = `in ${Math.floor(minutes / 60)}h${pad2(minutes % 60)}m`;
  else due = `in ${Math.floor(minutes / 1440)}d${Math.floor((minutes % 1440) / 60)}h`;
  out(trimText(`${event.start}  ${event.title}  ${due}`));
}

function commandAdd(values: Values, cal: string[]): void {
  const title = String(values.title ?? "");
  // An empty title would create a junk event in Google.
  if (!title.trim()) usageMistake("add needs a non-empty title");
  if (cal.length > 1) usageMistake("add takes at most one --cal");
  const when = values.when;
  const start = parseAddWhen(when);
  if (start === null) {
    usageMistake(`bad --when ${pyRepr(String(when ?? ""))}; want "YYYY-MM-DD HH:MM", "tomorrow 15:00" or "18:00"`);
  }
  const dur = Number(values.dur);
  let end: Stamp;
  try {
    end = addMinutes(start!, dur);
  } catch {
    usageMistake(`--dur ${dur} is too large`);
  }
  const calendar = cal.length > 0 ? cal[0]! : "";
  const created = createEvent(title, start!, end!, calendar, String(values.repeat ?? "none"));
  const output = `added ${title}`;
  report(Boolean(values.json), { ok: true, id: created, output }, output);
}

function commandQuick(values: Values, cal: string[]): void {
  const text = String(values.text ?? "");
  if (!text.trim()) usageMistake("quick needs non-empty text");
  if (cal.length > 1) usageMistake("quick takes at most one --cal");
  let found: { title: string; start: Stamp; end: Stamp; repeat: string };
  try {
    found = parseQuick(text);
  } catch (error) {
    if (error instanceof PyArithmetic) {
      usageMistake(`quick cannot place ${pyRepr(text)} on the calendar`);
    }
    usageMistake("quick takes at most one repeat word");
  }
  const calendar = cal.length > 0 ? cal[0]! : "";
  const created = createEvent(found!.title, found!.start, found!.end, calendar, found!.repeat);
  const output = `added ${found!.title}`;
  report(Boolean(values.json), { ok: true, id: created, output }, output);
}

function commandSearch(values: Values, cal: string[]): void {
  const query = String(values.query ?? "").trim();
  if (!query) usageMistake("search needs a non-empty query");
  const needle = query.toLowerCase();
  let found: EventRow[];
  if (cal.length > 0) {
    // search_events takes no calendar flag, so read the chosen calendars and
    // match the title substring client-side within a year either side of today.
    const current = now();
    const triples = events(
      iso(addDays(current, -YEAR_DAYS)),
      iso(addDays(current, YEAR_DAYS)),
      cal,
    );
    found = triples.map((triple) => triple[2]).filter((event) => event.title.toLowerCase().includes(needle));
    found.sort((left, right) => compareText(left.start, right.start) || compareText(left.title, right.title));
  } else {
    // gwscli leaves "events" out of an empty answer here too, as in list_events.
    const items = fetchPages([CALENDAR, SEARCH_EVENTS, F_QUERY, query], K_EVENTS, true);
    found = items.map((item) => normEvent(item, ""));
    found.sort((left, right) => compareText(left.start, right.start) || compareText(left.title, right.title));
  }
  showEvents(found, Boolean(values.json));
}

function commandDelete(values: Values, cal: string[]): void {
  const query = String(values.title ?? "").trim();
  const hasId = values.eventId !== undefined;
  const eventId = hasId ? String(values.eventId).trim() : "";
  const exact = Boolean(values.exact);
  // --id names one event, so a title or --exact next to it is ambiguous.
  // Check that before any backend call, so a refused delete cannot delete.
  if (hasId) {
    if (exact) usageMistake("delete --id cannot be combined with --exact");
    if (query) usageMistake("delete --id takes no title");
    if (!eventId) usageMistake("delete --id needs a non-empty id");
  } else if (!query) {
    // An empty substring would match every event in the window.
    usageMistake("delete needs a non-empty title");
  }
  const current = now();
  // A year either side of today; the help says so.
  const triples = events(iso(addDays(current, -YEAR_DAYS)), iso(addDays(current, YEAR_DAYS)), cal);
  const found = hasId
    ? triples.filter((triple) => triple[2].id && triple[2].id === eventId)
    : exact
      ? triples.filter(
          (triple) => triple[2].id && triple[2].title.trim().toLowerCase() === query.toLowerCase(),
        )
      : matches(triples, query.toLowerCase());
  if (found.length === 0) {
    // Fail closed: deleting nothing on a typo should be loud, and a no-match
    // is not a usage mistake, so this stays exit 1.
    if (hasId) {
      throw new LifeFailure(`no event with id ${pyRepr(eventId)} in the searched calendars and window`);
    }
    throw new LifeFailure(`no events matching ${pyRepr(query)}`);
  }
  if (hasId && found.length > 1) {
    // One id on more than one calendar row is not one event to delete.
    throw new LifeFailure(`event id ${pyRepr(eventId)} matches ${found.length} events; refusing to delete`);
  }
  for (const [cid, , event] of found) {
    const argv = [CALENDAR, DELETE_EVENT, F_EVENT_ID, event.id];
    if (cid) argv.push(F_CALENDAR_ID, cid);
    acceptDelete(...argv);
  }
  const output = hasId
    ? `deleted ${found.length} event(s) with id ${eventId}`
    : exact
      ? `deleted ${found.length} event(s) titled ${query}`
      : `deleted ${found.length} event(s) matching ${query}`;
  report(Boolean(values.json), { ok: true, deleted: found.length, output }, output);
}

/** Gaps of 30 minutes or more between 08:00 and 20:00 today. */
function commandFree(values: Values, cal: string[]): void {
  const day = dateOf(now());
  const bounds: [Stamp, Stamp] = [
    stamp(day.y, day.m, day.d, DAY_START_HOUR, 0),
    stamp(day.y, day.m, day.d, DAY_END_HOUR, 0),
  ];
  const busy: Array<[Stamp, Stamp]> = [];
  const triples = events(iso(bounds[0]), iso(bounds[1]), cal);
  // Declined events do not block the day, but ongoing ones do.
  for (const [, , event] of dropDeclined(triples)) {
    if (DATE_RE.test(event.start || "")) {
      // A date-only row is an all-day event: the whole window is busy.
      busy.push([bounds[0], bounds[1]]);
      continue;
    }
    const start = moment(event.start);
    const end = moment(event.end);
    if (start === null || end === null) continue;
    // Clamp to the day window, so a multi-day all-day block marks the day
    // busy instead of pushing the cursor past the bounds.
    const low = compareStamps(start, bounds[0]) > 0 ? start : bounds[0];
    const high = compareStamps(end, bounds[1]) < 0 ? end : bounds[1];
    if (compareStamps(high, low) <= 0) continue;
    busy.push([low, high]);
  }
  busy.sort((left, right) => compareStamps(left[0], right[0]));
  const free: Array<[Stamp, Stamp]> = [];
  let cursor = bounds[0];
  for (const [start, end] of busy) {
    if (secondsBetween(cursor, start) >= SLOT_MINUTES * 60) free.push([cursor, start]);
    if (compareStamps(end, cursor) > 0) cursor = end;
  }
  if (secondsBetween(cursor, bounds[1]) >= SLOT_MINUTES * 60) free.push([cursor, bounds[1]]);
  const slots = free.map(([start, end]) => ({
    start: strftime(start, "%Y-%m-%d %H:%M"),
    end: strftime(end, "%Y-%m-%d %H:%M"),
    title: "free",
    calendar: "",
    id: "",
    repeats: false,
    series: "",
  }));
  if (values.json) {
    out(pyJson({ events: slots }, 1));
    return;
  }
  if (slots.length === 0) {
    out("no free slots today");
    return;
  }
  for (const slot of slots) out(`${slot.start}-${slot.end}  free`);
}

function commandReschedule(values: Values, cal: string[]): void {
  const title = String(values.title ?? "").trim();
  if (!title) usageMistake("reschedule needs a non-empty title");
  if (cal.length > 1) usageMistake("reschedule takes at most one --cal");
  const when = values.when;
  let slot = parseSlot(when);
  if (slot === null) {
    // A bare time re-times to today at that time, tomorrow past it, the way
    // `add --when` reads it.
    const bare = parseAddWhen(when);
    if (bare !== null) slot = [bare, true];
  }
  if (slot === null) {
    usageMistake(`bad --when ${pyRepr(String(when ?? ""))}; want "YYYY-MM-DD[ HH:MM]" or "HH:MM"`);
  }
  const [slotStamp, timed] = slot!;
  let moved = slotStamp;
  const first = midnight(dateOf(now()));
  const triples = events(iso(first), iso(addDays(first, YEAR_DAYS)), cal);
  const found = matches(triples, title.toLowerCase());
  if (found.length === 0) throw new LifeFailure(`no events matching ${pyRepr(title)} in the next year`);
  // Moving is about one thing: the earliest match from today on.
  const [cid, , event] = found[0]!;
  if (values.series && !event.repeats) {
    usageMistake(`${event.title} does not repeat; move it without --series`);
  }
  const target = values.series ? event.series : event.id;
  const argv = [CALENDAR, UPDATE_EVENT, F_EVENT_ID, target];
  if (cid) argv.push(F_CALENDAR_ID, cid);
  const dur = values.dur === undefined ? null : Number(values.dur);
  let output: string;
  if (DATE_RE.test(event.start || "")) {
    if (dur !== null) usageMistake("--dur does not apply to an all-day event");
    const begun = parseDay(event.start);
    if (begun === null) throw new LifeFailure(`could not read the start of ${pyRepr(event.title)}`);
    const finish = parseDay(event.end) ?? addDays(midnight(begun), 1);
    const span = Math.max(daysFromCivil(finish.y, finish.m, finish.d) - daysFromCivil(begun.y, begun.m, begun.d), 1);
    const day = dateOf(moved);
    let last: Stamp;
    try {
      last = addDays(midnight(day), span);
    } catch {
      usageMistake(`--when ${pyRepr(String(when ?? ""))} leaves no room for ${pyRepr(event.title)}`);
    }
    argv.push(F_START, isoDate(day), F_END, isoDate(dateOf(last!)), F_ALL_DAY);
    output = `moved ${event.title} to ${isoDate(day)}`;
  } else {
    const begin = moment(event.start);
    const finish = moment(event.end);
    if (!timed && begin !== null) moved = stamp(moved.y, moved.m, moved.d, begin.hh, begin.mm, moved.ss, moved.us);
    let end: Stamp;
    try {
      if (dur !== null) {
        end = addMinutes(moved, dur);
      } else if (begin !== null && finish !== null) {
        end = addSeconds(moved, secondsBetween(begin, finish));
      } else {
        end = addMinutes(moved, SLOT_MINUTES);
      }
    } catch {
      if (dur !== null) {
        usageMistake(`--when ${pyRepr(String(when ?? ""))} with --dur ${dur} runs past the calendar`);
      }
      usageMistake(`--when ${pyRepr(String(when ?? ""))} leaves no room for ${pyRepr(event.title)}`);
    }
    argv.push(F_START, iso(moved), F_END, iso(end!));
    output = `moved ${event.title} to ${strftime(moved, "%Y-%m-%d %H:%M")}`;
  }
  payload(...argv);
  report(Boolean(values.json), { ok: true, id: target, output }, output);
}

/** A stamp moved by a number of seconds, for an event's length. */
function addSeconds(s: Stamp, seconds: number): Stamp {
  const base =
    daysFromCivil(s.y, s.m, s.d) * DAY_SECONDS + s.hh * 3600 + s.mm * 60 + s.ss + Math.trunc(seconds);
  const day = Math.floor(base / DAY_SECONDS);
  const rest = base - day * DAY_SECONDS;
  const moved = civilFromDays(day);
  checkYear(moved.y);
  return {
    y: moved.y,
    m: moved.m,
    d: moved.d,
    hh: Math.floor(rest / 3600),
    mm: Math.floor((rest % 3600) / 60),
    ss: rest % 60,
    us: s.us,
  };
}

// ---- to-do commands -------------------------------------------------------

function commandTasksLists(values: Values): void {
  const { ordered } = taskLists();
  if (values.json) {
    out(pyJson({ taskLists: ordered.map(([title, id]) => ({ title, id })) }, 1));
    return;
  }
  for (const [title] of ordered) out(title);
}

function commandTasksList(values: Values): void {
  const [, cid] = resolveList(values.list);
  let rows = taskRows(STATE_OPEN, cid);
  if (values.all) {
    rows = rows.concat(taskRows(STATE_COMPLETED, cid));
    rows.sort((left, right) => compareKeys(taskSortKey(left), taskSortKey(right)));
  }
  showTasks(rows, Boolean(values.json));
}

function commandTasksAdd(values: Values): void {
  const title = String(values.title ?? "").trim();
  if (!title) usageMistake("tasks add needs a non-empty title");
  let slot: [Stamp, boolean] | null = null;
  if (values.scheduled !== undefined && values.scheduled !== null) {
    slot = parseSlot(values.scheduled);
    if (slot === null) {
      usageMistake(`bad --for ${pyRepr(String(values.scheduled))}; want "YYYY-MM-DD[ HH:MM]"`);
    }
  }
  let due: DateParts | null = null;
  if (values.due !== undefined && values.due !== null) {
    due = parseDay(values.due);
    if (due === null) usageMistake(`bad --due ${pyRepr(String(values.due))}; want "YYYY-MM-DD"`);
  }
  const [, cid] = resolveList(values.list);
  const argv = [TASKS, CREATE_TASK, F_TITLE, title];
  if (cid) argv.push(F_TASK_LIST_ID, cid);
  if (slot !== null) {
    const [when, timed] = slot;
    argv.push(F_SCHEDULED_DATE, strftime(when, "%Y-%m-%d"));
    if (timed) argv.push(F_SCHEDULED_TIME, strftime(when, "%H:%M:00"));
  }
  if (due) argv.push(F_DEADLINE_DATE, isoDate(due));
  if (slot !== null || due !== null) {
    const name = zone();
    if (name) argv.push(F_TIME_ZONE, name);
  }
  const created = String(payload(...argv)[K_ID] ?? "");
  const output = `added ${title}`;
  report(Boolean(values.json), { ok: true, id: created, output }, output);
}

function commandTasksComplete(values: Values): void {
  const query = String(values.title ?? "").trim();
  if (!query) usageMistake("tasks complete needs a non-empty title");
  const [, cid] = resolveList(values.list);
  const found = matchingTasks(taskRows(STATE_OPEN, cid), query.toLowerCase());
  if (found.length === 0) throw new LifeFailure(`no tasks matching ${pyRepr(query)}`);
  for (const [, , task] of found) accept(TASKS, COMPLETE_TASK, F_TASK_ID, task.id);
  const output = `completed ${found.length} task(s) matching ${query}`;
  report(Boolean(values.json), { ok: true, completed: found.length, output }, output);
}

function commandTasksDelete(values: Values): void {
  const query = String(values.title ?? "").trim();
  if (!query) usageMistake("tasks delete needs a non-empty title");
  const [, cid] = resolveList(values.list);
  // Deleting finds finished to-dos too: cleaning one up after ticking it off
  // is the same request, and a miss here would read as a typo.
  const rows = taskRows(STATE_OPEN, cid).concat(taskRows(STATE_COMPLETED, cid));
  const found = matchingTasks(rows, query.toLowerCase());
  if (found.length === 0) throw new LifeFailure(`no tasks matching ${pyRepr(query)}`);
  let ended = 0;
  for (const [, raw, task] of found) {
    let target = task.id;
    if (task.repeats && !task.done) {
      target = endSeries(raw, task);
      ended++;
    }
    acceptDelete(TASKS, DELETE_TASK, F_TASK_ID, target);
  }
  let output = `deleted ${found.length} task(s) matching ${query}`;
  if (ended) output += ` and ended ${ended} repeating series`;
  const answer: Record<string, unknown> = { ok: true, deleted: found.length, output };
  if (ended) answer.ended = ended;
  report(Boolean(values.json), answer, output);
}

function commandTasksReschedule(values: Values): void {
  const query = String(values.title ?? "").trim();
  if (!query) usageMistake("tasks reschedule needs a non-empty title");
  const slot = parseSlot(values.when);
  if (slot === null) {
    usageMistake(`bad --when ${pyRepr(String(values.when ?? ""))}; want "YYYY-MM-DD[ HH:MM]"`);
  }
  const [when, timed] = slot!;
  const [, cid] = resolveList(values.list);
  const found = matchingTasks(taskRows(STATE_OPEN, cid), query.toLowerCase());
  if (found.length === 0) throw new LifeFailure(`no tasks matching ${pyRepr(query)}`);
  // Moving is about one thing: the first match in reading order.
  const [, , task] = found[0]!;
  const day = strftime(when, "%Y-%m-%d");
  const clock = strftime(when, "%H:%M:00");
  const scheduled = Boolean(task.when);
  const deadline = Boolean(task.due);
  const argv = [TASKS, UPDATE_TASK, F_TASK_ID, task.id];
  // Every date kind the to-do already has moves with it, so no stale day is
  // left behind. A to-do with only a deadline keeps its deadline, and a clock
  // time given with it rides on a scheduled date beside the deadline.
  if (scheduled || timed || !deadline) {
    argv.push(F_SCHEDULED_DATE, day);
    if (timed) argv.push(F_SCHEDULED_TIME, clock);
  }
  if (deadline) argv.push(F_DEADLINE_DATE, day);
  let output: string;
  if (deadline && !scheduled) {
    output = `moved ${task.title}'s deadline to ${day}`;
    if (timed) output += `, reminder at ${strftime(when, "%H:%M")}`;
  } else if (deadline) {
    output = `moved ${task.title} to ${strftime(when, timed ? "%Y-%m-%d %H:%M" : "%Y-%m-%d")} and its deadline`;
  } else {
    output = `moved ${task.title} to ${strftime(when, timed ? "%Y-%m-%d %H:%M" : "%Y-%m-%d")}`;
  }
  const name = zone();
  if (name) argv.push(F_TIME_ZONE, name);
  payload(...argv);
  report(Boolean(values.json), { ok: true, id: task.id, output }, output);
}

// ---- the one entry point --------------------------------------------------

/** Exit 1 with the sentence on stderr. */
class FatalOne extends Error {
  text: string;
  constructor(text: string) {
    super(text);
    this.text = text;
  }
}

/** Exit 1 with the JSON error already on stdout. */
class PrintedOne extends Error {}

function lifeMain(argv: string[], wide: number): void {
  const parser = buildLifeParser();
  const values: Values = {};
  const extra = parseLevel(parser, argv, wide, values);
  if (extra.length > 0) parser.error(wide, `unrecognized arguments: ${extra.join(" ")}`);
  const cal = [...(Array.isArray(values.pre_cal) ? (values.pre_cal as unknown[]) : []), ...(Array.isArray(values.cal) ? (values.cal as unknown[]) : [])].map(
    (name) => String(name).trim(),
  );
  for (const name of cal) {
    if (!name) throw new UsageError("life: --cal needs a name");
  }
  if (values.list !== undefined && !String(values.list).trim()) {
    throw new UsageError("life: --list needs a name");
  }
  const command = String(values.command ?? "");
  if (command === "tasks" && cal.length > 0) {
    // --cal is global so it parses here too, but it says nothing about a
    // to-do; ignoring it would silently list every task list.
    throw new UsageError("life: --cal does not apply to to-dos");
  }
  if (command === "calendars" && cal.length > 0) {
    // Every calendar is the point of listing them.
    throw new UsageError("life: --cal does not apply to calendars");
  }
  const asJson = Boolean(values.json);
  try {
    switch (command) {
      case "today":
        commandToday(values, cal);
        return;
      case "week":
        commandWeek(values, cal);
        return;
      case "next":
        commandNext(values, cal);
        return;
      case "calendars":
        commandCalendars(values);
        return;
      case "add":
        commandAdd(values, cal);
        return;
      case "quick":
        commandQuick(values, cal);
        return;
      case "search":
        commandSearch(values, cal);
        return;
      case "delete":
        commandDelete(values, cal);
        return;
      case "free":
        commandFree(values, cal);
        return;
      case "reschedule":
        commandReschedule(values, cal);
        return;
      case "tasks":
        switch (String(values.todo ?? "")) {
          case "list":
            commandTasksList(values);
            return;
          case "lists":
            commandTasksLists(values);
            return;
          case "add":
            commandTasksAdd(values);
            return;
          case "complete":
            commandTasksComplete(values);
            return;
          case "delete":
            commandTasksDelete(values);
            return;
          case "reschedule":
            commandTasksReschedule(values);
            return;
        }
        return;
    }
  } catch (error) {
    if (error instanceof LifeFailure) {
      if (asJson) {
        out(pyJson({ error: error.message }, null));
        throw new PrintedOne();
      }
      throw new FatalOne(`life: ${error.message}`);
    }
    throw error;
  }
}

export const lifeTool: ToolDef = {
  name: "life",
  description: "Calendar events and Google to-dos through Google's GWSCLI.",
  usage:
    "life today | week | next | calendars | free | add TITLE --when WHEN --dur MINUTES | quick TEXT | search QUERY | delete TITLE [--exact] | delete --id ID | reschedule TITLE --when WHEN | tasks list|lists|add|complete|delete|reschedule",
  helpThroughRun: true,
  help: () => buildLifeParser().help(formatWidth(undefined)),
  run: async (args: string[], ctx?: ToolContext): Promise<ToolReply> => {
    const wide = formatWidth(ctx?.width);
    CHUNKS.length = 0;
    calCache = null;
    listCache = null;
    try {
      lifeMain(args, wide);
      return { ok: true, text: CHUNKS.join("") };
    } catch (error) {
      if (error instanceof HelpRequested) return { ok: true, text: error.text };
      if (error instanceof UsageError) return { ok: false, error: error.message, exitCode: 2 };
      if (error instanceof PrintedOne) return { ok: false, text: CHUNKS.join("") };
      if (error instanceof FatalOne) return { ok: false, error: error.text, exitCode: 1 };
      throw error;
    }
  },
};
