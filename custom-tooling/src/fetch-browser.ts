/**
 * Render one page in Chromium through Playwright, with the request guard.
 *
 * This module replaces the Python fetch-browser.py child, which drove the
 * same Playwright API through Crawl4AI. The browser library is loaded at
 * call time from `CUSTOM_TOOLING_FETCH_PLAYWRIGHT_CORE` when that variable
 * names a module file, else from the `playwright-core` package. The nix
 * service wrapper sets the variable to the `playwright-driver` store path,
 * which is the playwright-core package nixpkgs ships paired with its
 * browsers, and `PLAYWRIGHT_BROWSERS_PATH` already points at those browsers.
 * The fetch suite sets the variable to a fake module, so the guard below
 * runs against scripted requests with no browser at all.
 *
 * The guard refuses every browser request to a non-public address, the way
 * the Python one did. Chromium follows navigation redirects inside its
 * network stack, where a route handler never sees the hop, so a document is
 * fetched hop by hop here, every Location is checked, and the final body is
 * kept in the guard state. The browser gets a small keeper document that
 * navigates to the validated URL, and that routed request is answered from
 * the kept body. The page then has the final URL, so relative links, the
 * origin and the image base are right, and the final page is not fetched
 * twice. What this cannot see is unchanged from the Python version:
 * redirect hops for subresources, WebRTC and WebTransport, a preconnect
 * with no request, and the gap between this process's DNS answer and
 * Chromium's connect. Service-worker registration is rejected as defence
 * in depth, and its requests are routed as well. Non-GET document
 * navigations are refused, because reading a page only needs the initial
 * GET.
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import { extractArticleText } from "./fetch-article.ts";

export const GUARD_MAX_REDIRECTS = 20;
export const GUARD_MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;
export const GUARD_REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const PAGE_TIMEOUT_MS = 60_000;
const SCREENSHOT_WAIT_MS = 2_000;

// The slice of the Playwright API this module uses. The real playwright-core
// package and the suite's fake both provide it.
interface PlaywrightResponse {
  status(): number;
  headers(): Record<string, string>;
}

interface PlaywrightRequest {
  url(): string;
  resourceType(): string;
  method(): string;
  frame(): unknown;
  allHeaders(): Promise<Record<string, string>>;
}

interface PlaywrightRoute {
  request(): PlaywrightRequest;
  fetch(options?: { url?: string; headers?: Record<string, string>; maxRedirects?: number }): Promise<PlaywrightResponse>;
  fulfill(options: { response?: PlaywrightResponse; status?: number; contentType?: string; body?: string }): Promise<void>;
  continue(): Promise<void>;
  abort(errorCode?: string): Promise<void>;
}

interface PlaywrightWebSocket {
  url(): string;
  connectToServer(): unknown;
  close(options?: { code?: number; reason?: string }): Promise<void>;
}

interface PlaywrightPage {
  mainFrame(): unknown;
  goto(url: string, options?: { waitUntil?: string; timeout?: number }): Promise<PlaywrightResponse | null>;
  waitForLoadState(state?: string, options?: { timeout?: number }): Promise<void>;
  waitForTimeout(milliseconds: number): Promise<void>;
  content(): Promise<string>;
  evaluate(expression: string): Promise<unknown>;
  screenshot(options?: { type?: string }): Promise<Buffer | Uint8Array>;
}

interface PlaywrightContext {
  addInitScript(script: string): Promise<void>;
  route(pattern: string, handler: (route: PlaywrightRoute) => Promise<void>): Promise<void>;
  routeWebSocket(pattern: string, handler: (socket: PlaywrightWebSocket) => Promise<void>): Promise<void>;
  cookies(url: string): Promise<Array<{ name: string; value: string }>>;
  newPage(): Promise<PlaywrightPage>;
}

interface PlaywrightBrowser {
  newContext(options?: { ignoreHTTPSErrors?: boolean }): Promise<PlaywrightContext>;
  close(): Promise<void>;
}

export interface PlaywrightCore {
  chromium: {
    launch(options?: { headless?: boolean; args?: string[] }): Promise<PlaywrightBrowser>;
  };
}

export type BrowserResult =
  | { fatal: string }
  | {
      success: boolean;
      text: string;
      routeError: string | null;
      errorMessage: string;
      finalUrl: string | null;
      finalStatus: number | null;
      statusCode: number | null;
      media: Record<string, unknown>;
      screenshot: string | null;
    };

/** The address rule and redirect join, owned by tools-fetch.ts and passed in
 * so the guard and the plain path judge a URL the same way. */
