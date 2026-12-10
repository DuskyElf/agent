/**
 * Fake crawl4ai for the fetch suite, plus the request guard it drives.
 *
 *     node fetch-crawl4ai.ts URL [1]
 *
 * `1` asks for the screenshot and the images. Prints one JSON object on
 * stdout, the payload the browser driver prints:
 *
 *     {success, text, route_error, error_message, final_url, final_status,
 *      redirected_url, redirected_status_code, status_code, screenshot,
 *      media}
 *
 * The fake browser replays the requests and redirects named by
 * `$FAKE_CRAWL_SCRIPT` through the guard, the way Crawl4AI called the
 * `on_page_context_created` hook. The guard here is a test copy of the one
 * in fetch-browser.py, which stays the runtime adapter: a Node stub cannot
 * be imported by that Python file, and the suite must not change it. Every
 * call the guard makes is appended to `$FAKE_CRAWL_LOG` as one JSON line
 * with sorted keys, so the guard's calls can be compared call for call
 * without a Chromium.
 *
 * Script shape:
 *
 *     {"events": [{"route": {"url": ..., "resource_type": "document",
 *                   "main": true},
 *                  "responses": [{"status": 200, "headers": {}}, ...]},
 *                 {"ws": "ws://127.0.0.1:3773/"}],
 *      "result": {"success": true, "markdown": "# x", "status_code": 200}}
 */

import dns from "node:dns/promises";
import fs from "node:fs";
import { asRecord } from "../../src/json-order.ts";
import { osErrorText, pyJsonDumps, pyRepr } from "../../src/py-text.ts";

const MAX_REDIRECTS = 20;
const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** An error carrying the Python exception name the driver would print. */
class PythonError extends Error {
  pyName: string;
  constructor(pyName: string, message: string) {
    super(message);
    this.pyName = pyName;
  }
}

function pythonTypeName(value: unknown): string {
  if (value === null || value === undefined) return "NoneType";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
  if (typeof value === "string") return "str";
  if (Array.isArray(value)) return "list";
  return "dict";
}

/** Python truthiness for JSON values. */
function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (value !== null && typeof value === "object") return Object.keys(value).length > 0;
  return !(value === null || value === undefined || value === false || value === 0 || value === "");
}

function specGet(record: Record<string, unknown>, key: string, fallback: unknown): unknown {
  return key in record ? record[key] : fallback;
}

function sortedForLog(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedForLog);
  const record = asRecord(value);
  if (record === null) return value;
  const sorted = new Map<string, unknown>();
  for (const key of Object.keys(record).sort()) {
    sorted.set(key, sortedForLog(record[key]));
  }
  return sorted;
}

function log(entry: unknown): void {
  const path = process.env.FAKE_CRAWL_LOG;
  if (!path) return;
  fs.appendFileSync(path, pyJsonDumps(sortedForLog(entry)) + "\n", "utf-8");
}

function script(): Record<string, unknown> {
  const path = process.env.FAKE_CRAWL_SCRIPT;
  if (path === undefined) throw new PythonError("KeyError", pyRepr("FAKE_CRAWL_SCRIPT"));
  let raw: string;
  try {
    raw = fs.readFileSync(path, "utf-8");
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      throw new PythonError("FileNotFoundError", osErrorText(err, path));
    }
    throw new PythonError(err.code ?? "OSError", error instanceof Error ? error.message : String(error));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new PythonError("JSONDecodeError", error instanceof Error ? error.message : String(error));
  }
  const record = asRecord(parsed);
  if (record === null) {
    throw new PythonError(
      "AttributeError",
      `'${pythonTypeName(parsed)}' object has no attribute 'get'`,
    );
  }
  return record;
}

function _named(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) return "list";
  if (typeof value === "object") return value.constructor.name;
  return value;
}

class CacheMode {
  static BYPASS = "bypass";
}

