---
name: typescript-best-practices
description: >-
  Use before reading or editing TypeScript in this repo, and when a type
  error, cast, guard, or boundary shape is the problem.
---

# TypeScript best practices

SYSTEM.md owns general style and plain words. This file covers the types
only. It applies the same limits to every TypeScript tree in this repo, and
the checks at the end say which tree each command covers.

## Parse at the boundary

Data from outside code starts as `unknown`. JSON.parse, socket and RPC
replies, environment values, file contents, and database rows all count.

Parse that data once into a named type where it enters. Trust the type
inside the program. Do not revalidate it deep in call chains.

Narrow `unknown` before you use it. A type guard, a schema the repo already
uses, or a parser that returns the named type all work. Keep the guard in
one place, next to the type it proves.

Do not add a schema library for one guard. This repo has none today. If a
tree gains one, derive the type from the schema with its inference helper
and delete the hand written guard and the duplicate interface.

## Model states you allow

Use one literal field to tell variants apart. Give every variant the same
field name, with a different literal value in each variant.

```ts
type DiffState =
  | { kind: "loading" }
  | { kind: "ready"; diff: GitDiff }
  | { kind: "error"; error: string };
```

Do not model variants with optional fields and booleans. That shape allows
contradictions, such as loading and holding a result at the same time. Only
valid states should exist as values.

Build shapes so the invalid value cannot be written. A start time plus a
duration rules out a negative range. A pair type rules out an odd length.
Reach for this only where the invalid value would otherwise pass checks.

Keep the simplest type that stays total. Plain `T[]` is fine while every
operation on it works for an empty array. Strengthen the type only where
the loose type forces a non null assertion, a cast, or a throw that says
the case never happens. Returning `T | undefined` is also a total answer.
Pick the one that fits the caller.

Brand a primitive only where mixing two kinds would cause a real fault,
such as two different id strings. Create the brand in a parser or a guard
that checks the value. Never create a brand with a cast. Ordinary strings
and numbers stay plain.

Mark inputs `readonly` where the code does not mutate them. The compiler
then rejects a mutation that the author did not mean.

## Narrow without casts

Narrow in this order, from strongest to weakest.

1. Switch or compare on the discriminant field.
2. Use the `in` operator.
3. Use `typeof` or `instanceof`.
4. Use a type guard that checks the claim it makes.
5. Use `as`, only after a check has already proved the claim.

A guard must verify every field its type promises. A guard that lies hides
the fault behind a name that says the value is safe. Name guards `isX` or
`hasX`, and prefer discriminant narrowing where the type allows it.

Write `const _exhaustive: never = value;` in the default arm of a switch
over a union. The compiler then fails when a new variant has no arm.

Use `satisfies` instead of `as` when you assign a literal to a named type.
`satisfies` checks the value and keeps the literal types.

Treat every remaining `as` as a defect to explain. First look for the cause
in the types. A missing discriminant, a source typed wider than the code
needs, and an unparsed boundary each have a fix that removes the cast. If
no type expresses the claim, say why in a comment next to the cast.

## Reuse types you have

Derive a type from code that already defines the shape. Reach for `Pick`,
`Omit`, `Parameters`, `ReturnType`, `Awaited`, and `typeof` before you
write a new interface that repeats a shape.

If a generated type or a schema already owns a shape, derive from it. Do
not copy the shape into a second interface that can drift from the first.

Pass several related values as one object when a caller could swap two
positional arguments and still compile. Skip this on hot paths, such as
per frame rendering and tight parser loops.

## Diagnostics and tests

Do not leave `console.log` or debug prints in shipped code. Return errors
through the path the tree already uses. Where a tree already logs, follow
its form, such as the prefixed `console.warn` calls in
`extensions/orca-agent-status.ts`.

Run the real code in tests where you can. Mock only the part you cannot
run, such as a network service. This repo stubs network services in
`custom-tooling/test/stubs/` and other trees follow the same idea. Keep the
mock at the boundary and run the rest for real.

## Checks in this repo

This repo has no formatter. ESLint and the compiler do the checking, and
no command in this repo formats files. Do not name a formatter here.

In `custom-tooling/`, the pinned dev dependencies provide these scripts.

- `npm run typecheck` runs `tsc --noEmit` with strict mode. It covers
  `src/*.ts` only, as `tsconfig.json` states. The bin file, the golden test
  file, and the stubs stay outside that project and run under node type
  stripping.
- `npm run lint` runs ESLint with the recommended typescript-eslint rules.
  The config ignores `test/**`. Type aware rules stay off, because the
  strict compiler check covers the types.
- `npm test` runs the shell suites in `test.sh` and `test/*.sh`. The main,
  fetch, and life suites check stdout, stderr, and exit codes against frozen
  goldens. The playwright suite asserts argv and image bytes directly.

The files in `extensions/` and `.pi/extensions/jail-tools/` have no
tsconfig and no package script in this repo. Pi and node load them through
type stripping, so a passing run there proves less than `tsc` proves in
`custom-tooling/`. Say which trees a check covered when you report it.

Run the jail-tools suite with
`.pi/extensions/jail-tools/test.sh` after you change that tree. Run the
custom-tooling checks after you change `custom-tooling/src/`. A change to
a skill file needs no type check.
