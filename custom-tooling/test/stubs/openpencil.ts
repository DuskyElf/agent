/**
 * A fake openpencil CLI for the openpencil suite: records argv and answers
 * canned JSON.
 *
 *     node openpencil.ts [ARGS...]
 *
 * $OPENPENCIL_LOG, when set, gets one JSON array of argv per call.
 * $OPENPENCIL_MODE selects the answer:
 *
 *     sleep         hold for 30 seconds, so a caller timeout can be proved
 *     exit2         write "stub failure" to stderr and exit 2
 *     discoverfail  write a discovery file error to stderr and exit 3
 *     boguspng      an export writes non-png bytes to its -o path
 *     (default)     canned JSON on stdout and exit 0, except `diff files`,
 *                   which prints a canned diff and exits 1, the way the real
 *                   CLI reports documents that differ. An `export` writes
 *                   a png signature plus a fixed payload to its -o path
 *                   and exits 0, the way the real CLI writes the file.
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
  if (mode === "discoverfail") {
    fs.writeSync(2, "openpencil: cannot read discovery file /nonexistent/discovery.json\n");
    return 3;
  }
  if (argv[0] === "export") {
    const outAt = argv.indexOf("-o");
    const output = outAt >= 0 ? argv[outAt + 1] : undefined;
    if (output) {
      const payload =
        mode === "boguspng"
          ? Buffer.from("not a png\n", "utf-8")
          : Buffer.concat([
              Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
              Buffer.from("openpencil-stub-png\n", "utf-8"),
            ]);
      fs.writeFileSync(output, payload);
    }
    fs.writeSync(1, JSON.stringify({ ok: true, argv }) + "\n");
    return 0;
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
