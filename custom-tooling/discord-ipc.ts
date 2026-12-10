/**
 * The discord service socket, one request and one answer per connection.
 *
 * A port of the transport in tooling/discord.py: the state dir is
 * $DISCORD_STATE, the socket is ipc.sock there, and a service that is not
 * listening fails in about two seconds naming the unit that starts it. The
 * strings are the Python module's, because bots quote a refusal back word
 * for word.
 */

import net from "node:net";
import os from "node:os";
import path from "node:path";
import { oneLine } from "./py-text.ts";

const SERVICE_DOWN =
  "discord: service is down, start it with `systemctl --user start discord-heartbeat-bridge`";
const CONNECT_TIMEOUT_MS = 2000;
const REPLY_TIMEOUT_MS = 120000;

/** A dead service: the one case worth its own name. */
export class ServiceDown extends Error {}

/** `~` written by a person, in a path that goes to the filesystem. */
export function expandUser(raw: string): string {
  return raw.replace(/^~(?=$|\/)/, os.homedir());
}

/** The service's state dir: $DISCORD_STATE, else the real one. */
export function stateDir(): string {
  return expandUser(process.env.DISCORD_STATE || "~/.pi/agent/.tmp/discord");
}

function ipcPath(): string {
  return path.join(stateDir(), "ipc.sock");
}

/** The routing truth the service rereads on every request. */
export function routesPath(): string {
  return path.join(stateDir(), "routes.json");
}

/** The service's answer to one request, or a ServiceDown throw. */
export function exchange(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let connected = false;
    let replyTimeout: ReturnType<typeof setTimeout> | null = null;
    const sock = net.createConnection(ipcPath());
    const stop = () => {
      clearTimeout(connectTimer);
      if (replyTimeout) clearTimeout(replyTimeout);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      stop();
      try {
        sock.destroy();
      } catch {
        // Already gone.
      }
      reject(error);
    };
    const connectTimer = setTimeout(() => fail(new ServiceDown(SERVICE_DOWN)), CONNECT_TIMEOUT_MS);
    let buffer = "";
    sock.on("connect", () => {
      connected = true;
      clearTimeout(connectTimer);
      replyTimeout = setTimeout(
        () => fail(new ServiceDown("discord: the service stopped: timed out")),
        REPLY_TIMEOUT_MS,
      );
      try {
        sock.write(JSON.stringify(request) + "\n");
      } catch (error) {
        fail(
          new ServiceDown(
            `discord: the service stopped: ${oneLine(error instanceof Error ? error.message : String(error))}`.slice(
              0,
              300,
            ),
          ),
        );
      }
    });
    sock.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf-8");
      const at = buffer.indexOf("\n");
      if (at < 0) return;
      if (settled) return;
      settled = true;
      stop();
      sock.end();
      let answer: unknown;
      try {
        answer = JSON.parse(buffer.slice(0, at));
      } catch {
        reject(new ServiceDown("discord: the service answered with something that is not JSON"));
        return;
      }
      if (typeof answer !== "object" || answer === null || Array.isArray(answer)) {
        reject(new ServiceDown("discord: the service answered with something that is not JSON"));
        return;
      }
      resolve(answer as Record<string, unknown>);
    });
    sock.on("error", (error: Error) => {
      if (!connected) fail(new ServiceDown(SERVICE_DOWN));
      else fail(new ServiceDown(`discord: the service stopped: ${oneLine(error.message)}`.slice(0, 300)));
    });
  });
}
