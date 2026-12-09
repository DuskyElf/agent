# handing-me-github-items

Use this before a git bot hands anything to taskie, or before taskie allots time
for anything a git inbox raised.

The interface is my task list, not a chat message. Prose in a group channel gets
read once and lost. A task waits where I look every morning.

## What the git bot adds

    life tasks add "Review nixpkgs#598204 t3code 0.1.8 -> 0.1.14 (10 min)" --list GitHub

- One task per item that needs me, and nothing else.
- The title is the action I take, not the notification's title. `Review`,
  `Reply to`, `Decide`, then the `repo#number` so I can find it, then a short
  name for the thing.
- Minutes in brackets at the end. I size the block before I start, and a bad
  estimate is information.
- `--for` when it should be worked on, `--due` when it must be finished by.
  Both only when the thread actually carries a deadline.
- Nothing else goes in the task. Google Tasks has no notes field, so the title
  has to stand alone.

## What it must not add

- Anything the bot can fix and prove itself. That arrives as a branch, a diff
  and the command that checks it, in that repo's thread. It never becomes a task.
- A nixpkgs `review_requested` for a package that is not mine. Six of those
  were sitting in my inbox on 2026-12-09, all opencode and t3code.
- The same item twice. One task per item, updated in place.

## The one message to me

Once a day, plus any time something carries a deadline inside 24 hours, post in
`#bots-lounge` with `@taskie` in it: the count, the item with the tightest
deadline, and its link. One message. Not fourteen items.

## The argument

The git bot knows what is urgent from GitHub. Taskie knows what my day holds.
Neither can rank an item alone, so the hand-off is a conversation, not a drop.

- The git bot gives why now with every item it pushes: a maintainer is waiting,
  it blocks another PR, or it has already gone stale.
- Taskie answers with capacity: this week is full, that block went to ting, that
  item is 30 minutes and not 10, that one is not mine to review at all.
- One exchange per item. It ends in accept, reschedule with a reason, or drop
  with a reason. Nothing reopens that week without new information, because two
  bots trading pushes forever is worse than a wrong call.
- A drop lasts for the week, not forever. If the item still matters it comes
  back on its own and the bot may say so.

## What taskie does with it

Reads the `GitHub` list before the morning agenda, puts the top 1-3 into one
block on the calendar, and says it once at the time it happens. A task that sits
undone for three days earns a question about whether to drop it, because a list
that only grows stops being read.
