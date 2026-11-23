# Custom workflow

`tools/agents.py` runs T3 Code agents on the two machines, homelab and asus.
Read this when the work belongs in another thread or on the other machine. The
prompt does not load it, so nothing here costs tokens until you ask for it.

## The loop in four commands

    ~/.pi/agent/tools/agents.py start "Add a timeout flag to search.py" --wait \
        --project "homelab agent" \
        --task "Add --timeout SECONDS to tools/search.py, default 20, and use it on every provider request"
    ~/.pi/agent/tools/agents.py read ID --limit 20
    ~/.pi/agent/tools/agents.py send ID "Also cover a refused connection"
    ~/.pi/agent/tools/agents.py settle ID

`start` prints the id and the thread's link. Use that id where the block says
ID, and keep the link verbatim for your final reply, because that is how the
user opens the thread.

`--wait` waits two minutes and prints the last answer. A timeout exits 3 and
prints the last activity item. The agent is still running, so wait again rather
than starting over. `wait ID` does the same for a thread started earlier. A run
that failed or was interrupted exits 1, and `read` still shows the stop reason
or error in its trail.
`read` prints the activity trail when the answer is not enough.
`--no-toolcalls` drops commands and other tool calls but keeps the reasoning,
any approval prompt, and a delegate's answer.
`send` adds a turn in the same context, and `send --wait` holds for its answer.
`settle` marks the thread settled once its work is done.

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
filesystem. Homelab owns `~/.pi/agent` and is where `start` goes by default.
Asus owns `~/dotfiles` and the checkouts under `~/Projects`, and the GUI and
the dotfiles rebuilds live there.

`~/.pi/agent/tools/agents.py projects` shows what both machines have. `start`
defaults to homelab; pass `--server asus` to launch there.

## Picking a model

`start` takes its model from `~/.pi/user/agents/models.env`, which holds four
`NAME=provider/model` lines: `HOMELAB_LIGHT`, `HOMELAB_HEAVY`, `ASUS_LIGHT`,
and `ASUS_HEAVY`. Light is the default and `--heavy` picks the heavy line. The
template is `tools/models.example` beside the scripts, and `$AGENTS_MODELS`
points at another file. The homelab lines use `pi/opencode-go/...` and the
asus lines use `opencode/opencode-go/...`, because the pi provider is disabled
on asus. To find a model id, ask the machine that runs it:

    ~/.pi/agent/tools/t3mcp.py call orchestrator_capabilities '{"search":"NAME"}' --server homelab
    ~/.pi/agent/tools/t3mcp.py call orchestrator_capabilities '{"search":"NAME"}' --server asus

## When a project misses

A project miss prints that machine's projects with their paths. Pass a longer
piece of a name or path, or one of the printed paths. `--project` and
`--scratch` are exclusive, and `start` with neither passes `scratch`, so a
throwaway needs no project setup.

## Modes

`--mode` is capped by the pairing. A machine paired at `auto` refuses
`--mode full-access` and names the level it allows. `read-only` is a pairing
level, not a launch mode; T3 launches at `approval-required` or wider.

## The escape hatch

`agents.py` wraps the T3 tools for threads, runs and messages. The rest of what
a T3 server offers stays in `t3mcp.py`: pull requests, issues, schedules,
project changes, attachments, environment links, and worktrees. A thread
launched by hand with `t3_thread_launch` is still driven with `wait`, `read`,
`send`, and `settle`, which do not care who launched it.

    ~/.pi/agent/tools/t3mcp.py tools --server homelab
    ~/.pi/agent/tools/t3mcp.py call t3_thread_organize '{"threadId":"mcp:...","action":"pin"}'

`tools` prints 62 schemas and about 65 KB on homelab, and T3 cuts a tool result
at 20000 characters, so filter for one name instead of reading the whole list.
`call` takes one JSON object, or `-` for stdin when the text has quotes or
newlines. Exit 1 carries the tool's own error body on stdout, which
`agents.py` prints as one line when a wrapped call fails.
