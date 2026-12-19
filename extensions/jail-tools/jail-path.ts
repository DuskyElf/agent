/** Shared path walker for the host mapper and the in-jail daemon. */
import fs from "node:fs";
import path from "node:path";

/** Resolve symlinks on every component, including parents of a new file. A
 * dangling symlink contributes its lexical target. */
export function resolveChain(base: string, p: string): string {
  let current = path.isAbsolute(p) ? path.parse(p).root : base;
  try {
    current = fs.realpathSync(current);
  } catch {
    /* keep the lexical start */
  }
  for (const part of p.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      current = fs.realpathSync(current);
    } catch {
      try {
        const st = fs.lstatSync(current);
        if (st.isSymbolicLink()) current = path.resolve(path.dirname(current), fs.readlinkSync(current));
      } catch {
        /* a missing path stays lexical from here */
      }
    }
  }
  return current;
}
