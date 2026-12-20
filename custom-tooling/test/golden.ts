/**
 * Frozen expectations for the custom-tooling suites.
 *
 *     golden.ts check GOLDEN.json SLUG CODE OUT_FILE ERR_FILE [EXTRA_FILE]
 *     golden.ts record GOLDEN.json SLUG CODE OUT_FILE ERR_FILE [EXTRA_FILE]
 *     golden.ts snap-check GOLDEN.json SLUG DIR
 *     golden.ts snap-record GOLDEN.json SLUG DIR
 *     golden.ts show GOLDEN.json SLUG
 *
 * The suites stopped comparing the service against the Python tools it
 * replaced. Each case now asserts the code, stdout and stderr the service
 * prints, frozen in a JSON file beside the suite. The helpers normalise the
 * parts that move between runs (tmp dirs, ports, stamps) before they call
 * this; what reaches here is already the text that must not change.
 *
 * `record` exists so an intentional behaviour change re-freezes its cases
 * in one run: CT_RECORD_GOLDEN=1 sh custom-tooling/test.sh, then read the
 * diff of the golden files like any other change. `show` prints one
 * entry's out text, for suites that compare a file body against the
 * frozen entry.
 *
 * Ported from golden.py with the same compare and record semantics. Files
 * are written the way json.dump(indent=1, sort_keys=True,
 * ensure_ascii=False) wrote them, plus one trailing newline, so the
 * golden files stay byte-identical.
 */

import fs from "node:fs";
import path from "node:path";
import { pyRepr } from "../src/py-text.ts";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** A parsed JSON document holds only JsonValues, and this guard proves a
 * value taken from one has that shape before code treats it as one. */
function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return true;
  }
  if (Array.isArray(value)) return value.every((item) => isJsonValue(item));
  if (typeof value === "object") {
    return Object.values(value).every((item) => isJsonValue(item));
  }
  return false;
}

function isJsonRecord(value: unknown): value is Record<string, JsonValue> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((item) => isJsonValue(item))
  );
}

function load(golden: string): Record<string, JsonValue> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(golden, "utf-8"));
    if (isJsonRecord(parsed)) {
      return parsed;
    }
    return {};
  } catch {
    return {};
  }
}

/**
 * Keys in the order sort_keys wrote them: by code point, not by UTF-16
 * code unit, and not numerically for integer-like keys the way a JS
 * object's own key order would put them.
 */
function codepointCompare(a: string, b: string): number {
  const aPoints = [...a];
  const bPoints = [...b];
  const shared = Math.min(aPoints.length, bPoints.length);
  for (let index = 0; index < shared; index++) {
    const diff = aPoints[index]!.codePointAt(0)! - bPoints[index]!.codePointAt(0)!;
    if (diff !== 0) return diff;
  }
  return aPoints.length - bPoints.length;
}

/**
 * One JSON number the way Python's encoder writes it. A parsed 1.0 and 1
 * are the same JS number, so the encoder cannot tell them apart, and
 * integers past 2^53 lose precision; non-integers follow Python's repr
 * thresholds instead of JS Number.toString. The goldens hold integers
 * only, which this tool never writes floats beside.
 */
function pyNumber(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (!Number.isFinite(value)) return value < 0 ? "-Infinity" : "Infinity";
  if (Number.isInteger(value)) return String(value);
  const sign = value < 0 ? "-" : "";
  const exponential = Math.abs(value).toExponential();
  const match = /^([0-9])(?:\.([0-9]*))?e([+-][0-9]+)$/.exec(exponential);
  if (!match) return String(value);
  const digits = match[1]! + (match[2] ?? "");
  const exponent = Number.parseInt(match[3]!, 10);
  const decpt = exponent + 1;
  if (decpt < -3 || decpt > 16) {
    const mantissa = digits.length > 1 ? digits[0] + "." + digits.slice(1) : digits;
    const expSign = exponent < 0 ? "-" : "+";
    return sign + mantissa + "e" + expSign + String(Math.abs(exponent)).padStart(2, "0");
  }
  if (decpt <= 0) return sign + "0." + "0".repeat(-decpt) + digits;
  if (decpt >= digits.length) return sign + digits + "0".repeat(decpt - digits.length) + ".0";
  return sign + digits.slice(0, decpt) + "." + digits.slice(decpt);
}

/** json.dump(indent=1, sort_keys=True, ensure_ascii=False), one value at a time. */
function dump(value: JsonValue, level: number): string {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "number") return pyNumber(value);
  if (typeof value === "string") return JSON.stringify(value);
  const pad = " ".repeat(level);
  const innerPad = " ".repeat(level + 1);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return "[\n" + value.map((item) => innerPad + dump(item, level + 1)).join(",\n") + "\n" + pad + "]";
  }
  const keys = Object.keys(value).sort(codepointCompare);
  if (keys.length === 0) return "{}";
  return (
    "{\n" +
    keys.map((key) => innerPad + JSON.stringify(key) + ": " + dump(value[key]!, level + 1)).join(",\n") +
    "\n" +
    pad +
    "}"
  );
}

