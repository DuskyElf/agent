/**
 * The one readable name for a Discord channel, and the lookup back from it.
 *
 * A port of tooling/channels.py. routes.json stores a `name` per channel,
 * e.g. `bot-manager`, so the label in a forwarded line, `bots list` and
 * `bot-cli` all say the same thing. An entry written before names were
 * stored falls back to its bot's name, its members, or its id, in that order.
 *
 * Pure functions over the routes channel map: no printing, no state. The map
 * arrives either as the plain object routes.channels answers with, or as the
 * ordered Map that `bots` keeps so a rewrite keeps the file's key order;
 * both are read through channelEntries below.
 */

import { asRecord } from "./json-order.ts";

const CHANNEL_NAMES: Record<string, string> = { bots: "bot-manager" };

export type ChannelMap = Map<string, unknown> | Record<string, unknown>;

function channelEntries(channels: ChannelMap | null | undefined): Array<[string, unknown]> {
  if (channels === null || channels === undefined) return [];
  if (channels instanceof Map) return [...channels.entries()];
  const record = asRecord(channels);
  return record === null ? [] : Object.entries(record);
}

/** The Discord channel form of a name: lowercase, dashes for the rest. */
export function slugify(name: string): string {
  return (name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** The readable name a channel gets when it is created. */
export function newChannelName(name: string): string {
  return CHANNEL_NAMES[name] || slugify(name);
}

/** The name an entry records, or null when it records nothing usable. */
function storedName(entry: unknown): string | null {
  const name = asRecord(entry)?.name;
  if (typeof name === "string" && name.trim()) return name.trim();
  return null;
}

function memberNames(entry: unknown): string[] {
  const raw = Array.isArray(entry) ? entry : asRecord(entry)?.bots;
  if (!Array.isArray(raw)) return [];
  return raw.filter((n): n is string => typeof n === "string" && !!n.trim()).map((n) => n.trim());
}

/** The readable name for one routes.json channel entry. */
export function channelName(cid: string, entry: unknown): string {
  const stored = storedName(entry);
  if (stored) return stored;
  const members = memberNames(entry);
  let kind = "bot";
  const recorded = asRecord(entry)?.kind;
  if (recorded === "bot" || recorded === "group") kind = recorded;
  if (kind === "bot" && members.length > 0) return CHANNEL_NAMES[members[0]!] || members[0]!;
  if (kind === "group" && members.length > 0) return members.join("-");
  return String(cid);
}

/** A stable sort key for channel ids: numeric ids count as numbers. */
function orderKey(cid: string): [number, string] {
  if (/^[0-9]+$/.test(cid)) {
    const digits = cid.replace(/^0+/, "") || "0";
    return [0, `00000000000000000000${digits.length}`.slice(-20) + digits];
  }
  return [1, cid];
}

export function compareChannelOrder(a: string, b: string): number {
  const [ka, va] = orderKey(a);
  const [kb, vb] = orderKey(b);
  if (ka !== kb) return ka - kb;
  if (va < vb) return -1;
  if (va > vb) return 1;
  return 0;
}

/**
 * (cid, entry) for a channel name or id, or null when unknown.
 *
 * Fresh names win: the stored name of an entry beats the fallback another
 * entry might derive, so `bots` still reaches #bot-manager after a bot
 * named `bot-manager` exists. Names compare case-insensitively, and a
 * leading # is ignored.
 */
export function channelEntry(channels: ChannelMap, text: unknown): [string, unknown] | null {
  if (typeof text !== "string") return null;
  const wanted = text.trim().replace(/^#+/, "").trim();
  if (!wanted || /\s/.test(wanted)) return null;
  const entries = channelEntries(channels);
  if (/^[0-9]+$/.test(wanted)) {
    for (const [cid, entry] of entries) if (cid === wanted) return [cid, entry];
    return null;
  }
  const folded = wanted.toLowerCase();
  const recorded: Array<[string, unknown]> = [];
  const derived: Array<[string, unknown]> = [];
  for (const [cid, entry] of entries) {
    if ((storedName(entry) || "").toLowerCase() === folded) recorded.push([cid, entry]);
    else if (channelName(cid, entry).toLowerCase() === folded) derived.push([cid, entry]);
  }
  // A recorded name beats one derived from membership, and two candidates
  // of the same kind settle on the older channel, never on map order.
  for (const group of [recorded, derived]) {
    if (group.length > 0) {
      group.sort((a, b) => compareChannelOrder(a[0], b[0]));
      return group[0]!;
    }
  }
  return null;
}
