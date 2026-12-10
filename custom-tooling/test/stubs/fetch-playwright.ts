/**
 * Fake playwright-core for the fetch suite.
 *
 *     CUSTOM_TOOLING_FETCH_PLAYWRIGHT_CORE=.../fetch-playwright.ts
 *
 * The service loads this module where the real playwright-core would load,
 * and drives it through the same calls fetch-browser.ts makes in
 * production: launch, new context and page, guard registration, goto,
 * content, screenshot. The fake replays the requests, redirects and
 * sockets named by `$FAKE_PLAYWRIGHT_SCRIPT` through the routes the real guard
 * registered, so the guard's own answers are what the suite measures. There
 * is no second copy of the guard here.
 *
 * Every call is appended to `$FAKE_PLAYWRIGHT_LOG` when the browser closes, one
 * JSON line with sorted keys and the frozen shape the suite has always
 * recorded: the launch, goto and screenshot calls summarised as one config
 * block first, then one line per replayed route or socket with the calls
 * the guard made on it.
 *
 * Script shape:
 *
 *     {"events": [{"route": {"url": ..., "resource_type": "document",
 *                   "main": true},
 *                  "responses": [{"status": 200, "headers": {}}, ...]},
 *                 {"ws": "ws://127.0.0.1:3773/"}],
 *      "result": {"html": "<article>...</article>", "status_code": 200,
 *                 "media": {"images": [{"src": ...}]},
 *                 "screenshot": "<base64>"}}
 *
 * A string in `responses` is a fetch failure with that message. A main
 * document the guard aborts fails the goto the way Chromium fails it.
 */

import fs from "node:fs";
import { asRecord } from "../../src/json-order.ts";
import { pyJsonDumps, pyRepr } from "../../src/py-text.ts";

