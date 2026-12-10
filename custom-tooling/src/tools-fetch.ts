/** Read one page and print its text.
 *
 * A port of `tooling/fetch.py`. trafilatura and Crawl4AI are other people's
 * code, so they stay wrapped: this file spawns a Python child for each of the
 * two read paths, lazily, and owns everything a caller can see. The plain path
 * checks the page URL before the request, every redirect hop, and the peer of
 * the response whose body it reads. The browser path is `fetch-browser.py`,
 * because Playwright's route hooks only exist in Python.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { domainToASCII } from "node:url";
import type { ToolContext, ToolDef, ToolReply } from "./service.ts";

const MAX_IMAGES = 8;
const MAX_IMAGE_ATTEMPTS = 12;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_LLM_CHARS = 60_000;
const KEEP_RUNS_SECONDS = 24 * 3600;
const RUNS_MAX_BYTES = 256 * 1024 * 1024;
const HTTP_TIMEOUT_SECONDS = 30;
const IMAGE_TIMEOUT_SECONDS = 10;
const LLM_BUDGET_SECONDS = 120;
const MAX_REDIRECTS = 20;
const MAX_REPEATS = 4;
const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SHORT_TEXT_CHARS = 200;
const SHORT_BODY_BYTES = 4000;
const JS_ONLY = [
  "enable javascript",
  "javascript is required",
  "requires javascript",
  "javascript is disabled",
  "javascript must be enabled",
  "javascript is not enabled",
];
const RETRY_HINT = "retry with --crawl4ai for a rendered page";
const RETRY_STATUSES = new Set([401, 403, 406, 429]);
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
};

// OpenCode Go wants a session id, and the Python tool keeps one per run.
const SESSION_ID = crypto.randomUUID();

const USAGE = "fetch URL [--json] [--crawl4ai] [--images] [--query Q] [--out DIR]";
const DESCRIPTION = "Read one page and print its text.";

/** Where a line of the tool's stderr goes. The service is a daemon, so this is
 * collected into the reply rather than written to the process's own stderr. */
type Sink = (text: string) => void;

class FetchFailed extends Error {}

class UsageFailure extends Error {}

function now(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Collapse text to one line of at most `limit` characters. Every failure this
 * tool raises is a single line, and some of them carry a server's reason
 * phrase or a URL, none of which the caller controls. */
function oneLine(text: unknown, limit = 300): string {
  return String(text).split(/\s+/).filter(Boolean).join(" ").slice(0, limit);
}

function agentHome(): string {
  return process.env.CUSTOM_TOOLING_AGENT_HOME || path.join(os.homedir(), ".pi", "agent");
}

function runsRoot(): string {
  return expandHome(process.env.FETCH_RUNS || path.join(agentHome(), ".tmp", "fetch"));
}

function keysFile(): string {
  return expandHome(process.env.FETCH_KEYS || path.join(os.homedir(), ".pi", "user", "fetch", "keys.env"));
}

function modelsFile(): string {
  return expandHome(process.env.FETCH_MODELS || path.join(os.homedir(), ".pi", "user", "fetch", "models"));
}

function llmBaseUrl(): string {
  return (process.env.FETCH_LLM_BASE_URL || "https://opencode.ai/inference/go/openai/v1").replace(/\/+$/, "");
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

function writeFilePrivate(target: string, body: string | Buffer): void {
  fs.writeFileSync(target, body, { mode: 0o600 });
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    // A filesystem without modes; the wrapper's umask is the other guard.
  }
}

function directorySize(root: string): number {
  let total = 0;
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return 0;
  }
  for (const name of names) {
    const full = path.join(root, name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    total += stat.isDirectory() ? directorySize(full) : stat.size;
  }
  return total;
}

/** Drop runs past a day, then the oldest until the rest fits in 256 MB.
 *
 * `keep` is the run just created; it survives even if it alone is larger than
 * the cap, because its paths are about to be handed to the caller. */
function pruneRuns(keep: string | null = null): void {
  const root = path.join(runsRoot(), "runs");
  const cutoff = Date.now() / 1000 - KEEP_RUNS_SECONDS;
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return;
  }
  const runs: Array<{ mtime: number; path: string }> = [];
  for (const name of names) {
    const full = path.join(root, name);
    try {
      runs.push({ mtime: fs.statSync(full).mtimeMs / 1000, path: full });
    } catch {
      continue;
    }
  }
  runs.sort((left, right) => right.mtime - left.mtime);
  let total = 0;
  for (const run of runs) {
    const size = directorySize(run.path);
    if (run.path === keep) {
      total += size;
    } else if (run.mtime < cutoff || total + size > RUNS_MAX_BYTES) {
      fs.rmSync(run.path, { recursive: true, force: true });
    } else {
      total += size;
    }
  }
}

