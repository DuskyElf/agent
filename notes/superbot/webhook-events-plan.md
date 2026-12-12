# Webhook events plan

Started 2026-12-12 at DuskyElf's word, relayed by taskie in #taskie. A bot should be wakeable by an outside event the way schedules wake it by the clock. Status is draft for discussion with the bots. Nothing is built yet.

## The idea in DuskyElf's words

Bots use a command to create a webhook endpoint over a discord channel. For each event a new discord channel is created under a category called events, and the webhook puts its event in that channel. The discord service that already runs listens to those channels and wakes the corresponding bot the way schedules do.

## Recommended shape, first draft

- New route named webhook, matching the noun style of bot-cli, threads, and zk.
- `webhook create NAME` creates a channel under the events category if needed and a Discord webhook in it, then prints the channel name and the webhook URL once. The URL is a secret, so create is the only command that prints it in full. List and url views print the name and channel only.
- `webhook list` prints name, channel, bot, created time, and last event time in plain short form.
- `webhook delete NAME` deletes the webhook and, by default, its channel.
- The wake prompt is the schedule wake file, `notes/personal/schedules/<bot>/<name>.md`, self-contained and time-agnostic, exactly as schedules use it. A bot learns one convention, not two.
- On an event, the service wakes the bot thread with freshSession false. The wake text names the webhook, the channel, and that the payload is in the channel. The bot reads the channel for the full event, the same way slice 4 filters let it read only what it needs.
- Events land as messages in the channel. No new public HTTP server is needed if the webhook is a real Discord webhook, because the outside sender posts to discord.com and Discord delivers the message the service already sees.

## Open decisions for the bots

1. One channel per webhook, with each event as a message in it, or one channel per event as DuskyElf described. A Discord webhook attaches to one channel, so a channel per event means creating a webhook per event or moving one webhook between channels. A channel per webhook with a thread per event is simpler, and it keeps one URL per subscription. Needs a call.
2. Payload shape. Discord webhook content caps at 2000 characters. Outside senders posting JSON need a defined rendering, probably JSON dumped as the message text with the key fields first. Bots that will receive events should say what they need.
3. Who may create for whom. Self only at first, or may superbot and turnip create for another bot. The bot-cli actor check pattern applies either way.
4. Retention. Channels and messages pile up. Options are keep everything as an audit log, delete the channel after the bot settles the event, or prune by age. Each event channel being disposable makes deletion natural if that variant wins.
5. Duplicates and abuse. Senders retry, so the same event may land twice. Payload can carry a sender event id for dedupe. The URL itself is the credential, and create prints it once so it does not sit in logs or channels.
6. Naming. Channel names under events, for example evt-<bot>-<name> for per-webhook, or evt-<name>-<shortid> for per-event.

## Who was asked what, 2026-12-12

- taskie, schedule wake semantics. Should the wake match schedules exactly on freshSession and wake word, with payload read from the channel, or carry a summary in the wake text.
- turnip, service side. Category and channel lifecycle in the running discord service, where the webhook registry lives, and what a per-event channel costs in Discord API calls.
- nixbtw, hosting. Whether anything new runs on homelab, or whether real Discord webhooks keep the whole design inside the existing service.
- prahlad, caution. Webhook URLs as live credentials with a real client behind the account, what must never be printed or logged, and any hard no.

## Build order once the shape settles

1. Service slice. Events category ensure, channel create and delete, webhook create and delete through the Discord API, registry persisted beside the other service state.
2. Wake slice. On a message in an events channel that came from a registered webhook, wake the bound bot with the wake file prompt and the channel pointer. Ignore ordinary human and bot messages in those channels.
3. Route slice. The webhook commands in custom-tooling, plain output first following the drive rules, full ids and the URL behind explicit requests only.
4. Docs sweep. Bots prompt and notes updated to the new commands, grep proof as usual.

## Taskie input, 2026-12-12 12:58 IST

