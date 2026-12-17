/** playwright - drive a browser through the playwright-cli binary, one
 * command per call, with named sessions that stay open between calls.
 * Exports playwrightTool.
 *
 * Verbs: open <url>, goto <url>, snapshot [ref], click <ref>,
 * type <ref> <text> (the CLI fill command), screenshot [--full-page],
 * eval <code>, show [--port N] [--host H], list, close. Every verb but
 * show takes --session NAME before the verb or as the last arguments,
 * and the wrapper always passes it to the CLI as one -s=<name> word.
 *
 * The CLI stdout, stderr and status pass through untouched, with the
 * spawn mapping the other passthrough tools use: a timeout reads
 * `playwright-cli timed out after N seconds` and a spawn that never
 * started reads `<binary> did not start: <cause>`. Screenshot writes
 * the png at a wrapper-chosen path under PLAYWRIGHT_SCREENSHOT_DIR (else
 * ${cwd}/.tmp/playwright), refuses bytes without the png signature, and
 * returns the bytes as a base64 image beside the path line, the way the
 * removed see tool did. Show spawns the dashboard detached and returns
 * its URL at once, since --port mode is a blocking server.
 *
 * Binary resolution: PLAYWRIGHT_CLI_BIN names the binary when set, else
 * `playwright-cli` on PATH. PLAYWRIGHT_TIMEOUT overrides the 60 second
 * timeout in seconds. PLAYWRIGHT_CLI_EXECUTABLE_PATH, when set, is passed
 * to the CLI as PLAYWRIGHT_MCP_EXECUTABLE_PATH, so the service wrapper
 * can point open at a nixpkgs Chromium and no browser downloads. Stdin
 * is refused: a call carries its arguments or it carries nothing.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { ToolDef, ToolReply } from "./service.ts";

const USAGE =
  "playwright [--session NAME] <open|goto|snapshot|click|type|screenshot|eval|show|list|close> [ARGS...]";

const MODULE_HELP = [
  "Drive a browser through playwright-cli. One command per call.",
  "Sessions stay open between calls. Pass --session NAME before the verb, or as the last arguments; the default session is default.",
  "Verbs: open <url>, goto <url>, snapshot [ref], click <ref>, type <ref> <text>, screenshot [--full-page], eval <code>, show [--port N] [--host H], list, close.",
  "Screenshot returns the png image inline beside a short text line with its local path and size.",
  "Show starts the dashboard detached and returns its URL. Default port 9223, default host 127.0.0.1, or PLAYWRIGHT_CLI_SHOW_HOST.",
  "Stdin is refused. Pass everything as arguments.",
].join("\n");

const KNOWN_VERBS = new Set([
  "open",
  "goto",
  "snapshot",
  "click",
  "type",
  "screenshot",
  "eval",
  "show",
  "list",
  "close",
]);

const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The CLI binary: PLAYWRIGHT_CLI_BIN when set, else playwright-cli. */
function cliBin(): string {
  return (process.env.PLAYWRIGHT_CLI_BIN ?? "").trim() || "playwright-cli";
}

/** Timeout in milliseconds, or -1 when PLAYWRIGHT_TIMEOUT names no
 * positive number of seconds. The default is 60 seconds. */
function playwrightTimeoutMs(): number {
  const raw = (process.env.PLAYWRIGHT_TIMEOUT ?? "").trim();
  if (!raw) return 60000;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || !(seconds > 0)) return -1;
  return Math.round(seconds * 1000);
}

/** The child environment: ours, with the wrapper browser executable
 * mapped onto the name the CLI itself reads. */
function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const executable = (process.env.PLAYWRIGHT_CLI_EXECUTABLE_PATH ?? "").trim();
  if (executable) env.PLAYWRIGHT_MCP_EXECUTABLE_PATH = executable;
  return env;
}

/** The session name from a --session word pair or --session=word, both
 * returned as the refusal when the name is not a safe single word. */
function sessionName(value: string): string | { refusal: string } {
  if (!SESSION_RE.test(value)) {
    return {
      refusal: `playwright: bad session name ${JSON.stringify(value)}; use letters, digits, dot, underscore or dash, starting with a letter or digit`,
    };
  }
  return value;
}

interface Parsed {
  session: string;
  verb: string;
  rest: string[];
}

/** Pull --session from the head (before the verb) or the tail (the last
 * one or two words), so a type payload or eval code in the middle is
 * never mistaken for the flag. Returns the refusal text on bad input. */
