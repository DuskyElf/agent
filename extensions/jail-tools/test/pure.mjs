// Pure argv tests for the jail combinators in permissions.ts and config.ts.
// No bubblewrap, no live jail, no real secret file. Dummy facts only.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  clearEnv,
  compose,
  daemonGuardRoots,
  GUEST_HOME,
  dev,
  dir,
  envArgs,
  finalizeArgs,
  hostHomeDir,
  hostUsername,
  proc,
  rawArgs,
  reset,
  resolvePermission,
  roBind,
  rwBind,
  shareNet,
  tmpfs,
} from "../permissions.ts";
import {
  PROFILES,
  PUCK_BOT_ID,
  agentChoiceForLabels,
  buildProfilePermission,
  classifySession,
  isLockedForProfile,
  lockedLabelsFor,
  normalizeLabels,
  profileByKey,
  validateLabels,
  withRestoredBotArdiaGrant,
} from "../config.ts";
import { createAgentLogFailureReporter, detectImageMime, jailPath, orcaSocketParentDirs, ardiaDataParentDirs, ardiaShimScript, readArdiaBrowserFact, createArdiaEndpointFile, refreshArdiaEndpointFile, writeArdiaEndpointFile, ensureArdiaSharedEndpoint, ARDIA_SHARED_UNIT, readPuckPdsEnvBind, removeOwnedArtifacts, resolveJailTool, resolveProfileBin, resolveProfileBinDirs } from "../host.ts";
import { resolveGitBinds } from "../gitbinds.ts";
import { AgentLogWriter, MAX_AGENT_MESSAGE_BYTES, fingerprintForKeyBlob, parseAgentMessage, startAgentProxy } from "../agent-proxy.ts";
import crypto from "node:crypto";
import {
  WORKER_REPORT_MAX_CHARS,
  buildWorkerReportArgs,
  isStructuredWorkerEnv,
  lookupOwnTaskId,
  parseWorkerListNextCursor,
  parseWorkerListOwnTask,
  runWorkerReport,
  shouldRegisterWorkerReport,
  structuredWorkerOwnTaskId,
  validateWorkerReport,
} from "../worker-report.ts";

