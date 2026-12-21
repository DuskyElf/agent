# Issue tracker

Issues, specs, and decisions for this repo live in **Orca Items**, not in
GitHub Issues. The `origin` remote points at GitHub because that is where
the code is hosted. Work still arrives as Orca items, owned by the bot
session tracking it, and workers are dispatched against them. Pull
requests are not a request surface here. Nobody triages incoming PRs as
work requests.

## Shape of an item

One item per deliverable, or per decision the owner needs to see. The
title is a short plain name for the deliverable. The description carries
the substance. The done-means is one sentence at the level of the result
the owner accepts, the same sentence the `to-spec` skill writes when it
publishes a spec as an item.

For work split into tickets, ticket publishing is a convention, not an
installed skill. No `to-tickets` skill is installed in this repo's skills
folder. The convention is one ticket per comment on the parent item, in
dependency order, with completion recorded as a further comment on the
same item. The parent item stays the single place anyone looks.

## Commands

Items are driven with the `orca-ide bot item` commands. Each text flag
has a `-file` twin that reads from a file or stdin, so quotes and
backticks need no escaping. Prefer the file twins for anything longer
than a line.

- Create: `orca-ide bot item add --title "<short plain name>" --description-file <path> --done-means "<one sentence>" --status planned [--link <ref>]...`
- Look before creating: `orca-ide bot item list --link <ref>` lists only
  items linking that PR, URL, or file. If one already covers the ref,
  update it instead of adding a duplicate.
- Read: `orca-ide bot item show <id>`
- Change: `orca-ide bot item set <id> [--description-file <path>] [--done-means-file <path>] [--status planned|in-progress|waiting|needs-you|done|canceled] [--comment <text>]`
- Comment: `orca-ide bot item comment <id> --text-file <path> [--file <path>]...`
- Link workers, PRs, URLs, or files: `orca-ide bot item link <id> <ref>...`
- Close as met: `orca-ide bot item done <id> [--note-file <path>]`
- Close as dropped: `orca-ide bot item cancel <id> --reason-file <path>`

Workers started with `worker-start --item <n>` link themselves to the
item. For work already underway, link its workers (`dispatch:<ctx_id>`)
and its PR by full URL when known.

## Specs

The `to-spec` skill plugs into this tracker directly. It creates exactly
one Orca item for the whole spec, checks for an existing item by linked
ref first, links source refs, and reads the item back after creating or
updating it. When the item commands are unavailable in a session, the
spec goes to `docs/specs/<slug>.md` and a coordinator with item access
creates the item from it.
