/**
 * Model roles: the models file, the IST peak window and the role resolver.
 *
 * A role is a usage name (bot, fast_worker, deep_worker, reviewer, visual), never a
 * model id written into a brief or a prompt. Each role reads a base key from
 * the models file; during DeepSeek peak a role with a <ROLE>_PEAK key uses
 * that instead. THREADS_PEAK_OVERRIDE=peak or off-peak forces the branch,
 * in the models file or in the environment.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { oneLine, pyRepr } from "./py-text.ts";

export const MODELS_FILE = path.join(os.homedir(), ".pi", "user", "threads", "models.env");
export const MODELS_EXAMPLE = "~/.pi/agent/tooling/examples/models.example";

export const ROLES = ["bot", "fast_worker", "deep_worker", "reviewer", "visual"] as const;
export type Role = (typeof ROLES)[number];

export type PeakOverride = "peak" | "off-peak";

export interface ModelSelection {
  provider: string;
  model: string;
}

export interface ResolveOptions {
  modelsPath?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

export class ModelRolesError extends Error {}

const PEAK_ZONE = "Asia/Kolkata";
// DeepSeek peak: Mon-Fri 06:30-09:30 and 11:30-15:30 IST, inclusive start,
// exclusive end, as minutes from midnight.
const PEAK_WINDOWS: ReadonlyArray<readonly [number, number]> = [
  [6 * 60 + 30, 9 * 60 + 30],
  [11 * 60 + 30, 15 * 60 + 30],
];
const PEAK_WEEKDAYS = new Set(["Mon", "Tue", "Wed", "Thu", "Fri"]);

/** Parse the KEY=VALUE lines of a models file. */
export function parseModels(text: string): Record<string, string> {
  const models: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const at = trimmed.indexOf("=");
    const name = trimmed.slice(0, at).trim().replace(/^export /, "");
    models[name] = trimmed.slice(at + 1).trim().replace(/^['"]|['"]$/g, "");
  }
  return models;
}

/** Read a models file, naming the example when it is missing or unreadable. */
export function readModels(modelsPath: string): Record<string, string> {
  let text: string;
  try {
    text = fs.readFileSync(modelsPath, "utf-8");
  } catch (error) {
    const cause = error as NodeJS.ErrnoException;
    if (cause.code === "ENOENT") {
      const parent = path.dirname(modelsPath);
      const create = fs.existsSync(parent) ? "" : `create ${parent} and `;
      throw new ModelRolesError(`no models file at ${modelsPath}; ${create}copy ${MODELS_EXAMPLE} to ${modelsPath}`);
    }
    throw new ModelRolesError(`could not read ${modelsPath}: ${oneLine(cause.message)}`);
  }
  return parseModels(text);
}

/** Whether a moment falls inside DeepSeek's peak window in Asia/Kolkata. */
export function isPeakIst(when: Date = new Date()): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: PEAK_ZONE,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(when);
  const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
  if (!PEAK_WEEKDAYS.has(pick("weekday"))) return false;
  const hour = Number(pick("hour")) % 24;
  const minutes = hour * 60 + Number(pick("minute"));
  return PEAK_WINDOWS.some(([start, end]) => minutes >= start && minutes < end);
}

function peakOverride(modelsPath: string, models: Record<string, string>, env: NodeJS.ProcessEnv): PeakOverride | undefined {
  const fromEnv = (env.THREADS_PEAK_OVERRIDE ?? "").trim();
  const fromFile = (models.THREADS_PEAK_OVERRIDE ?? "").trim();
  const raw = fromEnv || fromFile;
  if (!raw) return undefined;
  if (raw === "peak" || raw === "off-peak") return raw;
  const source = fromEnv ? "THREADS_PEAK_OVERRIDE in the environment" : `${modelsPath}: THREADS_PEAK_OVERRIDE`;
  throw new ModelRolesError(`${source} is ${pyRepr(raw)}; use peak or off-peak`);
}

function expandModelsPath(text: string): string {
  if (text === "~") return os.homedir();
  if (text.startsWith("~/")) return path.join(os.homedir(), text.slice(2));
  return text;
}

/**
 * Resolve one role to the provider and model its key names right now.
 * Invalid overrides and missing or malformed keys refuse with one line.
 */
export function resolveRole(role: Role, options: ResolveOptions = {}): ModelSelection {
  const env = options.env ?? process.env;
  const modelsPath = expandModelsPath(options.modelsPath ?? env.THREADS_MODELS ?? MODELS_FILE);
  const models = readModels(modelsPath);
  const override = peakOverride(modelsPath, models, env);
  const peak = override === undefined ? isPeakIst(options.now) : override === "peak";
  const baseKey = role.toUpperCase();
  const peakKey = `${baseKey}_PEAK`;
  const key = peak && models[peakKey] !== undefined ? peakKey : baseKey;
  const value = models[key];
  if (value === undefined) {
    throw new ModelRolesError(`${modelsPath} has no ${key}; ${MODELS_EXAMPLE} lists the role keys`);
  }
  if (!value) {
    throw new ModelRolesError(`${modelsPath}: ${key} is empty; ${MODELS_EXAMPLE} shows the shape`);
  }
  const at = value.indexOf("/");
  const provider = at < 0 ? value : value.slice(0, at);
  const model = at < 0 ? "" : value.slice(at + 1);
  if (at < 0 || !provider || !model) {
    throw new ModelRolesError(`${modelsPath}: ${key}=${pyRepr(value)} is not provider/model; ${MODELS_EXAMPLE} shows the shape`);
  }
  return { provider, model };
}
