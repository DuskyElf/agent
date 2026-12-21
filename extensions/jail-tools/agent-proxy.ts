/**
 * Host ssh-agent logging proxy for jail-tools.
 *
 * A guest connects to the proxy socket bound into the jail at
 * /run/jail-tools/agent.sock. The proxy opens one upstream connection per
 * guest connection to the real agent socket, which stays host-side only
 * and is never bound into the guest. Only the guest-to-upstream direction
 * is framed: ssh-agent messages are a 4 byte big-endian length, then that
 * many payload bytes, the first of which is the message type. Sign
 * requests (type 13) are logged with the key fingerprint before they are
 * forwarded. The upstream-to-guest direction is piped untouched and is
 * never parsed.
 *
 * Fail closed: a sign request is forwarded only after its log line has
 * been appended synchronously. If the append fails, the guest and
 * upstream connections are destroyed, the upstream never sees the
 * request, and the onLogFailure callback reports the failure host side.
 * Messages over the length cap fail closed for every type: both
 * connections are destroyed and nothing is written upstream, so an
 * oversize sign request can never reach the agent unlogged. Non-sign
 * messages under the cap are forwarded unchanged and log nothing.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { hostHomeDir } from "./permissions.ts";

export const AGENT_LOG_ENV = "JAIL_TOOLS_AGENT_LOG";
export const SIGN_REQUEST_TYPE = 13;
export const MAX_AGENT_MESSAGE_BYTES = 16 * 1024 * 1024;
export const AGENT_LOG_ROTATE_BYTES = 1024 * 1024;

/** The agent sign log path. JAIL_TOOLS_AGENT_LOG overrides it, following
 * the shared agent socket override pattern, so tests can point it at a
 * temp file. The default sits under the home local state jail-tools
 * directory: XDG_STATE_HOME or ~/.local/state, plus jail-tools. */
export function defaultAgentLogPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[AGENT_LOG_ENV];
  if (override) return override;
  const stateHome = env.XDG_STATE_HOME || path.join(hostHomeDir(), ".local", "state");
  return path.join(stateHome, "jail-tools", "agent-sign.log");
}

/** The ssh-keygen fingerprint of one key blob: SHA256: plus the base64
 * sha256 of the blob with padding stripped, the format ssh-keygen -lf
 * and ssh-add -L print. */
export function fingerprintForKeyBlob(blob: Buffer): string {
  const digest = crypto.createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
  return `SHA256:${digest}`;
}

/** Parse a framed payload (the bytes after the length prefix, so payload
 * byte 0 is the message type). For a sign request the next field is the
 * key blob as a 4 byte length-prefixed string, and its fingerprint is
 * the first string payload. A malformed short sign request yields a null
 * fingerprint and never throws, so the caller can log the type only. */
export function parseAgentMessage(payload: Buffer): { type: number | null; fingerprint: string | null } {
  if (payload.length === 0) return { type: null, fingerprint: null };
  const type = payload[0] as number;
  if (type !== SIGN_REQUEST_TYPE) return { type, fingerprint: null };
  if (payload.length < 5) return { type, fingerprint: null };
  const blobLen = payload.readUInt32BE(1);
  if (payload.length < 5 + blobLen) return { type, fingerprint: null };
  return { type, fingerprint: fingerprintForKeyBlob(payload.subarray(5, 5 + blobLen)) };
}

/** Synchronous append-only sign log. One JSON line per sign request. The
 * directory is created 0700 and the file 0600. Rotation happens once at
 * 1 MiB to a single .1 backup. Every failure throws, so the caller can
 * fail closed; nothing here swallows an error into the same log. */
export class AgentLogWriter {
  readonly logPath: string;

  constructor(logPath: string) {
    this.logPath = logPath;
  }

  append(line: string): void {
    const dir = path.dirname(this.logPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* the directory may be a test temp dir the caller owns outright */
    }
    const bytes = Buffer.byteLength(line, "utf8");
    let size = 0;
    try {
      size = fs.statSync(this.logPath).size;
    } catch {
      size = 0;
    }
    if (size > 0 && size + bytes > AGENT_LOG_ROTATE_BYTES) {
      const backupPath = `${this.logPath}.1`;
      fs.renameSync(this.logPath, backupPath);
      fs.chmodSync(backupPath, 0o600);
    }
    fs.appendFileSync(this.logPath, line, { encoding: "utf8", mode: 0o600 });
    // The appendFileSync mode applies only at creation, so tighten a
    // pre-existing file on every append. A failure here throws and
    // fails closed, blocking the sign like any other append failure.
    fs.chmodSync(this.logPath, 0o600);
  }
}

export interface AgentProxyOptions {
  listenPath: string;
  upstreamPath: string;
  logWriter: AgentLogWriter;
  agentMode: string;
  profileKey: string;
  hostCwd: string;
  runtimeDirBasename: string;
  orcaAgentSessionId?: string | null;
  onLogFailure?: (error: Error) => void;
  maxMessageBytes?: number;
}