function parseSession(args: string[]): Parsed | { refusal: string } {
  let session = "default";
  let words = [...args];
  const take = (): string | { refusal: string } | null => {
    const head = words[0] ?? "";
    if (head === "--session") {
      const value = words[1];
      if (value === undefined) return { refusal: `playwright: --session needs a name; usage: ${USAGE}` };
      words = words.slice(2);
      return sessionName(value);
    }
    if (head.startsWith("--session=")) {
      words = words.slice(1);
      return sessionName(head.slice("--session=".length));
    }
    const tail = words[words.length - 1] ?? "";
    if (tail === "--session") {
      return { refusal: `playwright: --session needs a name; usage: ${USAGE}` };
    }
    if (tail.startsWith("--session=")) {
      words = words.slice(0, -1);
      return sessionName(tail.slice("--session=".length));
    }
    if (words[words.length - 2] === "--session") {
      const value = tail;
      words = words.slice(0, -2);
      return sessionName(value);
    }
    return null;
  };
  // Head first, then tail, so either position works and neither eats
  // a type or eval payload in between.
  const fromHead = take();
  if (fromHead && typeof fromHead === "object") return fromHead;
  if (typeof fromHead === "string") session = fromHead;
  const fromTail = take();
  if (fromTail && typeof fromTail === "object") return fromTail;
  if (typeof fromTail === "string") session = fromTail;
  const verb = words[0];
  if (verb === undefined) return { refusal: `playwright: missing verb; usage: ${USAGE}` };
  if (!KNOWN_VERBS.has(verb)) {
    return { refusal: `playwright: unknown verb ${JSON.stringify(verb)}; usage: ${USAGE}` };
  }
  return { session, verb, rest: words.slice(1) };
}

/** The refusal when a word that must not read as a CLI flag starts with
 * a dash or is empty, else null. Spawning uses no shell, so this only
 * stops argv words from being read as flags by the CLI itself. */
function flagWord(word: string | undefined, what: string): string | null {
  if (word === undefined || word === "") {
    return `playwright: ${what} is required; usage: ${USAGE}`;
  }
  if (word.startsWith("-")) {
    return `playwright: ${what} ${JSON.stringify(word)} reads as a flag; usage: ${USAGE}`;
  }
  return null;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Local time as yyyymmdd-hhmmss, for the screenshot file name. */
function timestamp(when: Date): string {
  return (
    `${when.getFullYear()}${pad2(when.getMonth() + 1)}${pad2(when.getDate())}` +
    `-${pad2(when.getHours())}${pad2(when.getMinutes())}${pad2(when.getSeconds())}`
  );
}

function screenshotDir(cwd?: string): string {
  const override = (process.env.PLAYWRIGHT_SCREENSHOT_DIR ?? "").trim();
  if (override) return override;
  return path.join(cwd || process.cwd(), ".tmp", "playwright");
}

/** True when bytes start with the png signature. */
function hasPngSignature(bytes: Buffer): boolean {
  return (
    bytes.length >= PNG_SIGNATURE.length &&
    bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  );
}

interface SpawnOutcome {
  status: number | null;
  text: string;
  errorText: string;
  spawnError?: string;
}

/** Run the CLI once, synchronously, with the shared timeout and the
 * spawn error mapping the passthrough tools use. */
function runCli(argv: string[], timeoutMs: number): SpawnOutcome {
  const probe = spawnSync(cliBin(), argv, {
    encoding: "utf-8",
    timeout: timeoutMs,
    env: childEnv(),
    maxBuffer: 64 * 1024 * 1024,
  });
  if (probe.error) {
    const cause = probe.error as NodeJS.ErrnoException;
    const spawnError =
      cause.code === "ETIMEDOUT"
        ? `playwright-cli timed out after ${timeoutMs / 1000} seconds`
        : `${cliBin()} did not start: ${cause.message}`;
    return { status: probe.status, text: probe.stdout || "", errorText: probe.stderr || "", spawnError };
  }
  return { status: probe.status, text: probe.stdout || "", errorText: probe.stderr || "" };
}

/** The passthrough reply for one finished CLI run. */
function passthrough(outcome: SpawnOutcome): ToolReply {
  if (outcome.spawnError) return { ok: false, error: outcome.spawnError, exitCode: 1 };
  return {
    ok: outcome.status === 0,
    text: outcome.text || undefined,
    error:
      outcome.status === 0
        ? undefined
        : outcome.errorText || outcome.text || `playwright-cli exited with status ${outcome.status}`,
    exitCode: outcome.status ?? 1,
  };
}

/** Help from the binary when it answers, else the module text alone. */
function binaryHelp(limit: number): string {
  const probe = runCli(["--help"], Math.min(limit, 15000));
  const text = probe.text.trim();
  if (!probe.spawnError && probe.status === 0 && text) return text;
  return "";
}

function helpText(): string {
  const limit = playwrightTimeoutMs();
  const fromBinary = binaryHelp(limit > 0 ? limit : 15000);
  return `usage: ${USAGE}\n\n${MODULE_HELP}${fromBinary ? `\n\n${fromBinary}` : ""}`;
}

/** Wait briefly for a detached dashboard: it exits fast when it cannot
 * start, and it stays up when it can. Resolves true when the child
 * exited inside the window. */
function waitForExit(child: ReturnType<typeof spawn>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: boolean) => {
      if (!done) {
        done = true;
        resolve(value);
      }
    };
    child.once("exit", () => finish(true));
    child.once("error", () => finish(true));
    setTimeout(() => finish(false), ms).unref();
  });
}