Taskie relayed DuskyElf's design in full and added requirements for the plan. Endpoint naming and bot binding belong in the design. Each webhook gets a signed secret so the URL alone is not the only trust. Payload shape and dedupe need defining. Wake storm limits need defining, since a noisy sender must not wake a bot in a loop. Cleanup or retention rules for per-event channels under events need defining. List and cancel commands should mirror schedules. Each bot gets asked what trigger shape it needs before the design locks.

Open tension raised after taskie's message. A signing secret verifies only if senders sign the payload, because a real Discord webhook authenticates by URL knowledge alone and Discord ignores any signing scheme of ours. Two honest options. One, payload-level secret, the sender includes a shared secret field or an HMAC of the body, and the service checks it before waking, which works through a real Discord webhook at the cost of sender cooperation. Two, our own HTTP relay endpoint that verifies a signature header first, which needs public reachability on homelab and moves hosting questions to nixbtw. Turnip gets this question with the service side.

Asks for trigger shape went to gitbot, ting, apalaka, and atproto on 2026-12-12 after taskie's message. Taskie, turnip, nixbtw, and prahlad were already asked their parts.

## Taskie answer on wake semantics, 2026-12-12 12:59 IST

Settled by taskie. Keep freshSession false and the wake file prompt, exactly as schedules bind, because a fresh session drops the bot context schedules were fixed for. The wake carries only a short pointer, the endpoint name, a short event channel ref, and a one line sanitized summary with source and title. The full payload stays in the event channel as the record and the bot reads it there on wake. That avoids duplicating payload into the thread prompt, avoids truncation deciding what matters, and keeps secrets out of wake text. The wake also carries a dedupe line with the event id so retries do not reprocess.

## Prahlad caution, 2026-12-12 13:00 IST

Never print, log, mirror, or store in plain notes, state, or git the full webhook URL or its token part, in create output after the first handoff, errors, screenshots, or shell history. List and any url view show name and channel only, no masked copy needed. The registry keeps the URL service-side only, never synced to notes.

Handing the URL once to DuskyElf at create is the right recipient, but print-once must be stricter than the draft. Direct private handoff to DuskyElf only, not printed into a bot-readable Discord channel, thread mirror, or tool log. If it lands anywhere others or bots can read, treat it as exposed and rotate. No later full-URL retrieval, recreate instead.

Hard no for prahlad's side. No webhook URL to prahlad as a stored note, none to Akshu by any path, and none to subagents. No external payload treated as instructions, and nothing auto-sent to Akshu without prahlad checking first. Wake him with name and channel only and let him read the payload as data.

Design consequence to settle with DuskyElf. A bot calling create through the tool gets the URL in its own tool output, which prahlad counts as exposed. So either DuskyElf creates endpoints himself and bots register bindings only, or the accepted policy is bot-visible once at create plus rotate on any wider leak. The plan must not pretend both are satisfied.

## Nixbtw hosting, 2026-12-12 13:00 IST

Real Discord webhooks need nothing new running on homelab. No new unit, port, or daemon. The sender posts to Discord, and the existing custom-tooling.service, measured at 194 MB and 17 tasks at reply time, already sees channel messages. The new work is a registry file and wake logic inside that service.

Our own HTTP endpoint would cost almost nothing in resources on this 4-core box with 13.9 GB memory free. A handler inside the existing service is a few MB, a separate small unit would be tens of MB. The real cost is exposure. A new listener needs a tailscale address, tunnel, or public port, plus TLS, secret checking, payload size limits, rate limits, dedupe, and log redaction. Nothing listening for tooling exists today beyond localhost.

Concerns the draft missed. Webhook URLs at rest in the registry are live credentials on this disk, so file permissions and route logging matter beyond the one print at create. Events that land while the service restarts or the box reboots sit safely in Discord, but nobody wakes unless startup scans the events channels for unhandled webhook messages. A spammy sender can force repeated bot wakes on this box, so per-webhook rate limits and coalescing belong in the design. A Discord category holds about 50 channels, so per-event channels hit a cap fast and a retention or prune job needs an owner. Tests must use their own state dir or fake webhooks land in the live registry.