export interface AgentProxy {
  listenPath: string;
  close(): Promise<void>;
}

/** Start the proxy listener at listenPath. Resolves once listening and
 * rejects on a listen failure, so the caller can fail startup loud. */
export function startAgentProxy(options: AgentProxyOptions): Promise<AgentProxy> {
  const maxBytes = options.maxMessageBytes ?? MAX_AGENT_MESSAGE_BYTES;
  const orcaAgentSessionId = options.orcaAgentSessionId ?? process.env.ORCA_AGENT_SESSION_ID ?? null;
  const liveSockets = new Set<net.Socket>();

  const server = net.createServer((guest) => {
    liveSockets.add(guest);
    const upstream = net.createConnection({ path: options.upstreamPath });
    liveSockets.add(upstream);
    const drop = () => {
      guest.destroy();
      upstream.destroy();
    };
    guest.on("error", drop);
    guest.on("close", () => {
      liveSockets.delete(guest);
      upstream.destroy();
    });
    upstream.on("error", drop);
    upstream.on("close", () => {
      liveSockets.delete(upstream);
      guest.destroy();
    });
    // The upstream direction is piped untouched and never parsed.
    upstream.on("data", (chunk: Buffer) => {
      guest.write(chunk);
    });

    // Guest-to-upstream framing state for this one connection.
    let headerParts: Buffer[] = [];
    let headerLen = 0;
    let messageLen: number | null = null;
    let payloadParts: Buffer[] = [];
    let payloadHave = 0;

    function failClosed(error: Error): void {
      try {
        options.onLogFailure?.(error);
      } catch {
        /* the reporting seam must not mask the block itself */
      }
      drop();
    }

    function forwardMessage(payload: Buffer): boolean {
      const parsed = parseAgentMessage(payload);
      if (parsed.type !== SIGN_REQUEST_TYPE) {
        const header = Buffer.alloc(4);
        header.writeUInt32BE(payload.length, 0);
        upstream.write(header);
        if (payload.length > 0) upstream.write(payload);
        return true;
      }
      const record: Record<string, unknown> = {
        time: new Date().toISOString(),
        type: parsed.type,
        agentMode: options.agentMode,
        profileKey: options.profileKey,
        hostCwd: options.hostCwd,
        runtimeDir: options.runtimeDirBasename,
      };
      if (parsed.fingerprint !== null) record.fingerprint = parsed.fingerprint;
      if (orcaAgentSessionId) record.orcaAgentSessionId = orcaAgentSessionId;
      try {
        options.logWriter.append(`${JSON.stringify(record)}\n`);
      } catch (error) {
        failClosed(error instanceof Error ? error : new Error(String(error)));
        return false;
      }
      const header = Buffer.alloc(4);
      header.writeUInt32BE(payload.length, 0);
      upstream.write(header);
      upstream.write(payload);
      return true;
    }

    guest.on("data", (chunk: Buffer) => {
      let offset = 0;
      while (offset < chunk.length) {
        if (messageLen === null) {
          const take = Math.min(4 - headerLen, chunk.length - offset);
          headerParts.push(chunk.subarray(offset, offset + take));
          headerLen += take;
          offset += take;
          if (headerLen < 4) break;
          const len = Buffer.concat(headerParts).readUInt32BE(0);
          headerParts = [];
          headerLen = 0;
          if (len > maxBytes) {
            // Fail closed on oversize for any type: nothing has been
            // written upstream for this message, and destroying both
            // connections keeps an oversize sign request from
            // reaching the agent unlogged.
            drop();
            return;
          }
          messageLen = len;
          payloadParts = [];
          payloadHave = 0;
          if (len === 0) {
            messageLen = null;
            if (!forwardMessage(Buffer.alloc(0))) return;
          }
          continue;
        }
        const take = Math.min(messageLen - payloadHave, chunk.length - offset);
        payloadParts.push(chunk.subarray(offset, offset + take));
        payloadHave += take;
        offset += take;
        if (payloadHave === messageLen) {
          const payload = Buffer.concat(payloadParts, payloadHave);
          payloadParts = [];
          payloadHave = 0;
          messageLen = null;
          if (!forwardMessage(payload)) return;
        }
      }
    });
  });

  return new Promise<AgentProxy>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    try {
      fs.rmSync(options.listenPath, { force: true });
    } catch {
      /* no stale socket */
    }
    server.listen(options.listenPath, () => {
      server.removeListener("error", onError);
      server.on("error", () => undefined);
      resolve({
        listenPath: options.listenPath,
        close: () =>
          new Promise<void>((done) => {
            for (const sock of liveSockets) sock.destroy();
            liveSockets.clear();
            server.close(() => done());
          }),
      });
    });
  });
}
