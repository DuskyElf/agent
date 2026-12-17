/**
 * A fake openpencil CLI for the openpencil suite: records argv and answers
 * canned JSON.
 *
 *     node openpencil.ts [ARGS...]
 *
 * $OPENPENCIL_LOG, when set, gets one JSON array of argv per call.
 * $OPENPENCIL_MODE selects the answer:
 *
 *     sleep       hold for 30 seconds, so a caller timeout can be proved
 *     exit2       write "stub failure" to stderr and exit 2
 *     (default)   canned JSON on stdout and exit 0, except `diff files`,
 *                 which prints a canned diff and exits 1, the way the real
 *                 CLI reports documents that differ
 *
 * `--help` as the first word prints stub help text, so the tool help probe
 * has a reachable binary to read.
 */

import fs from "node:fs";

function sleepSeconds(seconds: number): void {
  const milliseconds = Math.round(seconds * 1000);
  if (milliseconds > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
  }
}

function main(argv: string[]): number {
  const record = process.env.OPENPENCIL_LOG ?? "";
  if (record) {
    fs.appendFileSync(record, JSON.stringify(argv) + "\n", "utf-8");
  }

  const mode = process.env.OPENPENCIL_MODE ?? "";
  if (mode === "sleep") sleepSeconds(30);
  if (mode === "exit2") {
    fs.writeSync(2, "stub failure\n");
    return 2;
  }
  if (argv[0] === "--help") {
    fs.writeSync(1, "openpencil stub help\n");
    return 0;
  }
  if (argv[0] === "diff" && argv[1] === "files") {
    fs.writeSync(1, JSON.stringify({ differ: true, argv }) + "\n");
    return 1;
  }
  fs.writeSync(1, JSON.stringify({ ok: true, argv }) + "\n");
  return 0;
}

process.exit(main(process.argv.slice(2)));
