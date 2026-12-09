"""Index DuskyElf's Bluesky world from the public AT Protocol endpoints.

    python3 tooling/atproto.py refresh

`refresh` rewrites `notes/state/atproto-index.md` whole and prints one line:

    51 follows, 3 feed errors, wrote notes/state/atproto-index.md

The first line of the file is a stamp: when the pass ran and what it covered, so
a stale index shows itself and a read that failed is not claimed. Then the build
time, a `## scope` paragraph, his own recent posts, one row per follow, and what
his follows posted in the last 14 days. The file is generated, so a hand edit is
lost on the next run; anything hand-written belongs in
`notes/state/bots/atproto.md`.

Every read is public and unauthenticated: `app.bsky.actor.getProfile` and
`app.bsky.graph.getFollows` (paged by cursor at 100), then
`app.bsky.feed.getAuthorFeed` for the account's last 50 posts and for the last 5
posts of each follow, four in flight, 20 seconds a call. Reposts are skipped, so
a follow is never credited with someone else's post. A feed call that fails
marks its own row and the run carries on, and it counts in the summary line, his
own feed included. A failure of the follows listing or of the write stops the
run with exit 1 and leaves the old file alone.

Credentials are read from `~/.pi/user/atproto.env` when it exists, as
`KEY=value` lines, with `ATPROTO_KEYS` naming another path. A missing file is no
error, the public half just runs. A file that exists but cannot be read prints
one line to stderr and the run goes on with the default handle. `BSKY_HANDLE`
names the account when present, otherwise `duskyelf.com`. Every line is parsed
and only `BSKY_HANDLE` is used. No value from that file goes into the index, an
error message or a log line; `BSKY_APP_PASSWORD` will sit beside the handle for
the likes pass, which is not implemented.
"""

import argparse
import concurrent.futures
import json
import os
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BASE_URL = "https://public.api.bsky.app/xrpc"
INDEX_PATH = os.path.join(ROOT, "notes", "state", "atproto-index.md")
KEYS_PATH = os.path.expanduser("~/.pi/user/atproto.env")
DEFAULT_HANDLE = "duskyelf.com"
USER_AGENT = "atproto-index/1 (+https://duskyelf.com)"

FOLLOW_PAGE = 100
FEED_LIMIT = 5
OWN_LIMIT = 50
WORKERS = 4
TIMEOUT = 20
MOVING_DAYS = 14
IST = timezone(timedelta(hours=5, minutes=30))
EPOCH = datetime.min.replace(tzinfo=timezone.utc)

BIO_CHARS = 120
EXCERPT_CHARS = 140
ERROR_CHARS = 80


class XrpcError(Exception):
    """A public endpoint refused, or could not be reached."""


class SettingsError(Exception):
    """The keys file exists and cannot be read."""


