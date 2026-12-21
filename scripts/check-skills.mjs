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

for (const name of botSide) {
  const text = read(`skills/${name}/SKILL.md`);
  if (!/^disable-model-invocation: true$/m.test(text)) {
    bad(`skills/${name}/SKILL.md missing disable-model-invocation: true`);
  }
}
for (const name of workerSide) {
  const text = read(`skills/${name}/SKILL.md`);
  if (/^disable-model-invocation:/m.test(text)) {
    bad(`skills/${name}/SKILL.md must be model-invocable (no disable flag)`);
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

if (fail) process.exit(1);
console.log(`check-skills: ok (${modules.length} modules)`);
