"""The one readable name for a Discord channel, and the lookup back from it.

routes.json stores a `name` per channel, e.g. `bot-manager`. Everything that
prints a channel in a message or takes one on a command line goes through this
module, so the label in a forwarded line, `bots list` and `bot-cli` all say
the same thing. A channel entry written before names were stored falls back to
its bot's name, its members, or its id, in that order.

No printing, no state: pure functions over the routes channel map.
"""

import re

# A bot whose channel is not named after the bot. The `bots` bot answers
# feature requests in #bot-manager, so that is the name DuskyElf reads.
CHANNEL_NAMES = {"bots": "bot-manager"}


def slugify(name):
    """The Discord channel form of a name: lowercase, dashes for the rest."""
    return re.sub(r"[^a-z0-9]+", "-", (name or "").strip().lower()).strip("-")


def new_channel_name(name):
    """The readable name a channel gets when it is created."""
    return CHANNEL_NAMES.get(name) or slugify(name)


def stored_name(entry):
    """The name an entry records, or None when it records nothing usable."""
    name = entry.get("name") if isinstance(entry, dict) else None
    if isinstance(name, str) and name.strip():
        return name.strip()
    return None


def channel_name(cid, entry):
    """The readable name for one routes.json channel entry."""
    stored = stored_name(entry)
    if stored:
        return stored
    members = []
    if isinstance(entry, dict):
        raw = entry.get("bots")
        if isinstance(raw, list):
            members = [n.strip() for n in raw if isinstance(n, str) and n.strip()]
    elif isinstance(entry, list):
        members = [n.strip() for n in entry if isinstance(n, str) and n.strip()]
    kind = "bot"
    if isinstance(entry, dict) and entry.get("kind") in ("bot", "group"):
        kind = entry["kind"]
    if kind == "bot" and members:
        return CHANNEL_NAMES.get(members[0]) or members[0]
    if kind == "group" and members:
        return "-".join(members)
    return str(cid)


def channel_order(cid):
    """A stable sort key for channel ids: numeric ids count as numbers."""
    return (0, int(cid), "") if str(cid).isdigit() else (1, 0, str(cid))


def channel_entry(channels, text):
    """(cid, entry) for a channel name or id, or None when unknown.

    Fresh names win: the stored name of an entry beats the fallback another
    entry might derive, so `bots` still reaches #bot-manager after a bot
    named `bot-manager` exists. Names compare case-insensitively, and a
    leading # is ignored.
    """
    if not isinstance(text, str):
        return None
    wanted = text.strip().lstrip("#").strip()
    if not wanted or any(char.isspace() for char in wanted):
        return None
    if not isinstance(channels, dict):
        return None
    if wanted.isdigit():
        entry = channels.get(wanted)
        return (wanted, entry) if entry is not None else None
    folded = wanted.casefold()
    recorded = []
    derived = []
    for cid, entry in channels.items():
        if (stored_name(entry) or "").casefold() == folded:
            recorded.append((cid, entry))
        elif channel_name(cid, entry).casefold() == folded:
            derived.append((cid, entry))
    # A recorded name beats one derived from membership, and two candidates
    # of the same kind settle on the older channel, never on dict order.
    for found in (recorded, derived):
        if found:
            return min(found, key=lambda item: channel_order(item[0]))
    return None