export interface GuardDeps {
  isPublic(source: string): Promise<boolean>;
  urlJoin(base: string, ref: string): string;
}

interface GuardState {
  pending?: { key: string; response: PlaywrightResponse };
  keeperHops?: number;
  finalUrl?: string;
  finalStatus?: number;
  routeError?: string;
}

async function loadPlaywright(): Promise<PlaywrightCore> {
  const override = process.env.CUSTOM_TOOLING_FETCH_PLAYWRIGHT_CORE;
  const specifier = override ? pathToFileURL(path.resolve(override)).href : "playwright-core";
  const loaded = (await import(specifier)) as Record<string, unknown>;
  const holder = (loaded.chromium ? loaded : ((loaded.default ?? {}) as Record<string, unknown>)) as Record<
    string,
    unknown
  >;
  const core = holder.chromium as PlaywrightCore["chromium"] | undefined;
  if (!core || typeof core.launch !== "function") {
    throw new Error("playwright-core did not provide a chromium launcher");
  }
  return { chromium: core };
}

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : `Error: ${String(error)}`;
}

/** Reject authorities the URL parsers disagree about. Python read
 * `http://127.0.0.1\@example.com/` as host example.com while Chromium read
 * the backslash as a slash and visited 127.0.0.1. A backslash or a control
 * character in the URL is invalid, so refuse it before either parser runs.
 * The port check matches Python's urlsplit port rule: a present port must
 * be numeric and in range. */
function wellFormed(url: string): boolean {
  for (const char of url) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "\\" || code < 0x20 || char === " ") return false;
  }
  const authorityAt = url.indexOf("://");
  if (authorityAt === -1) return true;
  const rest = url.slice(authorityAt + 3);
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
  let portText = "";
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close === -1) return false;
    const after = hostPort[close + 1];
    if (after !== undefined && after !== ":") return false;
    if (after === ":") portText = hostPort.slice(close + 2);
  } else {
    const colon = hostPort.indexOf(":");
    if (colon !== -1) portText = hostPort.slice(colon + 1);
  }
  if (portText === "") return true;
  if (!/^\d+$/.test(portText)) return false;
  const port = Number.parseInt(portText, 10);
  return port <= 65535;
}

/** The parts of a URL that make two requests the same document. Chromium may
 * add or drop a fragment, an explicit default port or a trailing slash on
 * the way back, so the keeper's pending response is matched on this key
 * rather than the raw string. */
function urlKey(url: string): string {
  const parsed = new URL(url);
  let port: number | null = parsed.port ? Number(parsed.port) : null;
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  if ((scheme === "http" && port === 80) || (scheme === "https" && port === 443)) port = null;
  return JSON.stringify([
    scheme,
    parsed.hostname.toLowerCase(),
    port,
    parsed.pathname || "/",
    parsed.search.startsWith("?") ? parsed.search.slice(1) : parsed.search,
  ]);
}

/** The keeper page that navigates to the validated URL, in HTML and in JS.
 * The URL comes from a redirect header, so it is escaped for both contexts. */
