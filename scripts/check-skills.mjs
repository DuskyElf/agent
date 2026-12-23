// Vendored Orca/Ardia skills stage for scripts/check.sh.
// Checks, for the six vendored modules only: the invocation flag matches
// the actor (bot-side and the Ardia skill are model-invocation off, the
// worker side is model-invocable on purpose), each README carries a
// pinned full commit SHA, and every relative markdown link in the listed
// SKILL.md files resolves. No new harness: this is the whole stage.
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const botSide = ["orca-workers", "orca-worktrees", "orca-automations", "orca-browser", "ardia"];
const workerSide = ["orca-worker"];
const modules = [...botSide, ...workerSide];
const linkChecked = [...modules, "bot-rules", "poteto-mode"];

let fail = 0;
const bad = (msg) => {
  console.error(`check-skills: ${msg}`);
  fail = 1;
};
const read = (rel) => readFileSync(join(root, rel), "utf8");

const frontmatter = (text) =>
  text.match(/^---\n([\s\S]*?)\n---(?:\n|$)/)?.[1] ?? null;
for (const name of botSide) {
  const fm = frontmatter(read(`skills/${name}/SKILL.md`));
  if (fm === null) {
    bad(`skills/${name}/SKILL.md missing frontmatter`);
  } else if (!/^disable-model-invocation: true$/m.test(fm)) {
    bad(`skills/${name}/SKILL.md missing disable-model-invocation: true in frontmatter`);
  }
}
for (const name of workerSide) {
  const fm = frontmatter(read(`skills/${name}/SKILL.md`));
  if (fm === null) {
    bad(`skills/${name}/SKILL.md missing frontmatter`);
  } else if (/^disable-model-invocation:/m.test(fm)) {
    bad(`skills/${name}/SKILL.md must be model-invocable (no disable flag in frontmatter)`);
  }
}
for (const name of modules) {
  const readme = read(`skills/${name}/README.md`);
  if (!/Pinned commit:.*\b[0-9a-f]{40}\b/.test(readme)) {
    bad(`skills/${name}/README.md missing a pinned full commit SHA`);
  }
  if (!/^.*\bVendored: \d{4}-\d{2}-\d{2}/m.test(readme)) {
    bad(`skills/${name}/README.md missing the vendored date`);
  }
}
for (const name of linkChecked) {
  const rel = `skills/${name}/SKILL.md`;
  const text = read(rel);
  for (const match of text.matchAll(/\]\(([^)]+)\)/g)) {
    const target = match[1].trim();
    if (/^(https?:|#|mailto:)/.test(target)) continue;
    const pathPart = target.split("#")[0];
    if (!pathPart) continue;
    if (!existsSync(resolve(join(root, dirname(rel)), pathPart))) {
      bad(`${rel} links to missing ${target}`);
    }
  }
}

// Bot-facing rules must never reference upstream Orca skills in prose.
// The vendored compressed modules exist to replace them, and a backticked
// upstream name in bot-rules slipped past link checking because only
// markdown links are validated above. Keep this list to upstream skill
// names with no vendored equivalent in the skills folder.
const upstreamOnly = [
  "orca-cli",
  "orchestration",
  "orca-computer-use",
  "orca-emulator",
  "orca-emulator-android",
  "orca-jira",
  "orca-linear",
  "linear-tickets",
  "jira-tickets",
  "orca-per-workspace-env",
  "orca-plugin-authoring",
];
{
  const rel = "skills/bot-rules/SKILL.md";
  const text = read(rel);
  const backticked = new Set(
    [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()),
  );
  for (const name of upstreamOnly) {
    if (backticked.has(name)) {
      bad(`${rel} references upstream skill \`${name}\`; reference only vendored skills`);
    }
  }
}

if (fail) process.exit(1);
console.log(`check-skills: ok (${modules.length} modules)`);
