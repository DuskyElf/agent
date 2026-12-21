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
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  ExtensionAPI,
  ExtensionContext,
  GrepToolInput,
  InputEvent,
} from "@earendil-works/pi-coding-agent";
import {
  JAIL_NAME,
  GUEST_WORKSPACE,
  canonical,
  classifyIdentity,
  detectImageMime,
  isPassthrough,
  startJail,
  validateGitBinds,
  type Jail,
} from "./host.ts";
import {
  agentChoiceForLabels,
  consumeEnvProfile,
  isLockedForProfile,
  lockedLabelsFor,
  normalizeLabels,
  profileByKey,
  withRestoredBotArdiaGrant,
  type Classification,
  type ProfileDef,
} from "./config.ts";
import type { SelectionSource } from "./permissions.ts";
import { lookupOwnTaskId, runWorkerReport, shouldRegisterWorkerReport, WORKER_REPORT_MAX_CHARS, type OwnTaskLookup } from "./worker-report.ts";

const STATE_TYPE = "jail-perms-state";
const EDIT_VERBS = ["toggle", "enable", "disable", "set", "undo", "reset", "menu"];
const EDIT_FLAGS = ["--dry-run", "--yes", "--persist"];

/** Boundary check for data read back from session state entries. State
 * data arrives as unknown JSON, so each reader narrows it here first. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The context an edit handler runs with. Command handlers carry
 * waitForIdle. Event handlers may not, so the call stays optional. */
type JailEditContext = ExtensionContext & { waitForIdle?: () => Promise<void> };

function makeReadOps(jail: Jail) {
  return {
    readFile: async (p: string) => Buffer.from(await jail.readFileBase64(jail.mapPath(p)), "base64"),
    access: async (p: string) => {
      await jail.request("access", { path: jail.mapPath(p) });
    },
    detectImageMimeType: async (p: string) => {
      try {
        const data = await jail.readFileBase64(jail.mapPath(p));
        return detectImageMime(Buffer.from(data, "base64"));
      } catch {
        return null;
      }
    },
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
    exists: async (p: string) => Boolean(await jail.request("exists", { path: jail.mapPath(p) })),
    stat: async (p: string) => {
      const st = await jail.request("stat", { path: jail.mapPath(p) });
      return { isDirectory: () => Boolean((st as { isDirectory?: boolean }).isDirectory) };
    },
    readdir: async (p: string) => {
      const result = await jail.request("readdir", { path: jail.mapPath(p) });
      return Array.isArray(result) ? result.filter((entry): entry is string => typeof entry === "string") : [];
    },
  };
}

