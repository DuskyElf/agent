# Custom workflow

`tools/agents.py` runs T3 Code agents on the machines paired with `t3mcp.py`.
Read this when the work belongs in another thread or on the other machine. The
prompt does not load it, so nothing here costs tokens until you ask for it.

## The loop in four commands

    ~/.pi/agent/tools/agents.py start "Add a timeout flag to search.py" --follow \
        --project "homelab agent" \
        --task "Add --timeout SECONDS to tools/search.py, default 20, and use it on every provider request"
    ~/.pi/agent/tools/agents.py read ID --limit 20
    ~/.pi/agent/tools/agents.py send ID "Also cover a refused connection"
    ~/.pi/agent/tools/agents.py settle ID

`start` prints the id and the thread's link. Use that id where the block says
ID, and keep the link verbatim for your final reply, because that is how the
user opens the thread.

`--follow` waits two minutes and prints the last answer. A timeout exits 3 and
leaves the agent running, so follow it again rather than starting over. A run
that failed or was interrupted exits 1, and `read` still shows its last item.
`read` prints the recent trail when the answer is not enough. `send` adds a
turn in the same context, and `settle` marks the thread settled once its work
is done.

`stop` interrupts a running turn and keeps the thread. `send --fresh` starts a
new session inside the same thread, like `/clear`.

## When to delegate

Delegate work that is independent of this conversation and long enough to
fill this thread with output. A repo-wide refactor, a test suite that prints
pages, or a review of a diff you would otherwise read twice fits. Start two or
three at once when they do not touch the same files.

Keep the work here when it needs the context you already have, takes one edit,
or is a question about this thread. A delegate starts with a fresh context, so
whatever it needs has to be in its task.

Tell a delegate to do the work itself. One that spawns its own subagents adds
a layer between you and the work and does no more.

## Picking a machine

Pick the machine that owns the code, because an agent reads its own
filesystem. Today homelab owns `~/.pi/agent` and is the default pairing. Asus
owns `~/dotfiles` and the checkouts under `~/Projects`, and the GUI and the
dotfiles rebuilds live there.

`~/.pi/agent/tools/agents.py projects --server asus` shows what a machine has.
Without `--server`, `start` uses the default pairing and `list` asks both.

Asus has the pi provider disabled in T3, so `start --server asus` fails with
`Provider instance "pi" is disabled`. Launch there through the escape hatch
with provider `opencode`, then drive the thread with `follow`, `read`, `send`,
and `settle`, which do not care who launched it:

    ~/.pi/agent/tools/t3mcp.py call t3_thread_launch '{"scratch":true,"title":"...","message":"...","modelSelection":{"provider":"opencode","model":"opencode-go/deepseek-v4.1-flash"}}' --server asus

## When a project or model misses

A project miss prints that machine's projects with their paths. Pass a longer
piece of a name or path, or one of the printed paths. `--project` and
`--scratch` are exclusive, and `start` with neither passes `scratch`, so a
throwaway needs no project setup.

`--model` takes the bare model id, for example
`opencode-go/claude-haiku-5-5`. The harness default is `default`, which `list`
shows as `pi/default`. A model miss comes back from the server with the models
pi advertises for that machine, so pick one of those names or run
`~/.pi/agent/tools/agents.py models --server MACHINE`.

`--mode` is capped by the pairing. A machine paired at `auto` refuses
`--mode full-access` and names the level it allows. `read-only` is a pairing
level, not a launch mode; T3 launches at `approval-required` or wider.

## The escape hatch

`agents.py` wraps the T3 tools for threads, runs and messages. The rest of what
a T3 server offers stays in `t3mcp.py`: pull requests, issues, schedules,
project changes, attachments, environment links, and worktrees.

    ~/.pi/agent/tools/t3mcp.py tools --server homelab
    ~/.pi/agent/tools/t3mcp.py call t3_thread_organize '{"threadId":"mcp:...","action":"pin"}'

`tools` prints 62 schemas and about 65 KB on homelab, and T3 cuts a tool result
at 20000 characters, so filter for one name instead of reading the whole list.
`call` takes one JSON object, or `-` for stdin when the text has quotes or
newlines. Exit 1 carries the tool's own error body on stdout, which
`agents.py` prints as one line when a wrapped call fails.