def xrpc(method, params=None):
    """One call to the public appview, returned as decoded JSON."""
    url = f"{BASE_URL}/{method}"
    if params:
        url += "?" + urllib.parse.urlencode(params)
    request = urllib.request.Request(
        url,
        headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raise XrpcError(f"HTTP {exc.code} {method}: {error_note(exc)}") from None
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise XrpcError(f"{reason(exc)} {method}") from None
    except ValueError:
        raise XrpcError(f"not json {method}") from None


def reason(exc):
    """The plain cause of a transport failure, without the request or the file."""
    if isinstance(exc, urllib.error.URLError) and exc.reason:
        exc = exc.reason
    return str(exc) or exc.__class__.__name__


def error_note(exc):
    """The endpoint's own words, cut to a row's worth."""
    try:
        body = exc.read(400).decode("utf-8", "replace")
    except Exception:  # noqa: BLE001 - a body we cannot read is no detail at all
        return "-"
    text = ""
    try:
        payload = json.loads(body)
        text = str(payload.get("message") or payload.get("error") or "")
    except ValueError:
        text = body
    return flatten(text)[:ERROR_CHARS] or "-"


def flatten(text):
    return " ".join(str(text or "").split())


def read_env(path):
    """`KEY=value` pairs from a keys file. A missing file is no keys."""
    try:
        with open(path, encoding="utf-8") as handle:
            lines = handle.read().splitlines()
    except FileNotFoundError:
        return {}
    except OSError as exc:
        raise SettingsError(f"cannot read {path}: {reason(exc)}") from None
    values = {}
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        if key.startswith("export "):
            key = key[len("export ") :].strip()
        values[key] = value.strip().strip("\"'")
    return values


def list_follows(actor, fetch=None):
    """Everyone the account follows, one page at a time."""
    fetch = fetch or xrpc
    follows, cursor = [], ""
    while True:
        params = {"actor": actor, "limit": FOLLOW_PAGE}
        if cursor:
            params["cursor"] = cursor
        payload = fetch("app.bsky.graph.getFollows", params)
        follows.extend(payload.get("follows") or [])
        cursor = payload.get("cursor") or ""
        if not cursor:
            return follows


def list_feed(actor, limit, fetch=None):
    """Posts in an account's feed, newest first, as index rows."""
    fetch = fetch or xrpc
    payload = fetch("app.bsky.feed.getAuthorFeed", {"actor": actor, "limit": limit})
    rows = [
        post_row(item)
        for item in payload.get("feed") or []
        if not item.get("reason")  # a repost is someone else's post, credited here
    ]
    rows.sort(key=lambda row: (row["moment"] or EPOCH, row["uri"]), reverse=True)
    return rows


def post_row(item):
    """One feed item as the fields the index prints."""
    post = item.get("post") or {}
    author = post.get("author") or {}
    record = post.get("record") or {}
    handle = author.get("handle") or ""
    uri = post.get("uri") or ""
    rkey = uri.rsplit("/", 1)[-1] if uri else ""
    if handle and rkey:
        url = f"https://bsky.app/profile/{handle}/post/{rkey}"
    else:
        url = uri
    created = record.get("createdAt") or post.get("indexedAt") or ""
    return {
        "handle": handle,
        "name": flatten(author.get("displayName")) or handle,
        "bio": flatten(author.get("description")),
        "uri": uri,
        "url": url,
        "text": flatten(record.get("text")),
        "created": created,
        "moment": moment_of(created),
    }


def day_of(stamp):
    """The calendar date of an ISO timestamp in his timezone, or `-`."""
    moment = moment_of(stamp)
    return moment.astimezone(IST).date().isoformat() if moment else "-"


def moment_of(stamp):
    """A timezone-aware instant from an ISO timestamp, or None."""
    if not isinstance(stamp, str) or not stamp:
        return None
    try:
        moment = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment


def table_text(text):
    """A field that survives the ` | ` the follow rows are split on."""
    return flatten(text).replace("|", "/")


def cut(text, limit):
    text = flatten(text)
    return text if len(text) <= limit else text[:limit].rstrip() + "…"


def follow_row(follow, posts, failure):
    """One line of the follows table: who, what they build, how they moved."""
    handle = follow.get("handle") or follow.get("did") or "-"
    name = table_text(follow.get("displayName")) or handle
    bio = table_text(follow.get("description")) or "-"
    bio = cut(bio, BIO_CHARS) or "-"
    if failure is not None:
        note = cut(table_text(failure), ERROR_CHARS) or "-"
        return f"{handle} | {name} | {bio} | error: {note} | -"
    newest = day_of(posts[0]["created"]) if posts else "-"
    return f"{handle} | {name} | {bio} | {len(posts)} | {newest}"


def get_profile(actor, fetch=None):
    """Who the account is, with the counts the public appview reports."""
    fetch = fetch or xrpc
    return fetch("app.bsky.actor.getProfile", {"actor": actor})


def build_index(handle, fetch=None, now=None):
    """The whole index as text, plus how many follows and feed calls failed."""
    fetch = fetch or xrpc
    now = now or datetime.now(IST)
    profile = None
    try:
        profile = get_profile(handle, fetch)
    except Exception:  # noqa: BLE001 - the scope line says the profile was unread
        pass
    follows = list_follows(handle, fetch)
    follows.sort(key=follow_actor)

    errors, own_error = 0, ""
    try:
        own_posts = list_feed(handle, OWN_LIMIT, fetch)
    except Exception as exc:  # noqa: BLE001 - a section can be marked, not fatal
        own_posts, own_error, errors = [], str(exc), errors + 1

    results, failures = {}, {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=WORKERS) as pool:
        pending = {}
        for follow in follows:
            actor = follow_actor(follow)
            pending[pool.submit(list_feed, actor, FEED_LIMIT, fetch)] = actor
        for future in concurrent.futures.as_completed(pending):
            key = pending[future]
            try:
                results[key] = future.result()
            except Exception as exc:  # noqa: BLE001 - one row fails, the rest land
                failures[key] = str(exc)
                errors += 1

    counts = profile_counts(profile)
    reads = (["profile"] if counts else []) + [
        f"{len(follows)} follows x {FEED_LIMIT} posts"
    ]
    unread = [] if counts else ["profile"]
    if own_error:
        unread.append("my own posts")
    else:
        reads.append("my own posts")
    stamp = (
        f"{now.isoformat(timespec='seconds')} | public reads: {', '.join(reads)} | "
        f"not read: {', '.join(unread + ['likes', 'colibri'])}"
    )
    lines = [
        stamp,
        "",
        f"generated: {now.isoformat(timespec='seconds')}",
        "",
        "## scope",
        "",
        "Public reads only, no auth: "
        + (f"his profile ({counts}), " if counts else "his profile was not read this pass, ")
        + f"his last {OWN_LIMIT} posts, his {len(follows)} follows with their last "
        f"{FEED_LIMIT} posts each, and everything they posted in the last {MOVING_DAYS} "
        "days; `posts` in the follows table counts the fetched window, not a total. "
        "Likes and colibri are not read, both need a session.",
        "",
        "## my recent posts",
        "",
    ]
    if own_error:
        lines.append(f"error: {cut(table_text(own_error), ERROR_CHARS)}")
    elif not own_posts:
        lines.append("(nothing)")
    for post in own_posts:
        lines.append(f"{day_of(post['created'])} {post['text'] or '(no text)'} ({post['url']})")

    lines += ["", "## follows", ""]
    if not follows:
        lines.append("(nobody)")
    for follow in follows:
        key = follow_actor(follow)
        lines.append(follow_row(follow, results.get(key) or [], failures.get(key)))

    since = now - timedelta(days=MOVING_DAYS)
    moving = [
        post
        for posts in results.values()
        for post in posts
        if post["moment"] is not None and post["moment"] >= since
    ]
    moving.sort(
        key=lambda post: (post["moment"], post["handle"], post["uri"]), reverse=True
    )

    lines += ["", "## moving", ""]
    if not moving:
        lines.append(f"(nothing in the last {MOVING_DAYS} days)")
    for post in moving:
        excerpt = cut(post["text"], EXCERPT_CHARS) or "(no text)"
        lines.append(f"{day_of(post['created'])} {post['handle']}: {excerpt} ({post['url']})")

    return "\n".join(lines) + "\n", len(follows), errors


def profile_counts(profile):
    """The three counts a stale-looking profile shows, as one phrase, or ''."""
    if not isinstance(profile, dict):
        return ""
    parts = []
    for key, word in (
        ("followersCount", "followers"),
        ("followsCount", "follows"),
        ("postsCount", "posts"),
    ):
        value = profile.get(key)
        if isinstance(value, int):
            parts.append(f"{value} {word}")
    return ", ".join(parts)


def follow_actor(follow):
    """The handle the feed is read by, or the DID when the API sends no handle.

    One name per follow: getFollows never repeats a handle, so this is also the
    key the fetched posts are filed under.
    """
    return follow.get("handle") or follow.get("did") or ""


def write_index(text, path=None):
    """Replace the index in one step, so a half-written file is never read."""
    path = path or INDEX_PATH
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, exist_ok=True)
    handle = tempfile.NamedTemporaryFile(
        "w", encoding="utf-8", dir=directory, prefix=".atproto-index-", delete=False
    )
    try:
        with handle:
            handle.write(text)
        os.chmod(handle.name, 0o644)
        os.replace(handle.name, path)
    except BaseException:
        try:
            os.unlink(handle.name)
        except OSError:
            pass
        raise