function makeFindOps(jail: Jail) {
  return {
    exists: async (p: string) => Boolean(await jail.request("exists", { path: jail.mapPath(p) })),
    glob: async (pattern: string, cwd: string, options: { limit?: number }) => {
      const result = await jail.request("glob", { pattern, cwd: jail.mapPath(cwd), limit: options.limit });
      return Array.isArray(result) ? result.filter((entry): entry is string => typeof entry === "string") : [];
    },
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

async function executeJailedGrep(jail: Jail, params: GrepToolInput) {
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
    return { content: [{ type: "text" as const, text: "No matches found" }], details: undefined };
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
  return { content: [{ type: "text" as const, text: output }], details: Object.keys(details).length ? details : undefined };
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
  let currentProfile: ProfileDef | null = null;
  let initialLabels: string[] | null = null;
  let initialSource: SelectionSource = "default";
  let activeLabels: string[] | null = null;
  let activeSource: SelectionSource = "default";
  let lastChange = "none yet";
  let historyEntries: string[][] = [];
  let historyCursor = -1;
  let envRead = false;
  let envProfileAtStart: string | null = null;
  let pendingConfirm: { target: string[]; label: string; undo: boolean } | null = null;
  let pendingMenu: { scratch: Set<string> } | null = null;

  function setFooter(ctx: ExtensionContext | undefined, created: Jail): void {
    ctx?.ui?.setStatus?.(JAIL_NAME, `jail: up agent=${created.agent.mode} units=${created.labels.length}`);
  }

  function readEnvOnce(): string | null {
    if (!envRead) {
      envRead = true;
      envProfileAtStart = consumeEnvProfile();
    }
    return envProfileAtStart;
  }

  interface BranchState {
    selection: string[];
    profileKey: string | null;
    initial: string[] | null;
    history: string[][];
    cursor: number;
  }

  function parseSelectionList(value: unknown): string[] | null {
    if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) return null;
    return [...value];
  }

  function branchState(ctx: ExtensionContext | undefined): BranchState | null {
    const manager = ctx?.sessionManager;
    const entries = manager?.getBranch() ?? manager?.getEntries() ?? [];
    const selections: string[][] = [];
    let last: BranchState | null = null;
    for (const entry of entries) {
      if (entry.type !== "custom" || entry.customType !== STATE_TYPE) continue;
      if (!isRecord(entry.data)) continue;
      const data = entry.data;
      const selection = parseSelectionList(data.selection);
      if (!selection) continue;
      selections.push(selection);
      const historyRaw = Array.isArray(data.history) ? data.history : null;
      const history = historyRaw
        ? historyRaw.map((item) => parseSelectionList(item)).filter((item): item is string[] => item !== null)
        : null;
      const cursor = typeof data?.cursor === "number" ? data.cursor : null;
      const profileKey = typeof data?.profileKey === "string" ? data.profileKey : null;
      if (history && cursor !== null) {
        last = { selection, profileKey, initial: parseSelectionList(data?.initial), history, cursor };
      }
    }
    if (last) return last;
    if (selections.length === 0) return null;
    return { selection: selections[selections.length - 1], profileKey: null, initial: null, history: selections, cursor: selections.length - 1 };
  }

  function applyBranchState(state: BranchState): void {
    historyEntries = state.history.map((entry) => [...entry]);
    historyCursor = state.cursor;
    if (state.initial) initialLabels = [...state.initial];
    if (state.profileKey) {
      try {
        currentProfile = profileByKey(state.profileKey);
      } catch {
        currentProfile = null;
      }
    }
  }

  // The jailed default labels for a cwd come from its classified profile.
  // Passthrough sessions never reach this helper, because ensureJail
  // returns first.
  function defaultLabelsForCwd(cwd: string): string[] {
    return [...profileByKey(classifyIdentity(cwd).profileKey).defaultLabels];
  }

  function initSelection(ctx?: ExtensionContext): void {
    if (initialLabels) return;
    readEnvOnce();
    const branch = branchState(ctx);
    if (branch) {
      applyBranchState(branch);
      if (!initialLabels) initialLabels = [...branch.selection];
      initialSource = "session";
      currentProfile ??= profileByKey(classifyIdentity(ctx?.cwd || localCwd).profileKey);
      // A bot selection saved before ardia-browser landed has the
      // label in no saved selection; restore it with the grant the
      // current bot profile now defaults to. See config.ts.
      initialLabels = withRestoredBotArdiaGrant({
        profile: currentProfile,
        savedSelections: [branch.initial, ...branch.history, branch.selection],
        selection: initialLabels,
      });
    } else {
      const envName = readEnvOnce();
      if (envName !== null) {
        currentProfile = profileByKey(envName);
        initialLabels = [...currentProfile.defaultLabels];
        initialSource = "env";
      } else {
        const classification = classifyIdentity(ctx?.cwd || localCwd);
        currentProfile = profileByKey(classification.profileKey);
        initialLabels = [...currentProfile.defaultLabels];
        initialSource = classification.profileKey === "worker" ? "default" : "identity";
      }
    }
    activeLabels = [...initialLabels];
    activeSource = initialSource;
  }

  function currentLabels(): string[] {
    if (jail) return effectiveLabels();
    if (activeLabels) return [...activeLabels];
    return passthrough ? [...(currentProfile?.defaultLabels ?? [])] : defaultLabelsForCwd(localCwd);
  }

  // The effective label set is what actually ran. Agent labels come from
  // jail.agent.mode, not the requested labels the jail resolved. Every
  // view, menu, and edit path reads this one set.
  function effectiveLabels(): string[] {
    if (!jail) return currentLabelsFallback();
    const profile = currentProfile;
    const agentLabels = new Set(profile?.agentLabels ? [profile.agentLabels.dedicated, profile.agentLabels.shared] : []);
    const labels = new Set(jail.labels.filter((name) => !agentLabels.has(name)));
    if (profile?.agentLabels) {
      if (jail.agent.mode === "dedicated") labels.add(profile.agentLabels.dedicated);
      if (jail.agent.mode === "shared" || jail.agent.mode === "shared-fallback") labels.add(profile.agentLabels.shared);
    }
    const order = profile ? profile.grants.map((grant) => grant.label) : [...labels];
    return order.filter((name) => labels.has(name));
  }

  function currentLabelsFallback(): string[] {
    if (activeLabels) return [...activeLabels];
    return defaultLabelsForCwd(localCwd);
  }

  // The built-in tools share one execute shape. The local tool takes a
  // fifth ctx argument at runtime even though its type stops at four.
  interface ToolLike<TParams, TDetails> {
    execute(
      toolCallId: string,
      params: TParams,
      signal: AbortSignal | undefined,
      onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
      ctx?: ExtensionContext,
    ): Promise<AgentToolResult<TDetails>>;
  }

  function jailedExecute<TParams, TDetails>(localTool: ToolLike<TParams, TDetails>, makeTool: (j: Jail) => ToolLike<TParams, TDetails>) {
    return async (
      id: string,
      params: TParams,
      signal: AbortSignal | undefined,
      onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
      ctx?: ExtensionContext,
    ) => {
      const active = await ensureJail(ctx);
      if (!active) return localTool.execute(id, params, signal, onUpdate, ctx);
      return makeTool(active).execute(id, params, signal, onUpdate);
    };
  }

  // A passthrough session runs with its profile passthrough data and no
  // jail. /jail and /jail-edit read and refuse edits from this one label
  // set, so the profile stays in the same named commands.
  function initPassthroughProfile(classification: Classification): void {
    readEnvOnce();
    if (initialLabels && currentProfile?.passthrough) return;
    currentProfile = profileByKey(classification.profileKey);
    initialLabels = [...currentProfile.defaultLabels];
    initialSource = "identity";
    activeLabels = [...currentProfile.defaultLabels];
    activeSource = "identity";
  }

  async function ensureJail(ctx?: ExtensionContext): Promise<Jail | null> {
    if (passthrough || isPassthrough(ctx?.cwd || localCwd)) {
      passthrough = true;
      initPassthroughProfile(classifyIdentity(ctx?.cwd || localCwd));
      return null;
    }
    if (startError) throw startError;
    if (jail) return jail;
    initSelection(ctx);
    if (!starting) {
      const forced = process.env.JAIL_TOOLS_FORCE_START_FAILURE === "1";
      starting = startJail(localCwd, ctx, forced, {
        profile: currentProfile ?? profileByKey(classifyIdentity(ctx?.cwd || localCwd).profileKey),
        labels: activeLabels ?? defaultLabelsForCwd(ctx?.cwd || localCwd),
        source: activeSource,
      }).then(
        (created) => {
          jail = created;
          starting = null;
          activeLabels = [...created.labels];
          activeSource = created.permissions.source;
          setFooter(ctx, created);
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

  function sendJailMessage(kind: string, content: string, details: Record<string, unknown>): void {
    pi.sendMessage(
      { customType: "jail-perms-view", content, display: true, details: { kind, ...details } },
      { deliverAs: "nextTurn" },
    );
  }

  function sourceLabel(source: SelectionSource, profile: ProfileDef | null): string {
    if (source === "env") return "env profile (JAIL_TOOLS_PROFILE)";
    if (source === "session") return "session edit";
    if (source === "identity") return profile ? profile.identitySourceLabel : "identity profile";
    return "built-in default";
  }

  function viewProfile(cwd: string): ProfileDef {
    return currentProfile ?? profileByKey(classifyIdentity(cwd).profileKey);
  }

  function viewDetails(cwd: string = localCwd): Record<string, unknown> {
    const classification = classifyIdentity(cwd);
    const profile = viewProfile(cwd);
    const noJail = classification.passthrough;
    const resolved = noJail ? null : jail?.permissions ?? null;
    const labels = noJail ? [...profile.defaultLabels] : currentLabels();
    const source = noJail ? "identity" : (resolved?.source ?? activeSource);
    // Agent rows report what ran, not what was requested. A shared
    // fallback shows dedicated off and shared on. A dedicated run shows
    // shared off. The resolved binds carry the same truth.
    const agentUnitState = (name: string): string => {
      if (!jail) return labels.includes(name) ? "on" : "off";
      if (profile.agentLabels && name === profile.agentLabels.dedicated)
        return jail.agent.mode === "dedicated" ? "on" : "off";
      if (profile.agentLabels && name === profile.agentLabels.shared)
        return jail.agent.mode === "shared" || jail.agent.mode === "shared-fallback" ? "on" : "off";
      return labels.includes(name) ? "on" : "off";
    };
    const networkGrant = profile.grants.find((grant) => grant.kind === "network");
    return {
      passthrough: noJail,
      identityKind: classification.profileKey,
      identityLabel: classification.label,
      identityEnvVar: classification.identityEnvVar,
      cwdMatch: classification.cwdMatch,
      resolvedCwd: classification.resolvedCwd,
      scope: "session",
      workspace: { host: localCwd, guest: noJail ? null : GUEST_WORKSPACE },
      source,
      sourceLabel: sourceLabel(source, profile),
      network: noJail ? false : resolved ? resolved.network : networkGrant ? labels.includes(networkGrant.label) : false,
      agentRequested: noJail ? "off" : (resolved?.agentRequested ?? agentChoiceForLabels(profile, labels)),
      agentRunning: noJail ? "none" : jail ? jail.agent.mode : startError ? "none (jail failed)" : "none",
      selection: labels,
      units: profile.grants.map((grant) => ({
        name: grant.label,
        state: agentUnitState(grant.label),
        locked: isLockedForProfile(profile, grant),
        description: grant.description,
      })),
      lockedUnits: lockedLabelsFor(profile),
      lastChange,
      binds: noJail ? [] : (resolved?.binds ?? []).map((bind) => ({
        host: bind.host,
        guest: bind.guest,
        mode: bind.mode,
        unit: bind.unit,
      })),
      extraBwrapArgs: noJail ? [] : resolved ? [...resolved.extraBwrapArgs] : [],
    };
  }

  function renderViewText(details: Record<string, unknown>): string {
    const units = details.units as Array<{ name: string; state: string; locked: boolean; description: string }>;
    const lines = [
      "Jail permissions",
      "Identity: " + (details.identityLabel as string),
      "Scope: this session only",
      details.passthrough
        ? `Workspace: ${localCwd} (host, no jail bind)`
        : `Workspace: ${localCwd} -> ${GUEST_WORKSPACE}`,
      `Source: ${details.sourceLabel as string}`,
      `Network: ${details.network ? "on" : "off"}`,
      `SSH agent: requested ${details.agentRequested as string}, running ${details.agentRunning as string}`,
      `Last change this session: ${details.lastChange as string}`,
      "",
      "Units:",
      ...units.map((unit) => `${unit.name} | ${unit.state} | ${unit.description}${unit.locked ? " | locked" : ""}`),
      "",
      `Locked units: ${(details.lockedUnits as string[]).join(", ")}`,
    ];
    return lines.join("\n");
  }

  async function ensureViewState(ctx: ExtensionContext | undefined): Promise<boolean> {
    if (passthrough || isPassthrough(ctx?.cwd || localCwd)) {
      passthrough = true;
      initPassthroughProfile(classifyIdentity(ctx?.cwd || localCwd));
      return false;
    }
    if (!jail && !startError) {
      try {
        await ensureJail(ctx);
      } catch {
        /* startError now holds the failure; the view reports it */
      }
    }
    return true;
  }

  function validateTarget(target: string[]): string | null {
    const profile = currentProfile ?? viewProfile(localCwd);
    const initial = initialLabels ?? currentLabels();
    if (profile.passthrough) {
      const lockedLabel = profile.defaultLabels[0] ?? "";
      if (target.length > 0 && target.every((name) => name === lockedLabel)) return null;
      return `unit ${lockedLabel} is locked on for this session; no jail unit can turn on`;
    }
    let normalized: string[];
    try {
      normalized = normalizeLabels(profile, target);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    const lockedOff = lockedLabelsFor(profile).filter((label) => initial.includes(label) && !normalized.includes(label));
    if (lockedOff.length > 0) return `locked unit${lockedOff.length > 1 ? "s" : ""} ${lockedOff.join(", ")} cannot turn off in v1`;
    const agentLabels = new Set(profile.agentLabels ? [profile.agentLabels.dedicated, profile.agentLabels.shared] : []);
    const widened = normalized.filter((name) => !initial.includes(name) && !agentLabels.has(name));
    if (widened.length > 0) {
      return `sessions may only narrow themselves in v1; ${widened.join(", ")} was not in the session-start selection`;
    }
    const gitGrant = profile.grants.find((grant) => grant.validateGit);
    if (gitGrant && normalized.includes(gitGrant.label)) {
      try {
        validateGitBinds(localCwd);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }
    return null;
  }

  function diffInfo(current: string[], target: string[]): { added: string[]; removed: string[]; lines: string[] } {
    const profile = currentProfile ?? viewProfile(localCwd);
    const added = target.filter((name) => !current.includes(name));
    const removed = current.filter((name) => !target.includes(name));
    const effect = added.length && removed.length ? "mixed" : added.length ? "widening" : removed.length ? "narrowing" : "no change";
    const lines = [
      "Scope: session only",
      "Target: this session",
      `Effect class: ${effect}`,
      ...added.map((name) => `+ ${name}`),
      ...removed.map((name) => `- ${name}`),
    ];
    const rwLabels = new Set(profile.grants.filter((grant) => grant.rwBinds).map((grant) => grant.label));
    if ([...added, ...removed].some((name) => rwLabels.has(name))) {
      lines.push("Warning: this change alters read-write binds in the jail.");
    }
    if (profile.agentLabels && added.includes(profile.agentLabels.shared)) {
      lines.push(`Warning: ${profile.agentLabels.shared} binds the shared host ssh-agent socket; any process in the jail can ask that agent to sign.`);
    }
    return { added, removed, lines };
  }

  async function applySelection(targetRaw: string[], label: string, ctx: JailEditContext, viaYes: boolean, undo = false): Promise<void> {
    const profile = currentProfile ?? viewProfile(localCwd);
    const target = normalizeLabels(profile, targetRaw);
    const old = jail;
    const previousSelection = activeLabels ? [...activeLabels] : null;
    const previousSource = activeSource;
    await ctx?.waitForIdle?.();
    // Start the new jail before shutting the old one down. On failure the
    // old jail keeps running and the session stays usable. History and
    // the stored state entry commit only after the new jail runs.
    let runtimeDir: string | null = null;
    let created: Jail;
    try {
      runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "jail-tools-"));
      created = await startJail(localCwd, ctx, false, { profile, labels: target, source: "session", runtimeDir });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lastChange = label;
      try {
        if (runtimeDir) fs.rmSync(runtimeDir, { recursive: true, force: true });
      } catch {
        /* startJail may already have removed it */
      }
      if (old) {
        jail = old;
        activeLabels = previousSelection ?? [...old.labels];
        activeSource = previousSource;
        sendJailMessage(
          "jail-edit-failed",
          [
            `Restart failed (${label}): ${message}`,
            "The previous jail is still running. No state was stored for the failed selection.",
            "Fix the selection and retry with /jail-edit.",
          ].join("\n"),
          { applied: false, label, selection: target, error: message },
        );
      } else {
        startError = error instanceof Error ? error : new Error(message);
        jail = null;
        ctx?.ui?.setStatus?.(JAIL_NAME, "jail: failed");
        sendJailMessage(
          "jail-edit-failed",
          [
            `Restart failed (${label}): ${message}`,
            "No jail is running. Run /jail-edit undo or fix the selection and retry with /jail-edit.",
          ].join("\n"),
          { applied: false, label, selection: target, error: message },
        );
      }
      return;
    }
    if (undo) {
      historyCursor = Math.max(-1, historyCursor - 1);
    } else {
      historyEntries = historyEntries.slice(0, historyCursor + 1);
      historyEntries.push([...target]);
      historyCursor = historyEntries.length - 1;
    }
    pi.appendEntry(STATE_TYPE, {
      selection: target,
      profileKey: profile.key,
      source: "session",
      initial: initialLabels ? [...initialLabels] : [...target],
      history: historyEntries.map((entry) => [...entry]),
      cursor: historyCursor,
    });
    activeLabels = [...target];
    activeSource = "session";
    jail = created;
    startError = null;
    starting = null;
    lastChange = label;
    setFooter(ctx, created);
    if (old) await old.shutdown();
    const details = viewDetails();
    const applied = [
      `Applied (${label}) to this session.`,
      viaYes ? "--yes skipped the confirm turn." : "Confirmed by reply.",
      "",
      renderViewText(details),
    ].join("\n");
    sendJailMessage("jail-edit-applied", applied, { applied: true, viaYes, label, view: details });
  }

  async function presentDiff(targetRaw: string[], label: string, ctx: JailEditContext, opts: { dryRun: boolean; yes: boolean; undo?: boolean }): Promise<void> {
    const error = validateTarget(targetRaw);
    if (error) {
      sendJailMessage("jail-edit-error", `Cannot apply (${label}): ${error}`, { error, label });
      return;
    }
    const target = normalizeLabels(currentProfile ?? viewProfile(localCwd), targetRaw);
    const current = currentLabels();
    if (target.join(",") === current.join(",")) {
      sendJailMessage("jail-edit-nochange", `No change (${label}). The selection is unchanged.`, { label, selection: target });
      return;
    }
    const diff = diffInfo(current, target);
    const lines = [...diff.lines];
    if (opts.dryRun) lines.push("", "Dry run: nothing applied.");
    else if (!opts.yes) lines.push("", "Reply 1 or yes to apply. Any other reply cancels.");
    sendJailMessage("jail-edit-diff", lines.join("\n"), {
      label,
      added: diff.added,
      removed: diff.removed,
      dryRun: opts.dryRun,
      selection: target,
    });
    if (opts.dryRun) return;
    if (opts.yes) {
      await applySelection(target, label, ctx, true, Boolean(opts.undo));
      return;
    }
    pendingConfirm = { target, label, undo: Boolean(opts.undo) };
    pendingMenu = null;
  }

  function menuText(scratch: Set<string>): string {
    const profile = currentProfile ?? viewProfile(localCwd);
    const lines = profile.grants.map((grant, index) => {
      const state = scratch.has(grant.label) ? "on" : "off";
      return `${index + 1}. ${grant.label} | ${state} | ${grant.description}${isLockedForProfile(profile, grant) ? " | locked" : ""}`;
    });
    return [
      "Jail edit menu (session scope only)",
      ...lines,
      "",
      "Reply with a number to toggle that unit. Reply done to review the change. Reply cancel to cancel.",
    ].join("\n");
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
    async execute(id, params, signal, onUpdate) {
      const active = await ensureJail();
      if (!active) return localGrep.execute(id, params, signal, onUpdate);
      return executeJailedGrep(active, params);
    },
  });

  // worker_report runs host side in this Pi process. It registers only
  // in a structured worker session, and never for a bot or passthrough
  // identity kind. Coordinator and bot home sessions never see it. The
  // own task id resolves through the worker-list lookup at first use.
  // Only a non-null result caches, so a transient CLI failure clears the
  // promise and the next call retries the lookup.
  let ownTaskIdCache: string | null = null;
  let ownLookupPromise: Promise<OwnTaskLookup> | null = null;
  const resolveOwnTaskId = (): Promise<OwnTaskLookup> => {
    if (ownTaskIdCache !== null) return Promise.resolve({ kind: "found", taskId: ownTaskIdCache });
    ownLookupPromise ??= lookupOwnTaskId(process.env).then((lookup) => {
      if (lookup.kind === "found") ownTaskIdCache = lookup.taskId;
      else ownLookupPromise = null;
      return lookup;
    });
    return ownLookupPromise;
  };
  if (shouldRegisterWorkerReport(process.env, classifyIdentity(localCwd).reportEligible)) {
    pi.registerTool({
      name: "worker_report",
      label: "Worker report",
      description:
        "Report the outcome of this structured worker task to Orca on the host. Call it once when the task is completed, blocked, or failed.",
      promptSnippet: "Report a structured worker task outcome to Orca",
      parameters: {
        type: "object",
        properties: {
          task_id: { type: "string", description: "Task id from the dispatch, shaped task_<id>." },
          status: {
            type: "string",
            enum: ["completed", "blocked", "failed"],
            description: "Task outcome. Blocked maps to the Orca task-update blocked status.",
          },
          report: {
            type: "string",
            description: `Report text for the task result, non-empty, at most ${WORKER_REPORT_MAX_CHARS} characters.`,
          },
        },
        required: ["task_id", "status", "report"],
        additionalProperties: false,
      },
      async execute(_id: string, params: unknown) {
        const lookup = await resolveOwnTaskId();
        let ownTaskId: string;
        switch (lookup.kind) {
          case "found":
            ownTaskId = lookup.taskId;
            break;
          case "truncated":
            throw new Error("worker_report: own task lookup truncated past the page cap; retry may succeed");
          case "not-found":
            throw new Error("worker_report: own task could not be resolved for this structured worker terminal");
          default: {
            const exhaustive: never = lookup;
            throw new Error(`worker_report: unknown lookup result ${String(exhaustive)}`);
          }
        }
        const text = await runWorkerReport(isRecord(params) ? params : {}, undefined, undefined, ownTaskId);
        return { content: [{ type: "text", text }], details: { ok: true } };
      },
    });
  }

  pi.registerCommand("jail", {
    description: "Show jail permissions for this session",
    getArgumentCompletions: (prefix: string) => {
      const values = ["json", ...viewProfile(localCwd).grants.map((grant) => grant.label)];
      const items = values.filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value }));
      return items.length > 0 ? items : null;
    },
    handler: async (args: string, ctx) => {
      const cwd = ctx.cwd || localCwd;
      await ensureViewState(ctx);
      const trimmed = (args || "").trim();
      if (trimmed === "json") {
        const details = viewDetails(cwd);
        sendJailMessage("jail-view-json", JSON.stringify(details, null, 2), details);
        return;
      }
      if (trimmed) {
        const name = trimmed.split(/\s+/)[0];
        const unitProfile = viewProfile(cwd);
        const def = unitProfile.grants.find((grant) => grant.label === name);
        if (!def) {
          const valid = unitProfile.grants.map((grant) => grant.label);
          sendJailMessage("jail-view-error", `Unknown unit ${name}. Valid units: ${valid.join(", ")}`, {
            error: `unknown unit ${name}`,
            validUnits: valid,
          });
          return;
        }
        const details = viewDetails(cwd);
        const binds = (details.binds as Array<Record<string, unknown>>).filter((bind) => bind.unit === name);
        const on = currentLabels().includes(name);
        const content = [
          `Unit ${name}`,
          `State: ${on ? "on" : "off"}${isLockedForProfile(unitProfile, def) ? " (locked)" : ""}`,
          `Effect: ${def.description}`,
          `Binds (${binds.length}): ${binds.map((bind) => `${bind.host} -> ${bind.guest as string} (${bind.mode as string})`).join("; ") || "none"}`,
        ].join("\n");
        sendJailMessage("jail-unit", content, { unit: name, state: on ? "on" : "off", locked: isLockedForProfile(unitProfile, def), description: def.description, binds });
        return;
      }
      const details = viewDetails(cwd);
      const prefix = startError ? `Jail startup failed: ${startError.message}\n\n` : "";
      sendJailMessage("jail-view", prefix + renderViewText(details), details);
    },
  });

  pi.registerCommand("jail-edit", {
    description: "Change jail permissions for this session only",
    getArgumentCompletions: (prefix: string) => {
      const parts = (prefix || "").split(" ");
      const last = parts[parts.length - 1] || "";
      let values: string[] = [];
      if (parts.length <= 1) values = [...EDIT_VERBS, ...EDIT_FLAGS];
      else if (["toggle", "enable", "disable"].includes(parts[0]) && parts.length === 2) values = [...viewProfile(localCwd).grants.map((g) => g.label), ...EDIT_FLAGS];
      else if (parts[0] === "set" && parts.length === 2) values = ["ssh-agent"];
      else if (parts[0] === "set" && parts.length === 3) values = ["dedicated", "shared", "off"];
      else values = EDIT_FLAGS;
      const items = values.filter((value) => value.startsWith(last)).map((value) => ({ value, label: value }));
      return items.length > 0 ? items : null;
    },
    handler: async (args: string, ctx) => {
      await ensureViewState(ctx);
      const tokens = (args || "").trim().split(/\s+/).filter(Boolean);
      if (tokens.includes("--persist")) {
        sendJailMessage(
          "jail-edit-persist-refused",
          "Persist scope is not available in v1. The host-only bot store is a later phase. This command changes this session only.",
          { error: "persist not available in v1" },
        );
        return;
      }
      const flags = tokens.filter((token) => token.startsWith("--"));
      const unknownFlag = flags.find((flag) => !EDIT_FLAGS.includes(flag));
      if (unknownFlag) {
        sendJailMessage("jail-edit-error", `Unknown flag ${unknownFlag}. Flags: ${EDIT_FLAGS.join(", ")}`, { error: `unknown flag ${unknownFlag}` });
        return;
      }
      const dryRun = flags.includes("--dry-run");
      const yes = flags.includes("--yes");
      const words = tokens.filter((token) => !token.startsWith("--"));
      const current = currentLabels();
      if (words.length === 0 || words[0] === "menu") {
        pendingMenu = { scratch: new Set(current) };
        pendingConfirm = null;
        sendJailMessage("jail-edit-menu", menuText(pendingMenu.scratch), { selection: current });
        return;
      }
      const verb = words[0];
      if (!EDIT_VERBS.includes(verb)) {
        sendJailMessage("jail-edit-error", `Unknown verb ${verb}. Verbs: ${EDIT_VERBS.join(", ")}`, { error: `unknown verb ${verb}` });
        return;
      }
      if (verb === "undo") {
        let target: string[] | null = null;
        if (historyCursor > 0) target = historyEntries[historyCursor - 1];
        else if (historyCursor === 0) target = initialLabels;
        if (!target || target.join(",") === current.join(",")) {
          sendJailMessage("jail-edit-nochange", "Nothing to undo. No earlier selection is stored for this session.", {});
          return;
        }
        await presentDiff([...target], "undo", ctx, { dryRun, yes, undo: true });
        return;
      }
      if (verb === "reset") {
        const target = initialLabels ?? defaultLabelsForCwd(ctx.cwd || localCwd);
        await presentDiff([...target], "reset", ctx, { dryRun, yes });
        return;
      }
      if (verb === "set") {
        if (words[1] !== "ssh-agent" || !words[2] || !["dedicated", "shared", "off"].includes(words[2])) {
          sendJailMessage("jail-edit-error", "Use: /jail-edit set ssh-agent dedicated|shared|off", { error: "bad set form" });
          return;
        }
        const profile = currentProfile ?? viewProfile(localCwd);
        const agentLabels = new Set(profile.agentLabels ? [profile.agentLabels.dedicated, profile.agentLabels.shared] : []);
        const scratch = new Set(current.filter((name) => !agentLabels.has(name)));
        if (profile.agentLabels && words[2] === "dedicated") scratch.add(profile.agentLabels.dedicated);
        if (profile.agentLabels && words[2] === "shared") scratch.add(profile.agentLabels.shared);
        await presentDiff([...scratch], `set ssh-agent ${words[2]}`, ctx, { dryRun, yes });
        return;
      }
      const unit = words[1];
      const profile = currentProfile ?? viewProfile(localCwd);
      const grant = unit ? profile.grants.find((entry) => entry.label === unit) : undefined;
      if (!unit || !grant) {
        const valid = profile.grants.map((entry) => entry.label);
        sendJailMessage("jail-edit-error", `Unknown unit ${unit ?? ""}. Valid units: ${valid.join(", ")}`, {
          error: `unknown unit ${unit ?? ""}`,
          validUnits: valid,
        });
        return;
      }
      if (lockedLabelsFor(profile).includes(unit) && verb !== "enable") {
        const why = grant.lockedWhy ?? `${unit} is locked on in v1`;
        sendJailMessage("jail-edit-error", `Cannot ${verb} ${unit}: ${why}.`, { error: why, unit });
        return;
      }
      const scratch = new Set(current);
      if (verb === "toggle") {
        if (scratch.has(unit)) scratch.delete(unit);
        else scratch.add(unit);
      } else if (verb === "enable") scratch.add(unit);
      else scratch.delete(unit);
      await presentDiff([...scratch], `${verb} ${unit}`, ctx, { dryRun, yes });
    },
  });

  pi.on("input", async (event: InputEvent, ctx: ExtensionContext) => {
    if (pendingConfirm) {
      const reply = String(event?.text ?? "").trim().toLowerCase();
      if (reply === "1" || reply === "yes") {
        const pending = pendingConfirm;
        pendingConfirm = null;
        await applySelection(pending.target, pending.label, ctx, false, pending.undo);
        return { action: "handled" };
      }
      pendingConfirm = null;
      sendJailMessage("jail-edit-cancelled", "Jail edit cancelled. Nothing was applied; no session state was appended.", { cancelled: true });
      return { action: "continue" };
    }
    if (pendingMenu) {
      const text = String(event?.text ?? "").trim();
      const lower = text.toLowerCase();
      if (lower === "cancel") {
        pendingMenu = null;
        sendJailMessage("jail-edit-cancelled", "Jail edit cancelled. Nothing was applied; no session state was appended.", { cancelled: true });
        return { action: "handled" };
      }
      if (lower === "done") {
        const scratch = pendingMenu.scratch;
        pendingMenu = null;
        await presentDiff([...scratch], "menu edit", ctx, { dryRun: false, yes: false });
        return { action: "handled" };
      }
      if (/^\d+$/.test(text)) {
        const index = Number.parseInt(text, 10) - 1;
        const grant = (currentProfile ?? viewProfile(localCwd)).grants[index];
        if (grant) {
          if (lockedLabelsFor(currentProfile ?? viewProfile(localCwd)).includes(grant.label)) {
            sendJailMessage("jail-edit-menu", `${menuText(pendingMenu.scratch)}\n\n${grant.label} is locked and cannot toggle.`, { selection: [...pendingMenu.scratch] });
          } else {
            if (pendingMenu.scratch.has(grant.label)) pendingMenu.scratch.delete(grant.label);
            else pendingMenu.scratch.add(grant.label);
            sendJailMessage("jail-edit-menu", menuText(pendingMenu.scratch), { selection: [...pendingMenu.scratch] });
          }
          return { action: "handled" };
        }
      }
      pendingMenu = null;
      sendJailMessage("jail-edit-cancelled", "Jail edit cancelled. Nothing was applied; no session state was appended.", { cancelled: true });
      return { action: "continue" };
    }
    return { action: "continue" };
  });

  pi.on("user_bash", async (_event, ctx) => {
    const active = await ensureJail(ctx);
    if (!active) return undefined;
    return { operations: makeBashOps(active) };
  });

  pi.on("session_start", async (_event, ctx) => {
    readEnvOnce();
    passthrough = isPassthrough(ctx?.cwd || localCwd);
    if (passthrough) {
      initPassthroughProfile(classifyIdentity(ctx?.cwd || localCwd));
      ctx?.ui?.setStatus?.(JAIL_NAME, "passthrough");
      return;
    }
    initSelection(ctx);
    await ensureJail(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    readEnvOnce();
    if (passthrough || isPassthrough(ctx.cwd || localCwd)) return;
    const branch = branchState(ctx);
    let restored: string[];
    let restoredSource: SelectionSource;
    if (branch) {
      applyBranchState(branch);
      restored = withRestoredBotArdiaGrant({
        profile: currentProfile ?? viewProfile(localCwd),
        savedSelections: [branch.initial, ...branch.history, branch.selection],
        selection: branch.selection,
      });
      restoredSource = "session";
    } else {
      // A tree node before the first edit has no entry. Restore the
      // session-start selection and clear undo history.
      historyEntries = [];
      historyCursor = -1;
      if (!initialLabels) return;
      restored = [...initialLabels];
      restoredSource = initialSource;
    }
    activeLabels = [...restored];
    activeSource = restoredSource;
    if (jail && restored.join(",") !== [...jail.labels].join(",")) {
      // Start the restored jail before shutting the old one down. On
      // failure the old jail keeps running and stays the active selection.
      const old = jail;
      try {
        const created = await startJail(localCwd, ctx, false, { profile: currentProfile ?? viewProfile(localCwd), labels: restored, source: restoredSource });
        jail = created;
        activeLabels = [...created.labels];
        activeSource = created.permissions.source;
        setFooter(ctx, created);
        await old.shutdown();
      } catch {
        jail = old;
        activeLabels = [...old.labels];
        activeSource = old.permissions.source;
        startError = null;
      }
    } else if (!jail && startError) {
      // No jail is running and startup already failed once. The restored
      // selection may differ, so retry through the normal ensureJail path
      // instead of staying failed.
      startError = null;
      starting = null;
      try {
        await ensureJail(ctx);
      } catch {
        /* ensureJail recorded the new startError */
      }
    }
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
