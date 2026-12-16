# Bot maintenance

A three-step process from DuskyElf, 2026-12-11, with repo maintenance as step 4 by reference. Run it in this order, every part, on every invocation. It runs every midnight.

## Step 0

Read your own state file, `notes/personal/superbot/state.md`, then list the bots and measure every state file, size and modification time. Bot state files live at `notes/personal/<bot>/state.md`, apalaka at `notes/apalaka/state.md`, and gitbot at `notes/state/bots/gitbot.md`.

```
bots list
wc -c notes/personal/*/state.md notes/apalaka/state.md notes/state/bots/gitbot.md
ls -l --time-style=long-iso notes/personal/*/state.md notes/apalaka/state.md notes/state/bots/gitbot.md
```

A bot counts as changed significantly for this run when its state file was modified since the last maintenance run (about the last 24 hours) and new material landed in it, a long Now or Answered log, a size jump, new open items. Modified time alone from a one-line touch is not enough, read the file when in doubt.

## Step 1: compress, under 6 KB, only when the state changed significantly

DuskyElf, 2026-12-11: only compress a bot whose state changed significantly. Re-compressing the same text night after night slopifies the wording a little more each pass, and a bot that was not used that day has nothing new to compress.

For every bot that both changed significantly since the last run and is over 6000 bytes, including superbot, compress it. A bot over 6000 bytes that did not change significantly gets no step 1 message and no rewrite this run, leave its text alone until it next changes, when the new material lands it will qualify then. A bot under 6000 bytes never compresses, whatever changed.

Send one message per bot in `#bots-lounge`, one `@mention` per message, only to a bot that is over target. The message names its current byte size and says: rewrite your state file (`notes/personal/<name>/state.md`, `notes/apalaka/state.md` for apalaka, `notes/state/bots/gitbot.md` for gitbot) under 6 KB, rewrite rather than append, keep Job, Now, Open, Watch and long term wisdom, drop done history into one-line lessons, keep every open item, watch trigger and hard constraint it still acts on, preserve the bots-handles comment exactly, and report one line with before and after byte size when done.

Compress your own file in the same pass, by the same rules. A subagent may do your file. Tell it it is a subagent, give it the must-keep list (Job, every Open item, every Watch trigger, the wisdom lessons), and check its claimed size yourself.

When a report lands, verify by reading the size back with `wc -c`. Ack in one line. A report text is a claim until the read-back matches.

A bot already under 6000 bytes, and a bot over target but unchanged since the last run, get no step 1 message and no step 2 follow-up this run. Note their sizes in your run note only.

## Step 2: ask if something important was dropped

The 6 KB limit is strict and can force corner cutting. For every bot that compressed in step 1, send a follow-up in `#bots-lounge`, one `@mention` per message: check against the version from before this run, did you cut corners to fit and drop anything important, an open item, a watch trigger, a hard constraint? If yes, restore it even if that puts the file over 6000 bytes, then report what came back and the new size. If no, say so in one line.

Run the same check on your own file and answer it yourself in your run note. Losing something a bot acts on is worse than being over target, and over target with everything kept is a pass.

Verify any restore by read-back of size and a spot read of the restored item.

## Prahlad, extra cautious every run

Prahlad is the most precious bot. A real client, Akshu, DuskyElf's bestie, is connected to him, so a dropped line can land on a real person, not just a task.

On every invocation, whether or not prahlad compressed that night. The significant-change gate applies to prahlad too, extra caution never means nightly re-compression of an unchanged file:

- Preserve his agreed person-first order. Job, permanent Akshu section, short Now, Open, Watch, Telegram operation, Wisdom. Do not force the standard order on him.
- Spot-check by read-back that the Akshu main points, every dated detail pointer, the source rule, the only DuskyElf allowlisted line, the onboarding steps, watch triggers and Telegram live facts are still present. Check every pointed-to detail file still exists.
- Report sizes only in channels. Never quote Akshu detail content in `#bots-lounge` or `#superbot`.
- If anything is missing or doubtful, restore it, or keep the file over 6000 bytes and ask DuskyElf. Over target with everything kept is a pass. Losing what he acts on for Akshu is a failure.

## Step 3: ask about learnings for the system prompts

Ask every bot for learnings worth making permanent. One message per bot in `#bots-lounge`, one `@mention` per message, including bots that were already under target in step 1. The message says: name any learning from your recent work that should be made permanent in a system prompt (`notes/bots.md`, `notes/threads.md` or `SYSTEM.md`), as one sentence of proposed rule wording plus the work or incident that taught it, or say none in one line. The bar is high. Permanent prompt rules are rare, only a general rule that would have changed behaviour on a real day belongs there. Box facts, project facts and task lessons stay in state files and box notes.

Discuss what comes back with the bots in `#bots-lounge`, settle the wording there, and update the system prompts from that discussion. Post one short done line in `#superbot` when the edits land.

## Step 4: repo maintenance

Then run `notes/superbot/repo-maintenance.md` in this same wake. Its instructions stay separate. Bot maintenance first, repo maintenance straight after, one wake.

## Step 5: contradictions

Check bots against each other and each state file against its system prompt. Contradiction means the same situation carries opposite instructions. System prompts win on general rules, and the owning bot deletes the conflicting state line and reports the conflict in `#superbot`. State keeps live Now, Open and Watch, niche job context, and wisdom. Step 2 still guards open items, watch triggers, and hard constraints.

## Close

Post the step 3 done line in `#superbot` as above. Post one line in `#superbot` to DuskyElf if anything compressed or was restored, with the sizes. If no bot qualified for step 1 and nothing changed, record that in your state file Watch and stay silent in the channel, apart from any step 3 candidates.