function save(golden: string, data: Record<string, JsonValue>): void {
  fs.mkdirSync(path.dirname(golden), { recursive: true });
  fs.writeFileSync(golden, dump(data, 0) + "\n", "utf-8");
}

function read(file: string): string {
  return fs.readFileSync(file, "utf-8");
}

function entry(code: string, outPath: string, errPath: string, extraPath?: string): JsonValue {
  const result: { [key: string]: JsonValue } = {
    code: Number.parseInt(code, 10),
    out: read(outPath),
    err: read(errPath),
  };
  if (extraPath) {
    const parsedExtra: unknown = JSON.parse(read(extraPath));
    result["extra"] = isJsonValue(parsedExtra) ? parsedExtra : null;
  }
  return result;
}

/** Python repr for the diff lines a failed check prints into the suite log. */
function valueRepr(value: JsonValue | undefined): string {
  if (value === undefined) return "None";
  if (value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return pyRepr(value);
  if (Array.isArray(value)) return "[" + value.map(valueRepr).join(", ") + "]";
  const parts = Object.keys(value)
    .sort()
    .map((key) => pyRepr(key) + ": " + valueRepr(value[key]));
  return "{" + parts.join(", ") + "}";
}

function sameValue(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameValue(item, b[index]));
  }
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    return (
      aKeys.length === bKeys.length &&
      aKeys.every((key) => Object.hasOwn(b, key) && sameValue(a[key] as JsonValue, b[key] as JsonValue))
    );
  }
  return false;
}

function showDiff(want: { [key: string]: JsonValue }, got: { [key: string]: JsonValue }): void {
  for (const field of ["code", "out", "err", "extra"]) {
    if (!sameValue(want[field], got[field])) {
      console.log(field + ": got " + valueRepr(got[field]));
      console.log(field + ": want " + valueRepr(want[field]));
      return;
    }
  }
}

/** Every file under a directory, by relative path, with its text. */
function snapshot(directory: string): Record<string, JsonValue> {
  const result: Record<string, JsonValue> = {};
  const walk = (dir: string): void => {
    const names = fs.readdirSync(dir).sort();
    for (const name of names) {
      const full = path.join(dir, name);
      const stats = fs.lstatSync(full);
      if (stats.isDirectory()) walk(full);
      else if (!stats.isSymbolicLink() || !fs.statSync(full).isDirectory()) {
        result[path.relative(directory, full)] = fs.readFileSync(full, "utf-8");
      }
    }
  };
  walk(directory);
  return result;
}

function asRecord(value: JsonValue | undefined): { [key: string]: JsonValue } {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as { [key: string]: JsonValue };
  }
  return {};
}

function main(argv: string[]): number {
  const [mode, golden, slug] = [argv[0]!, argv[1]!, argv[2]!];
  const data = load(golden);
  if (mode === "show") {
    const found = asRecord(data[slug])["out"];
    if (data[slug] === undefined) {
      console.log("no golden entry " + slug);
      return 1;
    }
    process.stdout.write(typeof found === "string" ? found : "");
    return 0;
  }
  if (mode === "snap-check" || mode === "snap-record") {
    const got = snapshot(argv[3]!);
    if (mode === "snap-record") {
      data[slug] = got;
      save(golden, data);
      return 0;
    }
    const want = data[slug];
    if (want === undefined) {
      console.log("no golden entry " + slug);
      return 1;
    }
    const wantRecord = asRecord(want);
    if (sameValue(wantRecord, got)) return 0;
    const keys = [...new Set([...Object.keys(wantRecord), ...Object.keys(got)])].sort();
    for (const key of keys) {
      if (!sameValue(wantRecord[key], got[key])) {
        console.log(key + ": got " + valueRepr(got[key]));
        console.log(key + ": want " + valueRepr(wantRecord[key]));
        break;
      }
    }
    return 1;
  }
  const got = asRecord(entry(argv[3]!, argv[4]!, argv[5]!, argv[6]));
  if (mode === "record") {
    data[slug] = got;
    save(golden, data);
    return 0;
  }
  const want = data[slug];
  if (want === undefined) {
    console.log("no golden entry " + slug);
    return 1;
  }
  const wantRecord = asRecord(want);
  if (sameValue(wantRecord, got)) return 0;
  showDiff(wantRecord, got);
  return 1;
}

process.exit(main(process.argv.slice(2)));
