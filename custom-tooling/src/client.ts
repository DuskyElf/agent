/** Client for the custom-tooling service socket: send one command line,
 * read one JSON reply line. Exports ToolReply, quoteArgument, socketPath
 * and sendCommand.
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

/** Parse one service reply off the wire. The reply crosses a socket, so
 * it is unknown until this function checks it. Returns null for anything
 * that is not a reply object with a boolean ok. Optional fields join the
 * result only when they arrive with the right shape. */
function parseToolReply(value: unknown): ToolReply | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.ok !== "boolean") return null;
  const reply: ToolReply = { ok: record.ok };
  if (typeof record.text === "string") reply.text = record.text;
  if (typeof record.error === "string") reply.error = record.error;
  if (typeof record.exitCode === "number") reply.exitCode = record.exitCode;
  const image = record.image;
  if (typeof image === "object" && image !== null) {
    const imageRecord = image as Record<string, unknown>;
    if (typeof imageRecord.data === "string" && typeof imageRecord.mimeType === "string") {
      reply.image = { data: imageRecord.data, mimeType: imageRecord.mimeType };
    }
  }
  return reply;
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
      sock.write(
        JSON.stringify({
          command,
          ...(stdin === undefined ? {} : { stdin }),
          ...(width === undefined ? {} : { width }),
          ...(cwd === undefined ? {} : { cwd }),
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
        const parsed: unknown = JSON.parse(buffer.slice(0, at));
        const reply = parseToolReply(parsed);
        if (reply === null) {
          reject(new Error("the service sent a bad reply"));
          return;
        }
        resolve(reply);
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