class BrowserConfig {
  constructor(kwargs: Record<string, unknown>) {
    const named: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(kwargs)) named[name] = _named(value);
    log({ call: "BrowserConfig", kwargs: named });
  }
}

class CrawlerRunConfig {
  constructor(kwargs: Record<string, unknown>) {
    const named: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(kwargs)) named[name] = _named(value);
    log({ call: "CrawlerRunConfig", kwargs: named });
  }
}

class AsyncLogger {
  constructor(_kwargs: { verbose?: boolean } = {}) {}
}

type Hook = (page: FakePage, context: FakeContext) => Promise<void>;

class AsyncPlaywrightCrawlerStrategy {
  hooks = new Map<string, Hook>();
  logger: unknown = null;
  constructor(kwargs: Record<string, unknown>) {
    const named: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(kwargs)) named[name] = _named(value);
    log({ call: "Strategy", kwargs: named });
  }
  set_hook(name: string, hook: Hook): void {
    this.hooks.set(name, hook);
  }
}

class FakeResponse {
  status: unknown;
  headers = new Map<string, unknown>();
  constructor(spec: unknown) {
    const record = asRecord(spec);
    if (record === null) {
      throw new PythonError(
        "AttributeError",
        `'${pythonTypeName(spec)}' object has no attribute 'get'`,
      );
    }
    this.status = specGet(record, "status", 200);
    const headers = specGet(record, "headers", null);
    if (truthy(headers)) {
      const headerRecord = asRecord(headers);
      if (headerRecord === null) {
        throw new PythonError(
          "AttributeError",
          `'${pythonTypeName(headers)}' object has no attribute 'items'`,
        );
      }
      for (const [name, value] of Object.entries(headerRecord)) {
        this.headers.set(name.toLowerCase(), value);
      }
    }
  }
}

class FakeRoute {
  responses: unknown[];
  calls: unknown[] = [];
  constructor(responses: unknown[]) {
    this.responses = [...responses];
  }
  async abort(): Promise<void> {
    this.calls.push("abort");
  }
  async continue_(): Promise<void> {
    this.calls.push("continue");
  }
  async fulfill(kwargs: Record<string, unknown>): Promise<void> {
    const call: Record<string, unknown> = {
      fulfill: true,
      status: "status" in kwargs ? kwargs.status : null,
      response: "response" in kwargs,
    };
    if ("body" in kwargs) call.body = kwargs.body;
    this.calls.push(call);
  }
  async fetch(kwargs: Record<string, unknown>): Promise<FakeResponse> {
    this.calls.push({
      fetch: "url" in kwargs ? kwargs.url : null,
      headers: "headers" in kwargs ? kwargs.headers : null,
    });
    if (this.responses.length === 0) throw new PythonError("AssertionError", "no fake response left");
    const item = this.responses.shift();
    if (typeof item === "string") throw new PythonError("RuntimeError", item);
    return new FakeResponse(item);
  }
}

class FakeRequest {
  url: string;
  resource_type: unknown;
  method: unknown;
  frame: object;
  constructor(spec: unknown, frame: object) {
    const record = asRecord(spec);
    if (record === null) {
      throw new PythonError(
        "TypeError",
        `'${pythonTypeName(spec)}' object is not subscriptable`,
      );
    }
    if (!("url" in record)) throw new PythonError("KeyError", pyRepr("url"));
    this.url = record.url as string;
    this.resource_type = specGet(record, "resource_type", "document");
    this.method = specGet(record, "method", "GET");
    this.frame = frame;
  }
  async all_headers(): Promise<Record<string, string>> {
    return { host: "original.example", cookie: "", accept: "*/*" };
  }
}

class FakePage {
  main_frame: object = {};
}