def label(path):
    """The path as the summary line names it, relative to the project."""
    absolute = os.path.abspath(path)
    if absolute.startswith(ROOT + os.sep):
        return os.path.relpath(absolute, ROOT)
    return absolute


def refresh(path=None, fetch=None, now=None, echo=None):
    """Read, build, write, and say one line. Returns the follows and error counts."""
    echo = echo or print
    path = path or INDEX_PATH
    try:
        settings = read_env(os.environ.get("ATPROTO_KEYS") or KEYS_PATH)
    except SettingsError as exc:
        print(f"atproto: {exc}", file=sys.stderr)
        settings = {}
    handle = settings.get("BSKY_HANDLE") or DEFAULT_HANDLE
    text, follows, errors = build_index(handle, fetch=fetch, now=now)
    write_index(text, path)
    echo(f"{follows} follows, {errors} feed errors, wrote {label(path)}")
    return follows, errors


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="atproto",
        description="Index DuskyElf's Bluesky world from the public API, no login.",
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser(
        "refresh",
        help="rewrite notes/state/atproto-index.md",
        description="Rewrite notes/state/atproto-index.md from public reads and print one line.",
    )
    args = parser.parse_args(sys.argv[1:] if argv is None else argv)
    if args.command == "refresh":
        try:
            refresh()
        except (XrpcError, OSError) as exc:
            print(f"atproto: {exc}", file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
