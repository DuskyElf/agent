/**
 * Linked-worktree git bind resolution for jail-tools, host side only.
 *
 * host.ts imports this module to resolve the bind pairs git needs inside
 * the jail and the protected read-only binds over git config and hooks.
 * The daemon never imports it, and it is not bound into the guest. The
 * parsing and validation rules that used to live in host.ts live here,
 * with the same policy errors.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { GUEST_WORKSPACE } from "./permissions.ts";

export interface GitBindPair {
  host: string;
  guest: string;
}

function policyError(message: string): Error {
  return new Error(`jail-tools: confinement error in jail "jail-tools": ${message}`);
}

export function canonical(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function gitBin(): string {
  for (const dir of (process.env.PATH || "").split(":")) {
    if (!dir) continue;
    const candidate = path.join(dir, "git");
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile() || (st.mode & 0o111) === 0) continue;
      return fs.realpathSync(candidate);
    } catch {
      continue;
    }
  }
  return "git";
}

/** The workspace .git entry, at the workspace root only. The jail binds
 * localCwd at /workspace, so a .git entry in an ancestor directory sits
 * outside the jail entirely. Binding its git dirs read-write would widen
 * confinement without making git work inside. The lstat result travels
 * with the path, so callers do not stat the same entry twice. */
function findGitEntry(cwd: string): { entry: string; st: fs.Stats } | null {
  const entry = path.join(cwd, ".git");
  try {
    return { entry, st: fs.lstatSync(entry) };
  } catch {
    return null;
  }
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function hasCommonDir(dir: string): boolean {
  return fs.existsSync(path.join(dir, "commondir"));
}

/** Validate one git dir. A gitfile can name any host directory, so a bare
 * directory check would let a crafted workspace bind a private dir such as
 * an ssh dir read-write. A real git dir carries a HEAD file, plus either its
 * own objects dir or a commondir file for a per-worktree git dir. The common
 * dir must carry objects and refs, which only a real common dir does. */
function assertGitDir(dir: string, label: string): void {
  if (!isDir(dir)) throw policyError(`${label} ${dir} is missing or is not a directory`);
  if (!fs.existsSync(path.join(dir, "HEAD"))) {
    throw policyError(`${label} ${dir} is not a git directory (no HEAD file)`);
  }
  if (!isDir(path.join(dir, "objects")) && !hasCommonDir(dir)) {
    throw policyError(`${label} ${dir} is not a git directory (no objects dir or commondir file)`);
  }
}

function assertCommonDir(dir: string, label: string): void {
  assertGitDir(dir, label);
  if (!isDir(path.join(dir, "objects")) || !isDir(path.join(dir, "refs"))) {
    throw policyError(`${label} ${dir} is not a common git directory (no objects and refs dirs)`);
  }
}

/** Resolve the commondir file inside one concrete git dir, if it has one.
 * Returns the raw file content and the host common dir it points to. */
function resolveCommonDir(gitDir: string, label: string): { raw: string; commonDir: string } | null {
  if (!hasCommonDir(gitDir)) return null;
  const commonFile = path.join(gitDir, "commondir");
  let common: string;
  try {
    common = fs.readFileSync(commonFile, "utf8").trim();
  } catch {
    throw policyError(`cannot read commondir ${commonFile}`);
  }
  if (!common) throw policyError(`commondir ${commonFile} is empty`);
  const commonDir = path.isAbsolute(common) ? common : path.resolve(gitDir, common);
  assertCommonDir(commonDir, `${label} commondir ${commonFile} points to`);
  return { raw: common, commonDir };
}

/** Provenance for a per-worktree git dir. A real per-worktree git dir holds
 * a gitdir file that points back at its worktree .git entry. A crafted
 * gitfile that names another worktree's git dir fails this check, so the
 * jail binds only the git dir that belongs to this workspace. A git dir
 * with no commondir file (a main repo .git, or a submodule git dir reached
 * the same way) has no back-pointer to check. The README states the limit
 * that remains for that case. */
function assertGitdirBackPointer(gitDir: string, gitEntry: string): void {
  if (!hasCommonDir(gitDir)) return;
  const backFile = path.join(gitDir, "gitdir");
  let back: string;
  try {
    back = fs.readFileSync(backFile, "utf8").trim();
  } catch {
    throw policyError(`per-worktree git dir ${gitDir} has no readable gitdir back-pointer`);
  }
  if (!back) throw policyError(`per-worktree git dir ${gitDir} has an empty gitdir back-pointer`);
  const resolved = path.isAbsolute(back) ? back : path.resolve(gitDir, back);
  if (!sameEntryPath(resolved, gitEntry)) {
    throw policyError(`gitfile ${gitEntry} points to per-worktree git dir ${gitDir} that belongs to ${resolved}`);
  }
}

/** Compare two paths to a .git entry without following the entry itself.
 * Canonicalizing the full path follows a symlinked .git to its git dir on
 * both sides, which would make any per-worktree dir pass for a symlinked
 * entry. Canonicalizing only the parent directory resolves symlinked
 * components above the entry and leaves the entry name in place. */
function sameEntryPath(a: string, b: string): boolean {
  const norm = (p: string) => path.join(canonical(path.dirname(p)), path.basename(p));
  return norm(a) === norm(b);
}

/** Raw core.worktree from a git dir config, or null. A submodule git dir
 * sets it to the submodule checkout, relative to the git dir. On the host
 * that resolves to the submodule workspace, but inside the jail the git
 * dir sits at a different guest path, so the same relative target does
 * not land on /workspace and git fails with a raw chdir error. The caller
 * resolves the raw value from the guest git dir and fails closed when it
 * does not land on /workspace. A per-worktree git dir has no config file,
 * so it returns null here. */
function readCoreWorktree(gitDir: string): string | null {
  if (hasCommonDir(gitDir)) return null;
  try {
    const out = execFileSync(gitBin(), ["config", "--file", path.join(gitDir, "config"), "--get", "core.worktree"], {
      encoding: "utf8",
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

/** Parse a .git file the way git does. Git requires the literal prefix
 * "gitdir: " (one space), then the path, and strips every trailing CR or
 * LF. Trailing spaces and tabs stay part of the path in git, so git
 * rejects them only when that path does not exist. This parser rejects
 * them outright, which stays fail closed. Anything looser (a tab after
 * the colon, a second space, an extra nonblank line) makes a path git
 * rejects, so the host must fail closed with a policy error instead of
 * binding dirs and letting git fail raw inside the jail. */
function parseGitfile(contents: string, gitEntry: string): string {
  if (!contents.startsWith("gitdir: ")) throw policyError(`gitfile ${gitEntry} has no gitdir line`);
  const line = contents.slice("gitdir: ".length).replace(/[\r\n]+$/, "");
  if (/[\r\n]/.test(line)) throw policyError(`gitfile ${gitEntry} has extra lines after its gitdir line`);
  if (/[ \t]$/.test(line)) throw policyError(`gitfile ${gitEntry} has trailing whitespace in its gitdir line`);
  if (!line) throw policyError(`gitfile ${gitEntry} has an empty gitdir line`);
  return line;
}

interface GitDirs {
  gitDir: string;
  commonDir: string;
  isDirectory: boolean;
  pairs: GitBindPair[];
}

/** Resolve the workspace .git entry to its git dir, common dir, and bind
 * pairs. A normal checkout has a .git directory inside the workspace bind
 * and needs no extra bind pairs, so pairs carry only the guest base the
 * protected binds use. A linked entry resolves through the validated
 * gitfile or symlink path below. */
function resolveGitDirs(localCwd: string): GitDirs | null {
  const found = findGitEntry(localCwd);
  if (!found) return null;
  const { entry: gitEntry, st } = found;
  if (st.isDirectory()) {
    const gitDir = gitEntry;
    let commonDir = gitDir;
    try {
      const resolvedCommon = resolveCommonDir(gitDir, `.git dir ${gitEntry}`);
      if (resolvedCommon) commonDir = resolvedCommon.commonDir;
    } catch {
      commonDir = gitDir;
    }
    const guestGitDir = path.join(GUEST_WORKSPACE, ".git");
    const pairs: GitBindPair[] = [{ host: gitDir, guest: guestGitDir }];
    const canonicalGitDir = canonical(gitDir);
    if (canonicalGitDir !== gitDir) pairs.push({ host: canonicalGitDir, guest: guestGitDir });
    return { gitDir, commonDir, isDirectory: true, pairs };
  }

  let gitDir: string;
  let rawTarget: string | null = null;
  if (st.isSymbolicLink()) {
    try {
      rawTarget = fs.readlinkSync(gitEntry);
    } catch {
      throw policyError(`cannot read symlink target of ${gitEntry}`);
    }
    gitDir = canonical(gitEntry);
    assertGitDir(gitDir, `gitfile symlink ${gitEntry} points to`);
  } else {
    let contents: string;
    try {
      contents = fs.readFileSync(gitEntry, "utf8");
    } catch {
      throw policyError(`cannot read gitfile ${gitEntry}`);
    }
    rawTarget = parseGitfile(contents, gitEntry);
    gitDir = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(path.dirname(gitEntry), rawTarget);
    assertGitDir(gitDir, `gitfile ${gitEntry} points to`);
  }
  assertGitdirBackPointer(gitDir, gitEntry);

  const resolved = resolveCommonDir(gitDir, `gitfile ${gitEntry}`);
  const commonDir = resolved ? resolved.commonDir : gitDir;
  if (!resolved) assertCommonDir(commonDir, `gitfile ${gitEntry} points to`);

  // Bind pairs. Every dir is bound at its exact host path and at its resolved
  // form, for targets written through symlinked components. Git inside the
  // jail also resolves a relative target from the guest .git path at
  // /workspace/.git, and an absolute symlink target verbatim, so both
  // entry kinds need that guest-resolved pair too. The commondir guest
  // path follows from the guest git dir the same way.
  const pairs: GitBindPair[] = [];
  const add = (host: string, guest: string) => {
    if (guest === "/") return;
    if (!pairs.some((b) => b.host === host && b.guest === guest)) pairs.push({ host, guest });
  };
  add(commonDir, commonDir);
  add(gitDir, gitDir);
  add(canonical(commonDir), canonical(commonDir));
  add(canonical(gitDir), canonical(gitDir));
  const guestEntry = path.join(GUEST_WORKSPACE, ".git");
  let guestGitDir: string | null = null;
  if (rawTarget) {
    guestGitDir = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(path.dirname(guestEntry), rawTarget);
    add(gitDir, guestGitDir);
  }
  if (guestGitDir && resolved && !path.isAbsolute(resolved.raw)) {
    add(commonDir, path.resolve(guestGitDir, resolved.raw));
  }
  const coreWorktree = readCoreWorktree(gitDir);
  if (coreWorktree && guestGitDir) {
    const guestWorktree = path.isAbsolute(coreWorktree) ? coreWorktree : path.resolve(guestGitDir, coreWorktree);
    if (guestWorktree !== GUEST_WORKSPACE) {
      throw policyError(
        `git dir ${gitDir} sets core.worktree to ${guestWorktree} inside the jail, not ${GUEST_WORKSPACE}; submodule workspaces are not supported, use a standalone checkout or disable jail-tools`,
      );
    }
  }
  // Shallow guest paths first, so a common dir bound at a parent guest path
  // does not hide a per-worktree git dir bound below it.
  pairs.sort((a, b) => a.guest.split("/").length - b.guest.split("/").length);
  return { gitDir, commonDir, isDirectory: false, pairs };
}

/** Resolve a linked worktree's .git entry to the bind pairs git needs
 * inside the jail, for both entry kinds. A normal checkout has a .git
 * directory and needs no bind. Anything that cannot be resolved to a real
 * git dir gets a policy error, never a raw git error. */
export function linkedGitBinds(localCwd: string): GitBindPair[] {
  const resolved = resolveGitDirs(localCwd);
  if (!resolved || resolved.isDirectory) return [];
  return resolved.pairs;
}

/** Read-only binds over the git config file and hooks directories, for
 * every guest base the git dirs bind at. The git-rw unit emits these
 * after its read-write binds, so they mount on top and a jailed worker
 * cannot rewrite config or hooks that host git executes later. A missing
 * config file or hooks dir is skipped. */
export function protectedGitBinds(localCwd: string): GitBindPair[] {
  const resolved = resolveGitDirs(localCwd);
  if (!resolved) return [];
  const dirs = new Set([
    resolved.gitDir,
    resolved.commonDir,
    canonical(resolved.gitDir),
    canonical(resolved.commonDir),
  ]);
  const out: GitBindPair[] = [];
  const add = (host: string, guest: string) => {
    if (guest === "/") return;
    if (!out.some((b) => b.host === host && b.guest === guest)) out.push({ host, guest });
  };
  for (const base of resolved.pairs) {
    if (!dirs.has(base.host)) continue;
    for (const sub of ["config", "hooks"]) {
      const hostPath = path.join(base.host, sub);
      let st: fs.Stats;
      try {
        st = fs.statSync(hostPath);
      } catch {
        continue;
      }
      if (sub === "config" && !st.isFile()) continue;
      if (sub === "hooks" && !st.isDirectory()) continue;
      add(hostPath, path.join(base.guest, sub));
    }
  }
  return out;
}
