"""Run one command when a watched T3 thread finishes.

    threads-notify-service

The `threads` CLI sends register, list and cancel requests here over a unix
socket. This service owns the registry and the polling; the CLI never waits,
never calls t3_thread_wait for a notification, and never runs the command.

State lives in ~/.pi/agent/.tmp/threads, or THREADS_NOTIFY_STATE_DIR for local
runs. notify.json is 0600 and holds the command strings, so it never goes in
public logs. The socket is 0600 too. `notify-me --list` shows ids, targets and
states but never commands.

The loop sleeps with no timeout while no registration is armed or firing,
so an empty registry costs no thread list at all; register() wakes it, and
the loop polls on its normal schedule whenever at least one registration is
armed. A status in threads.WORKING_STATUSES means the run is still open and
the registration is left alone. Any other status counts as done. A
`notify-me ID -- CMD` registration fires on the first tick that sees a
finished thread, including one that was already finished when it was
registered. A start or send registration waits until it has seen the run
working, or until T3 reports a terminal status, so the brief idle state
between dispatch and run does not fire early. A start or send registration
on a thread that settles idle without ever showing work gets one check
after WAIT_GRACE_SECONDS: that window is only meant to skip the dispatch
snapshot. The registration recorded the target's latest run id at dispatch,
so a different run id now means a run began since and the command fires,
even when that run left no assistant text, while an unchanged run id means
the thread never ran and the registration is dropped with one log line. The
firing text is the new run's own messages, passed into the spawn so a later
run cannot swap it. A target that stays out of the thread list is
dropped after MISSING_GRACE_SECONDS, so a deleted thread or a typo stops
costing a poll, but a tick whose machine list failed does not age the miss
at all. Both graces run on a monotonic clock, so a wall-clock step never
expires them retroactively. An ambiguous prefix is never dropped: it stays armed until a
human narrows it, since dropping it would lose a ping the narrower id would
have delivered.

Firing is one-shot. Before spawning the command the service flips the
registration to `firing` and writes a claim file with a gate. It holds the
claim lock until it has spawned the child and recorded its pid; the child
waits for that gate, then takes the lock, writes `started` and execs sh. On
restart, a claim that started is removed without running again, a spawned
claim whose child is still alive is left for that child, and a claim that
never spawned is reset to `armed`. That keeps a completion from being lost to
a restart just before spawn or fired twice after a command already started.
A failed command is logged in
one line with its exit status and removed, never retried; its output and its
command string stay out of the log.

The command gets the final assistant message on stdin, or an empty string if
there is none. These variables are set for it:

    THREAD_ID           full T3 thread id
    THREAD_MACHINE      homelab or asus
    THREAD_TITLE        thread title
    THREAD_STATUS       final status
    THREAD_LINK         T3 thread link
    THREAD_RUN_ID       latest run id, or empty
    THREAD_NOTIFY_ID    registration id

The command itself stays in the 0600 claim file until the child starts, then
the file is removed. There are no secrets here. The MCP token stays in
t3mcp's own config file and
is used only through that module.
"""

import contextlib
import fcntl
import json
import os
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import threads  # noqa: E402  (the built wrappers share one source directory)

POLL_SECONDS = 5
SHORT = 8
READ_ITEMS = 20
REQUEST_BYTES = 65536

# A start or send registration exists to skip the brief idle snapshot between
# dispatch and the run appearing, which is seconds. Past this grace the daemon
# reads the final message: a run that left one still fires, while a thread
# that never ran at all is dropped. A target that stays out of the thread
# list is dropped after its own grace instead. Both are a whole number
# of ticks (24 at POLL_SECONDS).
WAIT_GRACE_SECONDS = 120
MISSING_GRACE_SECONDS = 120

# Set whenever new work may exist for the loop. register() is the only
# writer that can create work, so it sets this; the loop clears it before each
# wait and rechecks the registry, so no wakeup is lost.
_WORK = threading.Event()

# No baselineRunId field: the register-time snapshot failed, or the row
# predates baselines. Never written to the registry; only used as a default.
BASELINE_UNKNOWN = object()

