/**
 * A fake GWSCLI for the life parity suite: records argv, answers canned JSON.
 *
 *     node gwscli.ts SERVICE ACTION [FLAGS...]
 *
 * Three files, all from the environment:
 *
 *     $GWS_LOG      one JSON array per call, appended, so the two sides can be
 *                   compared on the exact argv they sent
 *     $GWS_ANSWERS  a JSON array of {"out": STR, "err": STR, "code": INT}, one
 *                   per call in order; a call past the end answers "{}" and 0
 *     $GWS_INDEX    an optional counter file, so a caller that answers from a
 *                   fresh process each time still walks the same array
 *
 * Optional: "sleep" in an answer holds the call for that many seconds, so a
 * timeout can be proved.
 *
 * Ported from the Python stub with the same files, the same index walk and
 * the same stdout, stderr and exit code.
 */

import fs from "node:fs";
import { pyJsonDumps } from "../../src/py-text.ts";

interface Answer {
  out?: string;
  err?: string;
  code?: unknown;
  sleep?: number;
}

function sleepSeconds(seconds: number): void {
  const milliseconds = Math.round(seconds * 1000);
  if (milliseconds > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
  }
}

function main(argv: string[]): number {
  const record = process.env.GWS_LOG ?? "";
  if (record) {
    fs.appendFileSync(record, pyJsonDumps(argv) + "\n", "utf-8");
  }

  let answers: Answer[] = [];
  const answersPath = process.env.GWS_ANSWERS ?? "";
  if (answersPath) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(answersPath, "utf-8"));
      if (Array.isArray(parsed)) answers = parsed as Answer[];
    } catch {
      answers = [];
    }
  }

  let index = 0;
  const counter = process.env.GWS_INDEX ?? "";
  if (counter) {
    try {
      const raw = fs.readFileSync(counter, "utf-8").trim();
      // Python int(): an optional sign and digits, anything else is 0 here.
      index = /^[+-]?[0-9]+$/.test(raw) ? Number.parseInt(raw, 10) : 0;
    } catch {
      index = 0;
    }
    fs.writeFileSync(counter, String(index + 1), "utf-8");
  }

  // Python list indexing wraps a negative index from the end.
  const picked = index < 0 ? answers[answers.length + index] : answers[index];
  const answer: Answer = picked ?? {};
  if (answer.sleep) sleepSeconds(answer.sleep);
  fs.writeSync(1, typeof answer.out === "string" ? answer.out : "{}");
  fs.writeSync(2, typeof answer.err === "string" ? answer.err : "");
  const code = answer.code;
  if (typeof code === "number") return Math.trunc(code);
  if (typeof code === "string" && /^[+-]?[0-9]+$/.test(code.trim())) {
    return Number.parseInt(code.trim(), 10);
  }
  return 0;
}

process.exit(main(process.argv.slice(2)));