class FakeContext {
  httpHandler: ((route: FakeRoute, request: FakeRequest) => Promise<void>) | undefined;
  wsHandler: ((socket: FakeSocket) => Promise<void>) | undefined;
  async add_init_script(scriptText: string): Promise<void> {
    log({ call: "add_init_script", script: scriptText });
  }
  async route(
    _pattern: string,
    handler: (route: FakeRoute, request: FakeRequest) => Promise<void>,
  ): Promise<void> {
    this.httpHandler = handler;
  }
  async route_web_socket(
    _pattern: string,
    handler: (socket: FakeSocket) => Promise<void>,
  ): Promise<void> {
    this.wsHandler = handler;
  }
  async cookies(_url: string): Promise<Array<{ name: string; value: string }>> {
    return [{ name: "sid", value: "ok" }];
  }
}

class FakeSocket {
  url: string;
  calls: unknown[] = [];
  constructor(url: string) {
    this.url = url;
  }
  async close(kwargs: Record<string, unknown>): Promise<void> {
    this.calls.push({ close: kwargs });
  }
  async connect_to_server(): Promise<void> {
    this.calls.push("connect");
  }
}

interface FakeResult {
  success: unknown;
  markdown: unknown;
  status_code: unknown;
  redirected_status_code: unknown;
  redirected_url: unknown;
  media: unknown;
  screenshot: unknown;
  error_message: unknown;
}

function makeResult(spec: unknown): FakeResult {
  const record = asRecord(spec);
  if (record === null) {
    throw new PythonError(
      "AttributeError",
      `'${pythonTypeName(spec)}' object has no attribute 'get'`,
    );
  }
  const media = specGet(record, "media", null);
  return {
    success: specGet(record, "success", true),
    markdown: specGet(record, "markdown", ""),
    status_code: specGet(record, "status_code", null),
    redirected_status_code: specGet(record, "redirected_status_code", null),
    redirected_url: specGet(record, "redirected_url", null),
    media: truthy(media) ? media : {},
    screenshot: specGet(record, "screenshot", null),
    error_message: specGet(record, "error_message", null),
  };
}

class AsyncWebCrawler {
  strategy: AsyncPlaywrightCrawlerStrategy;
  constructor(kwargs: { crawler_strategy: AsyncPlaywrightCrawlerStrategy }) {
    this.strategy = kwargs.crawler_strategy;
  }
  async arun(_kwargs: { url: unknown; config: unknown }): Promise<FakeResult> {
    const data = script();
    const page = new FakePage();
    const context = new FakeContext();
    const hook = this.strategy.hooks.get("on_page_context_created");
    if (hook) await hook(page, context);
    const events = specGet(data, "events", []);
    if (!Array.isArray(events)) {
      throw new PythonError("TypeError", `'${pythonTypeName(events)}' object is not iterable`);
    }
    for (const event of events) {
      const record = asRecord(event);
      if (record === null) {
        throw new PythonError(
          "TypeError",
          `argument of type '${pythonTypeName(event)}' is not iterable`,
        );
      }
      if ("route" in record) {
        const spec = record.route;
        const specRecord = asRecord(spec);
        if (specRecord === null || !("url" in specRecord)) {
          throw new PythonError("KeyError", pyRepr("url"));
        }
        const responses = specGet(record, "responses", []);
        if (!Array.isArray(responses)) {
          throw new PythonError("TypeError", `'${pythonTypeName(responses)}' object is not iterable`);
        }
        const route = new FakeRoute(responses);
        const frame = truthy(specGet(specRecord, "main", true)) ? page.main_frame : {};
        const handler = context.httpHandler;
        if (handler) await handler(route, new FakeRequest(spec, frame));
        log({ route: specRecord.url, calls: route.calls });
      } else if ("ws" in record) {
        const socket = new FakeSocket(record.ws as string);
        const handler = context.wsHandler;
        if (handler) await handler(socket);
        log({ ws: record.ws, calls: socket.calls });
      }
    }
    return makeResult(specGet(data, "result", {}));
  }
}

// The address check, the URL key and the redirect join, spelled the way the
// driver spells them so the guard's answers carry the same URLs.