function newRun(destination: string | null): string {
  if (destination) {
    const full = path.resolve(expandHome(destination));
    fs.mkdirSync(full, { recursive: true, mode: 0o700 });
    return full;
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const full = path.join(runsRoot(), "runs", `${stamp}-${crypto.randomBytes(3).toString("hex")}`);
  fs.mkdirSync(full, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(full, 0o700);
  } catch {
    // Left to the umask.
  }
  pruneRuns(full);
  return full;
}

// ---------------------------------------------------------------------------
// Addresses and URLs, parsed the way Python's urllib parses them, so the rule
// and the request target agree with the tool this replaces.

interface SplitUrl {
  scheme: string;
  netloc: string;
  path: string;
  query: string;
  fragment: string;
}

/** urllib.parse.urlsplit, to the parts this tool looks at. */
function splitUrl(raw: string): SplitUrl {
  let url = String(raw).replace(/[\t\r\n]/g, "");
  url = url.replace(/^[\x00-\x20]+/, "").replace(/[\x00-\x20]+$/, "");
  let scheme = "";
  let rest = url;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/s.exec(url);
  if (schemeMatch) {
    scheme = schemeMatch[1]!;
    rest = schemeMatch[2]!;
  }
  let netloc = "";
  if (rest.startsWith("//")) {
    const after = rest.slice(2);
    const end = after.search(/[/?#]/);
    netloc = end < 0 ? after : after.slice(0, end);
    rest = end < 0 ? "" : after.slice(end);
  }
  const hashAt = rest.indexOf("#");
  let fragment = "";
  if (hashAt >= 0) {
    fragment = rest.slice(hashAt + 1);
    rest = rest.slice(0, hashAt);
  }
  const queryAt = rest.indexOf("?");
  let query = "";
  if (queryAt >= 0) {
    query = rest.slice(queryAt + 1);
    rest = rest.slice(0, queryAt);
  }
  return { scheme, netloc, path: rest, query, fragment };
}

function hostInfo(netloc: string): { host: string; port: number | null } {
  const hostinfo = netloc.slice(netloc.lastIndexOf("@") + 1);
  let host: string;
  let portText: string;
  const openAt = hostinfo.indexOf("[");
  if (openAt >= 0) {
    const closeAt = hostinfo.indexOf("]", openAt);
    host = closeAt < 0 ? hostinfo.slice(openAt + 1) : hostinfo.slice(openAt + 1, closeAt);
    const after = closeAt < 0 ? "" : hostinfo.slice(closeAt + 1);
    portText = after.startsWith(":") ? after.slice(1) : "";
  } else {
    const colonAt = hostinfo.indexOf(":");
    host = colonAt < 0 ? hostinfo : hostinfo.slice(0, colonAt);
    portText = colonAt < 0 ? "" : hostinfo.slice(colonAt + 1);
  }
  if (!portText) return { host: host.toLowerCase(), port: null };
  if (!/^\d+$/.test(portText)) throw new ValueError("invalid port");
  const port = parseInt(portText, 10);
  if (port > 65535) throw new ValueError("invalid port");
  return { host: host.toLowerCase(), port };
}

class ValueError extends Error {}

function hostnameOf(parts: SplitUrl): string | null {
  if (!parts.netloc) return null;
  return hostInfo(parts.netloc).host;
}

function isIpLiteral(host: string): boolean {
  return isIpv4(host) || host.includes(":");
}

function isIpv4(text: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!match) return false;
  return match.slice(1).every((octet) => Number(octet) <= 255);
}

const V4 = (text: string): number[] => {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!match) throw new ValueError("bad ipv4");
  return match.slice(1).map((octet) => Number(octet));
};

const V6 = (text: string): number[] => {
  let value = text;
  const zoneAt = value.indexOf("%");
  if (zoneAt >= 0) value = value.slice(0, zoneAt);
  const dotAt = value.lastIndexOf(".");
  if (dotAt >= 0) {
    // An embedded IPv4 tail stands in for the last two hextets.
    const colonAt = value.lastIndexOf(":", dotAt);
    const octets = V4(value.slice(colonAt + 1));
    value =
      value.slice(0, colonAt + 1) +
      ((octets[0]! << 8) | octets[1]!).toString(16) +
      ":" +
      ((octets[2]! << 8) | octets[3]!).toString(16);
  }
  const parseGroups = (text: string): number[] => {
    if (!text) return [];
    return text.split(":").map((part) => {
      if (!/^[0-9a-fA-F]{1,4}$/.test(part)) throw new ValueError("bad ipv6");
      return parseInt(part, 16);
    });
  };
  const doubleAt = value.indexOf("::");
  let groups: number[];
  if (doubleAt >= 0) {
    if (value.indexOf("::", doubleAt + 1) >= 0) throw new ValueError("bad ipv6");
    const left = parseGroups(value.slice(0, doubleAt));
    const right = parseGroups(value.slice(doubleAt + 2));
    if (left.length + right.length > 7) throw new ValueError("bad ipv6");
    groups = [...left, ...new Array(8 - left.length - right.length).fill(0), ...right];
  } else {
    groups = parseGroups(value);
    if (groups.length !== 8) throw new ValueError("bad ipv6");
  }
  const bytes: number[] = [];
  for (const group of groups) bytes.push((group >> 8) & 0xff, group & 0xff);
  return bytes;
};

function inV4(address: string, block: string, bits: number): boolean {
  const left = V4(address);
  const right = V4(block);
  let want = bits;
  for (let i = 0; i < 4; i++) {
    const take = Math.min(8, Math.max(0, want));
    if (take === 0) break;
    const mask = (0xff << (8 - take)) & 0xff;
    if ((left[i]! & mask) !== (right[i]! & mask)) return false;
    want -= take;
  }
  return true;
}

function inV6(address: number[], block: string, bits: number): boolean {
  const left = address;
  const right = V6(block.includes("/") ? block.split("/")[0]! : block);
  let want = bits;
  for (let i = 0; i < 16; i++) {
    const take = Math.min(8, Math.max(0, want));
    if (take === 0) break;
    const mask = (0xff << (8 - take)) & 0xff;
    if ((left[i]! & mask) !== (right[i]! & mask)) return false;
    want -= take;
  }
  return true;
}

// ipaddress's private networks and their exceptions, as of Python 3.14.
const V4_PRIVATE: Array<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.0.170", 31],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["240.0.0.0", 4],
  ["255.255.255.255", 32],
];
const V4_PRIVATE_EXCEPTIONS: Array<[string, number]> = [
  ["192.0.0.9", 32],
  ["192.0.0.10", 32],
];
const V4_NOT_GLOBAL: Array<[string, number]> = [["100.64.0.0", 10]];
const V6_PRIVATE: Array<[string, number]> = [
  ["::1", 128],
  ["::", 128],
  ["::ffff:0.0.0.0", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
  ["fc00::", 7],
  ["fe80::", 10],
];
const V6_PRIVATE_EXCEPTIONS: Array<[string, number]> = [
  ["2001:1::1", 128],
  ["2001:1::2", 128],
  ["2001:3::", 32],
  ["2001:4:112::", 48],
  ["2001:20::", 28],
  ["2001:30::", 28],
];

/** ipaddress.ip_address(text).is_global, for the addresses a name can answer. */
function isGlobal(address: string): boolean {
  const text = address.split("%", 1)[0]!;
  try {
    if (isIpv4(text)) {
      const isPrivate =
        V4_PRIVATE.some(([block, bits]) => inV4(text, block, bits)) &&
        !V4_PRIVATE_EXCEPTIONS.some(([block, bits]) => inV4(text, block, bits));
      const inPublicBlock = V4_NOT_GLOBAL.some(([block, bits]) => inV4(text, block, bits));
      return !isPrivate && !inPublicBlock;
    }
    const bytes = V6(text);
    // ::ffff:a.b.c.d carries an IPv4 address, and is judged as one.
    if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
      return isGlobal(`${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`);
    }
    const isPrivate =
      V6_PRIVATE.some(([block, bits]) => inV6(bytes, block, bits)) &&
      !V6_PRIVATE_EXCEPTIONS.some(([block, bits]) => inV6(bytes, block, bits));
    return !isPrivate;
  } catch {
    return false;
  }
}

/** Whether a URL may be loaded. Every address the name resolves to has to be
 * global: a name that answers with both a CDN and 127.0.0.1 is a rebinding
 * trick. A name that does not resolve is refused here, not left to the
 * request. A name can still answer differently for Chromium than for this
 * check; that gap is named in fetch-browser.py.
 *
 * The Python cached the answer for the life of its process, which was one
 * call. This process answers many, so a cached verdict would outlive the DNS
 * answer it came from and a name that later pointed at loopback would stay
 * allowed; every check resolves again. */
async function isPublic(source: string): Promise<boolean> {
  let parts: SplitUrl;
  let host: string | null;
  try {
    parts = splitUrl(source);
    if (!["http", "https", "ws", "wss"].includes(parts.scheme.toLowerCase())) return false;
    host = hostnameOf(parts);
  } catch {
    return false;
  }
  if (!host) return false;
  let addresses: string[];
  try {
    addresses = isIpLiteral(host)
      ? [host]
      : (await dns.lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);
  } catch {
    // Fail closed: a name that cannot be checked is not allowed to load.
    return false;
  }
  return addresses.length > 0 && addresses.every((address) => isGlobal(address));
}