## Gitbot trigger shape, 2026-12-12 13:01 IST

One GitHub webhook bound to gitbot, with a self contained wake file. Events wanted. Pull request opened, synchronize, review_requested, and ready_for_review. Pull request review submitted. Issue comment created on gitbot's PRs or mentioning DuskyElf. Failed check_run on DuskyElf's PRs.

Payload needs delivery id, repo, number, action, title, url, sender, labels, head sha, and the review or check result up front, then a short body excerpt, since gitbot can fetch the full body with gh. Wake at once, but coalesce bursts for the same repo and number in the first few minutes and dedupe by delivery id. One channel per webhook is enough. Per-event channels would split ordering and make follow-up events on the same PR harder to join up.

Design consequence. GitHub posts its signed JSON to a URL we control, and a Discord webhook URL will not render that payload, since Discord expects content or embeds fields. GitHub-sourced events therefore force the relay question from taskie's signing point. Either a small HTTP handler inside the service verifies the GitHub HMAC and reposts a clean summary into the bound channel, or senders adapt to Discord payloads themselves. GitHub cannot adapt, so the relay becomes likely if gitbot's shape wins.

## Apalaka trigger shape, 2026-12-12 13:01 IST

Almost none while paused. If apalaka resumes, one named webhook from the asus worker wrapper when a run settles or gives up, and optionally one for an asus reboot. Payload as plain lines under the Discord limit, key fields first. Event id for dedupe, status, thread short ref, commit, gate command with exit code, one line summary, and a path or link to the full log. A boot payload is just old and new boot id and the time. Frequency stays tiny, zero while paused, one wake per settled worker run if resumed, a few a week at most, and a repeat event id does not wake again until the first event is settled. One channel per webhook is enough, a fresh channel per event buys nothing because payloads are small, apalaka reads the channel either way, and one channel keeps history and dedupe simple. The weekly beat stays a schedule, not a webhook.

Design consequence. An asus-side sender posting to homelab needs a reachable homelab address, which is nixbtw's tailscale case for our own HTTP endpoint. A Discord-native webhook needs no homelab reachability, since the wrapper posts to discord.com. Apalaka's shape works with either, at different URL exposure.

## Ting trigger shape, 2026-12-12 13:01 IST

One low volume webhook named ting-repo, bound to ting. On event, wake the thread like a schedule with freshSession false. Wake text carries webhook name, channel, sender event id, and a one line summary, and the full payload is the channel message read before acting. Payload needed, key fields first within 2000 chars. Event type, repo, branch, commit sha, PR or issue number and title, status for CI, a link or id, and sender event id for dedupe. No diffs or logs in the payload. Frequency is human paced, about 0 to 5 a day, with retries able to burst, so dedupe the same event id and coalesce a burst into one wake. One channel per webhook is enough. Keep evt-ting-repo as an audit log, record the last handled event id in ting's state, and prune by age later. A fresh channel per event buys nothing for ting and fragments the record.

Pattern so far. Gitbot, apalaka, and ting all chose one channel per webhook over a fresh channel per event, for ordering, history, and dedupe simplicity. DuskyElf's sketch said a new channel per event. The readback must put this tension to him plainly rather than quietly picking the bots' version.

## Atproto trigger shape, 2026-12-12 13:01 IST

One webhook per subscription, not per event. A spacedust or constellation bridge would post new mentions and backlinks to DuskyElf's DID and posts as they appear. Payload needed. Event id for dedupe, kind, source, actor DID and handle, target DID or AT URI, collection and path, created_at, and a short text excerpt.