const hostsCache = new Map<string, boolean>();

function ipv4Global(address: string): boolean {
  const parts = address.split(".").map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((part) => Number.isNaN(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && c === 0) return !(parts[3] === 9 || parts[3] === 10);
  if (a === 192 && b === 0 && c === 2) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 240) return false;
  return true;
}

function ipv6Groups(address: string): number[] | null {
  let text = address;
  const embedded = /:(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  let embeddedGroups: number[] = [];
  if (embedded) {
    const v4 = embedded[1]!.split(".").map((part) => Number.parseInt(part, 10));
    if (v4.some((part) => Number.isNaN(part) || part > 255)) return null;
    embeddedGroups = [((v4[0]! << 8) | v4[1]!) & 0xffff, ((v4[2]! << 8) | v4[3]!) & 0xffff];
    text = text.slice(0, embedded.index) + ":0:0";
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] === "" ? [] : halves[0]!.split(":");
  const tail = halves.length === 2 ? (halves[1] === "" ? [] : halves[1]!.split(":")) : [];
  let groups: string[];
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length - embeddedGroups.length;
    if (missing < 0) return null;
    groups = [...head, ...Array.from({ length: missing }, () => "0"), ...tail];
  } else {
    groups = head;
  }
  const values = groups.map((group) => Number.parseInt(group, 16));
  if (values.length + embeddedGroups.length !== 8) return null;
  if (values.some((value) => Number.isNaN(value) || value > 0xffff)) return null;
  return [...values, ...embeddedGroups];
}

function ipv6Global(address: string): boolean {
  const groups = ipv6Groups(address);
  if (groups === null) return false;
  const [g0, g1, g2, g3] = groups as [number, number, number, number, number, number, number, number];
  // IPv4-mapped: the embedded IPv4 decides, the way Python reads it.
  if (groups.slice(0, 5).every((group) => group === 0) && g1 === 0xffff) {
    return ipv4Global(`${g2! >> 8}.${g2! & 0xff}.${g3! >> 8}.${g3! & 0xff}`);
  }
  if (!(g0! >= 0x2000 && g0! <= 0x3fff)) return false;
  if (g0 === 0x2001 && g1 === 0x0db8) return false;
  if (g0 === 0x2001 && g1 === 0) return false;
  if (g0 === 0x2001 && g1 === 2) return false;
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return false;
  return true;
}

function ipGlobal(address: string): boolean {
  const plain = address.split("%")[0]!;
  if (plain.includes(":")) return ipv6Global(plain);
  return ipv4Global(plain);
}

interface UrlParts {
  scheme: string;
  authority: string;
  hostname: string;
  portText: string;
  path: string;
  query: string;
  hasQuery: boolean;
}

function parseUrl(url: string): UrlParts {
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url);
  const scheme = schemeMatch ? schemeMatch[1]!.toLowerCase() : "";
  let rest = schemeMatch ? url.slice(schemeMatch[0].length) : url;
  let authority = "";
  if (rest.startsWith("//")) {
    rest = rest.slice(2);
    const end = rest.search(/[/?#]/);
    authority = end === -1 ? rest : rest.slice(0, end);
    rest = end === -1 ? "" : rest.slice(end);
  }
  const hashAt = rest.indexOf("#");
  const noFragment = hashAt === -1 ? rest : rest.slice(0, hashAt);
  const queryAt = noFragment.indexOf("?");
  const path = queryAt === -1 ? noFragment : noFragment.slice(0, queryAt);
  const query = queryAt === -1 ? "" : noFragment.slice(queryAt + 1);
  const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
  let hostname = "";
  let portText = "";
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    hostname = close === -1 ? hostPort.slice(1) : hostPort.slice(1, close);
    if (close !== -1 && hostPort[close + 1] === ":") portText = hostPort.slice(close + 2);
  } else {
    const colon = hostPort.indexOf(":");
    if (colon === -1) {
      hostname = hostPort;
    } else {
      hostname = hostPort.slice(0, colon);
      portText = hostPort.slice(colon + 1);
    }
  }
  return { scheme, authority, hostname: hostname.toLowerCase(), portText, path, query, hasQuery: queryAt !== -1 };
}

