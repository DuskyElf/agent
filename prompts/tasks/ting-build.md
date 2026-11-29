# ting build

The brief for one ting coding child. Fill the two blocks at the top, keep the
rest.

## The idea

<IDEA, with the user's own words where they gave any>

## Done means

<ACCEPTANCE: what a person sees when they run it, plus the commands that pass>

## Where

`/home/duskyelf/Projects/ting`, on asus. T3 gives you a worktree and a branch,
so print `pwd` and `git branch --show-current` before you change anything and
work in that checkout, not in the project root. The `core/` submodule is empty
in a fresh worktree; run `git submodule update --init core` before the first
build.

## Rules

`AGENTS.md` is the contract. Follow it, and in particular:

- `nix develop` owns the toolchain, then `cargo fmt --all`, `cargo clippy
  --workspace --all-targets -- -D warnings`, `cargo test --workspace`, and
  `cargo insta test --workspace --check --unreferenced=reject`.
- A new command gets a story test and its snapshot, and the `docs/ux.md`
  "what ships today" paragraph is updated in the same change.
- No network calls beyond what the command needs, no colour or hint on stdout,
  and `--json` stays one compact document.
- Keep the diff to the idea. Something else you noticed goes in the report, not
  in the commit.

## The report

Your last message, in this order: the branch, the worktree path, the full diff
or the files touched, the verification you ran with its output, what surprised
you, and what the next two steps for ting could be. Do not inbox yourself,
do not push, do not open a PR, and do not start other agents.