# The child owns one claim file. It writes `started` while holding the lock,
# then execs the user's command with the same stdin and environment. If the
# service died before spawning, a restart resets the claim and this process
# finds no file and exits without running anything.
CHILD = r'''
import fcntl
import json
import os
import sys
import time

claim_path, token = sys.argv[1], sys.argv[2]
# The parent holds the claim lock while it spawns us and records our pid.
# Waiting here closes the restart window between write_claim and spawn: a
# service that dies in that window leaves spawned=False, so its replacement
# re-arms the notification and this orphan exits at the gate.
for _ in range(200):
    try:
        with open(claim_path, encoding="utf-8") as handle:
            if json.load(handle).get("spawned"):
                break
    except (FileNotFoundError, OSError):
        raise SystemExit(0)
    except ValueError:
        # The parent rewrites this file under the lock while we poll without
        # one. A partial read is not a reason to drop the notification.
        pass
    time.sleep(0.05)
else:
    raise SystemExit(0)
try:
    with open(claim_path, "r+", encoding="utf-8") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        claim = json.load(handle)
        if claim.get("token") != token or not claim.get("spawned"):
            raise SystemExit(0)
        claim["started"] = True
        handle.seek(0)
        json.dump(claim, handle)
        handle.truncate()
        handle.flush()
        os.fsync(handle.fileno())
        command = claim.get("command") or ""
except (FileNotFoundError, ValueError, OSError):
    raise SystemExit(0)
if not command:
    raise SystemExit(0)
os.execvp("sh", ["sh", "-c", command])
'''


def log(message: str) -> None:
    """One line on the daemon's stderr, never the command or final message."""
    print(f"threads-notify: {threads.one_line(str(message))}", file=sys.stderr, flush=True)


def registry_path() -> Path:
    return threads.notify_state_dir() / "notify.json"


def lock_path() -> Path:
    return threads.notify_state_dir() / "notify.lock"


def socket_path() -> Path:
    return threads.notify_socket()


def claim_path(registration_id: str) -> Path:
    return threads.notify_state_dir() / f"notify-{registration_id}.claim"


def ensure_state() -> None:
    threads.notify_state_dir().mkdir(mode=0o700, parents=True, exist_ok=True)


@contextlib.contextmanager
def registry_lock():
    """One writer for the registry, shared by IPC, polling and child threads."""
    ensure_state()
    descriptor = os.open(lock_path(), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        os.fchmod(descriptor, 0o600)
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        yield
    finally:
        fcntl.flock(descriptor, fcntl.LOCK_UN)
        os.close(descriptor)


def load_registry() -> dict:
    try:
        payload = json.loads(registry_path().read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"version": 1, "registrations": []}
    except ValueError as error:
        raise ValueError(f"{registry_path()} is not valid JSON: {error}")
    if not isinstance(payload, dict) or not isinstance(payload.get("registrations"), list):
        raise ValueError(f"{registry_path()} has no registration list")
    return payload


def save_registry(payload: dict) -> None:
    """Replace the registry with a fresh 0600 file, so readers see whole JSON."""
    ensure_state()
    descriptor, temporary = tempfile.mkstemp(
        dir=threads.notify_state_dir(), prefix=".notify-", suffix=".tmp"
    )
    try:
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            descriptor = -1
            json.dump(payload, handle, indent=2, ensure_ascii=False)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, registry_path())
        directory = os.open(threads.notify_state_dir(), os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if descriptor >= 0:
            os.close(descriptor)
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temporary)


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace(
        "+00:00", "Z"
    )


def silent_unlink(path: Path) -> None:
    with contextlib.suppress(FileNotFoundError, OSError):
        path.unlink()


def unlink_claim_if_token(registration_id: str, token: str) -> None:
    """A late reaper must not remove a newer claim for the same id."""
    path = claim_path(registration_id)
    try:
        claim = json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError, OSError):
        return
    if claim.get("token") == token:
        silent_unlink(path)


def record_of(payload: dict, registration_id: str) -> dict | None:
    return next(
        (
            item
            for item in payload["registrations"]
            if item.get("id") == registration_id
        ),
        None,
    )


def register(target: str, command: str, wait_for_working: bool = False) -> str:
    """Add one armed registration and return its id."""
    target, command = target.strip(), command.strip()
    if not target or not command:
        raise ValueError("register needs a target and a command")
    # The run baseline for the grace check: the target's latestRunId right
    # now, so a run that starts after dispatch reads as changed. Only a
    # waitForWorking registration ever consults it, so only that path pays
    # for the snapshot; a failed snapshot leaves the baseline unknown and
    # the registration is still created.
    baseline = (
        baseline_run_id(target) if wait_for_working else BASELINE_UNKNOWN
    )
    record = {
        "id": uuid.uuid4().hex,
        "target": target,
        "command": command,
        "state": "armed",
        "waitForWorking": bool(wait_for_working),
        "seenWorking": False,
        "createdAt": now(),
        "createdMonotonic": time.monotonic(),
        "token": None,
        "lastError": None,
    }
    if baseline is not BASELINE_UNKNOWN:
        record["baselineRunId"] = baseline
    registration_id = record["id"]
    with registry_lock():
        payload = load_registry()
        payload["registrations"].append(record)
        save_registry(payload)
    _WORK.set()
    return registration_id


