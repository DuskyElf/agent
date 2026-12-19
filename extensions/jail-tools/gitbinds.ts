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
import { GUEST_WORKSPACE, type OwnedPlaceholder } from "./permissions.ts";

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

export function isDir(p: string): boolean {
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
  // An empty commondir reads as absent. Our commondir placeholder holds
  // a dot and newline, never empty, so an empty file here is a leftover
  // 0-byte mountpoint from an older scheme or a broken repo, and host git
  // resolution must not choke on it while a jail runs.
  if (!common) return null;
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
  entry: string;
  gitDir: string;
  commonDir: string;
  isDirectory: boolean;
  entryIsSymlink: boolean;
  pairs: GitBindPair[];
}

/** Resolve the workspace .git entry to its git dir, common dir, and bind
 * pairs. A normal checkout binds its .git directory as an explicit
 * mountpoint at /workspace/.git, so the guest cannot rename or replace
 * the entry inside the workspace bind. A linked entry resolves through
 * the validated gitfile or symlink path below. */
function resolveGitDirs(localCwd: string): GitDirs | null {
  const found = findGitEntry(localCwd);
  if (!found) return null;
  const { entry: gitEntry, st } = found;
  if (st.isDirectory()) {
    const gitDir = gitEntry;
    const resolvedCommon = resolveCommonDir(gitDir, `.git dir ${gitEntry}`);
    const commonDir = resolvedCommon ? resolvedCommon.commonDir : gitDir;
    if (commonDir !== gitDir) {
      // A directory .git whose commondir resolves to a different common
      // dir is refused outright. Validation cannot save this shape: the
      // gitdir back-pointer and HEAD markers are files a crafted
      // workspace writes itself, and accepting them binds the foreign
      // repo read-write. Real linked worktrees reach their git dir
      // through a gitfile, so no legitimate shape needs a foreign
      // commondir on a directory .git. A commondir resolving to the git
      // dir itself, including our own dot placeholder, counts as absent
      // for pair emission: resolveCommonDir above still validates the
      // common dir through assertCommonDir, while no extra pairs and no
      // foreign validation run for it.
      throw policyError(
        `.git dir ${gitEntry} in workspace ${localCwd} has a commondir pointing at a foreign common dir ${commonDir}; refusing to start the jail`,
      );
    }
    const guestGitDir = path.join(GUEST_WORKSPACE, ".git");
    const pairs: GitBindPair[] = [{ host: gitDir, guest: guestGitDir }];
    const canonicalGitDir = canonical(gitDir);
    if (canonicalGitDir !== gitDir) pairs.push({ host: canonicalGitDir, guest: guestGitDir });
    return { entry: gitEntry, gitDir, commonDir, isDirectory: true, entryIsSymlink: false, pairs };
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
  return { entry: gitEntry, gitDir, commonDir, isDirectory: false, entryIsSymlink: st.isSymbolicLink(), pairs };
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

/** Read-only binds over git metadata, plus guest tmpfs paths for hooks
 * dirs the host repo does not have. The protected binds cover the config
 * file at the common dir (required, see below), config.worktree, the
 * commondir and gitdir pointer files, and the hooks directories, at every
 * guest base the git dirs bind at. For a non-directory .git entry the
 * gitfile itself binds read-only at /workspace/.git, so the guest cannot
 * rewrite it to point at a crafted gitdir. A missing config file at the
 * common dir refuses with a policy error naming the repo, because a git
 * repo without config is already broken and an empty guest config would
 * silently change identity. A missing hooks dir gets a guest tmpfs mount
 * instead, so guest writes land in the guest and never reach the host. */
export interface ProtectedGitBinds {
  binds: GitBindPair[];
  tmpfs: string[];
  owned: OwnedPlaceholder[];
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Placeholder file contents for absent optional git metadata. A missing
 * commondir placeholder holds a single dot and newline, which git reads
 * as a no-op common dir pointing at the gitdir itself. The other
 * placeholders are empty files. The host files are pre-created at the
 * real repo paths before bwrap mounts over them, so host git reads valid
 * content while the jail runs instead of a 0-byte mountpoint artifact. */
function placeholderContent(sub: string): string {
  return sub === "commondir" ? ".\n" : "";
}

/** Create an absent placeholder file with wx so a file that appears in
 * the race is never truncated. Returns true only when this call created
 * the file, which is the ownership record cleanup keys on. */
function ownedRecord(hostPath: string, kind: "file" | "dir", content: string): OwnedPlaceholder {
  const st = fs.lstatSync(hostPath);
  return { path: hostPath, kind, content, dev: st.dev, ino: st.ino, ctimeMs: st.ctimeMs };
}

function precreatePlaceholder(hostPath: string, content: string): boolean {
  try {
    fs.writeFileSync(hostPath, content, { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

function buildProtectedBinds(resolved: GitDirs, localCwd: string): ProtectedGitBinds {
  const binds: GitBindPair[] = [];
  const tmpfs: string[] = [];
  const owned: OwnedPlaceholder[] = [];
  const addBind = (host: string, guest: string) => {
    if (guest === "/") return;
    if (!binds.some((b) => b.host === host && b.guest === guest)) binds.push({ host, guest });
  };
  const addTmpfs = (guest: string) => {
    if (!tmpfs.includes(guest)) tmpfs.push(guest);
  };
  // A regular gitfile binds read-only at /workspace/.git. A symlinked
  // .git entry takes no mount here because bwrap refuses symlink
  // destinations. The workspace grant refuses startup for it instead,
  // through the symlinkEntry fact.
  if (!resolved.isDirectory && !resolved.entryIsSymlink) {
    addBind(resolved.entry, path.join(GUEST_WORKSPACE, ".git"));
  }
  const dirs: { dir: string; requiredConfig: boolean }[] = [
    { dir: resolved.commonDir, requiredConfig: true },
  ];
  if (resolved.gitDir !== resolved.commonDir) dirs.push({ dir: resolved.gitDir, requiredConfig: false });
  for (const { dir, requiredConfig } of dirs) {
    const bases = resolved.pairs.filter((pair) => pair.host === dir || pair.host === canonical(dir));
    for (const base of bases) {
      const hostConfig = path.join(base.host, "config");
      if (requiredConfig) {
        if (!isFile(hostConfig)) {
          throw policyError(
            `git repo at ${localCwd} has no config file at ${hostConfig}; refusing to start the jail in a broken repo`,
          );
        }
        addBind(hostConfig, path.join(base.guest, "config"));
      } else if (isFile(hostConfig)) {
        addBind(hostConfig, path.join(base.guest, "config"));
      }
      for (const sub of ["config.worktree", "commondir", "gitdir"]) {
        const hostPath = path.join(base.host, sub);
        if (isFile(hostPath)) {
          addBind(hostPath, path.join(base.guest, sub));
        } else if (precreatePlaceholder(hostPath, placeholderContent(sub))) {
          owned.push(ownedRecord(hostPath, "file", placeholderContent(sub)));
          addBind(hostPath, path.join(base.guest, sub));
        } else if (isFile(hostPath)) {
          // Appeared during the race. Bind what is there, record nothing.
          addBind(hostPath, path.join(base.guest, sub));
        }
      }
      const hostHooks = path.join(base.host, "hooks");
      if (isDir(hostHooks)) {
        addBind(hostHooks, path.join(base.guest, "hooks"));
      } else {
        try {
          fs.mkdirSync(hostHooks);
          owned.push(ownedRecord(hostHooks, "dir", ""));
        } catch {
          /* appeared in the race or cannot be created; tmpfs still mounts */
        }
        addTmpfs(path.join(base.guest, "hooks"));
      }
    }
  }
  return { binds, tmpfs, owned };
}

/** Both git bind lists from one resolution of the .git entry, so the
 * read-write binds and the protected binds always agree on the git dirs. */
export function resolveGitBinds(localCwd: string): {
  linked: GitBindPair[];
  protectedBinds: GitBindPair[];
  protectedTmpfs: string[];
  ownedArtifacts: OwnedPlaceholder[];
  symlinkEntry: string | null;
} {
  const resolved = resolveGitDirs(localCwd);
  if (!resolved) return { linked: [], protectedBinds: [], protectedTmpfs: [], ownedArtifacts: [], symlinkEntry: null };
  const protectedBinds = buildProtectedBinds(resolved, localCwd);
  return {
    linked: resolved.pairs,
    protectedBinds: protectedBinds.binds,
    protectedTmpfs: protectedBinds.tmpfs,
    ownedArtifacts: protectedBinds.owned,
    symlinkEntry: resolved.entryIsSymlink ? resolved.entry : null,
  };
}
