/**
 * Send a list of requests to a discord ipc socket and print the answers.
 *
 *     node discord-ipc.ts SOCKET REQUESTS.json
 *
 * REQUESTS.json is a list of request objects. The answers print as one JSON
 * array, in order. A request that is a string instead of an object is
 * written raw, which is how the suite proves a bad line cannot kill the
 * service.
 *
 * Ported from the Python client with the same wire lines and the same
 * printed object, written the way Python's json.dumps wrote it.
 */

import fs from "node:fs";
import net from "node:net";
import { pyJsonDumps } from "../../src/py-text.ts";

function exchange(path: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.createConnection(path);
    socket.setTimeout(30000, () => {
      socket.destroy(new Error("timed out waiting for the ipc answer"));
    });
    socket.on("connect", () => {
      socket.write(line + "\n");
    });
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      const data = Buffer.concat(chunks);
      if (data[data.length - 1] === 0x0a) {
        socket.end();
        resolve(data.toString("utf-8").trim());
      }
    });
    socket.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf-8").trim());
    });
    socket.on("error", reject);
  });
}

async function main(argv: string[]): Promise<void> {
  const [path, requestsPath] = [argv[0]!, argv[1]!];
  const requests: unknown[] = JSON.parse(fs.readFileSync(requestsPath, "utf-8")) as unknown[];
  const answers: unknown[] = [];
  for (const request of requests) {
    const line = typeof request === "string" ? request : pyJsonDumps(request);
    const raw = await exchange(path, line);
    try {
      answers.push(JSON.parse(raw) as unknown);
    } catch {
      answers.push({ raw });
    }
  }
  process.stdout.write(pyJsonDumps({ answers }) + "\n");
}

await main(process.argv.slice(2));
