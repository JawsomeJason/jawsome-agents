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
- `planFile`: where the script writes the plan. Defaults to `ping-plan.json` beside the config.

## Layouts

A layout splits a channel's asks by who must approve, so each reviewer group gets one post. The script reads each pull request's changed files, matches them against the repo's CODEOWNERS file (the last matching line wins, and a line with no owner clears the owners), and reads the ruleset's code owner requirement. A pull request goes in the first group whose team must approve, so list the strictest team first. With no code owner requirement, or no owned file, it needs only the general approval and goes in the last group. The CODEOWNERS file and the rulesets are those of the branch the pull request finally merges into: its own base branch, or for a stacked pull request the base of the bottom of its stack. A pull request with no owner data for that branch is skipped, never put in the last group. The pull requests of a stack that are posted in one run go in one group, the strictest one any of them needs, so reviewers read them together.

`layouts.<channel id>.groups` is an ordered list:

- `team`: `org/slug` as CODEOWNERS spells it. Required.
- `mention`: a closing line for the post, where `{who}` becomes the people to ask, joined with "or". Optional. Without it the post has no closing line. The people are the team's members minus the pull request's author, each mapped through `reviewers`. A member with no entry is left out. A group whose line would name nobody skips its pull requests. Pull requests by different authors get separate posts, so nobody is asked to review their own.
- `ask`: code host logins to ask instead of the team's members, for a post that names specific people. Optional.

Reading team members needs a `gh` login that can read the org's teams. The code owner requirement comes from the rulesets of that base branch. When the branch has no pull request ruleset, it comes from the branch's classic protection, and no protection means no requirement. Reading classic protection needs admin rights on the repo, and a login without them gets the same 404 as an unprotected branch. Any base gets this, the repo's default branch or not, and the data is read once for each repo and base, however many pull requests share it. A repo must be in `repos` for its pull requests to be read at all. A layout channel never posts the SME follow-up. Threads, double-ping and readiness rules apply to each group as they do elsewhere. A pull request with no file list or owner data is skipped, never guessed into a group.
