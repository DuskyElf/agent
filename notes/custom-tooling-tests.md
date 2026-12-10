# Custom tooling: what the tests should be

DuskyElf, 2026-12-10 11:47: "the tests are kinda slow, cut down to end to end tests that aggregate the bigger picture and use the deep module small interface as seams which are tested easily".

## What is slow

`custom-tooling/test.sh` plus five suites under `custom-tooling/test/` hold 357 assertions. A run is 15 to 20 minutes, so 2.5 to 3.4 seconds an assertion. Two costs, both per assertion:

- Every assertion starts a process: `bin/custom-tooling` takes 0.32 s, and the Python oracle side takes 1.2 s and up, so a parity case is a process pair.
- Every case pays its own setup: stub server, service start, a sleep. 40 `sleep` calls across the suites, 15.5 s of sleep alone.

`test/life.sh` is 129 parity cases, which is 5 of the 15 minutes.

## Target

1. **Seam tests, in process.** `node --test` over `custom-tooling/*.test.ts`, importing the module and calling it. Node 24 strips types, so a `.test.ts` runs with no build step. Milliseconds a case. A module earns a seam when it has a small interface and no socket: thread refs, notify scheduling and state transitions, argv parsing per tool, discord gateway frame handling, life recurrence expansion.
2. **One aggregate end-to-end case.** Start the service once, start the stubs once, then run a table of command line to `{stdout, exit}` expectations in order. That is the big picture in one pass, and the setup is paid once.
3. **Few lifecycle cases, still end to end.** Restart mid-notification fires nothing twice and loses nothing, the socket is 0600, a second instance refuses, the gateway resumes after a dropped frame with no replayed dispatch.
4. **The Python parity oracle leaves `test.sh`.** It is the migration's proof, and `tooling/*.py` goes at cut-over, so it becomes a script run on demand during migration and dies with the Python.

## Order

After the cut-over: today two implementations are live and the suites measure the difference between them, which is the one thing worth 15 minutes. The restructure starts when `tooling/*.py` is deleted.

## Proof it worked

`test.sh` finishes under 60 seconds, every route the service answers is still asserted at least once, and breaking one assertion on purpose still fails the run.

## The bridge, landed first

`test.sh` has no way to run one suite, so every worker pays the full 15 minutes to check a 40-second change, and three workers were queueing and sleeping behind each other on 2026-12-10. Before anything else: wrap the main body in `run_body()` behind `CUSTOM_TOOLING_SKIP_BODY`, and filter the suite loop on `CUSTOM_TOOLING_SUITES` (name match). One suite then runs in about a minute. `0f3243f4` lands it.