def cancel(prefix: str) -> str:
    """Drop the one registration whose id starts with prefix."""
    prefix = prefix.strip()
    if not prefix:
        raise ValueError("cancel needs an id")
    with registry_lock():
        payload = load_registry()
        matches = [
            item
            for item in payload["registrations"]
            if item["id"].startswith(prefix)
        ]
        if not matches:
            raise LookupError(f"no completion notification matches {prefix}")
        if len(matches) > 1:
            raise LookupError(f"{prefix} matches {len(matches)} notifications")
        chosen = matches[0]
        payload["registrations"] = [
            item for item in payload["registrations"] if item is not chosen
        ]
        save_registry(payload)
    silent_unlink(claim_path(chosen["id"]))
    return chosen["id"]


def listing() -> list[dict]:
    """Public registration facts. Commands stay in the 0600 registry."""
    with registry_lock():
        payload = load_registry()
    return [
        {
            "id": item["id"],
            "target": item["target"],
            "state": item["state"],
            "createdAt": item["createdAt"],
        }
        for item in payload["registrations"]
    ]


class Handler(socketserver.StreamRequestHandler):
    def answer(self, payload: dict) -> None:
        try:
            self.wfile.write((json.dumps(payload, ensure_ascii=False) + "\n").encode())
            self.wfile.flush()
        except OSError:
            pass

    def handle(self):
        line = self.rfile.readline(REQUEST_BYTES)
        if not line:
            return
        try:
            request = json.loads(line)
            if not isinstance(request, dict):
                raise ValueError("request is not an object")
            op = request.get("op")
            if op == "register":
                registration_id = register(
                    str(request.get("target") or ""),
                    str(request.get("command") or ""),
                    bool(request.get("waitForWorking")),
                )
                self.answer({"ok": True, "id": registration_id})
            elif op == "list":
                self.answer({"ok": True, "registrations": listing()})
            elif op == "cancel":
                self.answer({"ok": True, "id": cancel(str(request.get("id") or ""))})
            else:
                self.answer({"ok": False, "error": f"unknown op {op!r}"})
        except Exception as error:  # noqa: BLE001 - the socket answers every request
            self.answer({"ok": False, "error": threads.one_line(str(error))})