function portNumber(parts: UrlParts): number | null {
  if (parts.portText === "") return null;
  if (!/^[0-9]+$/.test(parts.portText)) throw new PythonError("ValueError", "Port could not be cast to integer value");
  const port = Number.parseInt(parts.portText, 10);
  if (port > 65535) throw new PythonError("ValueError", "Port out of range 0-65535");
  return port;
}

function wellFormed(url: string): boolean {
  for (const ch of url) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\\" || code < 0x20 || ch === " ") return false;
  }
  try {
    portNumber(parseUrl(url));
  } catch {
    return false;
  }
  return true;
}

async function isPublic(source: string): Promise<boolean> {
  let parsed: UrlParts;
  try {
    parsed = parseUrl(source);
    if (!["http", "https", "ws", "wss"].includes(parsed.scheme)) return false;
    if (!parsed.hostname) return false;
  } catch {
    return false;
  }
  const host = parsed.hostname;
  const cached = hostsCache.get(host);
  if (cached !== undefined) return cached;
  let addresses: string[];
  try {
    const resolved = await dns.lookup(host, { all: true, verbatim: true });
    addresses = resolved.map((entry) => entry.address);
  } catch {
    hostsCache.set(host, false);
    return false;
  }
  const result = addresses.length > 0 && addresses.every((address) => ipGlobal(address));
  hostsCache.set(host, result);
  return result;
}

function urlKey(url: string): string {
  const parts = parseUrl(url);
  let port = portNumber(parts);
  if ((parts.scheme === "http" && port === 80) || (parts.scheme === "https" && port === 443)) port = null;
  return JSON.stringify([parts.scheme, parts.hostname || "", port, parts.path || "/", parts.query]);
}

function removeDotSegments(path: string): string {
  const absolute = path.startsWith("/");
  const trailing = path.endsWith("/") || path.endsWith("/.") || path.endsWith("/..");
  const kept: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      kept.pop();
      continue;
    }
    kept.push(segment);
  }
  let out = (absolute ? "/" : "") + kept.join("/");
  if (trailing && !out.endsWith("/")) out += "/";
  if (out === "" && absolute) out = "/";
  return out;
}

function urlJoin(base: string, location: string): string {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(location)) return location;
  const baseParts = parseUrl(base);
  if (location.startsWith("//")) return `${baseParts.scheme}:${location}`;
  const hashAt = location.indexOf("#");
  const noFragment = hashAt === -1 ? location : location.slice(0, hashAt);
  const queryAt = noFragment.indexOf("?");
  const locPath = queryAt === -1 ? noFragment : noFragment.slice(0, queryAt);
  const hasQuery = queryAt !== -1;
  const locQuery = hasQuery ? noFragment.slice(queryAt + 1) : "";
  const fragment = hashAt === -1 ? "" : location.slice(hashAt);
  let path: string;
  let query: string;
  if (locPath.startsWith("/")) {
    path = removeDotSegments(locPath);
    query = locQuery;
  } else if (locPath === "") {
    path = baseParts.path;
    query = hasQuery ? locQuery : baseParts.query;
  } else {
    const slash = baseParts.path.lastIndexOf("/");
    const directory = slash === -1 ? (baseParts.authority ? "/" : "") : baseParts.path.slice(0, slash + 1);
    path = removeDotSegments(directory + locPath);
    query = locQuery;
  }
  const authority = baseParts.authority ? `//${baseParts.authority}` : "";
  return `${baseParts.scheme}:${authority}${path}${query ? `?${query}` : ""}${fragment}`;
}

