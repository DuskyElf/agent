/**
 * Pi wiring for jail-tools. Registers overrides for the built-in tools and
 * routes their operations to the session jail built in host.ts.
 */
import {
  createBashTool,
  createEditTool,
  createFindTool,
  createGrepTool,
  createLsTool,
  createReadTool,
  createWriteTool,
  truncateHead,
  formatSize,
  DEFAULT_MAX_BYTES,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { JAIL_NAME, GUEST_WORKSPACE, canonical, isPassthrough, startJail, type Jail } from "./host.ts";

function makeReadOps(jail: Jail) {
  return {
    readFile: async (p: string) => Buffer.from(await jail.request("readFile", { path: jail.mapPath(p) }), "base64"),
    access: async (p: string) => {
      await jail.request("access", { path: jail.mapPath(p) });
    },
    detectImageMimeType: async () => null,
  };
}

function makeWriteOps(jail: Jail) {
  return {
    writeFile: async (p: string, content: string) => {
      await jail.request("writeFile", { path: jail.mapPath(p), content });
    },
    mkdir: async (p: string) => {
      await jail.request("mkdir", { path: jail.mapPath(p) });
    },
  };
}

function makeEditOps(jail: Jail) {
  const read = makeReadOps(jail);
  const write = makeWriteOps(jail);
  return { readFile: read.readFile, access: read.access, writeFile: write.writeFile };
}

function makeLsOps(jail: Jail) {
  return {
    exists: async (p: string) => jail.request("exists", { path: jail.mapPath(p) }),
    stat: async (p: string) => {
      const st = await jail.request("stat", { path: jail.mapPath(p) });
      return { isDirectory: () => Boolean((st as { isDirectory?: boolean }).isDirectory) };
    },
    readdir: async (p: string) => jail.request("readdir", { path: jail.mapPath(p) }),
  };
}

function makeFindOps(jail: Jail) {
  return {
    exists: async (p: string) => jail.request("exists", { path: jail.mapPath(p) }),
    glob: async (pattern: string, cwd: string, options: { limit?: number }) =>
      jail.request("glob", { pattern, cwd: jail.mapPath(cwd), limit: options.limit }),
  };
}

function makeBashOps(jail: Jail) {
  return {
    exec: async (
      command: string,
      cwd: string,
      { onData, signal, timeout }: { onData?: (chunk: Buffer) => void; signal?: AbortSignal; timeout?: number },
    ) => {
      const id = jail.nextId();
      const onAbort = () => {
        jail.send(jail.nextId(), "abort", { target: id }).catch(() => undefined);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const result = (await jail.send(
          id,
          "bash",
          {
            command,
            cwd: jail.mapPath(cwd),
            timeout: timeout && timeout > 0 ? timeout : 0,
            extraEnv: {},
          },
          onData,
        )) as { exitCode?: number };
        return { exitCode: result.exitCode ?? 1 };
      } catch (error) {
        if (signal?.aborted) throw new Error("aborted");
        throw error;
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}

async function executeJailedGrep(jail: Jail, params: any) {
  const result = (await jail.request("grep", {
    path: jail.mapPath(params.path || "."),
    pattern: params.pattern,
    literal: params.literal,
    ignoreCase: params.ignoreCase,
    glob: params.glob,
    context: params.context || 0,
    limit: params.limit ?? 100,
  })) as { lines: string[]; matchLimitReached: boolean; linesTruncated: boolean; limit: number };

  if (result.lines.length === 0) {
    return { content: [{ type: "text", text: "No matches found" }], details: undefined };
  }
  const details: Record<string, unknown> = {};
  const notices: string[] = [];
  if (result.matchLimitReached) {
    details.matchLimitReached = result.limit;
    notices.push(`${result.limit} matches limit reached`);
  }
  if (result.linesTruncated) {
    details.linesTruncated = true;
    notices.push("long lines truncated");
  }
  const truncation = truncateHead(result.lines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
  let output = truncation.content;
  if (truncation.truncated) {
    details.truncation = truncation;
    notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
  }
  if (notices.length) output += `\n\n[${notices.join(". ")}]`;
  return { content: [{ type: "text", text: output }], details: Object.keys(details).length ? details : undefined };
}

export default function jailTools(pi: ExtensionAPI): void {
  const localCwd = canonical(process.cwd());
  const localRead = createReadTool(localCwd);
  const localWrite = createWriteTool(localCwd);
  const localEdit = createEditTool(localCwd);
  const localBash = createBashTool(localCwd);
  const localGrep = createGrepTool(localCwd);
  const localFind = createFindTool(localCwd);
  const localLs = createLsTool(localCwd);

  let jail: Jail | null = null;
  let starting: Promise<Jail> | null = null;
  let startError: Error | null = null;
  let passthrough = false;

  function jailedExecute(localTool: any, makeTool: (j: Jail) => any) {
    return async (id: string, params: any, signal: AbortSignal | undefined, onUpdate: any, ctx?: ExtensionContext) => {
      const active = await ensureJail(ctx);
      if (!active) return localTool.execute(id, params, signal, onUpdate, ctx);
      return makeTool(active).execute(id, params, signal, onUpdate);
    };
  }

  async function ensureJail(ctx?: ExtensionContext): Promise<Jail | null> {
    if (passthrough || isPassthrough(ctx?.cwd || localCwd)) {
      passthrough = true;
      return null;
    }
    if (startError) throw startError;
    if (jail) return jail;
    if (!starting) {
      const forced = process.env.JAIL_TOOLS_FORCE_START_FAILURE === "1";
      starting = startJail(localCwd, ctx, forced).then(
        (created) => {
          jail = created;
          starting = null;
          ctx?.ui?.setStatus?.(JAIL_NAME, `jail: up agent=${created.agent.mode}`);
          return created;
        },
        (error: Error) => {
          startError = error;
          starting = null;
          throw error;
        },
      );
    }
    return starting;
  }

  pi.registerTool({
    ...localRead,
    execute: jailedExecute(localRead, (j) => createReadTool(GUEST_WORKSPACE, { operations: makeReadOps(j) })),
  });
  pi.registerTool({
    ...localWrite,
    execute: jailedExecute(localWrite, (j) => createWriteTool(GUEST_WORKSPACE, { operations: makeWriteOps(j) })),
  });
  pi.registerTool({
    ...localEdit,
    execute: jailedExecute(localEdit, (j) => createEditTool(GUEST_WORKSPACE, { operations: makeEditOps(j) })),
  });
  pi.registerTool({
    ...localBash,
    execute: jailedExecute(localBash, (j) => createBashTool(GUEST_WORKSPACE, { operations: makeBashOps(j) })),
  });
  pi.registerTool({
    ...localLs,
    execute: jailedExecute(localLs, (j) => createLsTool(GUEST_WORKSPACE, { operations: makeLsOps(j) })),
  });
  pi.registerTool({
    ...localFind,
    execute: jailedExecute(localFind, (j) => createFindTool(GUEST_WORKSPACE, { operations: makeFindOps(j) })),
  });
  pi.registerTool({
    ...localGrep,
    description: "Search file contents inside the jail. Does not read .gitignore; globs support * and ?.",
    promptSnippet: "Search file contents inside the jail, with * and ? globs",
    async execute(id, params, signal, onUpdate, ctx) {
      const active = await ensureJail(ctx);
      if (!active) return localGrep.execute(id, params, signal, onUpdate, ctx);
      return executeJailedGrep(active, params);
    },
  });

  pi.on("user_bash", async (_event, ctx) => {
    const active = await ensureJail(ctx);
    if (!active) return undefined;
    return { operations: makeBashOps(active) };
  });

  pi.on("session_start", async (_event, ctx) => {
    passthrough = isPassthrough(ctx?.cwd || localCwd);
    if (passthrough) {
      ctx?.ui?.setStatus?.(JAIL_NAME, "passthrough");
      return;
    }
    await ensureJail(ctx);
  });

  pi.on("session_shutdown", async () => {
    const active = jail;
    const pending = starting;
    jail = null;
    starting = null;
    startError = null;
    if (active) await active.shutdown();
    else if (pending) {
      try {
        await (await pending).shutdown();
      } catch {
        /* startup already cleaned up its own failure */
      }
    }
  });
}