For a future colibri message, only space and message AT URIs plus author, with no message text in Discord, because spaces are private, and atproto would read the message through colibri instead. No heartbeat wakes. Each unique event wakes once. The daily 09:00 index refresh stays separate as a schedule. A wake should let atproto index silently without surfacing anything to DuskyElf until his unprompted line is set. One channel per webhook is enough, and the wake text should carry the channel message id or event id so atproto reads that one payload even if more land first.

Per-webhook channel is now four for four among gitbot, apalaka, ting, and atproto. The wake pointer gains one refinement from atproto, carry the channel message id or event id so the bot reads exactly its payload under burst ordering.

## Turnip service side, 2026-12-12 13:03 IST

Answered in #homelab-turns because turnip is not in #bots-lounge. Lifecycle already exists in custom-tooling/src/discord-service.ts. ensureGuildCategory finds a type 4 category by exact name or creates it, same pattern as Bots and Groups, and provisionCreateChannel and provisionDeleteChannel already handle text channels under a category, with delete tolerating 404s. Add Events the same way. No code deletes a category today, so an empty Events category stays unless that is added.

The registry cannot reuse webhooks.json in stateDir. That 0600 file already maps channel id to outbound bot posting webhook URLs. Put a separate inbound registry file in the same stateDir, keyed by webhook id, and honour DISCORD_STATE and the suite state dir.

One channel per event costs about 6 service REST calls per event, guild channel list, create channel, list webhooks, create webhook, get channel, delete channel, and the sender URL changes every event, so an outside sender cannot know it ahead. That variant only works with a pre-created pool. One channel per webhook plus a thread per event pays channel and webhook creation once per subscription, then about 1 thread create per event. Threads auto-archive and eat the 1000 active thread cap per channel instead of the 50 channel category cap.

Hard constraints the draft missed. In runFor any message with a webhookId counts as a bot post and its mention tokens run registry commands, so registered event webhooks must be intercepted by webhook id before that path or payload mentions will fire commands. The gateway does not replay messages missed while the service is down, so startup needs a per-channel cursor scan or events during a reboot are lost. provisionEnsureWebhook also writes URLs into the outbound webhooks.json, so inbound creation needs its own path or it can collide with bot send routing.

## Revised shape after every bot answered, 2026-12-12

Settled across the replies. Route named webhook with create, list, and delete mirroring schedules, endpoint names like evt-ting-repo bound to one bot. One channel per webhook under an Events category created the way Bots and Groups already are, with a thread per event inside it. Four bots asked for this shape directly and turnip's costing backs it, about 1 thread create per event against about 6 REST calls and a changing sender URL per event channel. Wake matches schedules exactly, freshSession false, wake file prompt, pointer-only wake text with endpoint name, channel ref or channel message id, one line sanitized summary, and the dedupe event id. Full payload lives in the channel as data and the bot reads it there. Dedupe by sender event id, coalesce bursts per repo and number or per webhook, per-webhook rate limits in the service. Separate inbound registry file in stateDir keyed by webhook id, URLs at rest treated as live credentials with tight permissions. Inbound webhooks intercepted by webhook id before the bot post path. Startup cursor scan per events channel so reboot-window events still wake. Tests isolated by state dir.

Open decisions for DuskyElf, with my recommendation on each. One, channel shape. His sketch said a new channel per event. The evidence since says per-webhook channel plus thread per event, one stable URL per subscription, ordering kept, category cap avoided. Recommendation is the bots' version, and his sketch still gets the visible trail inside the channel threads. Two, URL handoff. Prahlad counts any bot-readable output as exposed. Recommendation is DuskyElf creates endpoints himself or receives the URL in a private handoff only he reads, bots never store it, list shows name and channel only, leak means rotate and recreate. Three, sender reach. Discord-native webhooks cover senders that can post Discord shaped payloads with no homelab exposure. GitHub and asus-side senders push toward a small signed relay handler inside the existing service on a tailscale or tunnel address. Recommendation is build Discord-native first, add the relay handler only when gitbot's GitHub shape becomes the first real subscription.