class UnixServer(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True


def serve_ipc() -> UnixServer:
    """Bind the private socket, refusing to replace a live service."""
    ensure_state()
    path = socket_path()
    if path.exists():
        probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            probe.settimeout(0.5)
            probe.connect(str(path))
        except OSError:
            silent_unlink(path)
        else:
            raise SystemExit("threads-notify-service is already running")
        finally:
            probe.close()
    server = UnixServer(str(path), Handler)
    os.chmod(path, 0o600)
    return server


def reset_record(item: dict) -> None:
    item["state"] = "armed"
    item["token"] = None


def process_alive(pid) -> bool:
    """Whether a spawned notification child still owns that pid."""
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def recover_claims() -> None:
    """Resolve firing claims left by a restart or a finished child process."""
    with registry_lock():
        payload = load_registry()
        keep = []
        changed = False
        for item in payload["registrations"]:
            if item.get("state") != "firing":
                keep.append(item)
                continue
            path = claim_path(item["id"])
            handled = False
            try:
                with open(path, "r+", encoding="utf-8") as handle:
                    try:
                        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError:
                        keep.append(item)
                        continue
                    try:
                        claim = json.load(handle)
                        if (
                            claim.get("token") != item.get("token")
                            or not claim.get("spawned")
                        ):
                            reset_record(item)
                            changed = True
                            keep.append(item)
                        elif claim.get("started"):
                            changed = True
                        elif not process_alive(claim.get("pid")):
                            reset_record(item)
                            changed = True
                            keep.append(item)
                        else:
                            keep.append(item)
                    finally:
                        with contextlib.suppress(OSError):
                            fcntl.flock(handle, fcntl.LOCK_UN)
                    handled = True
            except FileNotFoundError:
                reset_record(item)
                changed = True
                keep.append(item)
                handled = True
            except (OSError, ValueError) as error:
                log(f"{item['id'][:SHORT]} claim read failed: {error}")
                keep.append(item)
                silent_unlink(path)
            if handled:
                silent_unlink(path)
        if changed:
            payload["registrations"] = keep
            save_registry(payload)


def note_error(item: dict, error) -> None:
    """Record and log a new per-registration error once, not every tick."""
    text = threads.one_line(str(error))
    changed = False
    with registry_lock():
        payload = load_registry()
        current = record_of(payload, item["id"])
        if current is not None and current.get("lastError") != text:
            current["lastError"] = text
            save_registry(payload)
            changed = True
    if changed:
        log(f"{item['id'][:SHORT]} {text}")


def clear_error(item: dict) -> None:
    with registry_lock():
        payload = load_registry()
        current = record_of(payload, item["id"])
        if current is not None and current.get("lastError"):
            current["lastError"] = None
            save_registry(payload)


def list_threads() -> tuple[dict[str, list[dict]], set[str]]:
    """One t3_thread_list page set per machine, through threads.py's path.

    Returns the snapshots plus the machines whose list failed. A failed
    machine reads as an empty list, so callers check membership in the
    failure set before treating an absence as real.
    """
    routes = threads.routed_entries()

    def fetch(name, entry, env):
        return threads.t3mcp.run_mcp(
            entry, lambda session: threads.all_threads(session, env)
        )

    answers = threads.spread(fetch, routes)
    snapshots = {}
    failed = set()
    for (name, _, _), (_, answer) in zip(routes, answers):
        if isinstance(answer, threads.t3mcp.Failure):
            log(f"{name} thread list failed: {answer}")
            snapshots[name] = []
            failed.add(name)
        else:
            snapshots[name] = answer
    return snapshots, failed


def list_failed_for(item: dict, failed: set[str]) -> bool:
    """Whether the registration's machine(s) failed this tick: skip aging.

    A prefixed target resolves to one machine; an unprefixed target is only
    skipped when every candidate machine failed. Anything else answered, so
    an absence on the answered machines is real.
    """
    machine, _ = threads.split_thread_ref(item.get("target") or "")
    if machine:
        return machine in failed
    return all(name in failed for name in threads.MACHINES)


def baseline_run_id(target: str):
    """The target's latestRunId right now, or BASELINE_UNKNOWN.

    Best effort: a failed list, an ambiguous prefix, or a target that is
    not listed leaves the baseline unknown rather than failing registration.
    A strict None return means the thread is listed and has no run.
    """
    try:
        snapshots, failed = list_threads()
    except Exception:  # noqa: BLE001 - registration matters more than its baseline
        return BASELINE_UNKNOWN
    if list_failed_for({"target": target}, failed):
        return BASELINE_UNKNOWN
    try:
        found = find_thread({"target": target}, snapshots)
    except LookupError:
        return BASELINE_UNKNOWN
    if found is None:
        return BASELINE_UNKNOWN
    return found[1].get("latestRunId")


def find_thread(item: dict, snapshots: dict[str, list[dict]]):
    """The one thread a stored target names: (machine, thread), or None."""
    machine, prefix = threads.split_thread_ref(item.get("target") or "")
    wanted = threads.bare(prefix)
    if not wanted:
        return None
    machines = [machine] if machine else list(threads.MACHINES)
    matches = []
    for name in machines:
        for thread in snapshots.get(name) or []:
            thread_id = thread.get("threadId") or ""
            if threads.bare(thread_id).startswith(wanted) or threads.tail(
                thread_id
            ).startswith(wanted):
                matches.append((name, thread))
    if not matches:
        return None
    exact = [
        match
        for match in matches
        if threads.bare(match[1].get("threadId") or "") == wanted
    ]
    if len(exact) == 1:
        return exact[0]
    if len(matches) == 1:
        return matches[0]
    raise LookupError(f"{item['target']} matches {len(matches)} threads")


def final_message(machine: str, thread: dict, strict: bool = False) -> str:
    """The last assistant message of the finished run, or the last item.

    Strict mode returns an empty string when the run left no assistant
    message instead of falling back to other messages: the caller already
    decided this run is the one to announce, so an older run's text would
    be a wrong ping.
    """
    _, entry, route_env = threads.picked(machine)

    async def read(session):
        return await threads.call(
            session,
            "t3_thread_read",
            {
                "threadId": thread["threadId"],
                "view": "messages",
                "limit": READ_ITEMS,
                "maxCharsPerItem": threads.FULL_CHARS,
                "beforePosition": threads.END,
            },
            route_env,
        )

    payload = threads.t3mcp.run_mcp(entry, read)
    items = payload.get("items") or []
    assistant = [item for item in items if item.get("type") == "assistant_message"]
    run_id = thread.get("latestRunId")
    if run_id:
        from_run = [item for item in assistant if item.get("runId") == run_id]
        if from_run:
            assistant = from_run
        elif strict:
            return ""
    chosen = (assistant or items)[-1:] if (assistant or items) else []
    if not chosen:
        return ""
    text = chosen[0].get("text") or chosen[0].get("title") or ""
    return str(text)


def claim_payload(token: str, command: str, spawned=False, pid=None) -> dict:
    return {
        "token": token,
        "spawned": spawned,
        "started": False,
        "pid": pid,
        "command": command,
    }


def write_claim(registration_id: str, token: str, command: str) -> None:
    path = claim_path(registration_id)
    descriptor = os.open(path, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
        json.dump(claim_payload(token, command), handle)
        handle.flush()
        os.fsync(handle.fileno())


def command_environment(item: dict, machine: str, thread: dict) -> dict:
    environment = os.environ.copy()
    environment.update(
        {
            "THREAD_ID": str(thread.get("threadId") or ""),
            "THREAD_MACHINE": machine,
            "THREAD_TITLE": str(thread.get("title") or ""),
            "THREAD_STATUS": str(thread.get("status") or ""),
            "THREAD_LINK": str(thread.get("link") or ""),
            "THREAD_RUN_ID": str(thread.get("latestRunId") or ""),
            "THREAD_NOTIFY_ID": item["id"],
        }
    )
    return environment


def finish_command(process, registration_id: str, token: str) -> None:
    """Log a failure in one line, then remove the one-shot registration."""
    status = process.wait()
    if status < 0:
        log(f"notification {registration_id[:SHORT]} died by signal {-status}")
    elif status != 0:
        log(f"notification {registration_id[:SHORT]} exited {status}")
    with registry_lock():
        payload = load_registry()
        payload["registrations"] = [
            item
            for item in payload["registrations"]
            if not (item["id"] == registration_id and item.get("token") == token)
        ]
        save_registry(payload)
    unlink_claim_if_token(registration_id, token)


def fire(item: dict, machine: str, thread: dict, message: str | None = None):
    """Claim one completion and start its command; return the reaper thread.

    message is the pre-read command stdin. When None it is read here, which
    is the normal path; the stale-wait path passes the text it already based
    its decision on, so a run that starts between the check and the spawn
    cannot swap the text out from under it.
    """
    if message is None:
        try:
            message = final_message(machine, thread)
        except Exception as error:  # noqa: BLE001 - keep the daemon alive
            note_error(item, f"final message failed: {error}")
            return None
    token = uuid.uuid4().hex
    with registry_lock():
        payload = load_registry()
        current = record_of(payload, item["id"])
        if current is None or current.get("state") != "armed":
            return None
        current["state"] = "firing"
        current["token"] = token
        current["lastError"] = None
        save_registry(payload)
    path = claim_path(item["id"])
    process = None
    try:
        write_claim(item["id"], token, item["command"])
        with open(path, "r+", encoding="utf-8") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)
            process = subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    CHILD,
                    str(path),
                    token,
                ],
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env=command_environment(item, machine, thread),
                start_new_session=True,
            )
            claim = claim_payload(
                token, item["command"], spawned=True, pid=process.pid
            )
            handle.seek(0)
            json.dump(claim, handle)
            handle.truncate()
            handle.flush()
            os.fsync(handle.fileno())
    except OSError as error:
        if process is not None:
            with contextlib.suppress(OSError):
                process.kill()
        with registry_lock():
            payload = load_registry()
            current = record_of(payload, item["id"])
            if current is not None and current.get("token") == token:
                reset_record(current)
                save_registry(payload)
        silent_unlink(path)
        note_error(item, f"command failed to start: {error}")
        return None
    try:
        if process.stdin is not None:
            process.stdin.write(message.encode("utf-8", "replace"))
            process.stdin.close()
    except OSError:
        pass
    reaper = threading.Thread(
        target=finish_command,
        args=(process, item["id"], token),
        name=f"notify-{item['id'][:SHORT]}",
        daemon=True,
    )
    reaper.start()
    return reaper