function keeperHtml(url: string): string {
  const meta = url
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
  const script = pyJsonDumps(url)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
  return (
    '<!doctype html><meta http-equiv="refresh" content="0;url=' +
    meta +
    '"><script>location.replace(' +
    script +
    ")</script>"
  );
}

interface GuardState {
  pending?: [string, FakeResponse];
  keeper?: number;
  final_url?: unknown;
  final_status?: unknown;
  route_error?: string;
}

async function hopHeaders(
  request: FakeRequest,
  context: FakeContext,
  target: string,
): Promise<Record<string, string>> {
  const headers = await request.all_headers();
  delete headers.host;
  delete headers.cookie;
  delete (headers as Record<string, string>)["content-length"];
  const cookies = await context.cookies(target);
  if (cookies.length > 0) {
    headers.cookie = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
  }
  return headers;
}

// The guard. A test copy of the driver's guard, with the same answers and
// the same route_error strings.

async function guardContext(
  page: FakePage,
  context: FakeContext,
  state: GuardState,
): Promise<void> {
  async function guard(route: FakeRoute, request: FakeRequest): Promise<void> {
    const url = request.url;
    const isMain = request.frame === page.main_frame;
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      if (url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("about:")) {
        await route.continue_();
      } else {
        await route.abort();
      }
      return;
    }
    if (!wellFormed(url) || !(await isPublic(url))) {
      await route.abort();
      return;
    }
    if (request.resource_type === "document" && request.method !== "GET") {
      await route.abort();
      return;
    }
    if (request.resource_type === "document" && isMain && state.pending) {
      let key: string | null;
      try {
        key = urlKey(url);
      } catch {
        key = null;
      }
      if (key !== null && key === state.pending[0]) {
        const pending = state.pending;
        delete state.pending;
        await route.fulfill({ response: pending[1] });
        return;
      }
    }
    if (request.resource_type !== "document") {
      await route.continue_();
      return;
    }
    let current = url;
    try {
      let response = await route.fetch({ max_redirects: 0 });
      let hops = 0;
      while (typeof response.status === "number" && REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("location");
        if (!truthy(location)) {
          state.route_error = `redirect without a location from ${current}`;
          await route.abort();
          return;
        }
        if (hops >= MAX_REDIRECTS) {
          state.route_error = `more than ${MAX_REDIRECTS} redirects from ${url}`;
          await route.abort();
          return;
        }
        const target = urlJoin(current, String(location)).replaceAll(" ", "%20");
        if (!wellFormed(target)) {
          state.route_error = `malformed redirect from ${current}: ${String(location).slice(0, 100)}`;
          await route.abort();
          return;
        }
        if (!(await isPublic(target))) {
          state.route_error = `redirect to a non-public address: ${target}`;
          await route.abort();
          return;
        }
        const headers = await hopHeaders(request, context, target);
        current = target;
        hops += 1;
        response = await route.fetch({ url: target, headers, max_redirects: 0 });
      }
      const length = response.headers.get("content-length");
      if (length !== undefined && typeof length !== "string") {
        throw new PythonError(
          "AttributeError",
          `'${pythonTypeName(length)}' object has no attribute 'isdigit'`,
        );
      }
      if (truthy(length) && /^[0-9]+$/.test(length as string) && Number.parseInt(length as string, 10) > MAX_DOCUMENT_BYTES) {
        state.route_error = `document larger than ${MAX_DOCUMENT_BYTES} bytes`;
        await route.abort();
        return;
      }
      if (!isMain) {
        await route.fulfill({ response });
        return;
      }
      state.final_url = current;
      state.final_status = response.status;
      if (current !== url) {
        if ((state.keeper ?? 0) >= MAX_REDIRECTS) {
          state.route_error = `redirect chain did not settle at ${current}`;
          await route.abort();
          return;
        }
        state.keeper = (state.keeper ?? 0) + 1;
        state.pending = [urlKey(current), response];
        await route.fulfill({
          status: 200,
          content_type: "text/html; charset=utf-8",
          body: keeperHtml(current),
        });
      } else {
        await route.fulfill({ response });
      }
    } catch (error) {
      if (error instanceof PythonError) {
        state.route_error = `${error.pyName}: ${error.message}`;
      } else {
        state.route_error = `${error instanceof Error ? error.name : "Error"}: ${error instanceof Error ? error.message : String(error)}`;
      }
      await route.abort();
    }
  }

  async function guardSocket(socket: FakeSocket): Promise<void> {
    if (wellFormed(socket.url) && (await isPublic(socket.url))) {
      await socket.connect_to_server();
    } else {
      await socket.close({ code: 1008, reason: "non-public address" });
    }
  }

  await context.add_init_script(
    "if (navigator.serviceWorker) { navigator.serviceWorker.register = () =>" +
      " Promise.reject(new Error('service workers are disabled')); }",
  );
  await context.route("**/*", guard);
  await context.route_web_socket("**/*", guardSocket);
}