function namedError(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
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

interface ScriptResponse {
  status?: number;
  headers?: Record<string, string>;
}

class FakeApiResponse {
  statusValue: number;
  headerMap: Record<string, string>;
  constructor(spec: ScriptResponse) {
    this.statusValue = spec.status ?? 200;
    this.headerMap = {};
    for (const [name, value] of Object.entries(spec.headers ?? {})) {
      this.headerMap[name.toLowerCase()] = value;
    }
  }
  status(): number {
    return this.statusValue;
  }
  headers(): Record<string, string> {
    return this.headerMap;
  }
}

class FakeRequest {
  spec: Record<string, unknown>;
  frameValue: object;
  constructor(spec: Record<string, unknown>, frame: object) {
    this.spec = spec;
    this.frameValue = frame;
  }
  url(): string {
    return this.spec.url as string;
  }
  resourceType(): string {
    return (this.spec.resource_type as string | undefined) ?? "document";
  }
  method(): string {
    return (this.spec.method as string | undefined) ?? "GET";
  }
  frame(): object {
    return this.frameValue;
  }
  async allHeaders(): Promise<Record<string, string>> {
    return { host: "original.example", cookie: "", accept: "*/*" };
  }
}

class FakeRoute {
  responses: unknown[];
  requestValue: FakeRequest | null = null;
  calls: unknown[] = [];
  outcome: string | null = null;
  fulfilledStatus: number | null = null;
  constructor(responses: unknown[]) {
    this.responses = [...responses];
  }
  request(): FakeRequest {
    return this.requestValue!;
  }
  async fetch(options: { url?: string; headers?: Record<string, string>; maxRedirects?: number } = {}): Promise<FakeApiResponse> {
    this.calls.push({ fetch: options.url ?? null, headers: options.headers ?? null });
    if (this.responses.length === 0) throw namedError("AssertionError", "no fake response left");
    const item = this.responses.shift();
    if (typeof item === "string") throw namedError("RuntimeError", item);
    const record = asRecord(item) ?? {};
    const response = new FakeApiResponse(record as ScriptResponse);
    return response;
  }
  async fulfill(options: {
    response?: FakeApiResponse;
    status?: number;
    contentType?: string;
    body?: string;
  } = {}): Promise<void> {
    this.outcome = "fulfilled";
    this.fulfilledStatus = options.response ? options.response.status() : (options.status ?? null);
    const call: Record<string, unknown> = {
      fulfill: true,
      status: options.status ?? null,
      response: "response" in options,
    };
    if ("body" in options) call.body = options.body;
    this.calls.push(call);
  }
  async continue(): Promise<void> {
    this.outcome = "continued";
    this.calls.push("continue");
  }
  async abort(): Promise<void> {
    this.outcome = "aborted";
    this.calls.push("abort");
  }
}

class FakeSocket {
  urlValue: string;
  calls: unknown[] = [];
  constructor(url: string) {
    this.urlValue = url;
  }
  url(): string {
    return this.urlValue;
  }
  async close(options?: { code?: number; reason?: string }): Promise<void> {
    this.calls.push({ close: options ?? {} });
  }
  async connectToServer(): Promise<void> {
    this.calls.push("connect");
  }
}

interface LaunchOptions {
  headless?: boolean;
  args?: string[];
}

interface GotoOptions {
  waitUntil?: string;
  timeout?: number;
}

class FakePage {
  context: FakeContext;
  mainFrameObject: object = {};
  gotoOptions: GotoOptions = {};
  waitedMs: number | null = null;
  screenshotCalled = false;
  evaluateCalled = false;
  failed = false;
  lastMainStatus: number | null = null;
  scriptResult: Record<string, unknown> = {};
  constructor(context: FakeContext) {
    this.context = context;
  }
  mainFrame(): object {
    return this.mainFrameObject;
  }
  script(): Record<string, unknown> {
    const path = process.env.FAKE_PLAYWRIGHT_SCRIPT;
    if (path === undefined) throw namedError("KeyError", pyRepr("FAKE_PLAYWRIGHT_SCRIPT"));
    const raw = fs.readFileSync(path, "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    return asRecord(parsed) ?? {};
  }
  async goto(url: string, options: GotoOptions = {}): Promise<FakeApiResponse> {
    this.gotoOptions = options;
    const data = this.script();
    const result = asRecord(data.result) ?? {};
    this.scriptResult = result;
    const events = Array.isArray(data.events) ? data.events : [];
    let mainFailed = false;
    for (const event of events) {
      const record = asRecord(event);
      if (record === null) continue;
      if ("route" in record) {
        const spec = asRecord(record.route) ?? {};
        const responses = Array.isArray(record.responses) ? record.responses : [];
        const route = new FakeRoute(responses);
        const main = spec.main !== false && spec.resource_type === "document";
        route.requestValue = new FakeRequest(spec, main ? this.mainFrameObject : {});
        const handler = this.context.httpHandler;
        if (handler) await handler(route);
        if (main) {
          if (route.outcome === "aborted") mainFailed = true;
          if (route.outcome === "fulfilled") this.lastMainStatus = route.fulfilledStatus;
        }
        this.context.eventLogs.push({ route: spec.url, calls: route.calls });
      } else if ("ws" in record) {
        const socket = new FakeSocket(record.ws as string);
        const handler = this.context.wsHandler;
        if (handler) await handler(socket);
        this.context.eventLogs.push({ ws: record.ws, calls: socket.calls });
      }
    }
    if (mainFailed) {
      this.failed = true;
      const message = typeof result.error_message === "string" && result.error_message ? result.error_message : "";
      throw namedError("Error", message || `page.goto: net::ERR_FAILED at ${url}`);
    }
    const status =
      typeof result.status_code === "number" ? result.status_code : (this.lastMainStatus ?? 200);
    return new FakeApiResponse({ status, headers: {} });
  }
  settleTimeouts: Array<number | null> = [];
  async waitForLoadState(_state?: string, options?: { timeout?: number }): Promise<void> {
    this.settleTimeouts.push(options?.timeout ?? null);
    if (options?.timeout === 0) {
      throw namedError("TimeoutError", "page.waitForLoadState: Timeout 0ms exceeded");
    }
  }
  async waitForTimeout(milliseconds: number): Promise<void> {
    this.waitedMs = milliseconds;
  }
  async content(): Promise<string> {
    if (this.failed) return "<!doctype html><html><body></body></html>";
    const html = this.scriptResult.html;
    return typeof html === "string" ? html : "<!doctype html><html><body></body></html>";
  }
  async evaluate(): Promise<unknown> {
    this.evaluateCalled = true;
    const media = asRecord(this.scriptResult.media) ?? {};
    const images = Array.isArray(media.images) ? media.images : [];
    return images.map((item) => {
      const record = asRecord(item);
      return record && typeof record.src === "string" ? record.src : null;
    });
  }
  async screenshot(): Promise<Buffer> {
    this.screenshotCalled = true;
    const shot = this.scriptResult.screenshot;
    return typeof shot === "string" ? Buffer.from(shot, "base64") : Buffer.alloc(0);
  }
}

type RouteHandler = (route: FakeRoute) => Promise<void>;
type SocketHandler = (socket: FakeSocket) => Promise<void>;

class FakeContext {
  httpHandler: RouteHandler | undefined;
  wsHandler: SocketHandler | undefined;
  initScript: string | null = null;
  ignoreHTTPSErrors: boolean | undefined;
  eventLogs: unknown[] = [];
  lastPage: FakePage | null = null;
  async addInitScript(script: string): Promise<void> {
    this.initScript = script;
  }
  async route(_pattern: string, handler: RouteHandler): Promise<void> {
    this.httpHandler = handler;
  }
  async routeWebSocket(_pattern: string, handler: SocketHandler): Promise<void> {
    this.wsHandler = handler;
  }
  async cookies(): Promise<Array<{ name: string; value: string }>> {
    return [{ name: "sid", value: "ok" }];
  }
  async newPage(): Promise<FakePage> {
    this.lastPage = new FakePage(this);
    return this.lastPage;
  }
}

class FakeBrowser {
  launchOptions: LaunchOptions;
  context: FakeContext | null = null;
  constructor(options: LaunchOptions) {
    this.launchOptions = options;
  }
  async newContext(options: { ignoreHTTPSErrors?: boolean } = {}): Promise<FakeContext> {
    this.context = new FakeContext();
    this.context.ignoreHTTPSErrors = options.ignoreHTTPSErrors;
    return this.context;
  }
  async close(): Promise<void> {
    const logPath = process.env.FAKE_PLAYWRIGHT_LOG;
    if (!logPath || !this.context || !this.context.lastPage) return;
    const page = this.context.lastPage;
    const wantImages = page.screenshotCalled || page.evaluateCalled;
    const lines: unknown[] = [
      {
        call: "BrowserConfig",
        kwargs: {
          extra_args: Array.isArray(this.launchOptions.args) ? "list" : null,
          headless: this.launchOptions.headless ?? false,
          ignore_https_errors: this.context.ignoreHTTPSErrors ?? false,
          verbose: false,
        },
      },
      {
        call: "CrawlerRunConfig",
        kwargs: {
          cache_mode: "bypass",
          page_timeout: page.gotoOptions.timeout ?? null,
          screenshot: wantImages,
          screenshot_wait_for: page.waitedMs !== null && wantImages ? page.waitedMs / 1000 : null,
          verbose: false,
          wait_for_images: wantImages,
          wait_until: page.gotoOptions.waitUntil ?? "networkidle",
        },
      },
      { call: "Strategy", kwargs: { browser_config: "BrowserConfig" } },
      { call: "add_init_script", script: this.context.initScript },
      ...this.context.eventLogs,
    ];
    const text = lines.map((entry) => pyJsonDumps(sortedForLog(entry)) + "\n").join("");
    fs.appendFileSync(logPath, text, "utf-8");
  }
}

export const chromium = {
  async launch(options: LaunchOptions = {}): Promise<FakeBrowser> {
    return new FakeBrowser(options);
  },
};
