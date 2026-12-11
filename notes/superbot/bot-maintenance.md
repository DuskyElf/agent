# Bot maintenance

A three-step process from DuskyElf, 2026-12-11, with repo maintenance as step 4 by reference. Run it in this order, every part, on every invocation. It runs every midnight.

## Step 0

Read your own state file, `notes/state/bots/superbot.md`, then list the bots and measure every state file.

```
bots list
wc -c notes/state/bots/*.md
```

## Step 1: compress, under 6 KB

For every bot whose state file is over 6000 bytes, including superbot, compress it.

Send one message per bot in `#bots-lounge`, one `@mention` per message, only to a bot that is over target. The message names its current byte size and says: rewrite `notes/state/bots/<name>.md` under 6 KB, rewrite rather than append, keep Job, Now, Open, Watch and long term wisdom, drop done history into one-line lessons, keep every open item, watch trigger and hard constraint it still acts on, preserve the bots-handles comment exactly, and report one line with before and after byte size when done.

Compress your own file in the same pass, by the same rules. A subagent may do your file. Tell it it is a subagent, give it the must-keep list (Job, every Open item, every Watch trigger, the wisdom lessons), and check its claimed size yourself.

When a report lands, verify by reading the size back with `wc -c`. Ack in one line. A report text is a claim until the read-back matches.

A bot already under 6000 bytes gets no step 1 message this run.

## Step 2: ask if something important was dropped

The 6 KB limit is strict and can force corner cutting. For every bot that compressed in step 1, send a follow-up in `#bots-lounge`, one `@mention` per message: check against the version from before this run, did you cut corners to fit and drop anything important, an open item, a watch trigger, a hard constraint? If yes, restore it even if that puts the file over 6000 bytes, then report what came back and the new size. If no, say so in one line.

Run the same check on your own file and answer it yourself in your run note. Losing something a bot acts on is worse than being over target, and over target with everything kept is a pass.

Verify any restore by read-back of size and a spot read of the restored item.

## Step 3: ask about learnings for the system prompts

Ask every bot for learnings worth making permanent. One message per bot in `#bots-lounge`, one `@mention` per message, including bots that were already under target in step 1. The message says: name any learning from your recent work that should be made permanent in a system prompt (`notes/bots.md`, `notes/threads.md` or `SYSTEM.md`), as one sentence of proposed rule wording plus the work or incident that taught it, or say none in one line. The bar is high. Permanent prompt rules are rare, only a general rule that would have changed behaviour on a real day belongs there. Box facts, project facts and task lessons stay in state files and box notes.

Discuss what comes back with DuskyElf before changing any system prompt. Post one message in `#superbot` with the candidates, deduped, each with its proposed wording, its evidence, the file it would go in, and your default recommendation, add it or keep it in state only. Wait for his word. Edit a system prompt only on that word, and only the lines he approved.

## Step 4: repo maintenance

Then run `notes/superbot/repo-maintenance.md` in this same wake. Its instructions stay separate. Bot maintenance first, repo maintenance straight after, one wake.

## Close

Post the step 3 discussion in `#superbot` as above. Post one line in `#superbot` to DuskyElf if anything compressed or was restored, with the sizes. If every file was already under target and nothing changed, record that in your state file Watch and stay silent in the channel, apart from any step 3 candidates.
