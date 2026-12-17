/**
 * A fake playwright-cli for the playwright suite: records argv and
 * answers canned text.
 *
 *     node playwright-cli.ts [ARGS...]
 *
 * $PLAYWRIGHT_STUB_LOG, when set, gets one JSON array of argv per call.
 * $PLAYWRIGHT_STUB_MODE selects the answer:
 *
 *     sleep       hold for 30 seconds, so a caller timeout can be proved
 *     exit2       write "stub failure" to stderr and exit 2
 *     boguspng    a screenshot writes non-png bytes to its --filename path
 *     (default)   canned text on stdout and exit 0. A `screenshot` writes
 *                 a png signature plus a fixed payload to --filename=<path>,
 *                 the way the real CLI writes the file.
 *
 * `--help` as the first word prints stub help text, so the tool help
 * probe has a reachable binary to read.
 */

import fs from "node:fs";

function sleepSeconds(seconds: number): void {
  const milliseconds = Math.round(seconds * 1000);
  if (milliseconds > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
  }
}

function main(argv: string[]): number {
  const record = process.env.PLAYWRIGHT_STUB_LOG ?? "";
  if (record) {
    fs.appendFileSync(record, JSON.stringify(argv) + "\n", "utf-8");
  }

  const mode = process.env.PLAYWRIGHT_STUB_MODE ?? "";
  if (mode === "sleep") sleepSeconds(30);
  if (mode === "exit2") {
    fs.writeSync(2, "stub failure\n");
    return 2;
  }

  // Strip a leading -s=<session> word: the verb answers the same way
  // whoever asked.
  const words = argv[0]?.startsWith("-s=") ? argv.slice(1) : argv;
  const verb = words[0] ?? "";

  if (verb === "--help") {
    fs.writeSync(1, "playwright-cli stub help\n");
    return 0;
  }
  if (verb === "screenshot") {
    const fileWord = words.find((word) => word.startsWith("--filename="));
    const output = fileWord?.slice("--filename=".length);
    if (output) {
      const payload =
        mode === "boguspng"
          ? Buffer.from("not a png\n", "utf-8")
          : Buffer.concat([
              Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
              Buffer.from("playwright-stub-png\n", "utf-8"),
            ]);
      fs.writeFileSync(output, payload);
    }
    fs.writeSync(1, `screenshot ${output ?? ""}\n`);
    return 0;
  }
  if (verb === "show") {
    fs.writeSync(1, "dashboard started\n");
    return 0;
  }
  if (verb === "snapshot") {
    fs.writeSync(1, "- link \"Example\" [ref=e1]:\n");
    return 0;
  }
  if (verb === "list") {
    fs.writeSync(1, "default [open]\n");
    return 0;
  }
  fs.writeSync(1, JSON.stringify({ ok: true, verb, args: words.slice(1) }) + "\n");
  return 0;
}

process.exit(main(process.argv.slice(2)));
