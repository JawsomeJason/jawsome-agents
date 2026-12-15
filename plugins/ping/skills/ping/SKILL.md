---
name: ping
description: Posts pull request review asks to a team chat channel in one fixed format, reusing earlier threads and never pinging twice. A script decides every message from pull request data and channel history, and the agent saves each one verbatim as a Slack draft, or sends it when told to post. Use when asked to ping or ask for reviews on pull requests, to re-ping after changes, or to preview pings. Saves drafts by default, posts only when the request says post or send, and previews when asked to preview or dry-run.
compatibility: Requires Node.js 20 or later and the gh CLI signed in to the code host. Needs a chat connector with read-channel, read-thread, draft-message and send-message operations.
---

# Ping

A review ask posted by hand drifts in format, lands outside its thread and pings twice. The script decides and words every message, so the agent only fetches and sends. [Why each rule exists](references/rules.md).

Threading: a pull request replies in an existing thread only when it, or a pull request in its stack, is already linked there. Any other ask is a new top-level post, even on a day with earlier asks.

Set up once: copy [config.example.json](references/config.example.json) to a private path outside any repo and fill it in. [Every key](references/config.md).

1. Pick the mode. Draft unless the request says post or send, or preview or dry run. The Slack connector appends "Sent using Claude" to every message it sends, which adds an attribution line, so a draft the user sends is the default. The script's readiness, hours and double-ping checks already decide what may go out, so no one needs to read the plan first. A preview sends nothing and passes `--dry-run`.
2. Work out the channels the run needs: for each pull request, its repo's entry in the config's `channels`, else `channel`. Fetch each channel's history from the chat connector. Read it with the oldest bound set to 48 hours ago, paging until it is covered. Then read the thread of every message that has replies. A session may cut a large tool result, so the history cannot always be saved whole. When it is cut, search the channel for each pull request's key (`repo#number` or its URL) and keep only the messages the search returns with their `ts`, `user` and `text` in full. Never fill a gap from memory.
3. Save one JSON object keyed by channel id. Each value is that channel's array of messages. Each message keeps `ts`, `user`, `text` and `thread_ts`, plus a `replies` array of the same shape for its thread. Do not edit the text. A plain array also works and means the default `channel` only.
4. Run `node scripts/ping.mjs --history <file> [--config <file>] [--pr <ref>]... [--dry-run]`. A `<ref>` is a pull request URL or `repo#number`. With no `--pr` it takes the user's open pull requests in the configured repos. It writes the plan, prints a preview and prints the plan path. [Plan shape](references/schemas/ping.schema.json).
5. Print the preview. In preview mode stop here. Otherwise carry on without waiting.
6. Go through `actions` in order.
   - `send`, draft mode (the default): call the connector's draft operation with `channel_id`, `message` and `thread_ts` from `args`, so the draft sits in its thread. Add nothing and edit nothing. A channel holds one draft, so on `attached_draft_exists` print the message in the report instead. A draft returns no timestamp, so an action with `threadTsFrom` is printed in the report, not drafted. Tell the user the drafts are waiting in Slack's Drafts & Sent.
   - `send`, post mode: call the connector's send-message operation with `args` exactly as given. Each action carries its own `channel_id`, so one run can post to several channels. Add nothing and edit nothing. If it has `threadTsFrom`, first set `args.thread_ts` to the timestamp the send for that action id returned.
   - `skip`: send nothing and report the reason.
   - `hold`: send nothing and report that the hours rule held it.
   - `needs-reply`: read the thread at `thread_ts`, write a short answer to `question` (mention `changed` if it is not empty), and send it as a reply in that thread with `args` shaped like the other sends: the action's `channel_id`, `thread_ts`, and no broadcast. This is the only text you write.
7. Report each link the connector returns, and in draft mode say that nothing was sent.

Never post or draft without a plan from step 4, and never send a `send` action twice.
