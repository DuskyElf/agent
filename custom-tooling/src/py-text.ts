/**
 * The strings a ported tool has to produce, spelled the way Python does.
 *
 * One home for the four shapes every port in this directory needs: one_line,
 * repr(), json.dumps() with its default separators and ASCII escaping, and
 * an OSError's one-line text. A refusal that bots quote back has to match
 * the original byte for byte, so these live in one place instead of being
 * copied per tool.
 */

/** Collapse every run of whitespace to one space, the Python one_line. */
export function oneLine(text: unknown): string {
  return String(text ?? "")
    .split(/\s+/)
    .filter((part) => part.length > 0)
    .join(" ");
}

/**
 * Python repr: the quote style it would pick, and its escapes.
 *
 * A string holding a single quote and no double quote is written in double
 * quotes, which is what `{name!r}` in a refusal prints.
 */
export function pyRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let out = quote;
  for (const char of text) {
    if (char === "\\") out += "\\\\";
    else if (char === quote) out += "\\" + quote;
    else if (char === "\n") out += "\\n";
    else if (char === "\r") out += "\\r";
    else if (char === "\t") out += "\\t";
    else if (char.codePointAt(0)! < 0x20 || char.codePointAt(0) === 0x7f) {
      out += "\\x" + char.codePointAt(0)!.toString(16).padStart(2, "0");
    } else out += char;
  }
  return out + quote;
}

const SHORT_ESCAPES: Record<string, string> = {
  '"': '\\"',
  "\\": "\\\\",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\b": "\\b",
  "\f": "\\f",
};

/** One JSON string, quoted and escaped the way json.dumps(ensure_ascii=True) does. */
function pyJsonString(text: string): string {
  let out = '"';
  for (const char of text) {
    const short = SHORT_ESCAPES[char];
    if (short) {
      out += short;
      continue;
    }
    const code = char.codePointAt(0)!;
    if (code < 0x20 || code >= 0x7f) {
      if (code > 0xffff) {
        const rest = code - 0x10000;
        out += "\\u" + (0xd800 + (rest >> 10)).toString(16).padStart(4, "0");
        out += "\\u" + (0xdc00 + (rest & 0x3ff)).toString(16).padStart(4, "0");
      } else {
        out += "\\u" + code.toString(16).padStart(4, "0");
      }
      continue;
    }
    out += char;
  }
  return out + '"';
}

function pyFloat(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "Infinity";
  if (value === -Infinity) return "-Infinity";
  if (Number.isInteger(value)) return `${value}.0`;
  return String(value);
}

/**
 * json.dumps(value) with its defaults: ", " between items, ": " after a
 * key, every non-ASCII character escaped, keys in insertion order.
 *
 * A Map is written in its own order, which is how `bots` keeps the key
 * order of a routes.json it read and rewrote.
 */
export function pyJsonDumps(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : pyFloat(value);
  if (typeof value === "string") return pyJsonString(value);
  if (Array.isArray(value)) return "[" + value.map(pyJsonDumps).join(", ") + "]";
  if (value instanceof Map) {
    const parts: string[] = [];
    for (const [key, item] of value) parts.push(pyJsonString(String(key)) + ": " + pyJsonDumps(item));
    return "{" + parts.join(", ") + "}";
  }
  if (typeof value === "object") {
    const parts: string[] = [];
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined) continue;
      parts.push(pyJsonString(key) + ": " + pyJsonDumps(item));
    }
    return "{" + parts.join(", ") + "}";
  }
  return pyJsonString(String(value));
}

const ERRNO_MESSAGES: Record<string, [number, string]> = {
  ENOENT: [2, "No such file or directory"],
  EACCES: [13, "Permission denied"],
  EPERM: [1, "Operation not permitted"],
  ENOEXEC: [8, "Exec format error"],
  EISDIR: [21, "Is a directory"],
  ENOTDIR: [20, "Not a directory"],
  ENAMETOOLONG: [36, "File name too long"],
  ELOOP: [40, "Too many levels of symbolic links"],
};

/**
 * An OSError's text: `[Errno 2] No such file or directory: '/path'`.
 *
 * Python formats this itself, and a refusal carries it through, so the
 * errno and the message have to be spelled the same way here.
 */
export function osErrorText(error: NodeJS.ErrnoException, target: string): string {
  const known = ERRNO_MESSAGES[error.code || ""];
  if (!known) return oneLine(error.message);
  return `[Errno ${known[0]}] ${known[1]}: ${pyRepr(target)}`;
}