async function crawl(url: string, wantImages: boolean, state: GuardState): Promise<FakeResult> {
  const browser = new BrowserConfig({
    headless: true,
    verbose: false,
    ignore_https_errors: false,
    extra_args: ["--disable-dev-shm-usage", "--disable-gpu"],
  });
  const run = new CrawlerRunConfig({
    cache_mode: CacheMode.BYPASS,
    wait_until: "networkidle",
    page_timeout: 60000,
    screenshot: wantImages,
    screenshot_wait_for: wantImages ? 2 : null,
    wait_for_images: wantImages,
    verbose: false,
  });
  const strategy = new AsyncPlaywrightCrawlerStrategy({ browser_config: browser });
  strategy.set_hook("on_page_context_created", (page, context) => guardContext(page, context, state));
  const silent = new AsyncLogger({ verbose: false });
  strategy.logger = silent;
  const crawler = new AsyncWebCrawler({ crawler_strategy: strategy });
  return crawler.arun({ url, config: run });
}

function resultText(result: FakeResult): unknown {
  const markdown = result.markdown;
  const record = asRecord(markdown);
  if (record !== null) {
    for (const name of ["fit_markdown", "raw_markdown"]) {
      const value = record[name];
      if (truthy(value)) return value;
    }
    return "";
  }
  if (typeof markdown === "string") return markdown;
  return "";
}

function pythonStr(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "True" : "False";
  return String(value);
}

async function main(argv: string[]): Promise<number> {
  if (argv.length < 1) {
    process.stderr.write("fetch-browser.py needs a URL\n");
    return 2;
  }
  const url = argv[0]!;
  const wantImages = argv.length > 1 && argv[1] === "1";
  const state: GuardState = {};
  let result: FakeResult;
  try {
    result = await crawl(url, wantImages, state);
  } catch (error) {
    const fatal =
      error instanceof PythonError
        ? `${error.pyName}: ${error.message}`
        : `${error instanceof Error ? error.name : "Error"}: ${error instanceof Error ? error.message : String(error)}`;
    process.stdout.write(pyJsonDumps({ fatal }));
    return 0;
  }
  const payload: Record<string, unknown> = {
    success: truthy(result.success),
    text: resultText(result),
    route_error: state.route_error ?? null,
    error_message: pythonStr(truthy(result.error_message) ? result.error_message : ""),
    final_url: state.final_url ?? null,
    final_status: state.final_status ?? null,
    redirected_url: result.redirected_url ?? null,
    redirected_status_code: result.redirected_status_code ?? null,
    status_code: result.status_code ?? null,
    screenshot: result.screenshot ?? null,
  };
  payload.media = truthy(result.media) ? result.media : {};
  process.stdout.write(pyJsonDumps(payload));
  return 0;
}

process.exit(await main(process.argv.slice(2)));