/** urljoin, for the relative targets a redirect may carry. */
function urlJoin(base: string, ref: string): string {
  const refParts = splitUrl(ref);
  const baseParts = splitUrl(base);
  if (refParts.scheme) return urlUnsplit(refParts);
  if (ref.startsWith("//")) return urlUnsplit({ ...refParts, scheme: baseParts.scheme });
  if (refParts.path === "" && refParts.netloc === "") {
    return urlUnsplit({
      scheme: baseParts.scheme,
      netloc: baseParts.netloc,
      path: baseParts.path,
      query: refParts.query || baseParts.query,
      fragment: refParts.fragment,
    });
  }
  let merged: string;
  if (refParts.path.startsWith("/")) {
    merged = refParts.path;
  } else if (baseParts.netloc && baseParts.path === "") {
    merged = "/" + refParts.path;
  } else {
    merged = baseParts.path.slice(0, baseParts.path.lastIndexOf("/") + 1) + refParts.path;
  }
  const stack: string[] = [];
  for (const segment of merged.split("/")) {
    if (segment === ".") continue;
    if (segment === "..") {
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  const pathOut = stack.join("/");
  return urlUnsplit({
    scheme: baseParts.scheme,
    netloc: baseParts.netloc,
    path: pathOut,
    query: refParts.query,
    fragment: refParts.fragment,
  });
}

function urlUnsplit(parts: SplitUrl): string {
  let out = "";
  if (parts.scheme) out += parts.scheme + ":";
  if (parts.netloc || parts.scheme === "file") out += "//" + parts.netloc;
  out += parts.path;
  if (parts.query) out += "?" + parts.query;
  if (parts.fragment) out += "#" + parts.fragment;
  return out;
}

const QUOTE_ALWAYS = /[A-Za-z0-9_.\-~]/;

function quoteText(text: string, safe: string): string {
  let out = "";
  for (const char of text) {
    if (QUOTE_ALWAYS.test(char) || safe.includes(char)) {
      out += char;
      continue;
    }
    const bytes = Buffer.from(char, "utf-8");
    for (const byte of bytes) out += "%" + byte.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

/** A redirect header as a request target: non-ASCII is percent-encoded, the
 * way urllib encodes it before joining. */
function quoteLocation(location: string): string {
  let out = "";
  for (const char of location) {
    const code = char.codePointAt(0)!;
    if (code < 0x80 && (QUOTE_ALWAYS.test(char) || /[!-/:-@[-`{-~]/.test(char))) {
      out += char;
    } else if (code <= 0xff) {
      out += "%" + code.toString(16).toUpperCase().padStart(2, "0");
    } else {
      for (const byte of Buffer.from(char, "utf-8")) {
        out += "%" + byte.toString(16).toUpperCase().padStart(2, "0");
      }
    }
  }
  return out;
}

/** The URL as an ASCII request target. http.client refuses a non-ASCII target,
 * and Chromium encodes one itself, so an unencoded link pasted from a chat or
 * a Wikipedia title worked on the browser path and failed on the plain one. */
function encodedUrl(url: string): string {
  const parts = splitUrl(url);
  let netloc = parts.netloc;
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7f]/.test(netloc)) {
    const { host, port } = hostInfo(netloc);
    let asciiHost = host;
    if (/[^\x00-\x7f]/.test(host)) {
      asciiHost = domainToASCII(host);
      if (!asciiHost) throw new FetchFailed("the page address is not encodable");
    }
    if (asciiHost.includes(":")) asciiHost = `[${asciiHost}]`;
    const at = netloc.lastIndexOf("@");
    const userinfo = at >= 0 ? quoteText(netloc.slice(0, at), ":%") : "";
    netloc = (userinfo ? userinfo + "@" : "") + asciiHost;
    if (port) netloc += `:${port}`;
  }
  const quotedPath = quoteText(parts.path, "/%:@!$&'()*+,;=-~");
  const quotedQuery = quoteText(parts.query, "/?:%:@!$&'()*+,;=-~");
  return urlUnsplit({ ...parts, netloc, path: quotedPath, query: quotedQuery });
}

// ---------------------------------------------------------------------------
// The plain path.

interface RawResponse {
  status: number;
  statusMessage: string;
  headers: Headers;
  body: Buffer;
  peer: string | null;
}

type Headers = Record<string, string | string[] | undefined>;

function pick(headers: Headers, name: string): string | null {
  const value = headers[name];
  if (value === undefined) return null;
  if (Array.isArray(value)) return value[0] ?? null;
  return value;
}

function requestOnce(
  target: string,
  headers: Record<string, string>,
  timeoutMs: number,
  maxBytes: number,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const parts = splitUrl(target);
    const { host, port } = hostInfo(parts.netloc);
    const secure = parts.scheme.toLowerCase() === "https";
    const requestPath = parts.path + (parts.query ? "?" + parts.query : "");
    const options: https.RequestOptions = {
      host,
      port: port ?? (secure ? 443 : 80),
      path: requestPath || "/",
      method: "GET",
      headers,
      agent: false,
      servername: isIpLiteral(host) ? undefined : host,
    };
    const req = secure ? https.request(options) : http.request(options);
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(error);
    };
    req.setTimeout(timeoutMs, () => fail(new TimedOut()));
    req.on("error", (error: NodeJS.ErrnoException) => {
      if (error instanceof TimedOut) return;
      fail(error);
    });
    req.on("response", (response) => {
      const socket = response.socket;
      const peer = socket && socket.remoteAddress ? socket.remoteAddress : null;
      const chunks: Buffer[] = [];
      let total = 0;
      let done = false;
      let finishedEarly = false;
      const finish = () => {
        if (done) return;
        done = true;
        settled = true;
        resolve({
          status: response.statusCode ?? 0,
          statusMessage: response.statusMessage ?? "",
          headers: response.headers,
          body: Buffer.concat(chunks),
          peer,
        });
      };
      response.on("data", (chunk: Buffer) => {
        if (finishedEarly) return;
        chunks.push(chunk);
        total += chunk.length;
        if (total >= maxBytes + 1) {
          finishedEarly = true;
          response.destroy();
          finish();
        }
      });
      response.on("end", finish);
      response.on("error", () => finish());
      response.on("close", () => finish());
    });
    req.end();
  });
}

class TimedOut extends Error {
  constructor() {
    super("timed out");
  }
}

/** The errno text urllib would have printed for a failed connection. */
function cleanDownloadError(error: unknown): string {
  if (error instanceof TimedOut) return "timed out";
  const code = (error as NodeJS.ErrnoException).code;
  const table: Record<string, string> = {
    ECONNREFUSED: "[Errno 111] Connection refused",
    ECONNRESET: "[Errno 104] Connection reset by peer",
    ETIMEDOUT: "timed out",
    EHOSTUNREACH: "[Errno 113] No route to host",
    ENETUNREACH: "[Errno 101] Network is unreachable",
    ENOTFOUND: "[Errno -2] Name or service not known",
    EAI_AGAIN: "[Errno -3] Temporary failure in name resolution",
    EADDRNOTAVAIL: "[Errno 99] Cannot assign requested address",
    EPIPE: "[Errno 32] Broken pipe",
  };
  if (code && table[code]) return table[code];
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, 300) || "the page could not be loaded";
}

function peerIsPublic(response: RawResponse): boolean {
  if (!response.peer) return false;
  return isGlobal(response.peer);
}

interface Document {
  body: Buffer;
  status: number;
  finalUrl: string;
  headers: Headers;
}

/** GET one document with no browser, following only public redirects. The URL
 * is checked here too, so the rule holds for a caller that reaches this
 * function without going through the command line. */
async function download(url: string, timeoutSeconds = HTTP_TIMEOUT_SECONDS): Promise<Document> {
  if (!(await isPublic(url))) throw new FetchFailed("the page is not at a public http or https address");
  const headers = {
    "User-Agent": USER_AGENT,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  };
  let current = encodedUrl(url);
  const visited = new Map<string, number>();
  let response: RawResponse;
  for (;;) {
    try {
      response = await requestOnce(current, headers, timeoutSeconds * 1000, MAX_DOCUMENT_BYTES);
    } catch (error) {
      throw new FetchFailed(cleanDownloadError(error));
    }
    if (!REDIRECT_STATUSES.has(response.status)) break;
    const location = pick(response.headers, "location");
    if (location === null) break;
    let target: string;
    try {
      const quoted = quoteLocation(location);
      const locationParts = splitUrl(quoted);
      if (!["http", "https", "ftp", ""].includes(locationParts.scheme)) {
        throw new FetchFailed(
          oneLine(`${response.statusMessage} - Redirection to url '${quoted}' is not allowed`),
        );
      }
      if (!locationParts.path && locationParts.netloc) {
        target = urlJoin(current, urlUnsplit({ ...locationParts, path: "/" }));
      } else {
        target = urlJoin(current, quoted);
      }
    } catch (error) {
      if (error instanceof FetchFailed) throw error;
      throw new FetchFailed(oneLine(`HTTP ${response.status} ${response.statusMessage}`));
    }
    if (!(await isPublic(target))) {
      throw new FetchFailed(oneLine(`the page redirected to a non-public address: ${target}`));
    }
    const seen = visited.get(target) ?? 0;
    if (seen >= MAX_REPEATS || visited.size >= MAX_REDIRECTS) {
      throw new FetchFailed(
        oneLine(
          `HTTP ${response.status} The HTTP server returned a redirect error that would lead to an ` +
            `infinite loop. The last 30x error message was: ${response.statusMessage}`,
        ),
      );
    }
    visited.set(target, seen + 1);
    current = target;
  }
  if (response.status < 200 || response.status >= 300) {
    const reason = oneLine(response.statusMessage);
    const hint = RETRY_STATUSES.has(response.status) || response.status >= 500 ? `; ${RETRY_HINT}` : "";
    throw new FetchFailed(`HTTP ${response.status} ${reason}${hint}`);
  }
  if (!peerIsPublic(response)) throw new FetchFailed("the connection did not reach a public address");
  if (response.body.length > MAX_DOCUMENT_BYTES) {
    throw new FetchFailed(`the page is larger than ${MAX_DOCUMENT_BYTES} bytes`);
  }
  if (!(await isPublic(current))) throw new FetchFailed("the page redirected to a non-public address");
  return { body: response.body, status: response.status, finalUrl: current, headers: response.headers };
}

interface Captured {
  status: number;
  stdout: Buffer;
  stderr: Buffer;
}

function spawnCapture(
  command: string,
  args: string[],
  input: Buffer | null,
  extraEnv: Record<string, string> = {},
): Promise<Captured> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...extraEnv },
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ status: code ?? 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err) });
    });
    if (input !== null) child.stdin.end(input);
    else child.stdin.end();
  });
}

/** The interpreter `bin/fetch` runs, found the way the tool's own tests find
 * it; `python3` when the wrapper is not there. */
let cachedPython: string | null = null;
function wrapperPython(): string {
  if (cachedPython) return cachedPython;
  cachedPython = process.env.CUSTOM_TOOLING_FETCH_PYTHON || "";
  if (!cachedPython) {
    try {
      const text = fs.readFileSync(path.join(agentHome(), "bin", "fetch"), "utf-8");
      const match = /^exec (\S*python\S*) /m.exec(text);
      if (match) cachedPython = match[1]!;
    } catch {
      // No wrapper: fall through to the interpreter on PATH.
    }
  }
  if (!cachedPython) cachedPython = "python3";
  return cachedPython;
}

function browserPython(): string {
  return process.env.CUSTOM_TOOLING_FETCH_BROWSER_PYTHON || wrapperPython();
}

/** The variables bin/fetch exports before it runs the Python, without which
 * Chromium is not on the browser child's path. The service unit carries none
 * of them, so they are read from the wrapper the tool already depends on for
 * its interpreter, and anything already in the environment wins. */
function browserEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  let text = "";
  try {
    text = fs.readFileSync(path.join(agentHome(), "bin", "fetch"), "utf-8");
  } catch {
    return env;
  }
  for (const line of text.split("\n")) {
    const match = /^export ([A-Z][A-Z0-9_]*)=(\S*)/.exec(line);
    if (match && process.env[match[1]!] === undefined) env[match[1]!] = match[2]!;
  }
  return env;
}

function lastMeaningfulLine(text: string): string {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.length > 0 ? lines[lines.length - 1]! : "";
}

/** One useful line of Crawl4AI's failure text, without its store paths. */
function cleanError(message: unknown): string {
  if (!message) return "the page could not be loaded";
  const lines = String(message)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (line.includes("net::ERR_")) {
      return line.split(" at ")[0]!.replace(/^Page\.goto:\s*/, "").slice(0, 300);
    }
  }
  for (const line of lines) {
    if (/^(Error:|RuntimeError:|TimeoutError:)/.test(line)) return line.slice(0, 300);
  }
  let text = lines.length > 0 ? lines[0]! : "the browser could not load the page";
  if (text.includes("):")) text = text.split("):").slice(1).join("):").trim() || text;
  return text.slice(0, 300);
}

const EXTRACT_PROGRAM = [
  "import sys",
  "from trafilatura import extract",
  "body = sys.stdin.buffer.read()",
  "text = extract(body, url=sys.argv[1], output_format='markdown', include_formatting=True, include_links=True)",
  "sys.stdout.write((text or '').strip())",
].join("\n");

/** The article in `body` as markdown, or "". `body` is bytes: trafilatura
 * reads the encoding from the response and the meta tags itself. */
async function trafilaturaText(body: Buffer, url: string): Promise<string> {
  const captured = await spawnCapture(wrapperPython(), ["-c", EXTRACT_PROGRAM, url], body);
  if (captured.status !== 0) {
    throw new FetchFailed(cleanError(lastMeaningfulLine(captured.stderr.toString("utf-8"))));
  }
  return captured.stdout.toString("utf-8").trim();
}

function decodeText(body: Buffer, charset: string | null): string {
  const decoder = new TextDecoder(charset || "utf-8", { fatal: false });
  try {
    return decoder.decode(body);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(body);
  }
}

function headerCharset(headers: Headers): string | null {
  const raw = pick(headers, "content-type");
  if (!raw) return null;
  const match = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(raw);
  return match ? match[1]!.trim() : null;
}

function contentType(headers: Headers): string {
  const raw = pick(headers, "content-type");
  if (!raw) return "";
  return raw.split(";")[0]!.trim().toLowerCase();
}

function isTextual(kind: string): boolean {
  return (
    kind.startsWith("text/") ||
    kind.endsWith("+json") ||
    kind.endsWith("+xml") ||
    kind === "application/json" ||
    kind === "application/xml"
  );
}

/** (text, extractor) for a response body. HTML, and a response with no type at
 * all, goes through trafilatura. A text or JSON body is returned as it is.
 * Anything else is refused: a PDF or an image is not a page to read. */
async function bodyText(
  body: Buffer,
  headers: Headers,
  url: string,
): Promise<{ text: string; extractor: string }> {
  const kind = contentType(headers);
  if (kind && kind !== "text/html" && kind !== "application/xhtml+xml") {
    if (!isTextual(kind)) throw new FetchFailed(oneLine(`the response is ${kind}, not text`));
    return { text: decodeText(body, headerCharset(headers)).trim(), extractor: "raw" };
  }
  return { text: await trafilaturaText(body, url), extractor: "trafilatura" };
}

/** A note when the extracted text looks like a shell rather than a page. */
function thinNote(text: string, body: Buffer): string | null {
  // Python counts characters here, not bytes.
  const characters = [...text].length;
  if (characters >= SHORT_TEXT_CHARS) return null;
  const lowered = text.toLowerCase();
  if (body.length > SHORT_BODY_BYTES || JS_ONLY.some((marker) => lowered.includes(marker))) {
    return (
      `trafilatura read ${characters} characters from ${body.length} bytes; ` +
      `${RETRY_HINT} if the page builds its text with JavaScript`
    );
  }
  return null;
}

interface ReadDocument {
  text: string;
  status: number;
  url: string;
  media: Record<string, unknown>;
  screenshot: string | null;
  extractor: string;
  note: string | null;
}

/** Read a page over HTTP and extract its article, no browser. A response with
 * no text in it is what a page that builds itself with JavaScript looks like
 * from here, so it fails with the browser hint rather than answering empty. */
async function plainDocument(url: string): Promise<ReadDocument> {
  const document = await download(url);
  const { text, extractor } = await bodyText(document.body, document.headers, document.finalUrl);
  if (!text) {
    const hint = extractor === "trafilatura" ? `; ${RETRY_HINT}` : "";
    throw new FetchFailed(`no text at ${oneLine(document.finalUrl, 200)}${hint}`);
  }
  const note = extractor === "trafilatura" ? thinNote(text, document.body) : null;
  return {
    text,
    status: document.status,
    url: document.finalUrl,
    media: {},
    screenshot: null,
    extractor,
    note,
  };
}

// ---------------------------------------------------------------------------
// The browser path: Crawl4AI and Playwright, wrapped.

interface BrowserPayload {
  fatal?: string;
  success?: boolean;
  text?: string;
  route_error?: string | null;
  error_message?: string | null;
  final_url?: string | null;
  final_status?: number | null;
  redirected_url?: string | null;
  redirected_status_code?: number | null;
  status_code?: number | null;
  media?: Record<string, unknown> | null;
  screenshot?: string | null;
}

/** Render one page in Crawl4AI's Chromium through the wrapped child. The
 * browser it starts dies with that process. */
async function runBrowser(url: string, wantImages: boolean, log: Sink): Promise<BrowserPayload> {
  const driver = new URL("../fetch-browser.py", import.meta.url).pathname;
  const captured = await spawnCapture(browserPython(), [driver, url, wantImages ? "1" : ""], null, browserEnv());
  const stderr = captured.stderr.toString("utf-8");
  if (stderr) log(stderr);
  const stdout = captured.stdout.toString("utf-8").trim();
  if (!stdout) {
    throw new FetchFailed(cleanError(lastMeaningfulLine(stderr) || "the browser answered nothing"));
  }
  let payload: BrowserPayload;
  try {
    payload = JSON.parse(stdout) as BrowserPayload;
  } catch (error) {
    throw new FetchFailed(cleanError(error instanceof Error ? error.message : String(error)));
  }
  if (payload.fatal) throw new FetchFailed(cleanError(payload.fatal));
  return payload;
}

async function browserDocument(url: string, wantImages: boolean, log: Sink): Promise<ReadDocument> {
  const result = await runBrowser(url, wantImages, log);
  const text = result.text ?? "";
  if (!result.success && !text) {
    const raw = result.route_error || result.error_message;
    if (process.env.FETCH_DEBUG) log(`fetch: raw error: ${raw}\n`);
    throw new FetchFailed(cleanError(raw));
  }
  const finalUrl = result.final_url || result.redirected_url || url;
  if (!(await isPublic(finalUrl))) {
    throw new FetchFailed("the page redirected to a non-public address");
  }
  let status = result.final_status ?? result.redirected_status_code ?? result.status_code ?? null;
  if (status === null) status = result.success ? 200 : 502;
  return {
    text,
    status,
    url: finalUrl,
    media: result.media ?? {},
    screenshot: result.screenshot ?? null,
    extractor: "crawl4ai",
    note: null,
  };
}

// ---------------------------------------------------------------------------
// --query

function llmConfig(log: Sink): { models: string[]; key: string } {
  let key = "";
  try {
    const stat = fs.statSync(keysFile());
    if ((stat.mode & 0o077) !== 0) {
      log(`fetch: ${keysFile()} is readable by other users\n`);
    }
    const raw = fs.readFileSync(keysFile(), "utf-8");
    for (const line of raw.split("\n")) {
      if (line.startsWith("OPENAI_API_KEY=")) key = line.slice("OPENAI_API_KEY=".length).trim();
    }
  } catch {
    return { models: [], key: "" };
  }
  if (!key) return { models: [], key: "" };
  const models: string[] = [];
  try {
    const raw = fs.readFileSync(modelsFile(), "utf-8");
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) models.push(trimmed);
    }
  } catch {
    return { models: [], key };
  }
  return { models, key };
}

interface LlmAnswer {
  text: string | null;
  model: string | null;
  error: string | null;
}

/** Ask each model in turn to keep the part of `text` that answers `query`. One
 * budget covers the whole phase, and a key the endpoint refuses ends it. */
async function llmFilter(
  text: string,
  query: string,
  url: string,
  models: string[],
  key: string,
): Promise<LlmAnswer> {
  const deadline = Date.now() + LLM_BUDGET_SECONDS * 1000;
  let error: string | null = null;
  for (const model of models) {
    const remaining = (deadline - Date.now()) / 1000;
    if (remaining < 5) {
      error = error || "no time left for another model";
      break;
    }
    const name = model.includes("/") ? model.split("/").slice(1).join("/") : model;
    const payload = {
      model: name,
      messages: [
        {
          role: "system",
          content:
            "You extract the parts of a web page that answer the user's " +
            "question. Return only the extracted page content as markdown, " +
            "with no commentary. If nothing answers the question, return " +
            "an empty string.",
        },
        {
          role: "user",
          content: `Question: ${query}\n\nPage (${url}):\n\n${text.slice(0, MAX_LLM_CHARS)}`,
        },
      ],
      temperature: 0,
    };
    let response: Response;
    try {
      response = await fetch(llmBaseUrl() + "/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`,
          "x-opencode-session": SESSION_ID,
          "User-Agent": "fetch/1 (+pi agent)",
          Accept: "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(Math.min(remaining, 120) * 1000),
      });
    } catch (failure) {
      error = `${model}: ${failure instanceof Error ? failure.message : String(failure)}`;
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      error = `${model}: HTTP ${response.status} ${detail}`;
      if (response.status === 401 || response.status === 403) break;
      continue;
    }
    let answer: unknown;
    try {
      answer = await response.json();
    } catch (failure) {
      error = `${model}: ${failure instanceof Error ? failure.message : String(failure)}`;
      continue;
    }
    let content: unknown;
    try {
      const choices = (answer as { choices: Array<{ message: { content: unknown } }> }).choices;
      content = choices[0]!.message.content;
    } catch {
      error = `${model}: no answer in the response`;
      continue;
    }
    if (Array.isArray(content)) {
      content = content
        .filter((part): part is { text?: string } => typeof part === "object" && part !== null)
        .map((part) => part.text ?? "")
        .join("");
    }
    if (typeof content === "string" && content.trim()) {
      return { text: content, model, error: null };
    }
    error = `${model}: empty answer`;
  }
  return { text: null, model: null, error };
}

/** Keep the paragraphs that mention the query. No model, no network. */
function keywordFilter(text: string, query: string): { text: string; matched: boolean } {
  const words = (query.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).slice();
  if (words.length === 0) return { text, matched: false };
  const blocks = text.split(/\n\s*\n/);
  const kept = blocks.filter((block) => {
    const lowered = block.toLowerCase();
    return words.some((word) => lowered.includes(word));
  });
  if (kept.length === 0) return { text, matched: false };
  return { text: kept.join("\n\n"), matched: true };
}

// ---------------------------------------------------------------------------
// Images

/** Raw base64, or None for anything that is not base64 within the cap. */
function decodeBase64(payload: string): Buffer | null {
  if (payload.length > Math.floor((MAX_IMAGE_BYTES * 4) / 3) + 4) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload) || payload.length % 4 !== 0) return null;
  const body = Buffer.from(payload, "base64");
  return body.length > 0 && body.length <= MAX_IMAGE_BYTES ? body : null;
}

/** Screenshot bytes from raw base64 or a data: URI, or null. */
function decodeImage(data: unknown): Buffer | null {
  if (typeof data !== "string" || !data) return null;
  if (!data.startsWith("data:")) return decodeBase64(data);
  const comma = data.indexOf(",");
  if (comma < 0) return null;
  return decodeBase64(data.slice(comma + 1));
}

async function saveImage(
  source: string | null,
  pageUrl: string,
  directory: string,
  index: number,
): Promise<string | null> {
  if (!source) return null;
  let target = source;
  if (target.startsWith("//")) target = "https:" + target;
  else if (!target.startsWith("http://") && !target.startsWith("https://") && !target.startsWith("data:")) {
    target = urlJoin(pageUrl, target);
  }
  let body: Buffer | null;
  let mime: string;
  if (target.startsWith("data:")) {
    const comma = target.indexOf(",");
    if (comma < 0) return null;
    mime = target.slice(5, comma).split(";")[0]!;
    body = decodeBase64(target.slice(comma + 1));
  } else if (target.startsWith("http://") || target.startsWith("https://")) {
    // The same public rule, hop check and peer check the page gets: an image
    // can be a redirect to loopback too.
    try {
      const document = await download(target, IMAGE_TIMEOUT_SECONDS);
      mime = (pick(document.headers, "content-type") ?? "").split(";")[0]!;
      body = document.body;
    } catch {
      return null;
    }
  } else {
    return null;
  }
  if (body === null || body.length > MAX_IMAGE_BYTES) return null;
  const extension = IMAGE_EXTENSIONS[mime];
  if (!extension) {
    // SVG is a document that can carry script, not an image to hand a caller
    // as if it were safe to open.
    return null;
  }
  const full = path.join(directory, `image-${String(index).padStart(2, "0")}${extension}`);
  try {
    writeFilePrivate(full, body);
  } catch {
    return null;
  }
  return full;
}

// ---------------------------------------------------------------------------
// One page to an answer object.

interface Answer {
  url: string;
  status: number | null;
  text: string;
  text_file: string | null;
  images: string[];
  screenshot: string | null;
  fetched_at: string | null;
  filter: string;
  llm: string | null;
  llm_error: string | null;
  extractor: string | null;
  note: string | null;
}

async function fetchAnswer(
  options: Options,
  query: string | null,
  directory: string,
  log: Sink,
): Promise<Answer> {
  const url = options.url;
  const wantImages = options.images;
  const answer: Answer = {
    url,
    status: null,
    text: "",
    text_file: null,
    images: [],
    screenshot: null,
    fetched_at: null,
    filter: "none",
    llm: null,
    llm_error: null,
    extractor: null,
    note: null,
  };
  const document = options.crawl4ai
    ? await browserDocument(url, wantImages, log)
    : await plainDocument(url);
  let text = document.text;
  const finalUrl = document.url;
  answer.status = document.status;
  answer.extractor = document.extractor;
  answer.fetched_at = now();
  answer.note = document.note;
  if (answer.note) log(`fetch: ${answer.note}\n`);

  if (query) {
    const { models, key } = llmConfig(log);
    let filtered: string | null = null;
    if (models.length > 0) {
      const result = await llmFilter(text, query, url, models, key);
      answer.llm_error = result.error;
      if (result.text !== null) {
        filtered = result.text;
        answer.llm = result.model;
      }
    }
    if (filtered !== null) {
      text = filtered;
      answer.filter = "llm";
    } else {
      const matched = keywordFilter(text, query);
      text = matched.text;
      answer.filter = matched.matched ? "keyword" : "none";
    }
  }

  answer.text = text;
  if (text) {
    const full = path.join(directory, "text.md");
    writeFilePrivate(full, text);
    answer.text_file = full;
  }

  if (wantImages) {
    try {
      const media = document.media as { images?: unknown };
      const items = Array.isArray(media.images) ? media.images.slice(0, MAX_IMAGE_ATTEMPTS) : [];
      for (let index = 0; index < items.length; index++) {
        if (answer.images.length >= MAX_IMAGES) break;
        const item = items[index];
        const source = typeof item === "object" && item !== null ? (item as { src?: string }).src : null;
        const saved = await saveImage(source ?? null, finalUrl, directory, index + 1);
        if (saved) answer.images.push(saved);
      }
      const body = decodeImage(document.screenshot);
      if (body) {
        const full = path.join(directory, "screenshot.png");
        writeFilePrivate(full, body);
        answer.screenshot = full;
      }
    } catch (error) {
      log(`fetch: could not write images: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
  return answer;
}

// ---------------------------------------------------------------------------
// argparse

interface Options {
  url: string;
  json: boolean;
  crawl4ai: boolean;
  images: boolean;
  query: string | null;
  out: string | null;
}

/** The parser and the help text read the same table, so a flag that is added
 * here cannot drift from a flag that is accepted. */
type ActionName = "help" | "json" | "crawl4ai" | "images" | "query" | "out";

interface Action {
  name: ActionName;
  flags: string[];
  metavar: string | null;
  help: string;
}

const ACTIONS: Action[] = [
  { name: "help", flags: ["-h", "--help"], metavar: null, help: "show this help message and exit" },
  { name: "json", flags: ["--json"], metavar: null, help: "print the fetch object" },
  {
    name: "crawl4ai",
    flags: ["--crawl4ai"],
    metavar: null,
    help: "render the page in Chromium instead of reading the HTML",
  },
  { name: "images", flags: ["--images"], metavar: null, help: "save a screenshot and images" },
  { name: "query", flags: ["--query"], metavar: "QUERY", help: "keep only the part that answers this" },
  {
    name: "out",
    flags: ["--out"],
    metavar: "OUT",
    help: "write artifacts here instead of a run directory, reused as-is",
  },
];

function invocation(action: Action): string {
  return action.flags.join(", ") + (action.metavar ? ` ${action.metavar}` : "");
}

/** textwrap.wrap with break_on_hyphens and break_long_words, the defaults
 * argparse formats help with. Pieces of a hyphenated word stay joined, which
 * is why "as-is" may break as "as-" / "is". */
function wrapText(text: string, width: number): string[] {
  const limit = Math.max(width, 1);
  const pieces: Array<{ text: string; spaceBefore: boolean }> = [];
  for (const [index, word] of text.split(/\s+/).filter(Boolean).entries()) {
    let first = true;
    for (const piece of word.split(/(?<=-)/).filter(Boolean)) {
      if (piece.length <= limit) {
        pieces.push({ text: piece, spaceBefore: first && index > 0 });
        first = false;
        continue;
      }
      // break_long_words: cut the piece into limit-sized runs.
      let rest = piece;
      while (rest.length > 0) {
        pieces.push({ text: rest.slice(0, limit), spaceBefore: first && index > 0 });
        first = false;
        rest = rest.slice(limit);
      }
    }
  }
  const lines: string[] = [];
  let line = "";
  for (const piece of pieces) {
    const needSpace = piece.spaceBefore && line.length > 0;
    if (line.length > 0 && line.length + (needSpace ? 1 : 0) + piece.text.length > limit) {
      lines.push(line);
      line = piece.text;
      continue;
    }
    line += (needSpace ? " " : "") + piece.text;
  }
  if (line.length > 0) lines.push(line);
  return lines;
}

function usageText(width: number): string {
  const textWidth = Math.max(width - 2, 11);
  const prefix = "usage: ";
  const prog = "fetch";
  // argparse shows one option string per action in the usage line: the first.
  const optional = ACTIONS.map((action) =>
    action.metavar ? `[${action.flags[0]} ${action.metavar}]` : `[${action.flags[0]}]`,
  );
  const positional = ["url"];
  const fill = (parts: string[], indent: string, withPrefix: boolean): string[] => {
    const lines: string[] = [];
    let line: string[] = [];
    let lineLength = withPrefix ? prefix.length - 1 : indent.length - 1;
    for (const part of parts) {
      if (lineLength + 1 + part.length > textWidth && line.length > 0) {
        lines.push(indent + line.join(" "));
        line = [];
        lineLength = indent.length - 1;
      }
      line.push(part);
      lineLength += 1 + part.length;
    }
    if (line.length > 0) lines.push(indent + line.join(" "));
    return lines;
  };
  const whole = [prog, ...optional, ...positional].join(" ");
  // argparse only wraps when the whole usage is wider than the terminal, and
  // then it fills the positionals as their own run.
  if (prefix.length + whole.length <= textWidth) return prefix + whole;
  let lines: string[];
  if (prefix.length + prog.length <= 0.75 * textWidth) {
    const indent = " ".repeat(prefix.length + prog.length + 1);
    lines = fill([prog, ...optional], indent, true);
    lines[0] = lines[0]!.slice(indent.length);
    lines.push(...fill(positional, indent, false));
  } else {
    const indent = " ".repeat(prefix.length);
    lines = [prog, ...fill(optional, indent, false), ...fill(positional, indent, false)];
  }
  return prefix + lines.join("\n");
}

function usageAndError(width: number, message: string): string {
  return `${usageText(width)}\nfetch: error: ${message}`;
}

function helpText(width: number): string {
  const textWidth = Math.max(width - 2, 11);
  const out: string[] = [usageText(width), ""];
  out.push(...wrapText(DESCRIPTION, textWidth));
  out.push("", "positional arguments:", "  url");
  out.push("", "options:");
  const headers = ACTIONS.map(invocation);
  const actionMaxLength = Math.max(...headers.map((header) => header.length)) + 2;
  // argparse narrows the help column with the terminal: max_help_position is
  // min(24, width - 20), floored at the indent increment.
  const maxHelpPosition = Math.min(24, Math.max(textWidth - 20, 4));
  const helpPosition = Math.min(actionMaxLength + 2, maxHelpPosition);
  const helpWidth = Math.max(textWidth - helpPosition, 11);
  const actionWidth = helpPosition - 2 - 2;
  for (const [index, action] of ACTIONS.entries()) {
    const header = headers[index]!;
    const indent = "  ";
    if (!action.help) {
      out.push(indent + header);
      continue;
    }
    if (header.length <= actionWidth) {
      const lines = wrapText(action.help, helpWidth);
      const head = indent + header.padEnd(actionWidth) + "  ";
      out.push(head + (lines[0] ?? ""));
      const pad = " ".repeat(helpPosition);
      for (const line of lines.slice(1)) out.push(pad + line);
    } else {
      out.push(indent + header);
      const pad = " ".repeat(helpPosition);
      for (const line of wrapText(action.help, helpWidth)) out.push(pad + line);
    }
  }
  return out.join("\n");
}

const LONG_FLAGS = new Map<string, Action>();
for (const action of ACTIONS) {
  for (const flag of action.flags) if (flag.startsWith("--")) LONG_FLAGS.set(flag, action);
}

function resolveLong(name: string): Action | null {
  const exact = LONG_FLAGS.get(name);
  if (exact) return exact;
  const matches = [...LONG_FLAGS.keys()].filter((flag) => flag.startsWith(name));
  if (matches.length === 1) return LONG_FLAGS.get(matches[0]!)!;
  return null;
}

type ParseResult = { kind: "ok"; options: Options } | { kind: "help"; text: string } | { kind: "error"; text: string };

function parseArgs(argv: string[], width: number): ParseResult {
  const options: Options = { url: "", json: false, crawl4ai: false, images: false, query: null, out: null };
  const positionals: string[] = [];
  const unknown: string[] = [];
  let index = 0;
  let onlyPositionals = false;
  while (index < argv.length) {
    const arg = argv[index]!;
    if (onlyPositionals) {
      positionals.push(arg);
      index++;
      continue;
    }
    if (arg === "--") {
      onlyPositionals = true;
      index++;
      continue;
    }
    if (arg === "-h" || arg === "--help") return { kind: "help", text: helpText(width) };
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const name = equals < 0 ? arg : arg.slice(0, equals);
      const action = resolveLong(name);
      if (!action) {
        unknown.push(arg);
        index++;
        continue;
      }
      const canonical = action.flags.find((flag) => flag.startsWith("--"))!;
      if (action.metavar === null) {
        if (equals >= 0) {
          return {
            kind: "error",
            text: usageAndError(
              width,
              `argument ${canonical}: ignored explicit argument '${arg.slice(equals + 1)}'`,
            ),
          };
        }
        if (action.name === "json") options.json = true;
        else if (action.name === "crawl4ai") options.crawl4ai = true;
        else if (action.name === "images") options.images = true;
        index++;
        continue;
      }
      let value: string;
      if (equals >= 0) {
        value = arg.slice(equals + 1);
        index++;
      } else {
        const next = argv[index + 1];
        const optionLike = next !== undefined && next.length > 1 && next.startsWith("-") && !/^-\d/.test(next);
        if (next === undefined || optionLike) {
          return { kind: "error", text: usageAndError(width, `argument ${canonical}: expected one argument`) };
        }
        value = next;
        index += 2;
      }
      if (action.name === "query") options.query = value;
      else options.out = value;
      continue;
    }
    if (/^-\d/.test(arg) || arg === "-") {
      positionals.push(arg);
      index++;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      unknown.push(arg);
      index++;
      continue;
    }
    positionals.push(arg);
    index++;
  }
  if (positionals.length === 0) {
    return { kind: "error", text: usageAndError(width, "the following arguments are required: url") };
  }
  options.url = positionals[0]!;
  if (positionals.length > 1) unknown.push(...positionals.slice(1));
  if (unknown.length > 0) {
    return { kind: "error", text: usageAndError(width, `unrecognized arguments: ${unknown.join(" ")}`) };
  }
  return { kind: "ok", options };
}

// ---------------------------------------------------------------------------
// json.dumps as Python writes it.

function pythonString(text: string): string {
  let out = '"';
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (char === '"') out += '\\"';
    else if (char === "\\") out += "\\\\";
    else if (char === "\n") out += "\\n";
    else if (char === "\r") out += "\\r";
    else if (char === "\t") out += "\\t";
    else if (char === "\b") out += "\\b";
    else if (char === "\f") out += "\\f";
    else if (code < 0x20 || code > 0x7e) {
      for (let i = 0; i < char.length; i++) {
        out += "\\u" + char.charCodeAt(i).toString(16).padStart(4, "0");
      }
    } else out += char;
  }
  return out + '"';
}

function pythonJson(value: unknown, indent: number | null = null, level = 0): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return pythonString(value);
  const pad = indent === null ? "" : " ".repeat(indent * (level + 1));
  const closePad = indent === null ? "" : " ".repeat(indent * level);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const items = value.map((item) => pythonJson(item, indent, level + 1));
    if (indent === null) return "[" + items.join(", ") + "]";
    return "[\n" + items.map((item) => pad + item).join(",\n") + "\n" + closePad + "]";
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) return "{}";
  const items = keys.map(
    (key) => pythonString(key) + ": " + pythonJson(record[key], indent, level + 1),
  );
  if (indent === null) return "{" + items.join(", ") + "}";
  return "{\n" + items.map((item) => pad + item).join(",\n") + "\n" + closePad + "}";
}

// ---------------------------------------------------------------------------
// The command.

export const fetchTool: ToolDef = {
  name: "fetch",
  description: DESCRIPTION,
  usage: USAGE,
  helpThroughRun: true,
  // A fallback for a caller that asks for help without a terminal width; the
  // route agents take is run(), which formats for the width it was given.
  help: () => helpText(80),
  run: async (args: string[], ctx?: ToolContext): Promise<ToolReply> => {
    const width = ctx?.width && ctx.width > 0 ? ctx.width : 80;
    const parsed = parseArgs(args, width);
    if (parsed.kind === "help") return { ok: true, text: parsed.text };
    if (parsed.kind === "error") return { ok: false, error: parsed.text, exitCode: 2 };
    const options = parsed.options;
    if (options.images && !options.crawl4ai) {
      return {
        ok: false,
        error: usageAndError(width, "--images needs --crawl4ai, because only the browser takes a screenshot"),
        exitCode: 2,
      };
    }
    if (!options.url.startsWith("http://") && !options.url.startsWith("https://")) {
      return { ok: false, error: usageAndError(width, "url must be an absolute http or https URL"), exitCode: 2 };
    }
    if (!(await isPublic(options.url))) {
      return {
        ok: false,
        error: usageAndError(
          width,
          "url must be a public http or https address (it did not resolve, or resolved to a private one)",
        ),
        exitCode: 2,
      };
    }
    const query = options.query && options.query.trim() ? options.query.trim() : null;
    let directory: string | null = null;
    let stderr = "";
    const log: Sink = (text) => {
      stderr += text;
    };
    let answer: Answer;
    try {
      directory = newRun(options.out);
      answer = await fetchAnswer(options, query, directory, log);
    } catch (error) {
      if (directory && !options.out) fs.rmSync(directory, { recursive: true, force: true });
      const message =
        error instanceof FetchFailed
          ? error.message
          : cleanError(`${error instanceof Error ? error.name : "Error"}: ${error instanceof Error ? error.message : String(error)}`);
      if (!(error instanceof FetchFailed) && process.env.FETCH_DEBUG) {
        log(
          `fetch: raw error: ${error instanceof Error ? error.name : "Error"}: ` +
            `${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
      const stdout = options.json ? pythonJson({ error: message }) + "\n" : "";
      return { ok: false, text: stdout, error: `${stderr}fetch: ${message}`, exitCode: 1 };
    }

    if (answer.llm_error) log(`fetch: ${answer.llm_error}\n`);
    let stdout: string;
    if (options.json) {
      stdout = pythonJson(answer, 1) + "\n";
    } else {
      stdout = answer.text ? answer.text + "\n" : "";
      if (options.images) {
        if (answer.screenshot) stderr += `screenshot: ${answer.screenshot}\n`;
        for (const image of answer.images) stderr += `image: ${image}\n`;
      }
    }
    return { ok: true, text: stdout, ...(stderr ? { error: stderr } : {}), exitCode: 0 };
  },
};
