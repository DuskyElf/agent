/**
 * Reading a JSON document as a record, and the key order of its objects, in the order the text holds
 * them. JSON.parse hands back an object whose integer-like keys sort
 * numerically, and routes.json is keyed by channel ids, so a rewrite that
 * took its order from JSON.parse would reorder the file. These scan just
 * far enough to name a key and skip its value; the values themselves come
 * from JSON.parse.
 */

/** A JSON object read as a record, or null for anything else. */
export function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function skipString(raw: string, at: number): number {
  let index = at + 1;
  while (index < raw.length) {
    if (raw[index] === "\\") {
      index += 2;
      continue;
    }
    if (raw[index] === '"') return index + 1;
    index++;
  }
  return index;
}

function skipSpace(raw: string, at: number): number {
  let index = at;
  while (index < raw.length && /\s/.test(raw[index]!)) index++;
  return index;
}

function skipValue(raw: string, at: number): number {
  let index = skipSpace(raw, at);
  const first = raw[index];
  if (first === '"') return skipString(raw, index);
  if (first === "{") {
    index++;
    for (;;) {
      index = skipSpace(raw, index);
      if (index >= raw.length) return index;
      if (raw[index] === "}") return index + 1;
      if (raw[index] === '"') index = skipString(raw, index);
      index = skipSpace(raw, index);
      if (raw[index] === ":") index++;
      index = skipValue(raw, index);
      index = skipSpace(raw, index);
      if (raw[index] === ",") index++;
    }
  }
  if (first === "[") {
    index++;
    for (;;) {
      index = skipSpace(raw, index);
      if (index >= raw.length) return index;
      if (raw[index] === "]") return index + 1;
      index = skipValue(raw, index);
      index = skipSpace(raw, index);
      if (raw[index] === ",") index++;
    }
  }
  while (index < raw.length && !/[,\]}]/.test(raw[index]!)) index++;
  return index;
}

export interface KeySlice {
  key: string;
  start: number;
  end: number;
}

/** The keys of the object that starts at `at`, in the order the text holds them. */
function objectKeySlices(raw: string, at: number): KeySlice[] {
  const slices: KeySlice[] = [];
  let index = skipSpace(raw, at);
  if (raw[index] !== "{") return slices;
  index++;
  for (;;) {
    index = skipSpace(raw, index);
    if (index >= raw.length) return slices;
    if (raw[index] === "}") return slices;
    if (raw[index] !== '"') return slices;
    const end = skipString(raw, index);
    let key: string;
    try {
      const parsedKey: unknown = JSON.parse(raw.slice(index, end));
      if (typeof parsedKey !== "string") return slices;
      key = parsedKey;
    } catch {
      return slices;
    }
    index = skipSpace(raw, end);
    if (raw[index] !== ":") return slices;
    index = skipSpace(raw, index + 1);
    const start = index;
    index = skipValue(raw, index);
    slices.push({ key, start, end: index });
    index = skipSpace(raw, index);
    if (raw[index] === ",") index++;
  }
}

export function keysOf(raw: string, at: number): string[] {
  return objectKeySlices(raw, at).map((slice) => slice.key);
}

export function topLevelSlice(raw: string, key: string): KeySlice | null {
  for (const slice of objectKeySlices(raw, 0)) if (slice.key === key) return slice;
  return null;
}