/** One TCP connect attempt, for the dashboard poll. */
function portOpen(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    const finish = (value: boolean) => {
      sock.destroy();
      resolve(value);
    };
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
    sock.setTimeout(300, () => finish(false));
  });
}

/** Start the dashboard detached and answer with its URL. The CLI
 * dashboard server blocks, so it cannot go through runCli. */
async function runShow(rest: string[]): Promise<ToolReply> {
  let port = 9223;
  let host = (process.env.PLAYWRIGHT_CLI_SHOW_HOST ?? "").trim() || "127.0.0.1";
  for (let at = 0; at < rest.length; at++) {
    const flag = rest[at]!;
    if (flag === "--port" || flag.startsWith("--port=")) {
      const value = flag === "--port" ? rest[++at] : flag.slice("--port=".length);
      const parsed = Number(value);
      if (value === undefined || !Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        return { ok: false, error: `playwright: bad --port ${JSON.stringify(value ?? "")}; usage: ${USAGE}`, exitCode: 1 };
      }
      port = parsed;
    } else if (flag === "--host" || flag.startsWith("--host=")) {
      const value = flag === "--host" ? rest[++at] : flag.slice("--host=".length);
      if (!value) {
        return { ok: false, error: `playwright: --host needs a value; usage: ${USAGE}`, exitCode: 1 };
      }
      host = value;
    } else {
      return { ok: false, error: `playwright: unknown show argument ${JSON.stringify(flag)}; usage: ${USAGE}`, exitCode: 1 };
    }
  }
  const argv = ["show", `--port=${port}`, `--host=${host}`];
  const child = spawn(cliBin(), argv, {
    detached: true,
    stdio: "ignore",
    env: childEnv(),
  });
  child.on("error", () => undefined);
  const exited = await waitForExit(child, 1200);
  if (!exited) {
    // Still running after the window: the server is up or starting.
    // Poll the port briefly so a caller can read the URL back at once.
    const probeHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    for (let attempt = 0; attempt < 10; attempt++) {
      if (await portOpen(probeHost, port)) break;
      await new Promise((resolve) => setTimeout(resolve, 200).unref());
    }
    child.unref();
  }
  const shownHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return {
    ok: true,
    text: `playwright dashboard: http://${shownHost}:${port}`,
    exitCode: 0,
  };
}

