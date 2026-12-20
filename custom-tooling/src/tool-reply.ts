/** The reply shape every custom-tooling caller reads, and the one parser
 * for that shape off the wire. Exports ToolReply and parseToolReply.
 * client.ts and service.ts both re-export ToolReply, so existing imports
 * from either module keep working and the two cannot drift apart.
 */
export interface ToolReply {
  ok: boolean;
  /** What the tool writes to stdout. */
  text?: string;
  /** What the tool writes to stderr. */
  error?: string;
  /** What the tool exits with. 0 when omitted and ok is true. */
  exitCode?: number;
  /** An image payload for the caller, base64 data with its mime type.
   * The Pi extension turns this into an image content block beside the
   * text, so the model sees the pixels in the same call. The playwright
   * screenshot verb sets it on success. Refusals carry no image. The CLI
   * prints text and error only, so a human caller reads the path in the
   * text. */
  image?: { data: string; mimeType: string };
}

/** Parse one service reply off the wire. The reply crosses a socket, so
 * it is unknown until this function checks it. Returns null for anything
 * that is not a reply object with a boolean ok. Optional fields join the
 * result only when they arrive with the right shape. */
export function parseToolReply(value: unknown): ToolReply | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.ok !== "boolean") return null;
  const reply: ToolReply = { ok: record.ok };
  if (typeof record.text === "string") reply.text = record.text;
  if (typeof record.error === "string") reply.error = record.error;
  if (typeof record.exitCode === "number") reply.exitCode = record.exitCode;
  const image = record.image;
  if (typeof image === "object" && image !== null) {
    const imageRecord = image as Record<string, unknown>;
    if (typeof imageRecord.data === "string" && typeof imageRecord.mimeType === "string") {
      reply.image = { data: imageRecord.data, mimeType: imageRecord.mimeType };
    }
  }
  return reply;
}
