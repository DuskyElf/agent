/** Client for the custom-tooling service socket: send one command line,
 * read one JSON reply line. Exports ToolReply, quoteArgument, socketPath
 * and sendCommand. Only the named route values travel with a call, never
 * the whole environment; the service scopes them to one dispatch.
 */
import net from "node:net";
import os from "node:os";
import path from "node:path";

export interface ToolReply {
  ok: boolean;
  text?: string;
  error?: string;
  exitCode?: number;
  /** Image payload from a tool that returns one, as the service sent it.
   * The CLI prints text and error only, so a human caller reads the path
   * in the text. The Pi extension shows the image itself. */
  image?: { data: string; mimeType: string };
}

/** Quote one argv word so the service's shell-free split reads it back whole. */
export function quoteArgument(word: string): string {
  if (word.length > 0 && /^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replace(/'/g, `'"'"'`)}'`;
}

export function socketPath(): string {
  const dir =
    process.env.CUSTOM_TOOLING_STATE_DIR ||
    path.join(os.homedir(), ".pi", "agent", ".tmp", "custom-tooling");
  return path.join(dir, "custom-tooling.sock");
}

/**
 * The route's own environment, by name.
 *
 * A `bots notify` call through the client CLI is a separate process, so the
 * values the service set for that command (who wrote the message, which
 * message, what it replied to) live in this process and would be lost on the
 * way to the service. They are names, never the whole environment: the
 * service keeps its own.
 */
const ROUTE_ENV = [
  "DISCORD_CHANNEL",
  "DISCORD_MSG_ID",
  "DISCORD_AUTHOR",
  "DISCORD_REPLY_TO",
  "DISCORD_REPLY_TEXT",
  "DISCORD_MENTION",
];

// The calling thread's own identity and MCP session. `threads schedule` on
// the caller's own thread binds through that session, so the service needs
// the session the caller runs in, scoped to this one call. Only a threads
// call carries them.
const THREAD_ENV = ["T3CODE_THREAD_ID", "T3_MCP_URL", "T3_MCP_BEARER_TOKEN"];

// A webhook call proves its caller bot from the calling thread id alone,
// mapped through routes.json in the service. No MCP session travels.
const WEBHOOK_ENV = ["T3CODE_THREAD_ID"];

function routeEnv(command: string): Record<string, string> {
  const env: Record<string, string> = {};
  const names = /^custom-tooling\s+threads(?:\s|$)/.test(command)
    ? [...ROUTE_ENV, ...THREAD_ENV]
    : /^custom-tooling\s+webhook(?:\s|$)/.test(command)
      ? [...ROUTE_ENV, ...WEBHOOK_ENV]
      : ROUTE_ENV;
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/** Send one command to the service and read its one-line reply. */
export function sendCommand(
  command: string,
  stdin?: string,
  width?: number,
  timeoutMs = 45000,
  cwd?: string,
): Promise<ToolReply> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath());
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("timed out waiting for the service"));
    }, timeoutMs);
    let buffer = "";
    sock.on("connect", () => {
      const env = routeEnv(command);
      sock.write(
        JSON.stringify({
          command,
          ...(stdin === undefined ? {} : { stdin }),
          ...(width === undefined ? {} : { width }),
          ...(cwd === undefined ? {} : { cwd }),
          ...(Object.keys(env).length === 0 ? {} : { env }),
        }) + "\n",
      );
    });
    sock.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf-8");
      const at = buffer.indexOf("\n");
      if (at < 0) {
        if (buffer.length > 256 * 1024) {
          clearTimeout(timer);
          sock.destroy();
          reject(new Error("the service sent a reply past the size cap"));
        }
        return;
      }
      clearTimeout(timer);
      sock.end();
      try {
        const reply = JSON.parse(buffer.slice(0, at));
        if (typeof reply !== "object" || reply === null || typeof reply.ok !== "boolean") {
          reject(new Error("the service sent a bad reply"));
          return;
        }
        resolve(reply as ToolReply);
      } catch {
        reject(new Error("the service sent a bad reply"));
      }
    });
    sock.on("error", (error: Error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}