export const playwrightTool: ToolDef = {
  name: "playwright",
  description: "Drive a browser through playwright-cli in named sessions.",
  usage: USAGE,
  help: () => helpText(),
  run: async (args: string[], ctx) => {
    if (args.length === 0) return { ok: true, text: helpText(), exitCode: 0 };
    if (ctx?.stdin !== undefined) {
      return { ok: false, error: "playwright: stdin is refused; pass everything as arguments", exitCode: 1 };
    }
    const parsed = parseSession(args);
    if ("refusal" in parsed) return { ok: false, error: parsed.refusal, exitCode: 1 };
    const limit = playwrightTimeoutMs();
    if (limit < 0) {
      return {
        ok: false,
        error: `playwright: bad PLAYWRIGHT_TIMEOUT ${JSON.stringify(process.env.PLAYWRIGHT_TIMEOUT ?? "")}`,
        exitCode: 1,
      };
    }
    const { session, verb, rest } = parsed;
    const sessionArg = `-s=${session}`;

    if (verb === "show") {
      if (session !== "default" && args.some((word) => word === "--session" || word.startsWith("--session="))) {
        return { ok: false, error: `playwright: show takes no --session; usage: ${USAGE}`, exitCode: 1 };
      }
      return runShow(rest);
    }

    if (verb === "open" || verb === "goto") {
      const refused = flagWord(rest[0], `${verb} url`);
      if (rest.length > 1) {
        return { ok: false, error: `playwright: ${verb} takes one url; usage: ${USAGE}`, exitCode: 1 };
      }
      if (refused) return { ok: false, error: refused, exitCode: 1 };
      return passthrough(runCli([sessionArg, verb, rest[0]!], limit));
    }

    if (verb === "snapshot") {
      if (rest.length > 1) {
        return { ok: false, error: `playwright: snapshot takes at most one ref; usage: ${USAGE}`, exitCode: 1 };
      }
      if (rest.length === 1) {
        const refused = flagWord(rest[0], "snapshot ref");
        if (refused) return { ok: false, error: refused, exitCode: 1 };
      }
      return passthrough(runCli([sessionArg, "snapshot", ...rest], limit));
    }

    if (verb === "click") {
      if (rest.length !== 1) {
        return { ok: false, error: `playwright: click takes one ref; usage: ${USAGE}`, exitCode: 1 };
      }
      const refused = flagWord(rest[0], "click ref");
      if (refused) return { ok: false, error: refused, exitCode: 1 };
      return passthrough(runCli([sessionArg, "click", rest[0]!], limit));
    }

    if (verb === "type") {
      if (rest.length < 2) {
        return { ok: false, error: `playwright: type takes a ref and text; usage: ${USAGE}`, exitCode: 1 };
      }
      const refused = flagWord(rest[0], "type ref");
      if (refused) return { ok: false, error: refused, exitCode: 1 };
      const text = rest.slice(1).join(" ");
      if (!text) {
        return { ok: false, error: `playwright: type text is required; usage: ${USAGE}`, exitCode: 1 };
      }
      if (text.startsWith("-")) {
        return { ok: false, error: `playwright: type text ${JSON.stringify(text)} reads as a flag; usage: ${USAGE}`, exitCode: 1 };
      }
      return passthrough(runCli([sessionArg, "fill", rest[0]!, text], limit));
    }

    if (verb === "screenshot") {
      let fullPage = false;
      for (const flag of rest) {
        if (flag === "--full-page") fullPage = true;
        else {
          return { ok: false, error: `playwright: unknown screenshot argument ${JSON.stringify(flag)}; usage: ${USAGE}`, exitCode: 1 };
        }
      }
      const dir = screenshotDir(ctx?.cwd);
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, error: `playwright: cannot create ${dir}: ${message}`, exitCode: 1 };
      }
      const localPath = path.join(dir, `screenshot-${timestamp(new Date())}-${process.pid}.png`);
      const argv = [sessionArg, "screenshot", `--filename=${localPath}`];
      if (fullPage) argv.push("--full-page");
      const outcome = runCli(argv, limit);
      if (outcome.spawnError || outcome.status !== 0) return passthrough(outcome);
      let bytes: Buffer;
      try {
        bytes = fs.readFileSync(localPath);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          error: `playwright: screenshot reported success but ${localPath} cannot be read: ${message}`,
          exitCode: 1,
        };
      }
      if (!hasPngSignature(bytes)) {
        try {
          fs.unlinkSync(localPath);
        } catch {
          // The refusal below is the answer either way.
        }
        return {
          ok: false,
          error: `playwright: ${localPath} is not a png (bad png signature, ${bytes.length} bytes)`,
          exitCode: 1,
        };
      }
      return {
        ok: true,
        text: `${localPath} (${bytes.length} bytes)`,
        exitCode: 0,
        image: { data: bytes.toString("base64"), mimeType: "image/png" },
      };
    }

    if (verb === "eval") {
      if (rest.length === 0) {
        return { ok: false, error: `playwright: eval takes code; usage: ${USAGE}`, exitCode: 1 };
      }
      const code = rest.join(" ");
      if (!code.trim()) {
        return { ok: false, error: `playwright: eval code is required; usage: ${USAGE}`, exitCode: 1 };
      }
      return passthrough(runCli([sessionArg, "eval", code], limit));
    }

    if (verb === "list" || verb === "close") {
      if (rest.length > 0) {
        return { ok: false, error: `playwright: ${verb} takes no arguments; usage: ${USAGE}`, exitCode: 1 };
      }
      return passthrough(runCli(verb === "list" ? ["list"] : [sessionArg, "close"], limit));
    }

    return { ok: false, error: `playwright: unknown verb ${JSON.stringify(verb)}; usage: ${USAGE}`, exitCode: 1 };
  },
};
