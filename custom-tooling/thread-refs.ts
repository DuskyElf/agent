/**
 * The thread-id rules every `threads` verb and the completion watcher share,
 * in threads.py's words.
 *
 * An id may arrive as a full `mcp:` id, a `t3-thread://` link, a
 * `machine/prefix` reference, or a bare unique tail, whose colons may be
 * percent-encoded and whose last segment may be a worktree run ordinal. One
 * copy of these rules means the watcher's target resolution and the CLI's
 * cannot drift apart.
 */

export const THREAD_MACHINES = ["homelab", "asus"] as const;

const SHORT = 8;

/** Collapse a transport error's whitespace so it prints as one line. */
export function oneLine(text: unknown): string {
  return String(text ?? "")
    .split(/\s+/)
    .filter((part) => part.length > 0)
    .join(" ");
}

/** The id without the mcp: prefix that would shadow a uuid. */
export function bare(threadId: string): string {
  return threadId.startsWith("mcp:") ? threadId.slice(4) : threadId;
}

function unquote(text: string): string {
  return text.replace(/%[0-9A-Fa-f]{2}/g, (match) => {
    try {
      return decodeURIComponent(match);
    } catch {
      return match;
    }
  });
}

/** The unique part of an id: its last segment, with every %XX read back as
 * the character it stands for. Worktree ids end in a run ordinal
 * (thread:mcp:A:B:0), so a last segment shorter than the short form takes the
 * segment before it too. */
export function tail(threadId: string): string {
  const segments = unquote(bare(threadId)).split(":");
  const last = segments[segments.length - 1]!;
  if (segments.length > 1 && last.length < SHORT) return segments.slice(-2).join(":");
  return last;
}

/** The 8 characters a command takes back, from the unique part of the id. */
export function short(threadId: string, width: number = SHORT): string {
  return [...tail(threadId)].slice(0, width).join("");
}

/** A reference split into its machine, when it names one, and its prefix. */
export function splitThreadRef(raw: string): [string | null, string] {
  let text = raw.trim();
  if (text.includes("t3-thread://")) {
    text = text.split("t3-thread://", 2)[1]!.split("/").pop()!.replace(/\)+$/, "");
  }
  const at = text.indexOf("/");
  if (at >= 0) {
    const head = text.slice(0, at);
    const known = THREAD_MACHINES.find((machine) => machine === head);
    if (known) return [known, text.slice(at + 1).trim()];
  }
  return [null, text.trim()];
}