def run_open(thread: dict) -> bool:
    """A settled thread with a live status still has an open run."""
    return thread.get("status") in threads.WORKING_STATUSES


def is_done(thread: dict) -> bool:
    return not run_open(thread) and threads.state_of(thread) != "working"


def waiting_for_run(item: dict, thread: dict) -> bool:
    """True when a dispatched run has not been observed finishing yet."""
    if not item.get("waitForWorking") or item.get("seenWorking"):
        return False
    if run_open(thread):
        return True
    # T3 can show idle in the moment before a dispatched run is visible. An
    # explicit terminal status is not that moment, even when the whole run
    # finished between the dispatch and the first poll.
    return thread.get("status") in (None, "idle")


def mark_working(item: dict) -> None:
    with registry_lock():
        payload = load_registry()
        current = record_of(payload, item["id"])
        if current is not None and not current.get("seenWorking"):
            current["seenWorking"] = True
            save_registry(payload)
    clear_error(item)


def mono_age(item: dict, field: str) -> float | None:
    """Seconds since a monotonic stamp, or None when missing or unparsable.

    Missing means not-expired by policy: a forward wall-clock step must
    never expire a grace retroactively, and a stamp that cannot be read
    fails closed into waiting, not into a drop.
    """
    try:
        return time.monotonic() - float(item.get(field))
    except (TypeError, ValueError):
        return None


