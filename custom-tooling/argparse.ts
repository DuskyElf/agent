/**
 * argparse's help layout in TypeScript: the same usage, description and
 * option-column widths, so a ported tool prints the same `--help` as its
 * Python original. Extracted from tools-threads.ts when the second tool
 * needed it; both wrap text with the same greedy rule.
 *
 * Width follows the terminal the human CLI sees, the way shutil does for the
 * Python CLIs. The service default of 80 matches a width-less Pi tool call.
 */

export function formatWidth(width: number | undefined): number {
  if (typeof width === "number" && Number.isInteger(width) && width > 0) return width - 2;
  return 78;
}

export function wrapGreedy(text: string, width: number): string[] {
  const words = text.split(/\s+/).filter((word) => word.length > 0);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    if (line.length === 0) {
      if (word.length <= width) line = word;
      else {
        for (let at = 0; at < word.length; at += width) lines.push(word.slice(at, at + width));
        line = "";
      }
      continue;
    }
    if (line.length + 1 + word.length <= width) {
      line += " " + word;
      continue;
    }
    lines.push(line);
    if (word.length <= width) line = word;
    else {
      for (let at = 0; at < word.length; at += width) lines.push(word.slice(at, at + width));
      line = "";
    }
  }
  if (line.length > 0) lines.push(line);
  return lines.length > 0 ? lines : [""];
}

export function collapseWhitespace(text: string): string {
  return text.split(/\s+/).filter((part) => part.length > 0).join(" ");
}

export function getUsageLines(
  parts: string[],
  indent: string,
  prefix: string | null,
  textWidth: number,
): string[] {
  const lines: string[] = [];
  let line: string[] = [];
  const indentLen = indent.length;
  let lineLen = prefix !== null ? prefix.length - 1 : indentLen - 1;
  for (const part of parts) {
    if (lineLen + 1 + part.length > textWidth && line.length > 0) {
      lines.push(indent + line.join(" "));
      line = [];
      lineLen = indentLen - 1;
    }
    line.push(part);
    lineLen += part.length + 1;
  }
  if (line.length > 0) lines.push(indent + line.join(" "));
  if (prefix !== null && lines.length > 0) lines[0] = lines[0]!.slice(indentLen);
  return lines;
}

export function formatUsage(prog: string, optParts: string[], posParts: string[], wide: number): string {
  const prefix = "usage: ";
  const full = [prog, ...optParts, ...posParts].join(" ");
  if (prefix.length + full.length <= wide) return prefix + full;
  let lines: string[];
  if (prefix.length + prog.length <= 0.75 * wide) {
    const indent = " ".repeat(prefix.length + prog.length + 1);
    lines = getUsageLines([prog, ...optParts], indent, prefix, wide);
    lines.push(...getUsageLines(posParts, indent, null, wide));
  } else {
    const indent = " ".repeat(prefix.length);
    lines = getUsageLines([...optParts, ...posParts], indent, null, wide);
    if (lines.length > 1) {
      lines = [
        ...getUsageLines(optParts, indent, null, wide),
        ...getUsageLines(posParts, indent, null, wide),
      ];
    }
    lines = [prog, ...lines];
  }
  return prefix + lines.join("\n");
}

export function formatAction(
  invocation: string,
  help: string,
  actionMaxLength: number,
  wide: number,
): string {
  if (!help) return "  " + invocation + "\n";
  const maxHelpPosition = Math.min(24, Math.max(wide - 20, 4));
  const helpPosition = Math.min(actionMaxLength + 2, maxHelpPosition);
  const helpWidth = Math.max(wide - helpPosition, 11);
  const actionWidth = helpPosition - 2 - 2;
  const wrapped = wrapGreedy(collapseWhitespace(help), helpWidth);
  let out: string;
  if (invocation.length <= actionWidth) {
    out = "  " + invocation.padEnd(actionWidth) + "  " + wrapped[0]! + "\n";
  } else {
    out = "  " + invocation + "\n" + " ".repeat(helpPosition) + wrapped[0]! + "\n";
  }
  for (const line of wrapped.slice(1)) out += " ".repeat(helpPosition) + line + "\n";
  return out;
}

export interface HelpRow {
  invocation: string;
  help: string;
  /** A positional row goes under "positional arguments:". */
  positional?: boolean;
}

/** One parser's help screen: usage, optional description, positionals, options. */
export function buildHelp(usage: string, description: string | null, rows: HelpRow[], wide: number): string {
  const actionMaxLength = Math.max(2, ...rows.map((row) => row.invocation.length)) + 2;
  const sections: string[] = [usage];
  if (description) sections.push(wrapGreedy(collapseWhitespace(description), wide).join("\n"));
  const positionals = rows.filter((row) => row.positional);
  if (positionals.length > 0) {
    sections.push(
      "positional arguments:\n" +
        positionals.map((row) => formatAction(row.invocation, row.help, actionMaxLength, wide)).join(""),
    );
  }
  const options = rows.filter((row) => !row.positional);
  if (options.length > 0) {
    sections.push(
      "options:\n" + options.map((row) => formatAction(row.invocation, row.help, actionMaxLength, wide)).join(""),
    );
  }
  return sections
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\n+$/, "") + "\n";
}