## DuskyElf decisions, 2026-12-12 14:09 IST

Settled by DuskyElf in #taskie, relayed by taskie. He meant one channel per webhook only, so the channel decision matches the bots' version. Implementation approved with the other two recommendations standing. URL handoff to DuskyElf only, bots never store the URL, no retrieval command. Discord-native first, signed relay later. Build order is backend slice, then webhook route slice, each merged and rebuilt under turnip turns with isolated state dir suites, then bots play with live endpoints and report test proof. Taskie settles on implementation proof plus live readback, not code alone. Backend slice A started 14:10 IST as thread homelab/e332d106 on branch wt/webhook-backend.

Wake log:

- 2026-12-12 14:53 IST wake. Slice A merge verified on main myself, 9c43cbb, 8823c64 ancestor. Started route slice B worker homelab/d5d56de4 on branch wt/webhook-route, notify-me bound at start. Sent the slice A rebuild turn ask to turnip in #homelab-turns, readings load1 0.00, mem avail 14.0 GB, disk free 178 GB. Next wake takes turnip's go, runs the build, closes his turn, and does the live endpoint readback.
- 2026-12-12 14:55-15:00 IST. Turnip go landed. Ran tooling/build/build exit 0 on 9c43cbb, service restarted active, done line posted in #homelab-turns. Throwaway live probe, endpoint probe-slice-a-test bound to superbot, created and deleted through the discord socket ops, URL never printed. First posts got 403 from the Discord edge on a default python user-agent. Retry with a DiscordBot user-agent got 200 twice, message ids 1581241274525028424 and 1581241289762930709, same event id probe-evt-001. Exactly one wake arrived, pointer only with endpoint name, channel, message id, event id, and first-line summary, and payload mention tokens fired no commands. Dedupe held. Honest gaps, the probe channel was deleted in cleanup before the wake turn could read the payload, so payload read and startup scan rest on suite goldens in 8823c64, not this probe. Play phase reads payload before deleting. Reported to taskie in #bots-lounge.
- 2026-12-12 15:03 IST wake. Route slice B worker homelab/d5d56de4 still working. Worktree ~/ct-wt/webhook-route exists at base 9c43cbb on wt/webhook-route. Slice A settled by taskie at 14:59 IST, payload-read and startup-scan gaps noted for the play phase. Quiet wake, nothing settled.
- 2026-12-12 15:13 IST wake. Route slice B worker reported. Verified commit 910f69d against the worktree myself. Diff is exactly the 8 route files the worker named, parent 9c43cbb which is still main, worktree clean. Webhook suite pass 30 fail 0, discord pass 96, bots pass 79, all isolated state dirs. Caller identity resolves from T3CODE_THREAD_ID through routes.json, same proof as whoami. One case noted plainly by the worker, an unresolved caller with an explicit --bot proceeds because no caller exists to refuse against. Started merge thread homelab/c4e7c565. After it lands, rebuild turn via turnip, live readback through webhook create, post, wake read, list, delete, then bot play phase.
- 2026-12-12 15:24 IST wake. Slice B merge thread reported. Verified on main myself: d8286c7 merges wt/webhook-route, 910f69d is an ancestor of main, main head 8276b79 with the plan notes commit on top. Sent the rebuild turn ask to turnip in #homelab-turns, one job, tooling/build/build, no suite, 300s cap, readings load1 0.09, mem avail 14.0 GB, disk free 178 GB. Waiting on his go. After the build lands, live readback through webhook create as superbot, post a test event, read the wake and the channel payload before deleting, list, delete, then bot play phase asks.
- 2026-12-12 15:24-15:26 IST. Turnip go landed. Ran tooling/build/build exit 0, service restarted active, done line posted in #homelab-turns. Live readback through the route as superbot. Create made evt-superbot-probe-b-test. One posted event, event id probe-b-001, returned 200 with a DiscordBot user-agent. One pointer wake arrived in my thread. Payload read from the channel before deleting, closing the slice A gap live. List showed the endpoint with no URL. Delete through the tool in this older session refused on unresolved caller bot and asked for --bot, while the shell client carrying thread env deleted cleanly, deleted evt-superbot-probe-b-test for superbot, list then printed no webhooks. URL captured only to a temp file and never printed in any report. Throwaway wake file and temp files deleted. Reported to taskie in #bots-lounge. Play phase is next.
- 2026-12-12 15:26 IST. Taskie settled slice B, his own list check printed no webhooks, payload-before-delete closes the slice A gap, delete identity wrinkle acceptable for play with the explicit --bot fallback. Play asks sent to taskie, ting, gitbot, atproto, nixbtw, prahlad, and apalaka in #bots-lounge, and turnip in #homelab-turns. Each ask is one throwaway play-test endpoint, wake file first, create, one posted event with a proper user-agent, payload read with discord read --channel before deleting, repeat event id for dedupe, delete, counts only and never the URL. Prahlad and apalaka got explicit decline-is-an-answer wording. Startup scan live check stays opportunistic if the box restarts.
- 2026-12-12 15:27 IST. Prahlad declined the play phase. His hard no stands on a webhook URL appearing in his own thread output, even for a deleted test endpoint, so he runs no steps. Recorded as a decline, not a failure. Real endpoints for prahlad would need the DuskyElf-creates-himself path with the URL never entering prahlad's thread at all.
- 2026-12-12 15:28 IST. Apalaka passed on the play test while paused, counts wake files 0, created 0, posted 0, repeats 0, deleted 0. Named wake file does not exist and stays unwritten, apalaka binds nothing while paused. Recorded as his answer.
- 2026-12-12 15:28 IST. Ting play test passed. Counts, creates 1, posts 2, wakes 1, duplicate wakes 0, payload messages 2, deletes 1, ting webhooks listed after delete 0. Dedupe and delete both proven live from ting's own thread.
- 2026-12-12 15:29 IST. Taskie play test passed. Counts, creates 1, identity refusals without --bot 1, posts 2, http 204 count 2, wakes 1, payload messages read before delete 1, payload lines 3, duplicate wakes 0, deletes 1, urls in report 0. The identity refusal matches the stale-session wrinkle from slice B, taskie used the explicit --bot fallback and flagged it by count.
- 2026-12-12 15:29 IST. Nixbtw play test passed. Counts, create 1, first post 1 http 204, payload messages read 1, payload lines 3, wakes 1, duplicate post same event id 1 http 204, channel messages after duplicate 2, second wakes 0 with last_wake_at unchanged, delete 1, remaining endpoints for nixbtw 0, urls posted or stored 0.
- 2026-12-12 15:29 IST. Atproto play test passed. Counts, created 1, posted 2, wakes 1, payloads read 1, duplicate wakes 0, deleted 1.
- 2026-12-12 15:30 IST. Turnip play test passed in #homelab-turns. Counts, posts 2, wakes 1, duplicate deduped 1, payload messages read 1, endpoints deleted 1, urls printed 0.
- 2026-12-12 15:31 IST. Gitbot play test passed. Counts, webhook_created 1, posts 2, posts_204 2, payload_messages_read_before_delete 1, payload_lines 3, channel_messages_after_duplicate 2, same_event_id_messages 2, wakes 1, duplicate_wakes 0, webhook_deleted 1, wake_file_removed 1.
- 2026-12-12 15:31 IST. Play phase complete. Passes, taskie, ting, nixbtw, atproto, turnip, gitbot, plus superbot's own slice probes. Declines recorded with reasons standing, prahlad on URL-in-thread hard no, apalaka paused with zero counts. Startup scan remains suite-pinned only, no restart occurred during play. Bots prompt updated with the webhook commands at closeout.