def restamp(item: dict, field: str) -> None:
    """Clamp a future monotonic stamp to now after a clock step."""
    with registry_lock():
        payload = load_registry()
        current = record_of(payload, item["id"])
        if current is not None:
            current[field] = time.monotonic()
            save_registry(payload)


def wait_grace_expired(item: dict) -> bool:
    """Whether a dispatched run has been unseen for longer than the grace."""
    age = mono_age(item, "createdMonotonic")
    if age is None:
        return False
    if age < 0:
        restamp(item, "createdMonotonic")
        return False
    return age >= WAIT_GRACE_SECONDS


def clear_missing(item: dict) -> None:
    """Forget a past miss now that the target is listed again."""
    if not item.get("notFoundSince") and item.get("notFoundSinceMono") is None:
        return
    with registry_lock():
        payload = load_registry()
        current = record_of(payload, item["id"])
        if current is not None and (
            current.pop("notFoundSince", None) is not None
            or current.pop("notFoundSinceMono", None) is not None
        ):
            save_registry(payload)


def drop_missing(item: dict) -> bool:
    """Drop a target missing past grace. True means stop processing it."""
    with registry_lock():
        payload = load_registry()
        current = record_of(payload, item["id"])
        if current is None or current.get("state") != "armed":
            return True
        if current.get("notFoundSinceMono") is None:
            current["notFoundSince"] = now()
            current["notFoundSinceMono"] = time.monotonic()
            save_registry(payload)
            return False
        try:
            age = time.monotonic() - float(current["notFoundSinceMono"])
        except (TypeError, ValueError):
            return False
        if age < 0:
            current["notFoundSince"] = now()
            current["notFoundSinceMono"] = time.monotonic()
            save_registry(payload)
            return False
        if age < MISSING_GRACE_SECONDS:
            return False
        payload["registrations"] = [
            entry for entry in payload["registrations"] if entry is not current
        ]
        save_registry(payload)
    log(f"{item['id'][:SHORT]} {item['target']} not in thread list, dropping")
    return True


