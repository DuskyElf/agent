/**
 * Fake trafilatura for the fetch suite.
 *
 *     node fetch-trafilatura.ts URL
 *     node fetch-trafilatura.ts -c PROGRAM URL
 *
 * The second form is the one the service uses: it spawns its extractor child
 * as a Python program that reads the body on stdin and writes the stripped
 * text to stdout. In the suite the extractor command is this stub, so the
 * "-c" form answers the same program with the same arguments the service
 * hardcoded there (markdown output, formatting and links included) and
 * writes the stripped text. The first form answers with the module defaults
 * and writes the extracted text unstripped, the way calling the Python
 * `extract` function returned it.
 *
 * Every call is appended to `$FAKE_EXTRACT_LOG` as one JSON line, written the
 * way Python's json.dumps wrote it.
 *
 * Ported from the Python stub with the same answers and log lines.
 */

import fs from "node:fs";
import { pyJsonDumps } from "../../src/py-text.ts";

const ARTICLE = `# Kernel notes

The kernel keeps its configuration in a file that the build reads once, and a change to that file rebuilds the whole image from the same sources.

## Build

Building the image takes one pass over the configuration and does not touch the network when every source is already in the store.

- alpha
- beta`;

function extract(
  body: Buffer,
  url: string | null,
  outputFormat: string,
  includeFormatting: boolean,
  includeLinks: boolean,
): string {
  const log = process.env.FAKE_EXTRACT_LOG;
  if (log) {
    fs.appendFileSync(
      log,
      pyJsonDumps({
        url,
        output_format: outputFormat,
        include_formatting: includeFormatting,
        include_links: includeLinks,
        bytes: body.length,
      }) + "\n",
      "utf-8",
    );
  }
  const text = new TextDecoder("utf-8", { fatal: false }).decode(body);
  if (text.includes("Kernel notes")) return ARTICLE;
  if (text.includes("For full functionality")) {
    return "For full functionality of this site it is necessary to enable JavaScript.";
  }
  if (text.includes("Loading.")) return "Loading.";
  if (text.includes("Hi there")) return "Hi there.";
  return "";
}

function main(argv: string[]): number {
  const body = fs.readFileSync(0);
  if (argv[0] === "-c") {
    const text = extract(body, argv[2] ?? null, "markdown", true, true);
    process.stdout.write(text ? text.trim() : "");
    return 0;
  }
  const text = extract(body, argv[0] ?? null, "txt", false, false);
  process.stdout.write(text);
  return 0;
}

process.exit(main(process.argv.slice(2)));