function keeperHtml(url: string): string {
  const meta = url
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
  const script = JSON.stringify(url)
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

/** Headers for one redirect hop, with the jar's cookies for that URL.
 * Reusing the original request's headers would resend its Host and its empty
 * Cookie, so a hop that sets a session cookie would lose it on the next hop. */
async function hopHeaders(
  request: PlaywrightRequest,
  context: PlaywrightContext,
  target: string,
): Promise<Record<string, string>> {
  const headers = await request.allHeaders();
  delete headers.host;
  delete headers.cookie;
  delete headers["content-length"];
  const cookies = await context.cookies(target);
  if (cookies.length > 0) {
    headers.cookie = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
  }
  return headers;
}

const SERVICE_WORKER_OFF =
  "if (navigator.serviceWorker) { navigator.serviceWorker.register = () =>" +
  " Promise.reject(new Error('service workers are disabled')); }";

/** Refuse every browser request to a non-public address. Installed on the
 * context before the page navigates, so subframes and the keeper hop are
 * routed too. */
async function installGuard(
  page: PlaywrightPage,
  context: PlaywrightContext,
  state: GuardState,
  deps: GuardDeps,
): Promise<void> {
  async function guard(route: PlaywrightRoute): Promise<void> {
    const request = route.request();
    const url = request.url();
    const isMain = request.frame() === page.mainFrame();
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      if (url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("about:")) {
        await route.continue();
      } else {
        await route.abort();
      }
      return;
    }
    if (!wellFormed(url) || !(await deps.isPublic(url))) {
      await route.abort();
      return;
    }
    if (request.resourceType() === "document" && request.method() !== "GET") {
      await route.abort();
      return;
    }
    if (request.resourceType() === "document" && isMain && state.pending) {
      let key: string | null;
      try {
        key = urlKey(url);
      } catch {
        key = null;
      }
      if (key !== null && key === state.pending.key) {
        const pending = state.pending;
        delete state.pending;
        await route.fulfill({ response: pending.response });
        return;
      }
    }
    if (request.resourceType() !== "document") {
      await route.continue();
      return;
    }
    let current = url;
    try {
      let response = await route.fetch({ maxRedirects: 0 });
      let hops = 0;
      while (GUARD_REDIRECT_STATUSES.has(response.status())) {
        const location = response.headers()["location"];
        if (!location) {
          state.routeError = `redirect without a location from ${current}`;
          await route.abort();
          return;
        }
        if (hops >= GUARD_MAX_REDIRECTS) {
          state.routeError = `more than ${GUARD_MAX_REDIRECTS} redirects from ${url}`;
          await route.abort();
          return;
        }
        const target = deps.urlJoin(current, location).replaceAll(" ", "%20");
        if (!wellFormed(target)) {
          state.routeError = `malformed redirect from ${current}: ${location.slice(0, 100)}`;
          await route.abort();
          return;
        }
        if (!(await deps.isPublic(target))) {
          state.routeError = `redirect to a non-public address: ${target}`;
          await route.abort();
          return;
        }
        const headers = await hopHeaders(request, context, target);
        current = target;
        hops += 1;
        response = await route.fetch({ url: target, headers, maxRedirects: 0 });
      }
      const length = response.headers()["content-length"];
      if (length !== undefined && /^\d+$/.test(length) && Number.parseInt(length, 10) > GUARD_MAX_DOCUMENT_BYTES) {
        state.routeError = `document larger than ${GUARD_MAX_DOCUMENT_BYTES} bytes`;
        await route.abort();
        return;
      }
      if (!isMain) {
        // A subframe gets its final body but must not overwrite the page's
        // URL, status or image base, and cannot consume the keeper response.
        await route.fulfill({ response });
        return;
      }
      state.finalUrl = current;
      state.finalStatus = response.status();
      if (current !== url) {
        if ((state.keeperHops ?? 0) >= GUARD_MAX_REDIRECTS) {
          state.routeError = `redirect chain did not settle at ${current}`;
          await route.abort();
          return;
        }
        state.keeperHops = (state.keeperHops ?? 0) + 1;
        state.pending = { key: urlKey(current), response };
        await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: keeperHtml(current) });
      } else {
        await route.fulfill({ response });
      }
    } catch (error) {
      state.routeError = errorText(error);
      await route.abort();
    }
  }

  async function guardSocket(socket: PlaywrightWebSocket): Promise<void> {
    if (wellFormed(socket.url()) && (await deps.isPublic(socket.url()))) {
      await socket.connectToServer();
    } else {
      await socket.close({ code: 1008, reason: "non-public address" });
    }
  }

  // A service worker's requests are not routed, so a page must not install
  // one. This runs before any page script in the context.
  await context.addInitScript(SERVICE_WORKER_OFF);
  await context.route("**/*", guard);
  await context.routeWebSocket("**/*", guardSocket);
}