def resolve_stale_wait(item: dict, machine: str, thread: dict):
    """Fire or drop a dispatched run never seen working, past the grace.

    The decision is the run baseline, not the message text: the registration
    recorded the target's latestRunId at dispatch, so a different run id now
    means a run began since, and an unchanged one means the thread never ran.
    A new run fires even when it left no assistant text, because that is
    exactly the completion worth announcing; an unchanged run is dropped with
    one log line and the command never spawns. The firing text is the new
    run's own messages read strictly, and it is passed into fire() so a run
    that starts between the check and the spawn cannot swap it. Without a
    baseline the text is all there is, so a non-empty message fires and an
    empty one drops, as before. Returns the command reaper, or None when
    nothing was spawned.
    """
    run_id = thread.get("latestRunId")
    baseline = item.get("baselineRunId", BASELINE_UNKNOWN)
    if baseline is not BASELINE_UNKNOWN and run_id == baseline:
        with registry_lock():
            payload = load_registry()
            payload["registrations"] = [
                entry for entry in payload["registrations"] if entry["id"] != item["id"]
            ]
            save_registry(payload)
        log(f"{item['id'][:SHORT]} dispatch went nowhere, thread never ran, dropping")
        return None
    strict = baseline is not BASELINE_UNKNOWN
    try:
        message = final_message(machine, thread, strict=strict)
    except Exception as error:  # noqa: BLE001 - keep the daemon alive
        note_error(item, f"final message failed: {error}")
        return None
    if not message and not strict:
        with registry_lock():
            payload = load_registry()
            payload["registrations"] = [
                entry for entry in payload["registrations"] if entry["id"] != item["id"]
            ]
            save_registry(payload)
        log(f"{item['id'][:SHORT]} dispatch went nowhere, thread never ran, dropping")
        return None
    log(f"{item['id'][:SHORT]} run never seen, grace expired, firing")
    return fire(item, machine, thread, message=message)


def tick() -> list[threading.Thread]:
    """One poll. Returns command reapers so tests can wait deterministically."""
    recover_claims()
    with registry_lock():
        armed = [
            dict(item)
            for item in load_registry()["registrations"]
            if item.get("state") == "armed"
        ]
    if not armed:
        return []
    snapshots, failed = list_threads()
    reapers = []
    for item in armed:
        try:
            found = find_thread(item, snapshots)
        except LookupError as error:
            note_error(item, error)
            continue
        if found is None:
            # A failed list is not an absence: the registration only ages on
            # ticks where its machine actually answered.
            if list_failed_for(item, failed):
                continue
            if drop_missing(item):
                continue
            note_error(item, f"{item['target']} is not in the thread list")
            continue
        clear_missing(item)
        machine, thread = found
        if not is_done(thread):
            mark_working(item)
            continue
        if waiting_for_run(item, thread):
            if wait_grace_expired(item):
                reaper = resolve_stale_wait(item, machine, thread)
                if reaper is not None:
                    reapers.append(reaper)
            else:
                clear_error(item)
            continue
        reaper = fire(item, machine, thread)
        if reaper is not None:
            reapers.append(reaper)
    return reapers


def has_pending() -> bool:
    """Whether the loop owes anyone a poll: an armed or firing registration."""
    with registry_lock():
        payload = load_registry()
    return any(
        item.get("state") in ("armed", "firing")
        for item in payload["registrations"]
    )


def wait_for_work(timeout: float | None, stop: threading.Event | None) -> bool:
    """Wait for new work or the timeout. False means the stop event fired."""
    if stop is None:
        _WORK.wait(timeout)
        return True
    if timeout is None:
        while not stop.is_set():
            if _WORK.wait(0.05):
                return True
        return False
    deadline = time.monotonic() + timeout
    while not stop.is_set():
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return True
        if _WORK.wait(min(remaining, 0.05)):
            return True
    return False


def poll_forever(stop: threading.Event | None = None) -> None:
    """Poll while work exists; sleep with no timeout while nothing is armed.

    The no-timeout wait starts only after a tick found nothing pending, and a
    firing registration counts as pending, so recover_claims() always gets
    its ticks until every claim resolves. stop is for tests; production
    passes nothing and runs until the process dies.
    """
    while True:
        if stop is not None and stop.is_set():
            return
        try:
            tick()
        except Exception as error:  # noqa: BLE001 - one tick must not kill the daemon
            log(f"poll failed: {error}")
        if stop is not None and stop.is_set():
            return
        _WORK.clear()
        try:
            pending = has_pending()
        except Exception as error:  # noqa: BLE001 - a bad registry still owes a retry
            log(f"poll failed: {error}")
            pending = True
        if not wait_for_work(POLL_SECONDS if pending else None, stop):
            return


def command_service() -> int:
    ensure_state()
    recover_claims()
    server = serve_ipc()
    threading.Thread(target=poll_forever, name="threads-notify-poll", daemon=True).start()
    log(f"watching {registry_path()}")
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        silent_unlink(socket_path())
    return 0


def main(argv: list[str] | None = None) -> int:
    if argv:
        print("threads-notify-service takes no arguments", file=sys.stderr)
        return 2
    return command_service()


if __name__ == "__main__":
    sys.exit(main())