let pass = 0;
let fail = 0;
const pendingChecks = [];
// Async checks run one at a time in registration order. Several of
// them (the host ardia fact checks) mutate shared process.env
// fixtures and suspend on socket probes, so running them
// concurrently would race those fixtures against each other. Sync
// checks still run immediately at registration.
let asyncChain = Promise.resolve();
function check(name, fn) {
  if (fn.constructor.name === "AsyncFunction") {
    const run = asyncChain.then(async () => {
      try {
        await fn();
        pass += 1;
        console.log(`ok ${name}`);
      } catch (error) {
        fail += 1;
        console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    asyncChain = run;
    pendingChecks.push(run);
    return;
  }
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      pendingChecks.push(
        result.then(
          () => { pass += 1; console.log(`ok ${name}`); },
          (error) => { fail += 1; console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`); },
        ),
      );
      return;
    }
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
  agentSocket: "/rt/agent.sock",
  agentBind: "dedicated",
  orcaRuntimeFile: "/home/duskyelf/.config/orca/orca-runtime.json",
  orcaSocket: "/tmp/orca-test/runtime.sock",
  puckPdsEnvBind: null,
  ardiaBrowser: null,
  ardiaEndpointFile: "/host-only/ardia-ws",
  boundFiles: [
    { host: "/h/.config/git/config", guest: "/home/duskyelf/.config/git/config" },
    { host: "/h/.ssh/config", guest: "/home/duskyelf/.ssh/config" },
    { host: "/h/.ssh/known_hosts", guest: "/home/duskyelf/.ssh/known_hosts" },
    { host: "/h/.ssh/allowed_signers", guest: "/home/duskyelf/.ssh/allowed_signers" },
    { host: "/h/.ssh/id.pub", guest: "/home/duskyelf/.ssh/id.pub" },
  ],
  fixedBinds: [
    { host: "/nix/store", guest: "/nix/store" },
    { host: "/etc/passwd", guest: "/etc/passwd" },
    { host: "/etc/group", guest: "/etc/group" },
    { host: "/etc/nsswitch.conf", guest: "/etc/nsswitch.conf" },
    { host: "/etc/hosts", guest: "/etc/hosts" },
    { host: "/resolv.conf", guest: "/etc/resolv.conf" },
    { host: "/ca-certificates.crt", guest: "/etc/ssl/certs/ca-certificates.crt" },
    { host: "/nix/store/coreutils/bin/env", guest: "/usr/bin/env" },
    { host: "/nix/store/bash-interactive/bin/sh", guest: "/bin/sh" },
  ],
  skillsBinds: [{ host: "/skills", guest: "/skills" }],
  linkedGitBinds: [
    { host: "/gd", guest: "/gd" },
    { host: "/common", guest: "/common" },
  ],
  protectedGitBinds: [],
  protectedGitTmpfs: [],
  gitSymlinkEntry: null,
  ownedArtifacts: [],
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

// Compose and reset.
check("compose folds in order", () =>
  eq(finalizeArgs(apply(compose(rawArgs("a"), rawArgs("b"), roBind("/h", "/g")))), ["a", "b", "--ro-bind", "/h", "/g"]));
check("reset returns a fresh empty state and leaves the old one alone", () => {
  const state = reset();
  state.env.set("A", "1");
  roBind("/h", "/g")(state);
  const fresh = reset();
  eq(fresh.args, []);
  eq([...fresh.env.entries()], []);
  eq(fresh.binds, []);
  eq(finalizeArgs(state), ["--ro-bind", "/h", "/g", "--setenv", "A", "1"]);
});

// Env finalize. The env map is resolution state, set directly here.
check("envArgs returns --setenv pairs in insertion order", () => {
  const state = reset();
  state.env.set("B", "2");
  state.env.set("A", "1");
  eq(envArgs(state), ["--setenv", "B", "2", "--setenv", "A", "1"]);
});
check("finalizeArgs puts env pairs after leaf tokens", () => {
  const state = reset();
  state.env.set("A", "1");
  rawArgs("--x")(state);
  eq(finalizeArgs(state), ["--x", "--setenv", "A", "1"]);
});

// Golden argv per profile, built through config composition.
const BASE = [
  "--unshare-all", "--clearenv", "--die-with-parent",
  "--size", "268435456", "--tmpfs", "/tmp", "--dev", "/dev", "--proc", "/proc",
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
const NIX = [
  "--ro-bind", "/nix/store", "/nix/store",
  "--dir", "/usr", "--dir", "/usr/bin",
  "--ro-bind", "/nix/store/coreutils/bin/env", "/usr/bin/env",
  "--dir", "/bin",
  "--ro-bind", "/nix/store/bash-interactive/bin/sh", "/bin/sh",
];
const NETWORK = [
  "--share-net",
  "--ro-bind", "/resolv.conf", "/etc/resolv.conf",
  "--ro-bind", "/ca-certificates.crt", "/etc/ssl/certs/ca-certificates.crt",
];
const GIT_RW = ["--bind", "/gd", "/gd", "--bind", "/common", "/common"];
const WORKSPACE = ["--dir", "/workspace", "--bind", "/ws", "/workspace"];
const SKILLS = ["--ro-bind", "/skills", "/skills"];
const SSH_FILES = [
  "--ro-bind", "/h/.ssh/config", "/home/duskyelf/.ssh/config",
  "--ro-bind", "/h/.ssh/known_hosts", "/home/duskyelf/.ssh/known_hosts",
  "--ro-bind", "/h/.ssh/allowed_signers", "/home/duskyelf/.ssh/allowed_signers",
  "--ro-bind", "/h/.ssh/id.pub", "/home/duskyelf/.ssh/id.pub",
];
const GIT_CONFIG = ["--ro-bind", "/h/.config/git/config", "/home/duskyelf/.config/git/config"];
const CHANNEL = [
  "--dir", "/jail-tools",
  "--ro-bind", "/ext/daemon.ts", "/jail-tools/daemon.ts",
  "--ro-bind", "/ext/jail-path.ts", "/jail-tools/jail-path.ts",
];
const ORCA = [
  "--dir", "/home", "--dir", "/home/duskyelf", "--dir", "/home/duskyelf/.config", "--dir", "/home/duskyelf/.config/orca",
  "--ro-bind", "/home/duskyelf/.config/orca/orca-runtime.json", "/home/duskyelf/.config/orca/orca-runtime.json",
  "--dir", "/tmp", "--dir", "/tmp/orca-test",
  "--bind", "/tmp/orca-test/runtime.sock", "/tmp/orca-test/runtime.sock",
];
const WORKER = [
  ...BASE, ...ETC, ...NIX, ...NETWORK, ...GIT_RW, ...WORKSPACE, ...SKILLS, ...SSH_FILES, ...GIT_CONFIG,
  "--bind", "/rt/agent.sock", "/run/jail-tools/agent.sock",
  ...CHANNEL, ...ORCA,
];
const BOT = [
  ...BASE, ...ETC, ...NIX, ...NETWORK, ...GIT_RW, ...WORKSPACE, ...SKILLS, ...SSH_FILES, ...GIT_CONFIG,
  ...CHANNEL, ...ORCA,
];

function resolvedProfile(name, useFacts, labels) {
  const profile = PROFILES[name];
  return resolvePermission(buildProfilePermission({ profile, labels: labels ?? profile.defaultLabels, facts: useFacts ?? facts }), useFacts ?? facts, {});
}
function profileArgv(name) {
  return [...resolvedProfile(name).argv];
}

check("passthrough profile emits no argv and no binds", () => {
  const resolved = resolvedProfile("superbot");
  eq([...resolved.argv], []);
  eq(resolved.binds.length, 0);
  eq(PROFILES.superbot.passthrough, true);
});
check("golden argv for the bot profile", () => eq(profileArgv("bot"), BOT));
check("golden argv for the worker profile", () => eq(profileArgv("worker"), WORKER));
check("bot profile is jailed data with the workspace bind, public ssh binds, and no agent binds", () => {
  eq(PROFILES.bot.passthrough, false);
  const argv = profileArgv("bot");
  assert.ok(argv.length > 0);
  eq(countTriple(argv, "--bind", "/ws", "/workspace"), 1);
  eq(countTriple(argv, "--ro-bind", "/h/.ssh/config", "/home/duskyelf/.ssh/config"), 1);
  assert.ok(!argv.includes("/run/user/1000/gcr/ssh"));
  assert.ok(!argv.includes("/run/jail-tools/agent.sock"));
});
check("allowed_signers binds read-only at the guest ssh path in jailed profiles", () => {
  for (const name of ["bot", "worker"]) {
    const resolved = resolvedProfile(name);
    const binds = resolved.binds.filter((bind) => bind.guest === "/home/duskyelf/.ssh/allowed_signers");
    eq(binds.length, 1);
    eq(binds[0], { host: "/h/.ssh/allowed_signers", guest: "/home/duskyelf/.ssh/allowed_signers", mode: "ro", unit: "ssh-files-ro" });
    eq(countTriple([...resolved.argv], "--ro-bind", "/h/.ssh/allowed_signers", "/home/duskyelf/.ssh/allowed_signers"), 1);
    eq(countTriple([...resolved.argv], "--bind", "/h/.ssh/allowed_signers", "/home/duskyelf/.ssh/allowed_signers"), 0);
    assert.ok(!resolved.binds.some((bind) => bind.guest === "/home/duskyelf/.ssh" && bind.host === "/h/.ssh"));
  }
  const withoutSshFiles = resolvedProfile("worker", facts, PROFILES.worker.defaultLabels.filter((l) => l !== "ssh-files-ro"));
  assert.ok(!withoutSshFiles.binds.some((bind) => bind.guest === "/home/duskyelf/.ssh/allowed_signers"));
});
check("base underlay binds appear exactly once per jailed profile", () => {
  for (const name of ["bot", "worker"]) {
    const argv = profileArgv(name);
    eq(countTriple(argv, "--bind", "/rt", "/run/jail-tools"), 1);
    eq(countTriple(argv, "--ro-bind", "/nix/store", "/nix/store"), 1);
    eq(countTriple(argv, "--ro-bind", "/ext/daemon.ts", "/jail-tools/daemon.ts"), 1);
  }
});
check("network composite carries namespace, resolv, and CA together, or none", () => {
  const on = profileArgv("worker");
  eq(countTriple(on, "--share-net", "", ""), 0);
  assert.ok(on.includes("--share-net"));
  eq(countTriple(on, "--ro-bind", "/resolv.conf", "/etc/resolv.conf"), 1);
  eq(countTriple(on, "--ro-bind", "/ca-certificates.crt", "/etc/ssl/certs/ca-certificates.crt"), 1);
  const off = [...resolvedProfile("worker", facts, PROFILES.worker.defaultLabels.filter((l) => l !== "network")).argv];
  assert.ok(!off.includes("--share-net"));
  assert.ok(!off.includes("/resolv.conf"));
  assert.ok(!off.includes("/ca-certificates.crt"));
});
check("/usr/bin/env binds read-only from the store, once, after the store bind and its parent dirs", () => {
  for (const name of ["bot", "worker"]) {
    const resolved = resolvedProfile(name);
    const argv = [...resolved.argv];
    eq(resolved.binds.filter((bind) => bind.guest === "/usr/bin/env"), [
      { host: "/nix/store/coreutils/bin/env", guest: "/usr/bin/env", mode: "ro", unit: "nix-store-ro" },
    ]);
    eq(countTriple(argv, "--ro-bind", "/nix/store/coreutils/bin/env", "/usr/bin/env"), 1);
    eq(countTriple(argv, "--bind", "/nix/store/coreutils/bin/env", "/usr/bin/env"), 0);
    const storeAt = argv.indexOf("/nix/store");
    const usrAt = argv.indexOf("/usr");
    const binAt = argv.indexOf("/usr/bin");
    const envAt = argv.indexOf("/usr/bin/env");
    assert.ok(storeAt >= 0 && usrAt > storeAt && binAt > usrAt && envAt > binAt, `order ${storeAt} ${usrAt} ${binAt} ${envAt}`);
    eq(argv[envAt - 1], "/nix/store/coreutils/bin/env");
    eq(argv[envAt - 2], "--ro-bind");
  }
  // The env bind rides the nix-store-ro grant, because its source is a
  // store path. Removing that grant removes the env bind with it.
  const withoutStore = resolvedProfile(
    "worker",
    facts,
    PROFILES.worker.defaultLabels.filter((label) => label !== "nix-store-ro"),
  );
  assert.ok(!withoutStore.binds.some((bind) => bind.guest === "/usr/bin/env"));
  assert.ok(![...withoutStore.argv].includes("/usr/bin/env"));
});
check("/bin/sh binds read-only from the store, once, after the store bind and its parent dir", () => {
  for (const name of ["bot", "worker"]) {
    const resolved = resolvedProfile(name);
    const argv = [...resolved.argv];
    eq(resolved.binds.filter((bind) => bind.guest === "/bin/sh"), [
      { host: "/nix/store/bash-interactive/bin/sh", guest: "/bin/sh", mode: "ro", unit: "nix-store-ro" },
    ]);
    eq(countTriple(argv, "--ro-bind", "/nix/store/bash-interactive/bin/sh", "/bin/sh"), 1);
    eq(countTriple(argv, "--bind", "/nix/store/bash-interactive/bin/sh", "/bin/sh"), 0);
    const storeAt = argv.indexOf("/nix/store");
    const binAt = argv.indexOf("/bin");
    const shAt = argv.indexOf("/bin/sh");
    assert.ok(storeAt >= 0 && binAt > storeAt && shAt > binAt, `order ${storeAt} ${binAt} ${shAt}`);
    eq(argv[shAt - 1], "/nix/store/bash-interactive/bin/sh");
    eq(argv[shAt - 2], "--ro-bind");
  }
  // The sh bind rides the nix-store-ro grant, because its source is a
  // store path. Removing that grant removes the sh bind with it.
  const withoutStore = resolvedProfile(
    "worker",
    facts,
    PROFILES.worker.defaultLabels.filter((label) => label !== "nix-store-ro"),
  );
  assert.ok(!withoutStore.binds.some((bind) => bind.guest === "/bin/sh"));
  assert.ok(![...withoutStore.argv].includes("/bin/sh"));
});
check("a missing host sh fact emits no /bin dir and no sh bind", () => {
  const noShFacts = { ...facts, fixedBinds: facts.fixedBinds.filter((bind) => bind.guest !== "/bin/sh") };
  const resolved = resolvedProfile("worker", noShFacts);
  assert.ok(!resolved.binds.some((bind) => bind.guest === "/bin/sh"));
  assert.ok(![...resolved.argv].includes("/bin/sh"));
  assert.ok(![...resolved.argv].includes("/bin"));
});
check("a missing host env fact emits no /usr dirs and no env bind", () => {
  const noEnvFacts = { ...facts, fixedBinds: facts.fixedBinds.filter((bind) => bind.guest !== "/usr/bin/env") };
  const resolved = resolvedProfile("worker", noEnvFacts);
  assert.ok(!resolved.binds.some((bind) => bind.guest === "/usr/bin/env"));
  assert.ok(![...resolved.argv].includes("/usr/bin/env"));
  assert.ok(![...resolved.argv].includes("/usr"));
  assert.ok(![...resolved.argv].includes("/usr/bin"));
});
check("removing one grant removes exactly its subtree binds", () => {
  const full = resolvedProfile("worker");
  const withoutSkills = resolvedProfile(
    "worker",
    facts,
    PROFILES.worker.defaultLabels.filter((l) => l !== "skills-ro"),
  );
  const removedGuests = full.binds.map((b) => b.guest).filter((g) => !withoutSkills.binds.some((b) => b.guest === g));
  eq([...new Set(removedGuests)], ["/skills"]);
});
check("protected git binds mount read-only after the read-write git binds", () => {
  const protectedFacts = {
    ...facts,
    protectedGitBinds: [
      { host: "/common/config", guest: "/common/config" },
      { host: "/common/hooks", guest: "/common/hooks" },
    ],
  };
  const argv = [...resolvedProfile("worker", protectedFacts).argv];
  const rwAt = argv.indexOf("/common");
  const roAt = argv.indexOf("/common/config");
  assert.ok(rwAt >= 0 && roAt > rwAt, `rw at ${rwAt}, ro at ${roAt}`);
  eq(argv[roAt - 1], "--ro-bind");
  eq(countTriple(argv, "--ro-bind", "/common/hooks", "/common/hooks"), 1);
});
check("with the git grant off only the workspace .git mountpoint pair binds read-write", () => {
  const scopedFacts = {
    ...facts,
    linkedGitBinds: [
      { host: "/ws/.git", guest: "/workspace/.git" },
      { host: "/gd", guest: "/gd" },
      { host: "/common", guest: "/common" },
    ],
  };
  const labels = PROFILES.worker.defaultLabels.filter((l) => l !== "git-rw");
  const argv = [...resolvedProfile("worker", scopedFacts, labels).argv];
  eq(countTriple(argv, "--bind", "/ws/.git", "/workspace/.git"), 1);
  eq(countTriple(argv, "--bind", "/gd", "/gd"), 0);
  eq(countTriple(argv, "--bind", "/common", "/common"), 0);
});
check("the whole-store bind appears exactly once in worker argv and binds", () => {
  const resolved = resolvedProfile("worker");
  eq(countTriple([...resolved.argv], "--ro-bind", "/nix/store", "/nix/store"), 1);
  eq(resolved.binds.filter((b) => b.guest === "/nix/store").length, 1);
});
check("guard roots come from the side record plus /tmp, /dev, /proc", () => {
  const roots = daemonGuardRoots(resolvedProfile("worker"));
  for (const expected of ["/tmp", "/dev", "/proc", "/workspace", "/skills", "/etc/passwd", "/run/jail-tools"]) {
    assert.ok(roots.includes(expected), `missing ${expected}`);
  }
  assert.ok(!roots.includes("/etc"));
  assert.ok(!roots.includes("/home/duskyelf"));
});
check("resolved binds carry grant labels as unit tags", () => {
  const units = new Set(resolvedProfile("worker").binds.map((b) => b.unit));
  for (const expected of ["base", "etc-ro", "nix-store-ro", "network", "workspace-rw", "git-rw", "skills-ro", "ssh-files-ro", "git-config-ro", PROFILES.worker.agentLabels.dedicated, "jail-channel", "orca-runtime"]) {
    assert.ok(units.has(expected), `missing unit ${expected}`);
  }
});
check("resolved extraBwrapArgs still holds the non-bind tokens", () => {
  const resolved = resolvedProfile("worker");
  assert.ok(resolved.extraBwrapArgs.includes("--share-net"));
  assert.ok(resolved.extraBwrapArgs.includes("--unshare-all"));
  assert.ok(!resolved.extraBwrapArgs.includes("/nix/store"));
});
check("a symlinked git entry refuses profile builds that include the workspace grant", () => {
  assert.throws(
    () => resolvedProfile("worker", { ...facts, gitSymlinkEntry: "/ws/.git" }),
    /symlinked .git entry/,
  );
});

// Profile data and classification in config.ts.
check("only three profiles exist and bot takes no agent by default", () => {
  eq(Object.keys(PROFILES), ["superbot", "bot", "worker"]);
  eq([...PROFILES.bot.defaultLabels], [
    "base", "etc-ro", "nix-store-ro", "network", "git-rw", "workspace-rw",
    "skills-ro", "ssh-files-ro", "git-config-ro", "jail-channel", "orca-runtime", "ardia-browser", "puck-pds-env-ro",
  ]);
  eq(agentChoiceForLabels(PROFILES.bot, PROFILES.bot.defaultLabels), "off");
});
check("worker defaults grant dedicated and shared explicitly", () => {
  eq(agentChoiceForLabels(PROFILES.worker, PROFILES.worker.defaultLabels), "dedicated+shared");
  eq(
    agentChoiceForLabels(PROFILES.worker, PROFILES.worker.defaultLabels.filter((label) => label !== PROFILES.worker.agentLabels.shared)),
    "dedicated",
  );
  assert.ok(PROFILES.worker.defaultLabels.includes(PROFILES.worker.agentLabels.dedicated));
  assert.ok(PROFILES.worker.defaultLabels.includes(PROFILES.worker.agentLabels.shared));
});
check("no grant label names dns separately from network", () => {
  for (const profile of Object.values(PROFILES)) {
    assert.ok(!profile.grants.some((grant) => grant.label === "dns-resolv-try"));
  }
  assert.throws(() => normalizeLabels(PROFILES.worker, ["bogus-grant"]), /confinement error in jail "jail-tools": unknown jail grant bogus-grant/);
});
check("classification maps homes and env presence to profiles", () => {
  const home = "/home/x/.orca/bots/superbot";
  const classify = (resolvedCwd, tokenEnvVar, botIdEnvVar) =>
    classifySession({ resolvedCwd, superbotHome: home, tokenEnvVar, botIdEnvVar, botIdValue: null }).profileKey;
  eq(classify(home, "TOK", null), "superbot");
  eq(classify(home, "TOK", "BID"), "bot");
  eq(classify(home, null, "BID"), "bot");
  eq(classify("/home/x/.orca/bots/other", null, "BID"), "bot");
  eq(classify("/home/x/.orca/bots/other", "TOK", null), "bot");
  eq(classify("/home/x/work/ws", null, "BID"), "worker");
  eq(classify("/home/x/.orca/bots/other/sub", null, "BID"), "worker");
  eq(classify(home, null, null), "worker");
});
check("report eligibility rides on profile data, worker only", () => {
  eq(PROFILES.superbot.reportEligible, false);
  eq(PROFILES.bot.reportEligible, false);
  eq(PROFILES.worker.reportEligible, true);
  const classified = classifySession({
    resolvedCwd: "/home/x/.orca/bots/superbot",
    superbotHome: "/home/x/.orca/bots/superbot",
    tokenEnvVar: "TOK",
    botIdEnvVar: null,
    botIdValue: null,
  });
  eq(classified.puckBot, false);
  eq(classified.reportEligible, false);
  eq(classified.passthrough, true);
});
check("an unknown profile name fails closed naming the valid profiles", () => {
  assert.throws(() => profileByKey("bogus-profile"), /confinement error in jail "jail-tools": unknown jail profile "bogus-profile"; valid profiles are superbot, bot, worker/);
});
check("inherited object keys are not profile keys", () => {
  for (const key of ["toString", "constructor", "hasOwnProperty"]) {
    assert.throws(() => profileByKey(key), new RegExp(`confinement error in jail "jail-tools": unknown jail profile "${key}"`));
  }
});
check("locked labels for jailed profiles exclude the passthrough grant", () => {
  eq(lockedLabelsFor(PROFILES.worker), ["base", "workspace-rw", "jail-channel"]);
  eq(lockedLabelsFor(PROFILES.bot), ["base", "workspace-rw", "jail-channel"]);
  eq(lockedLabelsFor(PROFILES.superbot), ["base", "workspace-rw", "jail-channel", "superbot-passthrough"]);
  const passthroughGrant = (profile) => profile.grants.find((grant) => grant.label === "superbot-passthrough");
  eq(isLockedForProfile(PROFILES.bot, passthroughGrant(PROFILES.bot)), false);
  eq(isLockedForProfile(PROFILES.worker, passthroughGrant(PROFILES.worker)), false);
  eq(isLockedForProfile(PROFILES.superbot, passthroughGrant(PROFILES.superbot)), true);
  eq(isLockedForProfile(PROFILES.bot, PROFILES.bot.grants.find((grant) => grant.label === "base")), true);
});
check("selection invariants fail closed with policy errors", () => {
  assert.throws(() => validateLabels(PROFILES.worker, []), /empty jail grant selection/);
  assert.throws(() => validateLabels(PROFILES.superbot, []), /empty jail grant selection/);
  const noBase = PROFILES.worker.defaultLabels.filter((label) => label !== "base");
  assert.throws(() => validateLabels(PROFILES.worker, noBase), /unit base is required/);
  const passthroughLabel = PROFILES.superbot.defaultLabels[0];
  assert.throws(
    () => validateLabels(PROFILES.worker, [...PROFILES.worker.defaultLabels, passthroughLabel]),
    /cannot combine with jail units/,
  );
  assert.throws(() => validateLabels(PROFILES.superbot, ["base"]), /jail grants cannot combine/);
  eq(validateLabels(PROFILES.superbot, [passthroughLabel]), [passthroughLabel]);
  assert.throws(
    () => buildProfilePermission({ profile: PROFILES.worker, labels: [], facts }),
    /confinement error in jail "jail-tools": empty jail grant selection/,
  );
});
check("agent choice maps a shared-only label set to shared", () => {
  eq(agentChoiceForLabels(PROFILES.worker, [PROFILES.worker.agentLabels.shared]), "shared");
  eq(agentChoiceForLabels(PROFILES.worker, []), "off");
});
check("a label set without the workspace grant resolves with no workspace bind", () => {
  const labels = PROFILES.bot.defaultLabels.filter((l) => l !== "workspace-rw");
  const resolved = resolvedProfile("bot", facts, labels);
  assert.ok(!resolved.binds.some((bind) => bind.guest === "/workspace"));
});
check("detectImageMime matches magic bytes and rejects other content", () => {
  eq(detectImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])), "image/png");
  eq(detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00])), "image/jpeg");
  eq(detectImageMime(Buffer.from("GIF89a", "ascii")), "image/gif");
  eq(detectImageMime(Buffer.concat([Buffer.from("RIFF", "ascii"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBP", "ascii")])), "image/webp");
  eq(detectImageMime(Buffer.from("plain text", "utf8")), null);
  eq(detectImageMime(Buffer.from([0x89, 0x50])), null);
});
check("host home and username derive from os.userInfo", () => {
  eq(hostHomeDir(), os.userInfo().homedir);
  eq(hostUsername(), os.userInfo().username);
  eq(GUEST_HOME, hostHomeDir());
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
check("a confined profile resolving outside the store is skipped", () =>
  eq(resolveProfileBin(userProfileLink, true), null));
check("an unconfined fixture profile outside the store resolves", () =>
  eq(resolveProfileBin(userProfileLink, false), path.join(fs.realpathSync(userStore), "bin")));
check("no profiles resolve to an empty guest PATH instead of failing", () =>
  eq(resolveProfileBinDirs(path.join(profileTmp, "missing-a"), path.join(profileTmp, "missing-b")), []));
fs.rmSync(profileTmp, { recursive: true, force: true });

// Host tool resolution contract: bwrap and node resolve from the Nix
// profile bin dirs only, user profile first, then the system profile.
// Production passes only the default profile paths and reads no env var
// for them. Tests pass fixture profile paths to resolveJailTool
// directly. PATH is never consulted, so a fake tool that exists only on
// PATH must not be picked up, and a user profile with no bin dir or no
// tool falls through to the system profile.
function toolFixture(root, label, tools) {
  const store = path.join(root, label);
  const bin = path.join(store, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const files = {};
  for (const name of tools) {
    const file = path.join(bin, name);
    fs.writeFileSync(file, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(file, 0o755);
    files[name] = fs.realpathSync(file);
  }
  const link = path.join(root, `${label}-profile`);
  fs.symlinkSync(store, link);
  return { store, bin: fs.realpathSync(bin), link, files };
}
function withPathOnly(binDir, run) {
  const savedPath = process.env.PATH;
  process.env.PATH = binDir;
  try {
    run();
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
}
check("resolveJailTool finds bwrap and node in the user profile first, then the system profile", () => {
  const toolTmp = fs.mkdtempSync(path.join(os.tmpdir(), "jail-toolbin-test-"));
  try {
    const user = toolFixture(toolTmp, "user-store", ["bwrap", "node"]);
    const system = toolFixture(toolTmp, "system-store", ["bwrap", "node"]);
    const emptyUser = toolFixture(toolTmp, "empty-user-store", []);
    const pathOnly = toolFixture(toolTmp, "path-only-store", ["bwrap", "node"]);
    const missingUser = path.join(toolTmp, "missing-user-profile");
    withPathOnly(pathOnly.bin, () => {
      eq(resolveJailTool("bwrap", user.link, system.link), user.files.bwrap);
      eq(resolveJailTool("node", user.link, system.link), user.files.node);
      eq(resolveJailTool("bwrap", missingUser, system.link), system.files.bwrap);
      eq(resolveJailTool("node", missingUser, system.link), system.files.node);
      eq(resolveJailTool("bwrap", emptyUser.link, system.link), system.files.bwrap);
      eq(resolveJailTool("node", emptyUser.link, system.link), system.files.node);
    });
  } finally {
    fs.rmSync(toolTmp, { recursive: true, force: true });
  }
});
check("resolveJailTool refuses PATH-only tools and names the searched profile dirs", () => {
  const toolTmp = fs.mkdtempSync(path.join(os.tmpdir(), "jail-toolbin-test-"));
  try {
    const pathOnly = toolFixture(toolTmp, "path-only-store", ["bwrap", "node"]);
    const emptyUser = toolFixture(toolTmp, "empty-user-store", []);
    const missingA = path.join(toolTmp, "missing-a");
    const missingB = path.join(toolTmp, "missing-b");
    const cases = [
      ["bwrap", missingA, missingB, "no profiles"],
      ["node", missingA, missingB, "no profiles"],
      ["bwrap", emptyUser.link, missingB, emptyUser.bin],
      ["node", emptyUser.link, missingB, emptyUser.bin],
    ];
    for (const [name, userProfile, systemProfile, searched] of cases) {
      withPathOnly(pathOnly.bin, () => {
        assert.throws(
          () => resolveJailTool(name, userProfile, systemProfile),
          (error) => {
            assert.ok(error.message.includes(`${name} binary not found`), error.message);
            assert.ok(error.message.includes(searched), error.message);
            assert.ok(!error.message.includes(pathOnly.files[name]), error.message);
            return true;
          },
        );
      });
    }
  } finally {
    fs.rmSync(toolTmp, { recursive: true, force: true });
  }
});

// bwrapBin and nodeBin resolve through the same profile dirs jailPath
// uses. jailPath returns the two default profile bin dirs joined. The
// join, dedupe and skip cases for explicit profile arguments are
// covered above through resolveProfileBinDirs.
check("jailPath returns the default profile bin dirs joined", () =>
  eq(
    jailPath(),
    resolveProfileBinDirs(path.join(hostHomeDir(), ".nix-profile"), "/run/current-system/sw").join(":"),
  ));

// worker_report validation, gate, and CLI call shape. The fake exec
// records calls, so rejection paths prove the CLI was never reached.
check("worker_report gate passes only for a structworker terminal handle", () => {
  eq(isStructuredWorkerEnv({ ORCA_TERMINAL_HANDLE: "structworker_abc123" }), true);
  eq(isStructuredWorkerEnv({ ORCA_TERMINAL_HANDLE: "term_abc123" }), false);
  eq(isStructuredWorkerEnv({ ORCA_TERMINAL_HANDLE: "orca_session_id:x" }), false);
  eq(isStructuredWorkerEnv({}), false);
});
check("worker_report rejects a bad task id", () => {
  for (const task_id of ["", "task-", "task_", "nope", 123, null]) {
    assert.throws(() => validateWorkerReport({ task_id, status: "completed", report: "done" }), /task_id/);
  }
});
check("worker_report rejects a bad status", () => {
  for (const status of ["done", "pending", "", 1]) {
    assert.throws(() => validateWorkerReport({ task_id: "task_abc123", status, report: "done" }), /status/);
  }
});
check("worker_report rejects an empty report", () => {
  for (const report of ["", "   ", 42]) {
    assert.throws(() => validateWorkerReport({ task_id: "task_abc123", status: "completed", report }), /non-empty/);
  }
});
check("worker_report rejects an over-cap report and accepts one at the cap", () => {
  assert.throws(
    () =>
      validateWorkerReport({
        task_id: "task_abc123",
        status: "completed",
        report: "x".repeat(WORKER_REPORT_MAX_CHARS + 1),
      }),
    /12000/,
  );
  const ok = validateWorkerReport({
    task_id: "task_abc123",
    status: "blocked",
    report: "x".repeat(WORKER_REPORT_MAX_CHARS),
  });
  eq(ok.report.length, WORKER_REPORT_MAX_CHARS);
});
check("worker_report validation failures never call the CLI", async () => {
  let calls = 0;
  const exec = async () => { calls++; return { code: 0, stdout: "", stderr: "" }; };
  await assert.rejects(() => runWorkerReport({ task_id: "bad", status: "completed", report: "x" }, exec, "/fake/orca"), /task_id/);
  await assert.rejects(() => runWorkerReport({ task_id: "task_a1", status: "nope", report: "x" }, exec, "/fake/orca"), /status/);
  await assert.rejects(() => runWorkerReport({ task_id: "task_a1", status: "failed", report: "" }, exec, "/fake/orca"), /non-empty/);
  eq(calls, 0);
});
check("worker_report calls task-update with an argv array and confirms", async () => {
  const seen = [];
  const exec = async (bin, args) => { seen.push({ bin, args }); return { code: 0, stdout: "ok", stderr: "" }; };
  const text = await runWorkerReport({ task_id: "task_abc123", status: "blocked", report: "waiting on input" }, exec, "/fake/orca-ide");
  eq(text, "worker_report: task task_abc123 marked blocked");
  eq(seen, [{ bin: "/fake/orca-ide", args: ["orchestration", "task-update", "--id", "task_abc123", "--status", "blocked", "--result=waiting on input"] }]);
});
check("worker_report own task id needs handle plus dispatch env var", () => {
  eq(structuredWorkerOwnTaskId({ ORCA_TERMINAL_HANDLE: "structworker_a", JAIL_TOOLS_OWN_TASK_ID: "task_abc123" }), "task_abc123");
  eq(structuredWorkerOwnTaskId({ ORCA_TERMINAL_HANDLE: "structworker_a" }), null);
  eq(structuredWorkerOwnTaskId({ ORCA_TERMINAL_HANDLE: "structworker_a", JAIL_TOOLS_OWN_TASK_ID: "nope" }), null);
  eq(structuredWorkerOwnTaskId({ ORCA_TERMINAL_HANDLE: "term_a", JAIL_TOOLS_OWN_TASK_ID: "task_abc123" }), null);
  eq(structuredWorkerOwnTaskId({ JAIL_TOOLS_OWN_TASK_ID: "task_abc123" }), null);
});
check("worker_report refuses a task id that is not its own, before the CLI", async () => {
  let calls = 0;
  const exec = async () => { calls++; return { code: 0, stdout: "", stderr: "" }; };
  await assert.rejects(
    () => runWorkerReport({ task_id: "task_other999", status: "completed", report: "done" }, exec, "/fake/orca", "task_abc123"),
    /does not match this worker's own task/,
  );
  eq(calls, 0);
});
check("worker_report argv carries a leading-dash report in one token", () => {
  const report = validateWorkerReport({ task_id: "task_abc123", status: "completed", report: "--minustwo words" });
  eq(buildWorkerReportArgs(report), [
    "orchestration", "task-update", "--id", "task_abc123", "--status", "completed", "--result=--minustwo words",
  ]);
});
check("worker-list lookup names the own task by terminal handle", async () => {
  const fixture = JSON.stringify({
    ok: true,
    result: {
      workers: [
        { dispatchId: "ctx_other", taskId: "task_other999", state: "dispatched", terminal: "structworker_other", workspace: "ws1" },
        { dispatchId: "ctx_abc", taskId: "task_abc123", state: "dispatched", terminal: "structworker_abc", workspace: "ws2" },
      ],
      scope: { run: "run_1" },
    },
  });
  eq(parseWorkerListOwnTask(fixture, "structworker_abc"), "task_abc123");
  eq(parseWorkerListOwnTask(fixture, "structworker_missing"), null);
  eq(parseWorkerListOwnTask(JSON.stringify({ workers: [{ taskId: "task_abc123", terminal: "structworker_abc" }] }), "structworker_abc"), null);
  eq(parseWorkerListOwnTask("not json", "structworker_abc"), null);
  eq(parseWorkerListOwnTask("null", "structworker_abc"), null);
  const seen = [];
  const exec = async (bin, args) => { seen.push(args); return { code: 0, stdout: fixture, stderr: "" }; };
  eq(await lookupOwnTaskId({ ORCA_TERMINAL_HANDLE: "structworker_abc" }, exec, "/fake/orca"), { kind: "found", taskId: "task_abc123" });
  eq(seen, [["orchestration", "worker-list", "--json", "--terminal-state", "active"]]);
});
check("worker-list lookup follows nextCursor to page two with the active filter", async () => {
  const calls = [];
  const page = (workers, nextCursor) => JSON.stringify({ ok: true, result: { workers, nextCursor } });
  const exec = async (bin, args) => {
    calls.push(args);
    if (args.includes("--cursor")) {
      return { code: 0, stdout: page([{ dispatchId: "ctx_abc", taskId: "task_abc123", terminal: "structworker_abc" }], null), stderr: "" };
    }
    return { code: 0, stdout: page([{ dispatchId: "ctx_other", taskId: "task_other999", terminal: "structworker_other" }], "cur1"), stderr: "" };
  };
  eq(await lookupOwnTaskId({ ORCA_TERMINAL_HANDLE: "structworker_abc" }, exec, "/fake/orca"), { kind: "found", taskId: "task_abc123" });
  eq(calls.length, 2);
  eq(calls[0], ["orchestration", "worker-list", "--json", "--terminal-state", "active"]);
  eq(calls[1], ["orchestration", "worker-list", "--json", "--terminal-state", "active", "--cursor", "cur1"]);
  eq(parseWorkerListNextCursor(page([], "cur9")), "cur9");
  eq(parseWorkerListNextCursor(page([], null)), null);
});
check("worker-list lookup falls through to reclaimable for a settling worker", async () => {
  const filters = [];
  const exec = async (bin, args) => {
    const state = args[args.indexOf("--terminal-state") + 1];
    filters.push(state);
    if (state === "reclaimable") {
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { workers: [{ dispatchId: "ctx_abc", taskId: "task_abc123", terminal: "structworker_abc" }], nextCursor: null } }), stderr: "" };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true, result: { workers: [], nextCursor: null } }), stderr: "" };
  };
  eq(await lookupOwnTaskId({ ORCA_TERMINAL_HANDLE: "structworker_abc" }, exec, "/fake/orca"), { kind: "found", taskId: "task_abc123" });
  eq(filters, ["active", "reclaimable"]);
});
check("worker-list lookup stops on any repeated cursor and reports truncation at the cap", async () => {
  let cycleCalls = 0;
  const cycleExec = async (bin, args) => {
    cycleCalls++;
    const cursor = args.includes("--cursor") ? args[args.indexOf("--cursor") + 1] : null;
    const nextCursor = cursor === null ? "curA" : cursor === "curA" ? "curB" : "curA";
    return { code: 0, stdout: JSON.stringify({ ok: true, result: { workers: [], nextCursor } }), stderr: "" };
  };
  eq(await lookupOwnTaskId({ ORCA_TERMINAL_HANDLE: "structworker_abc" }, cycleExec, "/fake/orca"), { kind: "not-found" });
  eq(cycleCalls, 6);
  let capCalls = 0;
  const capExec = async () => {
    capCalls++;
    return { code: 0, stdout: JSON.stringify({ ok: true, result: { workers: [], nextCursor: "cur" + capCalls } }), stderr: "" };
  };
  eq(await lookupOwnTaskId({ ORCA_TERMINAL_HANDLE: "structworker_abc" }, capExec, "/fake/orca"), { kind: "truncated" });
  eq(capCalls, 40);
});
check("worker_report registration needs handle plus worker kind", () => {
  eq(shouldRegisterWorkerReport({ ORCA_TERMINAL_HANDLE: "structworker_a" }, true), true);
  eq(shouldRegisterWorkerReport({ ORCA_TERMINAL_HANDLE: "structworker_a" }, false), false);
  eq(shouldRegisterWorkerReport({ ORCA_TERMINAL_HANDLE: "structworker_a" }, false), false);
  eq(shouldRegisterWorkerReport({}, true), false);
});
check("worker_report surfaces CLI failure text", async () => {
  const exec = async () => ({ code: 1, stdout: "", stderr: "runtime unavailable" });
  await assert.rejects(() => runWorkerReport({ task_id: "task_abc123", status: "completed", report: "done" }, exec, "/fake/orca"), /runtime unavailable/);
});

// Directory .git commondir provenance.
function makeGitDirFixture(withCommondir) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jail-gitdir-test-"));
  const gitDir = path.join(root, "repo", ".git");
  fs.mkdirSync(path.join(gitDir, "objects"), { recursive: true });
  fs.mkdirSync(path.join(gitDir, "refs"), { recursive: true });
  fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(gitDir, "config"), "[core]\n\trepositoryformatversion = 0\n");
  if (withCommondir !== null) fs.writeFileSync(path.join(gitDir, "commondir"), withCommondir);
  return { root, repo: path.join(root, "repo"), gitDir };
}
check("a self-referencing commondir counts as absent and emits no extra pairs", () => {
  const fixture = makeGitDirFixture(".\n");
  try {
    const resolved = resolveGitBinds(fixture.repo, fixture.root);
    eq(resolved.linked.map((pair) => pair.guest), ["/workspace/.git"]);
    eq(resolved.symlinkEntry, null);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});
check("owned cleanup removes only the exact created file, not a same-content replacement", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jail-owned-test-"));
  try {
    const target = path.join(root, "commondir");
    fs.writeFileSync(target, ".\n");
    const st = fs.lstatSync(target);
    const record = { path: target, kind: "file", content: ".\n", dev: st.dev, ino: st.ino, ctimeMs: st.ctimeMs };
    fs.rmSync(target);
    fs.writeFileSync(target, ".\n");
    removeOwnedArtifacts([record]);
    eq(fs.existsSync(target), true);
    const st2 = fs.lstatSync(target);
    removeOwnedArtifacts([{ ...record, dev: st2.dev, ino: st2.ino, ctimeMs: st2.ctimeMs }]);
    eq(fs.existsSync(target), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
check("a foreign commondir on a directory .git refuses resolution", () => {
  const victim = makeGitDirFixture(null);
  const crafted = makeGitDirFixture(victim.gitDir + "\n");
  fs.writeFileSync(path.join(crafted.gitDir, "gitdir"), ".\n");
  try {
    assert.throws(() => resolveGitBinds(crafted.repo, crafted.root), /foreign common dir/);
  } finally {
    fs.rmSync(victim.root, { recursive: true, force: true });
    fs.rmSync(crafted.root, { recursive: true, force: true });
  }
});

// Agent binds follow the bind kind the host set up before resolution.
// The kind comes from config-owned data, never from a label string.
check("resolution binds only the dedicated agent that runs", () => {
  const resolved = resolvedProfile("worker", facts, [...PROFILES.worker.defaultLabels, PROFILES.worker.agentLabels.shared]);
  eq(countTriple([...resolved.argv], "--bind", "/rt/agent.sock", "/run/jail-tools/agent.sock"), 1);
  eq(countTriple([...resolved.argv], "--bind", "/run/user/1000/gcr/ssh", "/run/user/1000/gcr/ssh"), 0);
});
check("resolution binds only the shared proxy when shared runs, never the upstream socket", () => {
  const sharedFacts = { ...facts, agentSocket: "/rt/agent.sock", agentBind: "shared" };
  const resolved = resolvedProfile("worker", sharedFacts, [...PROFILES.worker.defaultLabels, PROFILES.worker.agentLabels.shared]);
  eq(countTriple([...resolved.argv], "--bind", "/rt/agent.sock", "/run/jail-tools/agent.sock"), 1);
  eq(countTriple([...resolved.argv], "--bind", "/run/user/1000/gcr/ssh", "/run/user/1000/gcr/ssh"), 0);
  eq(countTriple([...resolved.argv], "--bind", "/run/user/1000/gcr/ssh", "/run/jail-tools/agent.sock"), 0);
  assert.ok(!resolved.binds.some((bind) => bind.host === "/run/user/1000/gcr/ssh"));
  // No guest parent dirs are created for the shared upstream host path:
  // /run/user and below appear nowhere in the shared-only argv.
  assert.ok(![...resolved.argv].includes("/run/user"));
  assert.ok(![...resolved.argv].includes("/run/user/1000"));
  assert.ok(![...resolved.argv].includes("/run/user/1000/gcr"));
});
check("resolution binds no agent when none runs", () => {
  const offFacts = { ...facts, agentSocket: "", agentBind: null };
  const resolved = resolvedProfile("worker", offFacts, [...PROFILES.worker.defaultLabels, PROFILES.worker.agentLabels.shared]);
  assert.ok(
    !resolved.binds.some(
      (bind) => bind.unit === PROFILES.worker.agentLabels.dedicated || bind.unit === PROFILES.worker.agentLabels.shared,
    ),
  );
});
check("renaming the agent grant labels in profile data keeps the agent bind", () => {
  const renamed = {
    ...PROFILES.worker,
    agentLabels: { dedicated: "renamed-dedicated", shared: "renamed-shared" },
    grants: PROFILES.worker.grants.map((grant) => {
      if (grant.label === PROFILES.worker.agentLabels.dedicated) return { ...grant, label: "renamed-dedicated" };
      if (grant.label === PROFILES.worker.agentLabels.shared) return { ...grant, label: "renamed-shared" };
      return grant;
    }),
    defaultLabels: PROFILES.worker.defaultLabels.map((label) =>
      label === PROFILES.worker.agentLabels.dedicated
        ? "renamed-dedicated"
        : label === PROFILES.worker.agentLabels.shared
          ? "renamed-shared"
          : label,
    ),
  };
  const resolved = resolvePermission(buildProfilePermission({ profile: renamed, labels: renamed.defaultLabels, facts }), facts, {});
  eq(countTriple([...resolved.argv], "--bind", "/rt/agent.sock", "/run/jail-tools/agent.sock"), 1);
  assert.ok(resolved.binds.some((bind) => bind.unit === "renamed-dedicated" && bind.guest === "/run/jail-tools/agent.sock"));
});

check("orca runtime grant is a worker and bot default and binds file and socket at their host paths", () => {
  assert.ok(PROFILES.worker.defaultLabels.includes("orca-runtime"));
  assert.ok(PROFILES.bot.defaultLabels.includes("orca-runtime"));
  const resolved = resolvedProfile("worker");
  const binds = resolved.binds.filter((bind) => bind.unit === "orca-runtime");
  eq(binds.length, 2);
  assert.ok(binds.some((bind) => bind.host === facts.orcaRuntimeFile && bind.guest === facts.orcaRuntimeFile && bind.mode === "ro"));
  assert.ok(binds.some((bind) => bind.host === facts.orcaSocket && bind.guest === facts.orcaSocket && bind.mode === "rw"));
  eq(countTriple([...resolved.argv], "--ro-bind", facts.orcaRuntimeFile, facts.orcaRuntimeFile), 1);
  eq(countTriple([...resolved.argv], "--bind", facts.orcaSocket, facts.orcaSocket), 1);
});
check("orca runtime grant emits nothing when host facts are empty", () => {
  const emptyFacts = { ...facts, orcaRuntimeFile: "", orcaSocket: "" };
  const resolved = resolvePermission(buildProfilePermission({ profile: PROFILES.worker, labels: PROFILES.worker.defaultLabels, facts: emptyFacts }), emptyFacts, {});
  assert.ok(!resolved.binds.some((bind) => bind.unit === "orca-runtime"));
});
check("host reads the orca runtime fact from metadata transports", async () => {
  const { readOrcaRuntimeFact } = await import("../host.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-meta-"));
  const sockPath = path.join(dir, "fake.sock");
  const server = net.createServer(() => {});
  await new Promise((resolve) => server.listen(sockPath, resolve));
  try {
    const meta = path.join(dir, "orca-runtime.json");
    fs.writeFileSync(meta, JSON.stringify({ transports: [{ kind: "named-pipe", endpoint: "\\.\\pipe\\x" }, { kind: "unix", endpoint: sockPath }], authToken: "t" }));
    const prev = process.env.JAIL_TOOLS_ORCA_RUNTIME_FILE;
    process.env.JAIL_TOOLS_ORCA_RUNTIME_FILE = meta;
    try {
      eq(readOrcaRuntimeFact(), { runtimeFile: meta, socket: sockPath });
      fs.writeFileSync(meta, JSON.stringify({ transports: [{ kind: "unix", endpoint: path.join(dir, "stale.sock") }] }));
      eq(readOrcaRuntimeFact(), { runtimeFile: "", socket: "" });
      fs.writeFileSync(meta, JSON.stringify({ transports: [{ kind: "named-pipe", endpoint: "x" }] }));
      eq(readOrcaRuntimeFact(), { runtimeFile: "", socket: "" });
    } finally {
      if (prev === undefined) delete process.env.JAIL_TOOLS_ORCA_RUNTIME_FILE; else process.env.JAIL_TOOLS_ORCA_RUNTIME_FILE = prev;
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Puck bot identity and the puck-pds-env-ro grant. Dummy paths and a
// dummy env file only. No real credential file is opened.
check("puckBot needs the exact puck home and bot classification, plus the trusted puck bot id when a bot id env is present; a token with no bot id env (structured session) also qualifies", () => {
  const home = "/home/x/.orca/bots/superbot";
  const puckHome = "/home/x/.orca/bots/puck";
  const decide = (resolvedCwd, tokenEnvVar, botIdEnvVar, botIdValue) =>
    classifySession({ resolvedCwd, superbotHome: home, tokenEnvVar, botIdEnvVar, botIdValue });
  eq(decide(puckHome, null, "BID", PUCK_BOT_ID).puckBot, true);
  eq(decide(puckHome, "TOK", "BID", PUCK_BOT_ID).puckBot, true);
  eq(decide(puckHome, null, "BID", "dummy-bot-id").puckBot, false);
  eq(decide(puckHome, null, "BID", null).puckBot, false);
  eq(decide(puckHome, "TOK", null, null).puckBot, true);
  eq(decide(puckHome, "TOK", null, "dummy-bot-id").puckBot, false);
  eq(decide(puckHome, "TOK", "BID", "dummy-bot-id").puckBot, false);
  eq(decide("/home/x/.orca/bots/other", "TOK", null, null).puckBot, false);
  eq(decide("/home/x/.orca/bots/other", null, "BID", PUCK_BOT_ID).puckBot, false);
  eq(decide(home, null, "BID", PUCK_BOT_ID).puckBot, false);
  eq(decide("/home/x/work/ws", null, "BID", PUCK_BOT_ID).puckBot, false);
  eq(decide("/home/x/.orca/bots/puck/sub", null, "BID", PUCK_BOT_ID).puckBot, false);
});
check("puck-pds-env-ro is a bot default only and binds one file read-only at the same path", () => {
  assert.ok(PROFILES.bot.defaultLabels.includes("puck-pds-env-ro"));
  assert.ok(!PROFILES.worker.defaultLabels.includes("puck-pds-env-ro"));
  assert.ok(!PROFILES.superbot.defaultLabels.includes("puck-pds-env-ro"));
  const guest = "/home/duskyelf/.pi/user/puck-pds.env";
  const puckFacts = { ...facts, puckPdsEnvBind: { host: guest, guest } };
  const resolved = resolvedProfile("bot", puckFacts);
  eq(resolved.binds.filter((bind) => bind.unit === "puck-pds-env-ro"), [
    { host: guest, guest, mode: "ro", unit: "puck-pds-env-ro" },
  ]);
  const argv = [...resolved.argv];
  eq(countTriple(argv, "--ro-bind", guest, guest), 1);
  eq(countTriple(argv, "--bind", guest, guest), 0);
  assert.ok(!resolved.binds.some((bind) => bind.guest === "/home/duskyelf/.pi/user"));
  assert.ok(arrvIncludesDirs(argv));
  function arrvIncludesDirs(a) {
    return a.includes("/home/duskyelf/.pi") && a.includes("/home/duskyelf/.pi/user");
  }
  const withoutGrant = resolvedProfile("bot", puckFacts, PROFILES.bot.defaultLabels.filter((l) => l !== "puck-pds-env-ro"));
  assert.ok(!withoutGrant.binds.some((bind) => bind.unit === "puck-pds-env-ro"));
});
check("puck-pds-env-ro emits nothing without the fact, and a worker default emits nothing with it", () => {
  const guest = "/home/duskyelf/.pi/user/puck-pds.env";
  assert.ok(!resolvedProfile("bot").binds.some((bind) => bind.unit === "puck-pds-env-ro"));
  const puckFacts = { ...facts, puckPdsEnvBind: { host: guest, guest } };
  assert.ok(!resolvedProfile("worker", puckFacts).binds.some((bind) => bind.unit === "puck-pds-env-ro"));
  assert.ok(!resolvedProfile("superbot", puckFacts).binds.some((bind) => bind.unit === "puck-pds-env-ro"));
});
check("host puck bind fact needs the puck identity and a present host file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "puck-env-test-"));
  const prev = process.env.JAIL_TOOLS_PUCK_PDS_ENV;
  try {
    const dummy = path.join(dir, "puck-pds.env");
    fs.writeFileSync(dummy, "PUCK_PDS_ENV=dummy-value-for-tests\n");
    process.env.JAIL_TOOLS_PUCK_PDS_ENV = dummy;
    const guest = path.join(hostHomeDir(), ".pi", "user", "puck-pds.env");
    eq(readPuckPdsEnvBind(true), { host: dummy, guest });
    eq(readPuckPdsEnvBind(false), null);
    process.env.JAIL_TOOLS_PUCK_PDS_ENV = path.join(dir, "missing.env");
    eq(readPuckPdsEnvBind(true), null);
  } finally {
    if (prev === undefined) delete process.env.JAIL_TOOLS_PUCK_PDS_ENV; else process.env.JAIL_TOOLS_PUCK_PDS_ENV = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("ardia-browser is a worker and bot default and binds only the shared clean instance", () => {
  assert.ok(PROFILES.worker.defaultLabels.includes("ardia-browser"));
  assert.ok(PROFILES.bot.defaultLabels.includes("ardia-browser"));
  assert.ok(!PROFILES.superbot.defaultLabels.includes("ardia-browser"));
  const fact = {
    binDir: "/nix/store/dummy-ardia-0.11.0/lib/bin",
    appBin: "",
    dataDir: "/home/duskyelf/.local/share/ardia-shared",
    controlSocket: "/home/duskyelf/.local/share/ardia-shared/ArdiaControl.sock",
    browseDir: "/home/duskyelf/.local/share/ardia-shared/Browse",
    wsUrl: "ws://127.0.0.1:45987/devtools/browser/dummy-browser-id?token=dummy-token-value-1234567890",
  };
  const resolved = resolvedProfile("worker", { ...facts, ardiaBrowser: fact });
  eq(resolved.binds.filter((bind) => bind.unit === "ardia-browser"), [
    { host: "/rt/ardia-shim", guest: "/ardia-bin/ardia", mode: "ro", unit: "ardia-browser" },
    { host: "/host-only/ardia-ws", guest: "/run/jail-tools/ardia-ws", mode: "ro", unit: "ardia-browser" },
    { host: fact.binDir, guest: "/ardia-real-bin", mode: "ro", unit: "ardia-browser" },
    { host: fact.browseDir, guest: fact.browseDir, mode: "rw", unit: "ardia-browser" },
    { host: fact.controlSocket, guest: fact.controlSocket, mode: "rw", unit: "ardia-browser" },
  ]);
  assert.ok(resolved.env.some((pair) => pair[0] === "ARDIA_DATA_DIR" && pair[1] === fact.dataDir));
  // The endpoint never rides jail-start env now: the guest launcher
  // shim fetches the host-refreshed value from the jail daemon at
  // CLI invocation time, so a late-started app needs no restart.
  assert.ok(!resolved.env.some((pair) => pair[0] === "ARDIA_WS"));
  const argv = [...resolved.argv];
  assert.ok(argv.includes("/ardia-bin"));
  assert.ok(!resolved.binds.some((bind) => bind.host.includes("/.config/ardia") || bind.guest.includes("/.config/ardia")));
  assert.ok(!resolved.binds.some((bind) => bind.guest.startsWith("/home/duskyelf/.config/ardia")));
  const withoutGrant = resolvedProfile("worker", { ...facts, ardiaBrowser: fact }, PROFILES.worker.defaultLabels.filter((l) => l !== "ardia-browser"));
  assert.ok(!withoutGrant.binds.some((bind) => bind.unit === "ardia-browser"));
  assert.ok(!withoutGrant.env.some((pair) => pair[0] === "ARDIA_DATA_DIR"));
  assert.ok(!withoutGrant.env.some((pair) => pair[0] === "ARDIA_WS"));
});
check("a stale bot selection with no saved ardia-browser restores with the grant; a seen-and-off grant stays off; worker restore is unchanged", () => {
  const botDefaults = [...PROFILES.bot.defaultLabels];
  const stale = botDefaults.filter((label) => label !== "ardia-browser");
  eq(withRestoredBotArdiaGrant({ profile: PROFILES.bot, savedSelections: [null, stale], selection: stale }), [...stale, "ardia-browser"]);
  eq(withRestoredBotArdiaGrant({ profile: PROFILES.bot, savedSelections: [botDefaults, stale], selection: stale }), stale);
  eq(withRestoredBotArdiaGrant({ profile: PROFILES.bot, savedSelections: [stale], selection: botDefaults }), botDefaults);
  eq(withRestoredBotArdiaGrant({ profile: PROFILES.worker, savedSelections: [stale], selection: stale }), stale);
  eq(withRestoredBotArdiaGrant({ profile: PROFILES.superbot, savedSelections: [stale], selection: stale }), stale);
});
check("ardia-browser emits nothing without the fact, and a missing browse dir stays a guest placeholder", () => {
  assert.ok(!resolvedProfile("worker").binds.some((bind) => bind.unit === "ardia-browser"));
  const fact = {
    binDir: "/nix/store/dummy-ardia-0.11.0/lib/bin",
    appBin: "",
    dataDir: "/home/duskyelf/.local/share/ardia-shared",
    controlSocket: "",
    browseDir: "",
    wsUrl: "",
  };
  const resolved = resolvedProfile("worker", { ...facts, ardiaBrowser: fact });
  eq(resolved.binds.filter((bind) => bind.unit === "ardia-browser"), [
    { host: "/rt/ardia-shim", guest: "/ardia-bin/ardia", mode: "ro", unit: "ardia-browser" },
    { host: "/host-only/ardia-ws", guest: "/run/jail-tools/ardia-ws", mode: "ro", unit: "ardia-browser" },
    { host: fact.binDir, guest: "/ardia-real-bin", mode: "ro", unit: "ardia-browser" },
  ]);
  assert.ok(!resolved.env.some((pair) => pair[0] === "ARDIA_WS"));
  eq(ardiaDataParentDirs(fact), [fact.dataDir, fact.dataDir + "/Browse"]);
  eq(ardiaDataParentDirs(null), []);
  eq(ardiaDataParentDirs({ ...fact, browseDir: fact.dataDir + "/Browse" }), [fact.dataDir]);
});
check("ardia endpoint refresh earns a late app, drops a stale socket, and never earns the owner dir; the shim asks the daemon and unsets on empty", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-refresh-test-"));
  const runtimeDir = path.join(dir, "runtime");
  const dataDir = path.join(dir, "shared");
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, "Browse"), { recursive: true });
  fs.mkdirSync(path.join(dataDir, "Chromium"), { recursive: true });
  const fact = { binDir: path.join(dir, "bin"), appBin: "", dataDir, controlSocket: "", browseDir: path.join(dataDir, "Browse"), wsUrl: "" };
  // The endpoint file is host-only, created empty before jail start
  // outside the runtime dir the guest binds; refresh truncates it
  // in place instead of removing it.
  const endpoint = createArdiaEndpointFile(runtimeDir);
  const endpointFile = endpoint.file;
  assert.ok(endpointFile.startsWith(dir + "/") && !endpointFile.startsWith(runtimeDir + "/"), endpointFile);
  const expected = "ws://127.0.0.1:45987/devtools/browser/dummy-browser-id?token=dummy-token-value-1234567890";
  let child = null;
  try {
    // No app yet: nothing validates, the file stays empty.
    eq(await refreshArdiaEndpointFile(endpointFile, fact), "");
    eq(fs.readFileSync(endpointFile, "utf8"), "");
    // The app appears after the jail (and after this fact): a fake
    // control socket answers the probe and the control file
    // validates host-side exactly as at jail start (0600, live pid).
    // The listener runs in a child process so the stale case below
    // is a real hard kill: a clean server close would unlink the
    // socket path and test only a missing socket, not a stale inode.
    fs.writeFileSync(path.join(dataDir, "Chromium", "ArdiaControl.json"), JSON.stringify({ port: 45987, browser: "/devtools/browser/dummy-browser-id", token: "dummy-token-value-1234567890", pid: process.pid, generation: 1 }) + "\n", { mode: 0o600 });
    const sockPath = path.join(dataDir, "ArdiaControl.sock");
    child = spawn(process.execPath, ["-e", "require('net').createServer((c) => c.end()).listen(process.argv[1], () => setInterval(() => {}, 10000))", sockPath], { stdio: "ignore" });
    const deadline = Date.now() + 3000;
    let live = false;
    while (Date.now() < deadline && !live) {
      live = await new Promise((resolve) => {
        const conn = net.createConnection({ path: sockPath });
        conn.on("connect", () => { conn.end(); resolve(true); });
        conn.on("error", () => resolve(false));
      });
      if (!live) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(live, "dummy listener should come up");
    eq(await refreshArdiaEndpointFile(endpointFile, fact), expected);
    eq(fs.readFileSync(endpointFile, "utf8").trim(), expected);
    // Hard kill: the listener dies but the socket file stays behind
    // as a stale socket-shaped entry whose probe is refused. A
    // stale socket still earns nothing, and the endpoint file is
    // truncated in place, never removed.
    child.kill("SIGKILL");
    await new Promise((resolve) => child.on("exit", resolve));
    child = null;
    assert.ok(fs.lstatSync(sockPath).isSocket(), "stale socket file should remain after the kill");
    eq(await refreshArdiaEndpointFile(endpointFile, fact), "");
    eq(fs.readFileSync(endpointFile, "utf8"), "");
    // The owner profile earns nothing through refresh either.
    eq(await refreshArdiaEndpointFile(endpointFile, { ...fact, dataDir: path.join(hostHomeDir(), ".config", "ardia") }), "");
    eq(fs.readFileSync(endpointFile, "utf8"), "");
    // The generated shim queries the daemon op, exports only a ws
    // answer, unsets otherwise, and execs the real binary.
    const shim = ardiaShimScript();
    assert.ok(shim.includes("ardiaWs"));
    assert.ok(shim.includes('require("net")'));
    assert.ok(shim.includes("unset ARDIA_WS"));
    assert.ok(shim.includes("exec /ardia-real-bin/ardia"));
  } finally {
    if (child) child.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
check("ensureArdiaSharedEndpoint starts the shared instance host-side once, serves its endpoint, and backs off after a failed start", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-coldstart-test-"));
  const dataDir = path.join(dir, "shared");
  fs.mkdirSync(path.join(dataDir, "Browse"), { recursive: true });
  fs.mkdirSync(path.join(dataDir, "Chromium"), { recursive: true });
  const appBin = path.join(dir, "fake-app-bin");
  const fact = { binDir: path.join(dir, "bin"), appBin, dataDir, controlSocket: "", browseDir: path.join(dataDir, "Browse"), wsUrl: "" };
  const expected = "ws://127.0.0.1:45987/devtools/browser/dummy-browser-id?token=dummy-token-value-1234567890";
  const calls = [];
  let child = null;
  // Fake unit manager: is-active says no unit, is-failed says not
  // failed, and systemd-run drives a fake app that listens on the
  // control socket and writes a validated control file, the same
  // shape the late-start fake app uses. The fake app is the unit
  // payload, so recording its argv proves the exact start shape.
  const run = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "systemctl" && args.includes("is-active")) return { code: 3, stdout: "inactive\n" };
    if (cmd === "systemctl" && args.includes("is-failed")) return { code: 1, stdout: "active\n" };
    if (cmd === "systemd-run") {
      const dataAt = args.indexOf("--data-dir");
      const sockPath = path.join(args[dataAt + 1], "ArdiaControl.sock");
      child = spawn(process.execPath, ["-e", "require('net').createServer((c) => c.end()).listen(process.argv[1], () => setInterval(() => {}, 10000))", sockPath], { stdio: "ignore" });
      fs.writeFileSync(path.join(args[dataAt + 1], "Chromium", "ArdiaControl.json"), JSON.stringify({ port: 45987, browser: "/devtools/browser/dummy-browser-id", token: "dummy-token-value-1234567890", pid: child.pid, generation: 1 }) + "\n", { mode: 0o600 });
      return { code: 0, stdout: "" };
    }
    return { code: 1, stdout: "" };
  };
  try {
    eq(await ensureArdiaSharedEndpoint(fact, { run, timeoutMs: 5000, pollMs: 50, backoffMs: 0 }), expected);
    const launches = calls.filter((c) => c[0] === "systemd-run");
    eq(launches, [["systemd-run", "--user", "--collect", `--unit=${ARDIA_SHARED_UNIT}`, appBin, "--data-dir", dataDir]]);
    eq(ARDIA_SHARED_UNIT, "ardia-shared-instance");
    // Live now: a second ensure serves the endpoint and launches nothing.
    eq(await ensureArdiaSharedEndpoint(fact, { run, timeoutMs: 5000, pollMs: 50, backoffMs: 0 }), expected);
    eq(calls.filter((c) => c[0] === "systemd-run").length, 1);
    // No app binary: no start attempt, no unit commands at all.
    const silent = [];
    eq(await ensureArdiaSharedEndpoint({ ...fact, appBin: "", dataDir: path.join(dir, "other") }, { run: async (cmd, args) => { silent.push(cmd); return run(cmd, args); }, timeoutMs: 100, pollMs: 50, backoffMs: 0 }), "");
    eq(silent, []);
    // Failed start: systemd-run refuses, ensure returns the empty
    // not-running shape fast, and the backoff window suppresses an
    // immediate retry launch.
    const dataDir2 = path.join(dir, "shared2");
    fs.mkdirSync(path.join(dataDir2, "Browse"), { recursive: true });
    const fact2 = { ...fact, dataDir: dataDir2 };
    let failLaunches = 0;
    const failRun = async (cmd, args) => {
      if (cmd === "systemd-run") { failLaunches++; return { code: 1, stdout: "refused\n" }; }
      if (args.includes("is-active")) return { code: 3, stdout: "inactive\n" };
      return { code: 1, stdout: "" };
    };
    eq(await ensureArdiaSharedEndpoint(fact2, { run: failRun, timeoutMs: 1000, pollMs: 50, backoffMs: 10_000 }), "");
    eq(failLaunches, 1);
    eq(await ensureArdiaSharedEndpoint(fact2, { run: failRun, timeoutMs: 1000, pollMs: 50, backoffMs: 10_000 }), "");
    eq(failLaunches, 1);
  } finally {
    if (child) child.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
check("a guest-style symlink or FIFO at the old predictable temp path is never followed and never blocks the host endpoint write", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-endpoint-symlink-test-"));
  try {
    const runtimeDir = path.join(dir, "runtime");
    fs.mkdirSync(runtimeDir, { recursive: true });
    const endpoint = createArdiaEndpointFile(runtimeDir);
    const victim = path.join(dir, "victim.txt");
    fs.writeFileSync(victim, "host victim\n");
    // The old temp name inside the guest-rw runtime dir, planted as
    // a symlink at the victim. The host write must land on the real
    // endpoint inode and leave both the victim and the symlink alone.
    const oldTmp = path.join(runtimeDir, "ardia-ws.tmp-" + process.pid);
    fs.symlinkSync(victim, oldTmp);
    writeArdiaEndpointFile(endpoint.file, "ws://127.0.0.1:45987/devtools/browser/dummy-browser-id?token=dummy-token-value-1234567890");
    eq(fs.readFileSync(victim, "utf8"), "host victim\n");
    assert.ok(fs.lstatSync(oldTmp).isSymbolicLink());
    eq(fs.readFileSync(endpoint.file, "utf8").trim(), "ws://127.0.0.1:45987/devtools/browser/dummy-browser-id?token=dummy-token-value-1234567890");
    // A FIFO at that same old temp name must not block the write.
    fs.unlinkSync(oldTmp);
    spawnSync("mkfifo", [oldTmp]);
    writeArdiaEndpointFile(endpoint.file, "");
    eq(fs.readFileSync(endpoint.file, "utf8"), "");
    assert.ok(fs.lstatSync(oldTmp).isFIFO());
    // And a symlink swapped in place of the endpoint file itself is
    // refused outright: its target stays untouched.
    const linkDir = path.join(dir, "linkhost");
    fs.mkdirSync(linkDir);
    const victim2 = path.join(dir, "victim2.txt");
    fs.writeFileSync(victim2, "second victim\n");
    const linkFile = path.join(linkDir, "ardia-ws");
    fs.symlinkSync(victim2, linkFile);
    writeArdiaEndpointFile(linkFile, "ws://127.0.0.1:1/devtools/browser/x?token=aaaaaaaaaaaaaaaa");
    eq(fs.readFileSync(victim2, "utf8"), "second victim\n");
    assert.ok(fs.lstatSync(linkFile).isSymbolicLink());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
check("host ardia fact needs the core sibling, a real shared dir, and never the owner profile", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-fact-test-"));
  const prevBin = process.env.JAIL_TOOLS_ARDIA_BIN;
  const prevData = process.env.JAIL_TOOLS_ARDIA_DATA_DIR;
  const prevApp = process.env.JAIL_TOOLS_ARDIA_APP_BIN;
  try {
    const binDir = path.join(dir, "bin");
    const dataDir = path.join(dir, "shared");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(dataDir, "Browse"), { recursive: true });
    fs.writeFileSync(path.join(binDir, "ardia"), "#!/bin/sh\necho dummy\n");
    process.env.JAIL_TOOLS_ARDIA_BIN = path.join(binDir, "ardia");
    process.env.JAIL_TOOLS_ARDIA_APP_BIN = path.join(dir, "no-app", "ardia");
    process.env.JAIL_TOOLS_ARDIA_DATA_DIR = dataDir;
    eq(await readArdiaBrowserFact(), null);
    fs.writeFileSync(path.join(binDir, "ardia-core"), "dummy");
    eq(await readArdiaBrowserFact(), { binDir, appBin: "", dataDir, controlSocket: "", browseDir: path.join(dataDir, "Browse"), wsUrl: "" });
    process.env.JAIL_TOOLS_ARDIA_DATA_DIR = path.join(hostHomeDir(), ".config", "ardia");
    eq(await readArdiaBrowserFact(), null);
    process.env.JAIL_TOOLS_ARDIA_DATA_DIR = path.join(hostHomeDir(), ".local", "share", "ardia-gpui", "Chromium");
    eq(await readArdiaBrowserFact(), null);
    process.env.JAIL_TOOLS_ARDIA_DATA_DIR = path.join(dir, "missing");
    eq(await readArdiaBrowserFact(), null);
    // A nonexistent bin override (the test-suite hermetic pin) also
    // yields no fact even when the data dir exists.
    process.env.JAIL_TOOLS_ARDIA_BIN = path.join(dir, "no-bin", "ardia");
    process.env.JAIL_TOOLS_ARDIA_DATA_DIR = dataDir;
    eq(await readArdiaBrowserFact(), null);
  } finally {
    if (prevBin === undefined) delete process.env.JAIL_TOOLS_ARDIA_BIN; else process.env.JAIL_TOOLS_ARDIA_BIN = prevBin;
    if (prevData === undefined) delete process.env.JAIL_TOOLS_ARDIA_DATA_DIR; else process.env.JAIL_TOOLS_ARDIA_DATA_DIR = prevData;
    if (prevApp === undefined) delete process.env.JAIL_TOOLS_ARDIA_APP_BIN; else process.env.JAIL_TOOLS_ARDIA_APP_BIN = prevApp;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
check("host ardia fact refuses the hardcoded owner data dir when XDG_DATA_HOME points elsewhere", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-fact-test-"));
  const prevBin = process.env.JAIL_TOOLS_ARDIA_BIN;
  const prevData = process.env.JAIL_TOOLS_ARDIA_DATA_DIR;
  const prevXdgData = process.env.XDG_DATA_HOME;
  try {
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "ardia"), "#!/bin/sh\necho dummy\n");
    fs.writeFileSync(path.join(binDir, "ardia-core"), "dummy");
    process.env.JAIL_TOOLS_ARDIA_BIN = path.join(binDir, "ardia");
    fs.mkdirSync(path.join(dir, "elsewhere-data"), { recursive: true });
    process.env.XDG_DATA_HOME = path.join(dir, "elsewhere-data");
    process.env.JAIL_TOOLS_ARDIA_DATA_DIR = path.join(hostHomeDir(), ".local", "share", "ardia-gpui", "Chromium");
    eq(await readArdiaBrowserFact(), null);
  } finally {
    if (prevBin === undefined) delete process.env.JAIL_TOOLS_ARDIA_BIN; else process.env.JAIL_TOOLS_ARDIA_BIN = prevBin;
    if (prevData === undefined) delete process.env.JAIL_TOOLS_ARDIA_DATA_DIR; else process.env.JAIL_TOOLS_ARDIA_DATA_DIR = prevData;
    if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = prevXdgData;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
check("host ardia fact refuses a symlinked parent aliasing into an owner data dir", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-fact-test-"));
  const prevBin = process.env.JAIL_TOOLS_ARDIA_BIN;
  const prevData = process.env.JAIL_TOOLS_ARDIA_DATA_DIR;
  const prevXdgData = process.env.XDG_DATA_HOME;
  try {
    const binDir = path.join(dir, "bin");
    const ownerData = path.join(dir, "owner-data");
    const ownerProfile = path.join(ownerData, "ardia-gpui");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(ownerProfile, "Browse"), { recursive: true });
    fs.writeFileSync(path.join(binDir, "ardia"), "#!/bin/sh\necho dummy\n");
    fs.writeFileSync(path.join(binDir, "ardia-core"), "dummy");
    const alias = path.join(dir, "alias");
    fs.symlinkSync(ownerData, alias);
    process.env.JAIL_TOOLS_ARDIA_BIN = path.join(binDir, "ardia");
    process.env.XDG_DATA_HOME = ownerData;
    process.env.JAIL_TOOLS_ARDIA_DATA_DIR = path.join(alias, "ardia-gpui");
    eq(await readArdiaBrowserFact(), null);
  } finally {
    if (prevBin === undefined) delete process.env.JAIL_TOOLS_ARDIA_BIN; else process.env.JAIL_TOOLS_ARDIA_BIN = prevBin;
    if (prevData === undefined) delete process.env.JAIL_TOOLS_ARDIA_DATA_DIR; else process.env.JAIL_TOOLS_ARDIA_DATA_DIR = prevData;
    if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = prevXdgData;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
check("host ardia fact validates the control file into a guest ws endpoint, fail-closed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-fact-test-"));
  const prevBin = process.env.JAIL_TOOLS_ARDIA_BIN;
  const prevData = process.env.JAIL_TOOLS_ARDIA_DATA_DIR;
  const prevXdgData = process.env.XDG_DATA_HOME;
  const prevXdgConfig = process.env.XDG_CONFIG_HOME;
  let server = null;
  try {
    const binDir = path.join(dir, "bin");
    const dataDir = path.join(dir, "shared");
    const chromiumDir = path.join(dataDir, "Chromium");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(dataDir, "Browse"), { recursive: true });
    fs.mkdirSync(chromiumDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "ardia"), "#!/bin/sh\necho dummy\n");
    fs.writeFileSync(path.join(binDir, "ardia-core"), "dummy");
    process.env.JAIL_TOOLS_ARDIA_BIN = path.join(binDir, "ardia");
    process.env.JAIL_TOOLS_ARDIA_DATA_DIR = dataDir;
    process.env.XDG_DATA_HOME = path.join(dir, "data-home");
    process.env.XDG_CONFIG_HOME = path.join(dir, "config-home");
    const controlFile = path.join(chromiumDir, "ArdiaControl.json");
    const good = {
      port: 45987,
      browser: "/devtools/browser/dummy-browser-id",
      token: "dummy-token-value-1234567890",
      pid: process.pid,
      generation: 1,
    };
    const writeControl = (value, mode = 0o600) => {
      fs.writeFileSync(controlFile, JSON.stringify(value));
      fs.chmodSync(controlFile, mode);
    };
    const sockPath = path.join(dataDir, "ArdiaControl.sock");
    server = net.createServer((conn) => conn.end());
    await new Promise((resolve) => server.listen(sockPath, resolve));
    const expectedWs = `ws://127.0.0.1:45987/devtools/browser/dummy-browser-id?token=dummy-token-value-1234567890`;
    writeControl(good);
    eq((await readArdiaBrowserFact()).wsUrl, expectedWs);
    eq((await readArdiaBrowserFact()).controlSocket, sockPath);
    // A stale pid must never yield an endpoint.
    writeControl({ ...good, pid: 4194303 });
    eq((await readArdiaBrowserFact()).wsUrl, "");
    // A loosely-moded control file is refused like the CLI refuses it.
    writeControl(good, 0o644);
    eq((await readArdiaBrowserFact()).wsUrl, "");
    // A browser path outside /devtools/browser/<id> is refused.
    writeControl({ ...good, browser: "/json/version" });
    eq((await readArdiaBrowserFact()).wsUrl, "");
    // A short token is refused.
    writeControl({ ...good, token: "short" });
    eq((await readArdiaBrowserFact()).wsUrl, "");
    // No live control socket, no endpoint, even with a valid file.
    writeControl(good);
    await new Promise((resolve) => server.close(resolve));
    server = null;
    fs.rmSync(sockPath, { force: true });
    eq((await readArdiaBrowserFact()).wsUrl, "");
    eq((await readArdiaBrowserFact()).controlSocket, "");
    // A symlinked control socket does not count as the live socket.
    const realSock = path.join(dir, "real.sock");
    server = net.createServer((conn) => conn.end());
    await new Promise((resolve) => server.listen(realSock, resolve));
    fs.symlinkSync(realSock, sockPath);
    eq((await readArdiaBrowserFact()).controlSocket, "");
    eq((await readArdiaBrowserFact()).wsUrl, "");
    // Probe A2: <shared>/Chromium is a symlink into the fake owner
    // profile. The leaf file passes every round-1 check, but the
    // endpoint would be sourced from outside the shared dir, so no
    // wsUrl may be emitted. The Browse and socket binds still point
    // at the validated shared dir itself, so they stay.
    await new Promise((resolve) => server.close(resolve));
    server = null;
    fs.rmSync(sockPath, { force: true });
    server = net.createServer((conn) => conn.end());
    await new Promise((resolve) => server.listen(sockPath, resolve));
    const ownerDataA2 = path.join(dir, "owner-data-a2");
    process.env.XDG_DATA_HOME = ownerDataA2;
    const writeGood = (file) => {
      fs.writeFileSync(file, JSON.stringify(good));
      fs.chmodSync(file, 0o600);
    };
    const ownerChromium = path.join(ownerDataA2, "ardia-gpui", "Chromium");
    fs.mkdirSync(ownerChromium, { recursive: true });
    writeGood(path.join(ownerChromium, "ArdiaControl.json"));
    fs.rmSync(chromiumDir, { recursive: true, force: true });
    fs.symlinkSync(ownerChromium, chromiumDir);
    eq((await readArdiaBrowserFact()).wsUrl, "");
    eq((await readArdiaBrowserFact()).controlSocket, sockPath);
    eq((await readArdiaBrowserFact()).browseDir, path.join(dataDir, "Browse"));
    // A Chromium symlink escaping to a non-owner outside dir is refused too.
    const outsideChromium = path.join(dir, "outside", "Chromium");
    fs.mkdirSync(outsideChromium, { recursive: true });
    writeGood(path.join(outsideChromium, "ArdiaControl.json"));
    fs.unlinkSync(chromiumDir);
    fs.symlinkSync(outsideChromium, chromiumDir);
    eq((await readArdiaBrowserFact()).wsUrl, "");
    // The flat fallback inside the shared dir itself still validates.
    fs.unlinkSync(chromiumDir);
    writeGood(path.join(dataDir, "ArdiaControl.json"));
    eq((await readArdiaBrowserFact()).wsUrl, expectedWs);
    // Probe H2: the app was hard-killed, so its socket file remains
    // on disk with no listener behind it. An lstat-only check reads
    // it as live and earns it an rw bind plus the endpoint env. A
    // killed child process leaves the file behind, unlike a clean
    // server close, which unlinks it.
    await new Promise((resolve) => server.close(resolve));
    server = null;
    fs.rmSync(sockPath, { force: true });
    const child = spawn(process.execPath, ["-e", "require('net').createServer((c) => c.end()).listen(process.argv[1], () => setInterval(() => {}, 10000))", sockPath], { stdio: "ignore" });
    try {
      const deadline = Date.now() + 3000;
      let live = false;
      while (Date.now() < deadline && !live) {
        live = await new Promise((resolve) => {
          const conn = net.createConnection({ path: sockPath });
          conn.on("connect", () => { conn.end(); resolve(true); });
          conn.on("error", () => resolve(false));
        });
        if (!live) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(live, "dummy listener should come up");
    } finally {
      child.kill("SIGKILL");
    }
    await new Promise((resolve) => child.on("exit", resolve));
    assert.ok(fs.lstatSync(sockPath).isSocket(), "stale socket file should remain after the kill");
    eq((await readArdiaBrowserFact()).controlSocket, "");
    eq((await readArdiaBrowserFact()).wsUrl, "");
    // A candidate inside the owner profile under a "..foo" name is still inside it.
    const ownerData = path.join(dir, "owner-data");
    process.env.XDG_DATA_HOME = ownerData;
    const dotDot = path.join(ownerData, "ardia-gpui", "..foo-inside");
    fs.mkdirSync(path.join(dotDot, "Browse"), { recursive: true });
    process.env.JAIL_TOOLS_ARDIA_DATA_DIR = dotDot;
    eq(await readArdiaBrowserFact(), null);
  } finally {
    if (server) await new Promise((resolve) => server.close(() => resolve()));
    if (prevBin === undefined) delete process.env.JAIL_TOOLS_ARDIA_BIN; else process.env.JAIL_TOOLS_ARDIA_BIN = prevBin;
    if (prevData === undefined) delete process.env.JAIL_TOOLS_ARDIA_DATA_DIR; else process.env.JAIL_TOOLS_ARDIA_DATA_DIR = prevData;
    if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = prevXdgData;
    if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdgConfig;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
check("orca socket parent dirs are the two parents above the socket, never root or tmp", () => {
  eq(orcaSocketParentDirs("/tmp/.orca-daemon-1000/hash/o-1-runt.sock"), ["/tmp/.orca-daemon-1000/hash", "/tmp/.orca-daemon-1000"]);
  eq(orcaSocketParentDirs("/tmp/runtime.sock"), []);
  eq(orcaSocketParentDirs(""), []);
});

// agent-proxy framing, logging, and fail-closed behavior over real unix
// sockets with a fake upstream. Dummy payloads only, no agent and no key.
function agentFrame(payload) {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}
function agentString(bytes) {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length, 0);
  return Buffer.concat([header, bytes]);
}
function signPayload(blob, data) {
  return Buffer.concat([Buffer.from([13]), agentString(blob), agentString(data)]);
}
async function waitForAgent(cond, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return cond();
}
async function agentFixture({ logPath, maxMessageBytes, onLogFailure } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jail-agent-proxy-test-"));
  const upstreamPath = path.join(dir, "upstream.sock");
  const proxyPath = path.join(dir, "proxy.sock");
  const upstreamSockets = new Set();
  const received = [];
  let reply = null;
  const upstream = net.createServer((sock) => {
    upstreamSockets.add(sock);
    sock.on("data", (chunk) => {
      received.push(Buffer.from(chunk));
      if (reply !== null) sock.write(reply);
    });
    sock.on("close", () => upstreamSockets.delete(sock));
    sock.on("error", () => undefined);
  });
  await new Promise((resolve) => upstream.listen(upstreamPath, resolve));
  const failures = [];
  const proxy = await startAgentProxy({
    listenPath: proxyPath,
    upstreamPath,
    logWriter: new AgentLogWriter(logPath ?? path.join(dir, "logs", "agent-sign.log")),
    agentMode: "dedicated",
    profileKey: "worker",
    hostCwd: "/canonical/ws",
    runtimeDirBasename: "jail-tools-testrt",
    orcaAgentSessionId: "orca-session-test-1",
    onLogFailure: onLogFailure ?? ((error) => failures.push(error)),
    maxMessageBytes,
  });
  async function guestSend(chunks, replyBytes) {
    reply = replyBytes ?? null;
    const guest = net.createConnection({ path: proxyPath });
    const got = [];
    let closed = false;
    guest.on("data", (chunk) => got.push(Buffer.from(chunk)));
    guest.on("close", () => { closed = true; });
    guest.on("error", () => undefined);
    await new Promise((resolve) => guest.once("connect", resolve));
    for (const chunk of chunks) {
      if (guest.destroyed) break;
      guest.write(chunk);
      await new Promise((r) => setTimeout(r, 15));
    }
    const sentBytes = chunks.reduce((n, c) => n + c.length, 0);
    await waitForAgent(() => closed || (replyBytes !== null && Buffer.concat(got).length >= replyBytes.length) || (replyBytes === null && Buffer.concat(received).length >= sentBytes));
    const out = { received: Buffer.concat(got), closed, guest, upstreamBytes: () => Buffer.concat(received) };
    return out;
  }
  async function cleanup() {
    await proxy.close();
    for (const sock of upstreamSockets) sock.destroy();
    await new Promise((resolve) => upstream.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { dir, proxyPath, failures, guestSend, cleanup, logPath: logPath ?? path.join(dir, "logs", "agent-sign.log") };
}
check("agent proxy forwards split-chunk framing byte identical and pipes replies untouched", async () => {
  const fx = await agentFixture();
  try {
    const payload = Buffer.from([11, 0, 1, 2, 250, 251, 65, 66]);
    const frame = agentFrame(payload);
    const replyFrame = agentFrame(Buffer.from([12, 9, 8, 7]));
    const chunks = [frame.subarray(0, 1), frame.subarray(1, 3), frame.subarray(3, 4), frame.subarray(4, 6), frame.subarray(6)];
    const { received: guestGot, upstreamBytes } = await fx.guestSend(chunks, replyFrame);
    assert.ok(await waitForAgent(() => upstreamBytes().equals(frame)), `upstream got ${upstreamBytes().toString("hex")}`);
    assert.ok(guestGot.equals(replyFrame), `guest got ${guestGot.toString("hex")}`);
    eq(fs.existsSync(fx.logPath), false);
  } finally { await fx.cleanup(); }
});
check("agent proxy type 13 yields the ssh-keygen fingerprint format and logs session fields only", async () => {
  const blob = Buffer.from("dummy-key-blob-for-fingerprint");
  const expected = "SHA256:" + crypto.createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
  eq(fingerprintForKeyBlob(blob), expected);
  assert.match(expected, /^SHA256:[A-Za-z0-9+/]{43}$/);
  eq(parseAgentMessage(signPayload(blob, Buffer.from("x"))).fingerprint, expected);
  const fx = await agentFixture();
  try {
    const data = Buffer.from("data-to-sign-must-never-be-logged");
    const replyFrame = agentFrame(Buffer.from([14, 1, 2, 3]));
    const { received: guestGot } = await fx.guestSend([agentFrame(signPayload(blob, data))], replyFrame);
    assert.ok(guestGot.equals(replyFrame));
    const text = fs.readFileSync(fx.logPath, "utf8");
    const lines = text.trim().split("\n");
    eq(lines.length, 1);
    const record = JSON.parse(lines[0]);
    eq(record.type, 13);
    eq(record.fingerprint, expected);
    eq(record.agentMode, "dedicated");
    eq(record.profileKey, "worker");
    eq(record.hostCwd, "/canonical/ws");
    eq(record.runtimeDir, "jail-tools-testrt");
    eq(record.orcaAgentSessionId, "orca-session-test-1");
    assert.ok(!text.includes("data-to-sign-must-never-be-logged"));
    eq(fs.statSync(fx.logPath).mode & 0o777, 0o600);
    eq(fs.statSync(path.dirname(fx.logPath)).mode & 0o777, 0o700);
  } finally { await fx.cleanup(); }
});
check("agent proxy non-sign type forwards unchanged with no fingerprint logged", async () => {
  const fx = await agentFixture();
  try {
    const frame = agentFrame(Buffer.from([17, 5, 5, 5]));
    const replyFrame = agentFrame(Buffer.from([18]));
    const { upstreamBytes } = await fx.guestSend([frame], replyFrame);
    assert.ok(await waitForAgent(() => upstreamBytes().equals(frame)));
    eq(fs.existsSync(fx.logPath), false);
  } finally { await fx.cleanup(); }
});
check("agent proxy malformed short type 13 logs type only without throwing", async () => {
  eq(parseAgentMessage(Buffer.from([13])).fingerprint, null);
  eq(parseAgentMessage(Buffer.from([13, 0, 0])).fingerprint, null);
  eq(parseAgentMessage(Buffer.from([13, 0, 0, 0, 9, 1])).fingerprint, null);
  const fx = await agentFixture();
  try {
    const frame = agentFrame(Buffer.from([13]));
    const replyFrame = agentFrame(Buffer.from([5]));
    const { upstreamBytes } = await fx.guestSend([frame], replyFrame);
    assert.ok(await waitForAgent(() => upstreamBytes().equals(frame)));
    const lines = fs.readFileSync(fx.logPath, "utf8").trim().split("\n");
    eq(lines.length, 1);
    const record = JSON.parse(lines[0]);
    eq(record.type, 13);
    assert.ok(!("fingerprint" in record));
  } finally { await fx.cleanup(); }
});
check("agent proxy oversize type 13 fails closed with nothing upstream and no log file", async () => {
  eq(MAX_AGENT_MESSAGE_BYTES, 16 * 1024 * 1024);
  const fx = await agentFixture({ maxMessageBytes: 64 });
  try {
    const payload = Buffer.concat([Buffer.from([13]), Buffer.alloc(200, 65)]);
    const frame = agentFrame(payload);
    const { closed, upstreamBytes } = await fx.guestSend([frame.subarray(0, 10), frame.subarray(10, 100), frame.subarray(100)], null);
    assert.ok(closed, "guest connection must fail closed on an oversize message");
    await new Promise((r) => setTimeout(r, 50));
    eq(upstreamBytes().length, 0);
    eq(fs.existsSync(fx.logPath), false);
  } finally { await fx.cleanup(); }
});
check("agent proxy forwards a pipelined sign and second message from one chunk in order with the sign logged", async () => {
  const fx = await agentFixture();
  try {
    const blob = Buffer.from("dummy-pipelined-blob");
    const signFrame = agentFrame(signPayload(blob, Buffer.from("pipelined-data")));
    const secondFrame = agentFrame(Buffer.from([17, 9, 9]));
    const both = Buffer.concat([signFrame, secondFrame]);
    const { upstreamBytes } = await fx.guestSend([both], null);
    assert.ok(await waitForAgent(() => upstreamBytes().length >= both.length));
    assert.ok(upstreamBytes().subarray(0, both.length).equals(both));
    const lines = fs.readFileSync(fx.logPath, "utf8").trim().split("\n");
    eq(lines.length, 1);
    const record = JSON.parse(lines[0]);
    eq(record.type, 13);
    eq(record.fingerprint, fingerprintForKeyBlob(blob));
  } finally { await fx.cleanup(); }
});
check("agent proxy forced log failure blocks forwarding and fires the reporting seam", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jail-agent-blocker-"));
  const blocker = path.join(dir, "blocker");
  fs.writeFileSync(blocker, "not a directory\n");
  const failures = [];
  const fx = await agentFixture({ logPath: path.join(blocker, "agent-sign.log"), onLogFailure: (error) => failures.push(error) });
  try {
    const frame = agentFrame(signPayload(Buffer.from("dummy-blob"), Buffer.from("secret-data")));
    const { received: guestGot, closed, upstreamBytes } = await fx.guestSend([frame], agentFrame(Buffer.from([14])));
    eq(guestGot.length, 0);
    assert.ok(closed, "guest connection must fail closed");
    await new Promise((r) => setTimeout(r, 50));
    eq(upstreamBytes().length, 0);
    assert.ok(failures.length >= 1, "reporting seam must fire");
    assert.match(failures[0].message, /ENOTDIR|EEXIST|not a directory|exist/i);
  } finally {
    await fx.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
check("agent log failure reporter writes stderr always, notifies when present, and dedupes identical repeats", () => {
  let now = 1000000;
  const stderr = [];
  const notices = [];
  const report = createAgentLogFailureReporter({
    logPath: "/dummy/agent-sign.log",
    notify: (message, level) => notices.push([message, level]),
    writeStderr: (text) => stderr.push(text),
    now: () => now,
  });
  report(new Error("ENOSPC dummy"));
  eq(stderr.length, 1);
  eq(notices.length, 1);
  eq(notices[0][1], "error");
  assert.match(stderr[0], /sign logging failed/);
  assert.match(stderr[0], /blocked and not forwarded/);
  assert.match(stderr[0], /\/dummy\/agent-sign\.log/);
  assert.match(notices[0][0], /sign logging failed/);
  // Identical repeat within the dedupe window is suppressed on both channels.
  report(new Error("ENOSPC dummy"));
  eq(stderr.length, 1);
  eq(notices.length, 1);
  // A different message is not suppressed.
  report(new Error("EACCES dummy"));
  eq(stderr.length, 2);
  eq(notices.length, 2);
  // The same message reports again after the window expires.
  now += 61000;
  report(new Error("EACCES dummy"));
  eq(stderr.length, 3);
  eq(notices.length, 3);
  // No notify present: stderr still written.
  const stderrOnly = [];
  const reportNoNotify = createAgentLogFailureReporter({ logPath: "/dummy/agent-sign.log", notify: null, writeStderr: (text) => stderrOnly.push(text), now: () => now });
  reportNoNotify(new Error("ENOSPC dummy"));
  eq(stderrOnly.length, 1);
});
check("agent log failure reporter still writes stderr when notify throws", () => {
  const stderr = [];
  const report = createAgentLogFailureReporter({
    logPath: "/dummy/agent-sign.log",
    notify: () => { throw new Error("notify boom"); },
    writeStderr: (text) => stderr.push(text),
  });
  report(new Error("ENOSPC dummy"));
  eq(stderr.length, 1);
  assert.match(stderr[0], /sign logging failed/);
});
check("agent log writer tightens a pre-existing loose log file to 0600 on append", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jail-agent-mode-"));
  try {
    const logPath = path.join(dir, "agent-sign.log");
    fs.writeFileSync(logPath, "existing\n", { mode: 0o644 });
    fs.chmodSync(logPath, 0o644);
    eq(fs.statSync(logPath).mode & 0o777, 0o644);
    new AgentLogWriter(logPath).append("{\"type\":13}\n");
    eq(fs.statSync(logPath).mode & 0o777, 0o600);
    assert.ok(fs.readFileSync(logPath, "utf8").startsWith("existing\n"));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
check("agent log writer rotates once at 1 MiB to a single backup", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jail-agent-rotate-"));
  try {
    const logPath = path.join(dir, "sub", "agent-sign.log");
    const writer = new AgentLogWriter(logPath);
    const line = `${"x".repeat(1024)}\n`;
    for (let i = 0; i < 1100; i++) writer.append(line);
    assert.ok(fs.existsSync(`${logPath}.1`));
    assert.ok(fs.statSync(logPath).size <= 1024 * 1024 + 1025);
    assert.ok(fs.statSync(`${logPath}.1`).size <= 1024 * 1024);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

await Promise.all(pendingChecks);
console.log(`pure pass=${pass} fail=${fail} assertions=${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
