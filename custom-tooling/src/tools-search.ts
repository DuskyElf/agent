/** search - web search through Tavily, Exa and TinyFish, one provider at a
 * time within a time budget. Exports searchTool (ToolDef). Provider keys
 * come from SEARCH_KEYS or ~/.pi/user/search/keys.env, read per call and
 * never printed; a failed search writes its JSON to stdout and exits 1.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import type { ToolDef } from "./service.ts";

const TIMEOUT_SECONDS = 10;
const BUDGET_SECONDS = 20;
const MAX_LIMIT = 20;
const MAX_CONTENT_CHARS = 1200;
const FRESHNESS_DAYS: Record<string, number> = { day: 1, week: 7, month: 30, year: 365 };
const PROVIDER_NAMES = ["tavily", "exa", "tinyfish"] as const;
type ProviderName = (typeof PROVIDER_NAMES)[number];

const URLS: Record<ProviderName, string> = {
  tavily: process.env.CUSTOM_TOOLING_TAVILY_URL || "https://api.tavily.com/search",
  exa: process.env.CUSTOM_TOOLING_EXA_URL || "https://api.exa.ai/search",
  tinyfish: process.env.CUSTOM_TOOLING_TINYFISH_URL || "https://api.search.tinyfish.ai",
};

const KEY_ENV: Record<ProviderName, string> = {
  tavily: "TAVILY_API_KEY",
  exa: "EXA_API_KEY",
  tinyfish: "TINYFISH_API_KEY",
};

function keysFile(): string {
  return process.env.SEARCH_KEYS || path_join(os.homedir(), ".pi", "user", "search", "keys.env");
}

function path_join(...parts: string[]): string {
  return parts.join("/").replace(/\/{2,}/g, "/");
}

const HELP = `usage: search [-h] [--limit LIMIT] [--freshness {day,week,month,year}]
              [--provider {tavily,exa,tinyfish}]
              QUERY [QUERY ...]

Search the web through Tavily, Exa and TinyFish.

positional arguments:
  QUERY                 words to search for

options:
  -h, --help            show this help message and exit
  --limit LIMIT         results wanted, 1 to 20 (default 10)
  --freshness {day,week,month,year}
                        only this recent
  --provider {tavily,exa,tinyfish}
                        pin one provider`;

const USAGE = "search QUERY... [--limit 10] [--freshness day|week|month|year] [--provider tavily|exa|tinyfish]";

class ProviderError extends Error {
  status: number;
  detail: string;
  constructor(status: number, detail: string) {
    super(`${status}: ${detail}`);
    this.status = status;
    this.detail = detail;
  }
}

class SearchFailed extends Error {
  errors: Array<{ provider: string; status: number; error: string }>;
  exitCode: number;
  constructor(message: string, errors: Array<{ provider: string; status: number; error: string }> = [], exitCode = 1) {
    super(message);
    this.errors = errors;
    this.exitCode = exitCode;
  }
}

interface SearchHit {
  title: string;
  url: string;
  content: string;
  published_at: string | null;
}

function textOf(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function clean(value: unknown): string {
  return String(value ?? "").split(/\s+/).join(" ").slice(0, MAX_CONTENT_CHARS);
}

function isoDate(value: unknown): string | null {
  if (!value) return null;
  if (typeof value !== "string") return String(value);
  const millis = Date.parse(value);
  if (Number.isNaN(millis)) return value;
  return new Date(millis).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function readKeys(): Record<string, string> {
  const keys: Record<string, string> = {};
  let raw: string;
  try {
    raw = fs.readFileSync(keysFile(), "utf-8");
  } catch {
    return {};
  }
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const at = trimmed.indexOf("=");
    let name = trimmed.slice(0, at).trim();
    if (name.startsWith("export ")) name = name.slice("export ".length).trim();
    let value = trimmed.slice(at + 1).trim();
    if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
    else if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (!name || !value) continue;
    keys[name] = value;
  }
  return keys;
}

async function fetchJson(url: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    throw new ProviderError(502, `fetch failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    let detail = "";
    try {
      detail = (await response.text()).slice(0, 2048);
    } catch {
      detail = "";
    }
    throw new ProviderError(response.status, detail);
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch (error) {
    throw new ProviderError(502, `bad JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new ProviderError(502, "answered with a body that is not an object");
  }
  const items = (data as Record<string, unknown>).results;
  if (!Array.isArray(items) || !items.every((item) => typeof item === "object" && item !== null)) {
    throw new ProviderError(502, "answered with a malformed results list");
  }
  return data;
}

async function searchTavily(key: string, query: string, limit: number, freshness: string | null, timeoutMs: number): Promise<SearchHit[]> {
  const payload: Record<string, unknown> = {
    query,
    max_results: limit,
    search_depth: "basic",
    include_answer: false,
    include_published_date: true,
  };
  if (freshness) payload.time_range = freshness;
  const data = (await fetchJson(
    URLS.tavily,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    timeoutMs,
  )) as { results: Array<Record<string, unknown>> };
  return (data.results || []).slice(0, limit).map((item) => ({
    title: textOf(item.title),
    url: textOf(item.url),
    content: clean(item.content),
    published_at: isoDate(item.published_date),
  }));
}

async function searchExa(key: string, query: string, limit: number, freshness: string | null, timeoutMs: number): Promise<SearchHit[]> {
  const payload: Record<string, unknown> = {
    query,
    type: "lite",
    numResults: limit,
    contents: { text: { maxCharacters: MAX_CONTENT_CHARS } },
  };
  if (freshness) {
    const start = new Date(Date.now() - FRESHNESS_DAYS[freshness]! * 24 * 60 * 60 * 1000);
    payload.startPublishedDate = start.toISOString().replace(/\.\d{3}Z$/, ".000Z");
  }
  const data = (await fetchJson(
    URLS.exa,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    timeoutMs,
  )) as { results: Array<Record<string, unknown>> };
  return (data.results || []).slice(0, limit).map((item) => ({
    title: textOf(item.title),
    url: textOf(item.url),
    content: clean(item.text ?? item.summary),
    published_at: isoDate(item.publishedDate),
  }));
}

async function searchTinyfish(key: string, query: string, limit: number, freshness: string | null, timeoutMs: number): Promise<SearchHit[]> {
  const params = new URLSearchParams({ query, language: "en", page: "0" });
  if (freshness) params.set("recency_minutes", String(FRESHNESS_DAYS[freshness]! * 24 * 60));
  const data = (await fetchJson(
    `${URLS.tinyfish}?${params.toString()}`,
    { headers: { "X-API-Key": key } },
    timeoutMs,
  )) as { results: Array<Record<string, unknown>> };
  // tinyfish has no count parameter, so the cap is applied here: a caller
  // asking for three gets three, whatever the service decided to send.
  return (data.results || []).slice(0, limit).map((item) => ({
    title: textOf(item.title),
    url: textOf(item.url),
    content: clean(item.snippet),
    published_at: isoDate(item.date),
  }));
}

const SEARCHERS: Record<ProviderName, typeof searchTavily> = {
  tavily: searchTavily,
  exa: searchExa,
  tinyfish: searchTinyfish,
};

function shuffled<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

interface ParsedArgs {
  query: string;
  limit: number;
  freshness: string | null;
  provider: ProviderName | null;
}

function parseArgs(argv: string[]): ParsedArgs {
  const usageLine = "usage: search [-h] [--limit LIMIT] [--freshness {day,week,month,year}]\n              [--provider {tavily,exa,tinyfish}]\n              QUERY [QUERY ...]";
  const fail = (message: string): never => {
    throw new SearchFailed(`${usageLine}\nsearch: error: ${message}`, [], 2);
  };
  const choices = (names: string[]) => names.map((name) => `'${name}'`).join(", ");
  let limit = 10;
  let freshness: string | null = null;
  let provider: ProviderName | null = null;
  const query: string[] = [];
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === "--limit") {
      const raw = argv[i + 1];
      if (raw === undefined) fail("argument --limit: expected one argument");
      const number = Number(raw);
      if (!Number.isInteger(number)) fail("argument --limit: must be a whole number");
      if (number < 1 || number > MAX_LIMIT) fail(`argument --limit: must be 1 to ${MAX_LIMIT}`);
      limit = number;
      i += 2;
    } else if (arg.startsWith("--limit=")) {
      const raw = arg.slice("--limit=".length);
      const number = Number(raw);
      if (!Number.isInteger(number)) fail("argument --limit: must be a whole number");
      if (number < 1 || number > MAX_LIMIT) fail(`argument --limit: must be 1 to ${MAX_LIMIT}`);
      limit = number;
      i += 1;
    } else if (arg === "--freshness") {
      const raw = argv[i + 1];
      if (raw === undefined || !(raw in FRESHNESS_DAYS)) {
        fail(`argument --freshness: invalid choice: '${raw ?? ""}' (choose from ${choices(Object.keys(FRESHNESS_DAYS))})`);
      }
      freshness = raw;
      i += 2;
    } else if (arg.startsWith("--freshness=")) {
      const raw = arg.slice("--freshness=".length);
      if (!(raw in FRESHNESS_DAYS)) {
        fail(`argument --freshness: invalid choice: '${raw}' (choose from ${choices(Object.keys(FRESHNESS_DAYS))})`);
      }
      freshness = raw;
      i += 1;
    } else if (arg === "--provider") {
      const raw = argv[i + 1];
      if (raw === undefined || !PROVIDER_NAMES.includes(raw as ProviderName)) {
        fail(`argument --provider: invalid choice: '${raw ?? ""}' (choose from ${choices([...PROVIDER_NAMES])})`);
      }
      provider = raw as ProviderName;
      i += 2;
    } else if (arg.startsWith("--provider=")) {
      const raw = arg.slice("--provider=".length);
      if (!PROVIDER_NAMES.includes(raw as ProviderName)) {
        fail(`argument --provider: invalid choice: '${raw}' (choose from ${choices([...PROVIDER_NAMES])})`);
      }
      provider = raw as ProviderName;
      i += 1;
    } else if (arg.startsWith("-") && arg.length > 1) {
      fail(`unrecognized arguments: ${arg}`);
    } else {
      query.push(arg);
      i += 1;
    }
  }
  if (query.length === 0) fail("the following arguments are required: QUERY");
  return { query: query.join(" "), limit, freshness, provider };
}

async function search(query: string, limit: number, freshness: string | null, forced: ProviderName | null): Promise<{ provider: ProviderName; results: SearchHit[] }> {
  const file = keysFile();
  if (!fs.existsSync(file)) throw new SearchFailed(`no keys file at ${file}`);
  const keys = readKeys();
  const available = (Object.keys(SEARCHERS) as ProviderName[]).filter((name) => keys[KEY_ENV[name]]);
  if (forced) {
    if (!available.includes(forced)) {
      throw new SearchFailed(`provider ${forced} has no ${KEY_ENV[forced]} in ${file}`);
    }
    return runOrder([forced], keys, query, limit, freshness);
  }
  if (available.length === 0) throw new SearchFailed(`no provider key in ${file}`);
  return runOrder(shuffled(available), keys, query, limit, freshness);
}

async function runOrder(
  order: ProviderName[],
  keys: Record<string, string>,
  query: string,
  limit: number,
  freshness: string | null,
): Promise<{ provider: ProviderName; results: SearchHit[] }> {
  const deadline = Date.now() + BUDGET_SECONDS * 1000;
  const errors: Array<{ provider: string; status: number; error: string }> = [];
  for (const name of order) {
    const left = deadline - Date.now();
    if (left <= 0) {
      errors.push({ provider: name, status: 504, error: "no time left in the budget" });
      continue;
    }
    try {
      const results = await SEARCHERS[name](keys[KEY_ENV[name]]!, query, limit, freshness, Math.min(TIMEOUT_SECONDS * 1000, left));
      return { provider: name, results };
    } catch (error) {
      if (error instanceof ProviderError) {
        process.stderr.write(`${name}: ${error.status} ${(error.detail || "").slice(0, 200)}\n`);
        errors.push({ provider: name, status: error.status, error: error.detail.slice(0, 300) });
        continue;
      }
      throw error;
    }
  }
  throw new SearchFailed("every provider failed", errors);
}

export const searchTool: ToolDef = {
  name: "search",
  description: "Search the web through Tavily, Exa and TinyFish.",
  usage: USAGE,
  help: () => HELP,
  run: async (args: string[]) => {
    // argparse answers -h anywhere before an earlier error, with help on
    // stdout and status 0.
    if (args.includes("-h") || args.includes("--help")) return { ok: true, text: HELP };
    let parsed: ParsedArgs;
    try {
      parsed = parseArgs(args);
    } catch (error) {
      if (error instanceof SearchFailed) {
        return { ok: false, error: error.message, exitCode: error.exitCode };
      }
      return { ok: false, error: String(error), exitCode: 1 };
    }
    try {
      const answer = await search(parsed.query, parsed.limit, parsed.freshness, parsed.provider);
      return { ok: true, text: JSON.stringify(answer, null, 1) };
    } catch (error) {
      if (error instanceof SearchFailed) {
        const failure: Record<string, unknown> = { error: error.message };
        if (error.errors.length > 0) failure.errors = error.errors;
        // A failed search writes this JSON to stdout and exits 1.
        return { ok: false, text: JSON.stringify(failure, null, 1), exitCode: 1 };
      }
      return { ok: false, error: error instanceof Error ? error.message : String(error), exitCode: 1 };
    }
  },
};
