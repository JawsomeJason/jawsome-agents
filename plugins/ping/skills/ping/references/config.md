# Ping config

A JSON file outside the repo. The script reads its path from `--config`, then `PING_CONFIG`, then `~/.config/jawsome/ping.json`. [config.example.json](config.example.json) shows every key with fake values.

- `channel`: id of the default channel the asks go to. Required.
- `channels`: map from `org/repo` to a channel id, for repos whose asks go somewhere other than `channel`. Optional. A stack never spans channels, because its pull requests share a repo.
- `user`: chat id of the person pinging. The script treats only this user's messages as earlier pings. Required.
- `repos`: `org/repo` names. A bare `repo#12` argument resolves against them, and a run with no pull request argument lists the user's open, non-draft pull requests in each. Required.
- `reviewers`: map from a code-host login, or a team slug, to a chat user id. Pending review requests that map here produce the SME line. Unmapped requests are ignored.
- `layouts`: map from a channel id to the grouped layout for that channel. Optional. A channel without an entry keeps the plain post and its SME line. [Layouts](#layouts).
- `ticketRegex`: finds a ticket key in the pull request title or branch name. Optional.
- `ticketBaseUrl`: a link prefix for the key. Optional. Without it the key is plain text.
- `timezone`: an IANA zone. It decides what "today" means for the one-ask-per-day rule and for working hours. Defaults to UTC.
- `hours`: `start`, `end` and `weekdays`. Outside them every send becomes a `hold`. Optional.
- `botAuthors`: code-host app names whose pull requests join the run, as `app/dependabot`. Defaults to `app/dependabot` and `app/renovate`. Their pull requests get the same grouping and format as the user's own.
- `readySince`: an ISO date. A pull request that went ready before it and was never asked is listed as `needs-owner` and not posted. Set it to the day posting is turned on, so the first run does not post the whole backlog. Without it nothing is held back this way.
- `planFile`: where the script writes the plan. Defaults to `ping-plan.json` beside the config.

## Layouts

A layout splits a channel's asks by which team is still asked to review, so each group gets one post. The script reads each pull request's pending review requests, which the code host fills in from CODEOWNERS. A pull request goes in the last group whose team has a pending request, so list the groups in post order, least demanding team first, and a pull request that needs both teams goes in the last one. With no pending request for any listed team, it goes in the first group. A pull request with no pending request at all and an approval from the Cursor bot that no later commit has made stale is skipped as `no code owners; Cursor approved`. The pull requests of a stack that are posted in one run go in one group, the last one any of them needs, so reviewers read them together. [The post format](rules.md#post-format).

`layouts.<channel id>.groups` is an ordered list:

- `team`: `org/slug` of the team. A pending request matches on the slug, ignoring case. Required.
- `subteam`: the chat user group id, such as `S0123456789`, mentioned as `Needs @group` at the end of that group's post. Optional. Without it the post has no `Needs` mention.

A layout channel never posts the SME follow-up, and `reviewers` does not apply to it. Threads, double-ping and readiness rules apply to each group as they do elsewhere. A repo must be in `repos` for its pull requests to be read at all.
