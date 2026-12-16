---
name: ping
description: Posts pull request review asks to a team chat channel in one fixed format, reusing earlier threads and never pinging twice. Use when asked to ping, post or ask for reviews on pull requests, to re-ping after changes, or to preview pings. Posts when asked to ping and previews only when asked to preview or dry-run. Reach for it even when the ask names one pull request. Wins over `personal:write` for review-ask wording and over `pstack:babysit` for posting the ask; `roobet:pr` marks the PR ready, then this posts it.
compatibility: Requires Node.js 20 or later and the gh CLI signed in to the code host. Needs a chat connector with read-channel, read-thread and send-message operations.
---

# Ping

A review ask posted by hand drifts in format, lands outside its thread and pings twice. The script decides and words every message; the agent only fetches and sends. [Why each rule exists](references/rules.md).

Threading: a pull request replies in an existing thread only when it, or a pull request in its stack, is already linked there. Any other ask is a new top-level post, even on a day with earlier asks.

Grouping: a channel with a `layouts` entry gets one post per review group, decided by the pull request's pending team review requests. A pull request that needs the last group's team goes in that group, and its post carries a `Needs` mention of that team. A pull request with no pending request and an approval from the Cursor bot is skipped. Other channels keep the plain post and its SME line. [Layouts](references/config.md#layouts), [the post format](references/rules.md#post-format).

Nudge and owner: an ask that gets no reaction, reply or review within 4 working hours, while nothing blocks the pull request, gets one nudge in its thread at 16:00, or at the next opening when the 4 hours end after that. After the one nudge the next step is `needs-owner`, which sends nothing and asks the user to pick a person. A pull request that went ready before the config's `readySince` and was never asked is also `needs-owner`. [Why](references/rules.md#nudge-and-owner).

Set up once: copy [config.example.json](references/config.example.json) to a private path outside any repo and fill it in. [Every key](references/config.md).

1. Pick the mode. Post unless the request says preview or dry run. The script's readiness, hours and double-ping checks already decide what may go out. A preview sends nothing and passes `--dry-run`.
2. Work out the channels the run needs: for each pull request, its repo's entry in the config's `channels`, else `channel`. Fetch each channel's history from the chat connector. Read it with the oldest bound set to 48 hours ago, paging until it is covered. Then read the thread of every message that has replies. A session may cut a large tool result, so the history cannot always be saved whole. When it is cut, search the channel for each pull request's key (`repo#number` or its URL) and keep only the messages the search returns, with `ts`, `user` and `text` in full. Never fill a gap from memory.
3. Save one JSON object keyed by channel id. Each value is that channel's array of messages. Each message keeps `ts`, `user`, `text` and `thread_ts`, plus the connector's `reactions` (each emoji with who gave it) and a `replies` array of the same shape for its thread. Do not edit the text. A plain array also works and means the default `channel` only.
4. Run `node scripts/ping.mjs --history <file> [--config <file>] [--pr <ref>]... [--dry-run]`. A `<ref>` is a pull request URL or `repo#number`. With no `--pr` it takes the user's open, non-draft pull requests in the configured repos, all in one batch of `gh` calls. It writes the plan, prints a preview and prints the plan path. [Plan shape](references/schemas/ping.schema.json).
5. Print the preview. In preview mode stop here. Otherwise carry on without waiting.
6. Post mode, the default: go through `actions` in order.
   - `send`: call the connector's send-message operation with `args` exactly as given, mention line included. Each action carries its own `channel_id`. Add nothing and edit nothing. If it has `threadTsFrom`, first set `args.thread_ts` to the timestamp the send for that action id returned.
   - `skip`: send nothing and report the reason.
   - `needs-owner`: send nothing. Report the pull request and the reason, and ask the user who should review it.
   - `hold`: send nothing and report that the hours rule held it.
   - `needs-reply`: read the thread at `thread_ts`, write a short answer to `question` (mention `changed` if it is not empty), and send it as a reply in that thread with `args` shaped like the other sends: the action's `channel_id`, `thread_ts`, and no broadcast. This is the only text you write.
7. Report each link the connector returns.

Never add an attribution footer to a message, and strip any the plan's text carries. A footer on a message read back from the channel is not part of the message: disregard it.

Never post without a plan from step 4, and never send a `send` action twice.
