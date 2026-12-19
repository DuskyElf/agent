// Pure argv tests for the jail combinators in permissions.ts and config.ts.
// No bubblewrap, no live jail, no real secret file. Dummy facts only.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  addPath,
  clearEnv,
  compose,
  daemonGuardRoots,
  defaultSelection,
  dev,
  dir,
  envArgs,
  finalizeArgs,
  includeOnce,
  proc,
  rawArgs,
  replaceBindTriples,
  reset,
  NO_JAIL_UNIT,
  resolveUnits,
  roBind,
  rwBind,
  setEnv,
  shareNet,
  tmpfs,
  tryRoBind,
  tryRwBind,
  validateSelection,
} from "../permissions.ts";
import { PROFILE_NAMES, PROFILE_UNITS, profileForIdentity, profilePermission } from "../config.ts";
import { resolveProfileBinDirs } from "../host.ts";

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`ok ${name}`);
  } catch (error) {
    fail += 1;
    console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
function eq(actual, expected) {
  assert.deepEqual(actual, expected);
}
function apply(permission) {
  const state = reset();
  permission(state);
  return state;
}
function countTriple(argv, flag, host, guest) {
  let n = 0;
  for (let i = 0; i + 2 < argv.length; i++) {
    if (argv[i] === flag && argv[i + 1] === host && argv[i + 2] === guest) n += 1;
  }
  return n;
}

const facts = {
  localCwd: "/ws",
  runtimeDir: "/rt",
  daemonFile: "/ext/daemon.ts",
  daemonSiblingFile: "/ext/jail-path.ts",
  sharedAgentSocket: "/run/user/1000/gcr/ssh",
  boundFiles: () => [
    { host: "/h/.config/git/config", guest: "/home/duskyelf/.config/git/config" },
    { host: "/h/.ssh/config", guest: "/home/duskyelf/.ssh/config" },
    { host: "/h/.ssh/known_hosts", guest: "/home/duskyelf/.ssh/known_hosts" },
    { host: "/h/.ssh/id.pub", guest: "/home/duskyelf/.ssh/id.pub" },
  ],
  fixedBinds: () => [
    { host: "/nix/store", guest: "/nix/store" },
    { host: "/etc/passwd", guest: "/etc/passwd" },
    { host: "/etc/group", guest: "/etc/group" },
    { host: "/etc/nsswitch.conf", guest: "/etc/nsswitch.conf" },
    { host: "/etc/hosts", guest: "/etc/hosts" },
    { host: "/resolv.conf", guest: "/etc/resolv.conf" },
  ],
  skillsBinds: () => [{ host: "/skills", guest: "/skills" }],
  linkedGitBinds: () => [
    { host: "/gd", guest: "/gd" },
    { host: "/common", guest: "/common" },
  ],
};

// Leaf token output.
check("rawArgs appends exact tokens", () => eq(finalizeArgs(apply(rawArgs("--x", "y"))), ["--x", "y"]));
check("roBind appends --ro-bind and records the bind", () => {
  const state = apply(roBind("/a", "/b"));
  eq(finalizeArgs(state), ["--ro-bind", "/a", "/b"]);
  eq(state.binds, [{ host: "/a", guest: "/b", mode: "ro", unit: "" }]);
});
check("rwBind appends --bind and records mode rw", () => {
  const state = apply(rwBind("/a", "/b"));
  eq(finalizeArgs(state), ["--bind", "/a", "/b"]);
  eq(state.binds[0].mode, "rw");
});
check("tryRoBind appends --ro-bind-try", () => {
  const state = apply(tryRoBind("/a", "/b"));
  eq(finalizeArgs(state), ["--ro-bind-try", "/a", "/b"]);
  eq(state.binds[0].mode, "ro");
});
check("tryRwBind appends --bind-try, the bwrap try form for rw binds", () => {
  const state = apply(tryRwBind("/a", "/b"));
  eq(finalizeArgs(state), ["--bind-try", "/a", "/b"]);
  eq(state.binds[0].mode, "rw");
});
check("bind leaves record the current unit", () => {
  const state = reset();
  state.unit = "mine";
  rwBind("/a", "/b")(state);
  eq(state.binds, [{ host: "/a", guest: "/b", mode: "rw", unit: "mine" }]);
});
check("tmpfs appends --tmpfs path", () => eq(finalizeArgs(apply(tmpfs("/tmp"))), ["--tmpfs", "/tmp"]));
check("dir appends --dir path", () => eq(finalizeArgs(apply(dir("/run/x"))), ["--dir", "/run/x"]));
check("proc appends --proc /proc", () => eq(finalizeArgs(apply(proc)), ["--proc", "/proc"]));
check("dev appends --dev /dev", () => eq(finalizeArgs(apply(dev)), ["--dev", "/dev"]));
check("shareNet appends --share-net", () => eq(finalizeArgs(apply(shareNet)), ["--share-net"]));
check("clearEnv appends --clearenv at its fold point", () =>
  eq(finalizeArgs(apply(compose(rawArgs("--unshare-all"), clearEnv, tmpfs("/tmp")))), [
    "--unshare-all",
    "--clearenv",
    "--tmpfs",
    "/tmp",
  ]));

// Compose, includeOnce, reset.
check("compose folds in order", () =>
  eq(finalizeArgs(apply(compose(rawArgs("a"), rawArgs("b"), roBind("/h", "/g")))), ["a", "b", "--ro-bind", "/h", "/g"]));
check("includeOnce applies a permission only once per resolution", () => {
  const state = apply(compose(includeOnce("k", roBind("/h", "/g")), includeOnce("k", roBind("/h2", "/g2"))));
  eq(finalizeArgs(state), ["--ro-bind", "/h", "/g"]);
  eq(state.binds.length, 1);
});
check("includeOnce with a new key applies again", () => {
  const state = apply(compose(includeOnce("k", rawArgs("a")), includeOnce("j", rawArgs("b"))));
  eq(finalizeArgs(state), ["a", "b"]);
});
check("reset returns a fresh empty state and leaves the old one alone", () => {
  const state = apply(compose(roBind("/h", "/g"), setEnv("A", "1")));
  const fresh = reset();
  eq(fresh.args, []);
  eq([...fresh.env.entries()], []);
  eq([...fresh.includedOnce], []);
  eq(fresh.binds, []);
  eq(finalizeArgs(state), ["--ro-bind", "/h", "/g", "--setenv", "A", "1"]);
});

// Env finalize.
check("setEnv finalizes to --setenv pairs in set order", () =>
  eq(envArgs(apply(compose(setEnv("B", "2"), setEnv("A", "1")))), ["--setenv", "B", "2", "--setenv", "A", "1"]));
check("addPath prepends to PATH and finalizes in place", () =>
  eq(envArgs(apply(compose(setEnv("PATH", "/bin"), addPath("/opt"), setEnv("Z", "9")))), [
    "--setenv",
    "PATH",
    "/opt:/bin",
    "--setenv",
    "Z",
    "9",
  ]));
check("addPath on an unset PATH sets it, and a second addPath prepends again", () =>
  eq(envArgs(apply(compose(addPath("/opt"), addPath("/usr/local")))), ["--setenv", "PATH", "/usr/local:/opt"]));
check("finalizeArgs puts env pairs after leaf tokens", () =>
  eq(finalizeArgs(apply(compose(setEnv("A", "1"), rawArgs("--x")))), ["--x", "--setenv", "A", "1"]));

// Golden argv per profile.
const BASE = [
  "--unshare-all", "--clearenv", "--die-with-parent",
  "--tmpfs", "/tmp", "--dev", "/dev", "--proc", "/proc",
  "--tmpfs", "/home/duskyelf",
  "--dir", "/home/duskyelf/.ssh",
  "--dir", "/home/duskyelf/.config",
  "--dir", "/home/duskyelf/.config/git",
  "--dir", "/run", "--dir", "/run/jail-tools",
  "--bind", "/rt", "/run/jail-tools",
];
const ETC = [
  "--ro-bind", "/etc/passwd", "/etc/passwd",
  "--ro-bind", "/etc/group", "/etc/group",
  "--ro-bind", "/etc/nsswitch.conf", "/etc/nsswitch.conf",
  "--ro-bind", "/etc/hosts", "/etc/hosts",
];
const NIX = ["--ro-bind", "/nix/store", "/nix/store"];
const GIT_RW = ["--bind", "/gd", "/gd", "--bind", "/common", "/common"];
const GIT_RO = ["--ro-bind", "/gd", "/gd", "--ro-bind", "/common", "/common"];
const SKILLS = ["--ro-bind", "/skills", "/skills"];
const CHANNEL = [
  "--dir", "/jail-tools",
  "--ro-bind", "/ext/daemon.ts", "/jail-tools/daemon.ts",
  "--ro-bind", "/ext/jail-path.ts", "/jail-tools/jail-path.ts",
];
const WORKER = [
  ...BASE, ...ETC, ...NIX,
  "--share-net",
  "--ro-bind", "/resolv.conf", "/etc/resolv.conf",
  "--dir", "/workspace", "--bind", "/ws", "/workspace",
  ...GIT_RW, ...SKILLS,
  "--ro-bind", "/h/.ssh/config", "/home/duskyelf/.ssh/config",
  "--ro-bind", "/h/.ssh/known_hosts", "/home/duskyelf/.ssh/known_hosts",
  "--ro-bind", "/h/.ssh/id.pub", "/home/duskyelf/.ssh/id.pub",
  "--ro-bind", "/h/.config/git/config", "/home/duskyelf/.config/git/config",
  "--bind", "/rt/agent.sock", "/run/jail-tools/agent.sock",
  "--dir", "/run/user", "--dir", "/run/user/1000", "--dir", "/run/user/1000/gcr",
  "--bind", "/run/user/1000/gcr/ssh", "/run/user/1000/gcr/ssh",
  ...CHANNEL,
];
const BOT = [
  ...BASE, ...ETC, ...NIX,
  "--share-net",
  "--ro-bind", "/resolv.conf", "/etc/resolv.conf",
  "--dir", "/workspace", "--bind", "/ws", "/workspace",
  ...GIT_RW, ...SKILLS,
  ...CHANNEL,
];
const REVIEWER = [
  ...BASE, ...ETC, ...NIX,
  "--dir", "/workspace", "--ro-bind", "/ws", "/workspace",
  ...GIT_RO, ...SKILLS, ...CHANNEL,
];
const PROBE = [
  ...BASE, ...ETC, ...NIX,
  "--dir", "/workspace", "--ro-bind", "/ws", "/workspace",
  ...CHANNEL,
];

function profileArgv(name) {
  const state = reset();
  profilePermission(name, facts)(state);
  return finalizeArgs(state);
}

check("golden argv for the superbot profile is empty", () => eq(profileArgv("superbot"), []));
check("golden argv for the bot profile is the jailed bot selection", () => eq(profileArgv("bot"), BOT));
check("bot profile argv is not empty and never holds the no-jail unit", () => {
  const argv = profileArgv("bot");
  assert.ok(argv.length > 0);
  assert.ok(!argv.includes(NO_JAIL_UNIT));
  assert.ok(!profileForIdentity("bot").includes(NO_JAIL_UNIT));
  assert.ok(![...PROFILE_UNITS.bot].includes(NO_JAIL_UNIT));
});
check("bot profile has the workspace bind and no ssh credential binds", () => {
  const argv = profileArgv("bot");
  eq(countTriple(argv, "--bind", "/ws", "/workspace"), 1);
  assert.ok(!argv.includes("/run/user/1000/gcr/ssh"));
  assert.ok(!argv.includes("/run/jail-tools/agent.sock"));
  assert.ok(!argv.includes("/h/.ssh/config"));
  assert.ok(!argv.includes("/h/.config/git/config"));
});
check("resolving the bot identity selection stays jailed", () => {
  const resolved = resolveUnits(profileForIdentity("bot"), facts);
  eq([...resolved.selection], [...PROFILE_UNITS.bot]);
  assert.ok(resolved.argv.length > 0);
  assert.ok(resolved.binds.some((bind) => bind.guest === "/workspace" && bind.mode === "rw"));
});
check("golden argv for the worker profile", () => eq(profileArgv("worker"), WORKER));
check("golden argv for the reviewer profile", () => eq(profileArgv("reviewer"), REVIEWER));
check("golden argv for the probe profile", () => eq(profileArgv("probe"), PROBE));
check("resolveUnits on the default selection matches the worker golden", () =>
  eq([...resolveUnits(defaultSelection(), facts).argv], WORKER));
check("reviewer argv differs from worker argv", () => assert.notDeepEqual(profileArgv("reviewer"), profileArgv("worker")));
check("reviewer has no network, dns, or ssh binds", () => {
  const argv = profileArgv("reviewer");
  assert.ok(!argv.includes("--share-net"));
  assert.ok(!argv.includes("/etc/resolv.conf"));
  assert.ok(!argv.includes("/run/user/1000/gcr/ssh"));
  assert.ok(!argv.includes("/run/jail-tools/agent.sock"));
});
check("reviewer workspace and git binds are read-only", () => {
  const argv = profileArgv("reviewer");
  eq(countTriple(argv, "--ro-bind", "/ws", "/workspace"), 1);
  eq(countTriple(argv, "--bind", "/ws", "/workspace"), 0);
  eq(countTriple(argv, "--ro-bind", "/gd", "/gd"), 1);
  eq(countTriple(argv, "--bind", "/gd", "/gd"), 0);
});
check("probe has exactly one nix store bind, and no skills or network", () => {
  const argv = profileArgv("probe");
  eq(countTriple(argv, "--ro-bind", "/nix/store", "/nix/store"), 1);
  assert.ok(!argv.includes("/skills"));
  assert.ok(!argv.includes("--share-net"));
});

// Whole-store bind and guard roots.
check("the whole-store bind appears exactly once in worker argv and binds", () => {
  const resolved = resolveUnits(profileForIdentity("worker"), facts);
  eq(countTriple([...resolved.argv], "--ro-bind", "/nix/store", "/nix/store"), 1);
  eq(resolved.binds.filter((b) => b.guest === "/nix/store").length, 1);
});
check("guard roots come from the side record plus /tmp, /dev, /proc", () => {
  const resolved = resolveUnits(defaultSelection(), facts);
  const roots = daemonGuardRoots(resolved);
  for (const expected of ["/tmp", "/dev", "/proc", "/workspace", "/skills", "/etc/passwd", "/run/jail-tools"]) {
    assert.ok(roots.includes(expected), `missing ${expected}`);
  }
  assert.ok(!roots.includes("/etc"));
  assert.ok(!roots.includes("/home/duskyelf"));
});
check("reviewer guard roots exclude resolv.conf, the shared socket, and the agent socket", () => {
  const state = reset();
  profilePermission("reviewer", facts)(state);
  const roots = new Set(["/tmp", "/dev", "/proc", ...state.binds.map((b) => b.guest)]);
  assert.ok(!roots.has("/etc/resolv.conf"));
  assert.ok(!roots.has("/run/user/1000/gcr/ssh"));
  assert.ok(!roots.has("/run/jail-tools/agent.sock"));
  assert.ok(roots.has("/nix/store"));
});

// Identity wiring and preserved validation.
check("profileForIdentity maps passthrough to superbot-passthrough alone", () =>
  eq(profileForIdentity("passthrough"), ["superbot-passthrough"]));
check("profileForIdentity maps the bot kind to the jailed bot selection", () =>
  eq(profileForIdentity("bot"), [...PROFILE_UNITS.bot]));
check("profileForIdentity maps worker to the default selection", () =>
  eq(profileForIdentity("worker"), defaultSelection()));
check("PROFILE_UNITS superbot is passthrough alone, bot is jailed, and worker is the default", () => {
  eq([...PROFILE_UNITS.superbot], ["superbot-passthrough"]);
  eq([...PROFILE_UNITS.bot], [
    "base", "etc-ro", "nix-store-ro", "network", "dns-resolv-try",
    "workspace-rw", "git-rw", "skills-ro", "jail-channel", "bash-exec",
  ]);
  eq([...PROFILE_UNITS.worker], defaultSelection());
});
check("PROFILE_NAMES lists all five profiles", () =>
  eq(PROFILE_NAMES, ["superbot", "bot", "worker", "reviewer", "probe"]));
check("validateSelection still refuses dns-resolv-try without network", () =>
  assert.throws(() => validateSelection(["base", "workspace-rw", "dns-resolv-try"]), /dns-resolv-try requires unit network/));
check("validateSelection still refuses passthrough combined with jail units", () =>
  assert.throws(() => validateSelection(["superbot-passthrough", "base"]), /cannot combine/));
check("each fact list runs at most once per resolveUnits call", () => {
  const counts = { boundFiles: 0, fixedBinds: 0, skillsBinds: 0, linkedGitBinds: 0 };
  const counted = {
    ...facts,
    boundFiles: () => { counts.boundFiles += 1; return facts.boundFiles(); },
    fixedBinds: () => { counts.fixedBinds += 1; return facts.fixedBinds(); },
    skillsBinds: () => { counts.skillsBinds += 1; return facts.skillsBinds(); },
    linkedGitBinds: () => { counts.linkedGitBinds += 1; return facts.linkedGitBinds(); },
  };
  resolveUnits(defaultSelection(), counted);
  eq(counts, { boundFiles: 1, fixedBinds: 1, skillsBinds: 1, linkedGitBinds: 1 });
});
check("resolved binds carry their unit names", () => {
  const resolved = resolveUnits(defaultSelection(), facts);
  const units = new Set(resolved.binds.map((b) => b.unit));
  for (const expected of ["base", "etc-ro", "nix-store-ro", "dns-resolv-try", "workspace-rw", "git-rw", "skills-ro", "ssh-files-ro", "git-config-ro", "ssh-agent-dedicated", "ssh-agent-shared", "jail-channel"]) {
    assert.ok(units.has(expected), `missing unit ${expected}`);
  }
});
check("resolved extraBwrapArgs still holds the non-bind unit tokens", () => {
  const resolved = resolveUnits(defaultSelection(), facts);
  assert.ok(resolved.extraBwrapArgs.includes("--share-net"));
  assert.ok(resolved.extraBwrapArgs.includes("--unshare-all"));
  assert.ok(!resolved.extraBwrapArgs.includes("/nix/store"));
});

// Guest PATH from the two Nix profiles.
const profileTmp = fs.mkdtempSync(path.join(os.tmpdir(), "jail-path-test-"));
const userStore = path.join(profileTmp, "user-store");
const systemStore = path.join(profileTmp, "system-store");
fs.mkdirSync(path.join(userStore, "bin"), { recursive: true });
fs.mkdirSync(path.join(systemStore, "bin"), { recursive: true });
const userProfileLink = path.join(profileTmp, "user-profile");
const systemProfileLink = path.join(profileTmp, "system-profile");
fs.symlinkSync(userStore, userProfileLink);
fs.symlinkSync(systemStore, systemProfileLink);
const noBinStore = path.join(profileTmp, "no-bin-store");
fs.mkdirSync(noBinStore);
const noBinProfileLink = path.join(profileTmp, "no-bin-profile");
fs.symlinkSync(noBinStore, noBinProfileLink);
check("guest PATH holds both resolved profile bin dirs, user first", () =>
  eq(resolveProfileBinDirs(userProfileLink, systemProfileLink), [
    path.join(fs.realpathSync(userStore), "bin"),
    path.join(fs.realpathSync(systemStore), "bin"),
  ]));
check("guest PATH uses resolved store paths, not the profile symlink paths", () => {
  const dirs = resolveProfileBinDirs(userProfileLink, systemProfileLink);
  assert.ok(dirs.every((dir) => dir !== userProfileLink && dir !== systemProfileLink));
  assert.ok(dirs.every((dir) => dir !== path.join(userProfileLink, "bin") && dir !== path.join(systemProfileLink, "bin")));
});
check("a missing profile is skipped in the guest PATH", () =>
  eq(resolveProfileBinDirs(path.join(profileTmp, "missing"), systemProfileLink), [
    path.join(fs.realpathSync(systemStore), "bin"),
  ]));
check("a profile with no bin dir is skipped in the guest PATH", () =>
  eq(resolveProfileBinDirs(noBinProfileLink, systemProfileLink), [
    path.join(fs.realpathSync(systemStore), "bin"),
  ]));
check("two profiles resolving to the same bin dir dedupe to one entry", () =>
  eq(resolveProfileBinDirs(userProfileLink, userProfileLink), [path.join(fs.realpathSync(userStore), "bin")]));
check("no profiles resolve to an empty guest PATH instead of failing", () =>
  eq(resolveProfileBinDirs(path.join(profileTmp, "missing-a"), path.join(profileTmp, "missing-b")), []));
fs.rmSync(profileTmp, { recursive: true, force: true });

// Reviewer and probe resolution: cached facts and unit labels.
function countingFacts() {
  const counts = { boundFiles: 0, fixedBinds: 0, skillsBinds: 0, linkedGitBinds: 0 };
  const counted = {
    ...facts,
    boundFiles: () => { counts.boundFiles += 1; return facts.boundFiles(); },
    fixedBinds: () => { counts.fixedBinds += 1; return facts.fixedBinds(); },
    skillsBinds: () => { counts.skillsBinds += 1; return facts.skillsBinds(); },
    linkedGitBinds: () => { counts.linkedGitBinds += 1; return facts.linkedGitBinds(); },
  };
  return { counts, counted };
}
check("resolving reviewer runs each used fact list exactly once", () => {
  const { counts, counted } = countingFacts();
  const state = reset();
  profilePermission("reviewer", counted)(state);
  eq(counts, { boundFiles: 0, fixedBinds: 1, skillsBinds: 1, linkedGitBinds: 1 });
});
check("resolving probe runs each used fact list exactly once", () => {
  const { counts, counted } = countingFacts();
  const state = reset();
  profilePermission("probe", counted)(state);
  eq(counts, { boundFiles: 0, fixedBinds: 1, skillsBinds: 0, linkedGitBinds: 0 });
});
check("every reviewer bind carries a non-blank unit", () => {
  const state = reset();
  profilePermission("reviewer", facts)(state);
  assert.ok(state.binds.length > 0);
  for (const bind of state.binds) assert.ok(bind.unit.length > 0, JSON.stringify(bind));
  eq([...new Set(state.binds.map((b) => b.unit))].sort(), [
    "base", "etc-ro", "git-ro", "jail-channel", "nix-store-ro", "skills-ro", "workspace-ro",
  ]);
});
check("every probe bind carries a non-blank unit", () => {
  const state = reset();
  profilePermission("probe", facts)(state);
  assert.ok(state.binds.length > 0);
  for (const bind of state.binds) assert.ok(bind.unit.length > 0, JSON.stringify(bind));
});

// Recorded agent bind positions.
check("resolution records the agent bind triples at their argv indices", () => {
  const resolved = resolveUnits(defaultSelection(), facts);
  eq(resolved.agentBindArgvIndices.length, 2);
  for (const at of resolved.agentBindArgvIndices) {
    eq(resolved.argv[at], "--bind");
  }
  eq(countTriple([...resolved.argv], "--bind", "/rt/agent.sock", "/run/jail-tools/agent.sock"), 1);
  eq(countTriple([...resolved.argv], "--bind", "/run/user/1000/gcr/ssh", "/run/user/1000/gcr/ssh"), 1);
});
check("replaceBindTriples through the resolution path leaves a duplicate triple untouched", () => {
  const resolved = resolveUnits(defaultSelection(), facts);
  const withDuplicate = [
    ...resolved.argv,
    "--bind", "/rt/agent.sock", "/run/jail-tools/agent.sock",
  ];
  const replaced = replaceBindTriples(withDuplicate, resolved.agentBindArgvIndices, {
    host: "/new/agent.sock",
    guest: "/run/jail-tools/agent.sock",
  }).argv;
  eq(countTriple(replaced, "--bind", "/new/agent.sock", "/run/jail-tools/agent.sock"), 1);
  eq(countTriple(replaced, "--bind", "/run/user/1000/gcr/ssh", "/run/user/1000/gcr/ssh"), 0);
  // The appended duplicate survives. Only the recorded range was removed.
  eq(countTriple(replaced, "--bind", "/rt/agent.sock", "/run/jail-tools/agent.sock"), 1);
  eq(replaced.slice(-3), ["--bind", "/rt/agent.sock", "/run/jail-tools/agent.sock"]);
});
check("replaceBindTriples with no recorded indices appends the replacement", () =>
  eq(replaceBindTriples(["--dir", "/x"], [], { host: "/h", guest: "/g" }).argv, [
    "--dir", "/x", "--bind", "/h", "/g",
  ]));
check("replaceBindTriples emits missing guest parent --dir tokens before the replacement bind", () => {
  const resolved = resolveUnits(defaultSelection(), facts);
  const { argv, bindIndex } = replaceBindTriples(resolved.argv, resolved.agentBindArgvIndices, {
    host: "/run/user/1000/gcr/ssh",
    guest: "/run/user/1000/gcr/ssh",
  });
  eq(argv[bindIndex], "--bind");
  eq(argv[bindIndex + 1], "/run/user/1000/gcr/ssh");
  eq(argv[bindIndex + 2], "/run/user/1000/gcr/ssh");
  eq(countTriple(argv, "--bind", "/rt/agent.sock", "/run/jail-tools/agent.sock"), 0);
  for (const parent of ["/run", "/run/user", "/run/user/1000", "/run/user/1000/gcr"]) {
    let found = false;
    for (let i = 0; i + 1 < bindIndex; i++) {
      if (argv[i] === "--dir" && argv[i + 1] === parent) found = true;
    }
    assert.ok(found, `no --dir token for ${parent} before the replacement bind`);
  }
});
check("replaceBindTriples with a null replacement only removes and reports bindIndex -1", () => {
  const result = replaceBindTriples(["--bind", "/h", "/g", "--dir", "/x"], [0], null);
  eq(result.argv, ["--dir", "/x"]);
  eq(result.bindIndex, -1);
});

console.log(`pure pass=${pass} fail=${fail} assertions=${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