const IMAGE_SOURCES_EXPR =
  "Array.from(document.images).map((img) => img.currentSrc || img.src).filter(Boolean)";

/** Render one page in Chromium. The browser dies with this call. Text is the
 * rendered page's article as markdown, extracted the same way the plain
 * path extracts it. A navigation failure still returns whatever rendered,
 * with `success` false and the failure in `errorMessage`. */
export async function renderBrowserPage(
  url: string,
  wantImages: boolean,
  deps: GuardDeps,
): Promise<BrowserResult> {
  const state: GuardState = {};
  let browser: PlaywrightBrowser | null = null;
  try {
    const playwright = await loadPlaywright();
    browser = await playwright.chromium.launch({
      headless: true,
      args: ["--disable-dev-shm-usage", "--disable-gpu"],
    });
    const context = await browser.newContext({ ignoreHTTPSErrors: false });
    const page = await context.newPage();
    await installGuard(page, context, state, deps);

    let success = false;
    let statusCode: number | null = null;
    let errorMessage = "";
    const startedAt = Date.now();
    try {
      // networkidle, not the default domcontentloaded: a page that fills
      // itself with an XHR is still empty when the DOM is ready. The timeout
      // caps a page whose polling never settles, and the settle wait below
      // shares the same deadline.
      const response = await page.goto(url, { waitUntil: "networkidle", timeout: PAGE_TIMEOUT_MS });
      success = true;
      statusCode = response ? response.status() : null;
      // A redirect chain ends in a keeper document that navigates again, so
      // settle once more for that second load before reading the page. A
      // failed settle after a redirect means the page that rendered is not
      // the validated page, so the read fails instead of answering empty
      // keeper markup as success.
      const remaining = PAGE_TIMEOUT_MS - (Date.now() - startedAt);
      if (remaining > 0) {
        await page.waitForLoadState("networkidle", { timeout: remaining }).catch((error: unknown) => {
          if ((state.keeperHops ?? 0) > 0) {
            success = false;
            errorMessage = errorMessage || errorText(error);
          }
        });
      } else if ((state.keeperHops ?? 0) > 0) {
        // Playwright treats a timeout of 0 as no timeout, so an expired
        // budget must fail here instead of waiting unbounded.
        success = false;
        errorMessage = errorMessage || "TimeoutError: page.waitForLoadState: deadline exceeded";
      }
    } catch (error) {
      errorMessage = errorText(error);
    }
    if (state.finalStatus !== undefined) statusCode = state.finalStatus;

    let text = "";
    try {
      const html = await page.content();
      text = extractArticleText(html, state.finalUrl ?? url);
    } catch {
      text = "";
    }

    let screenshot: string | null = null;
    let media: Record<string, unknown> = {};
    if (wantImages) {
      try {
        const remaining = PAGE_TIMEOUT_MS - (Date.now() - startedAt);
        if (remaining > 0) {
          await page.waitForLoadState("load", { timeout: remaining }).catch(() => {});
        }
        await page.waitForTimeout(SCREENSHOT_WAIT_MS);
        const shot = await page.screenshot({ type: "png" });
        screenshot = Buffer.from(shot).toString("base64");
      } catch {
        screenshot = null;
      }
      try {
        const sources = await page.evaluate(IMAGE_SOURCES_EXPR);
        if (Array.isArray(sources)) {
          media = {
            images: sources.filter((src): src is string => typeof src === "string").map((src) => ({ src })),
          };
        }
      } catch {
        media = {};
      }
    }
    return {
      success,
      text,
      routeError: state.routeError ?? null,
      errorMessage,
      finalUrl: state.finalUrl ?? null,
      finalStatus: state.finalStatus ?? null,
      statusCode,
      media,
      screenshot,
    };
  } catch (error) {
    return { fatal: errorText(error) };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}
