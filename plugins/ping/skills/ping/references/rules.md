# Ping rules

Why each rule exists. The script applies them, so an agent never has to remember one.

- **Thread only related follow-ups.** Unrelated asks in one thread get missed, so each unrelated ask is its own top-level post. A pull request replies in an existing thread only when a pull request in its stack (its parent, ancestors or descendants) is linked there, so related follow-ups stay together. In a channel with no layout their SME line goes in the same thread. Unrelated new pull requests in one run share one new post, and in such a channel its SME line goes in that post's thread.
- **A pinged pull request stays in its thread.** A second top-level post for the same pull request is a double ping.
- **Re-ping only on a change after the later of the user's last message and the last human review.** A ping with nothing new is a nudge nobody asked for. The changes are a dismissed approval, addressed feedback, and an unanswered reviewer question in the thread. The question case becomes `needs-reply`, because the answer needs the agent's judgment. Bots and the author are not reviewers.
- **Readiness skips.** A draft, closed or merged pull request, one already approved, one with merge conflicts, failing required checks or checks still running is not ready for a reviewer's time.
- **Stacks.** A pull request based on another one in the batch appears in one block, base first, so reviewers read them in order. A child whose open parent was never pinged is skipped, because the reviewer would meet it before its base.
- **Working hours.** Outside them every send becomes a `hold`. The agent reports the holds and sends nothing.
- **Dry run.** Opt-in, for a request that says preview. A `--dry-run` plan is marked so nothing in it is sent. The readiness, hours and double-ping rules above are what make posting by default safe.
- **The text is fixed.** The script writes every message, and the agent never edits one, so the format stays the same from run to run. A `needs-reply` is the one message the agent writes.
- **Group by pending request, from data.** The code host already turned CODEOWNERS into review requests, so the pending requests say who is still asked. A pull request goes in the last group whose team has a pending request, and in the first group when none does. Because the group comes from data, the same pull request lands in the same group each run. A channel opts in through `layouts`, because only some channels want the split.
- **A stack is one ask.** The pull requests of a stack share one group, the last one any of them needs, because a reviewer who meets the top of a stack without its base cannot review it, and a child that needs a team the base does not would otherwise never reach it.
- **Nobody left to ask.** A pull request with no pending request and an approval from the Cursor bot has no code owner to wait for and a satisfied bot reviewer, so a ping adds nothing. The plan skips it with the reason `no code owners; Cursor approved`. Only the bot account of type `Bot` named `cursor` counts, and only its last review when no commit came after it, so a person's account with that name or an older approval does not skip a pull request. The skip applies to a new ask. A pull request already pinged keeps its thread and re-ping rules.
- **Fetch in batches.** One search reads every open, non-draft pull request with its review requests, reviews, threads and required checks, so the number of `gh` calls stays the same however many pull requests there are.

## Post format

The script makes one top-level post per group, in the order the config lists the groups. A line is `<url|#1234>: Plain title (<ticket url|KEY-1>)`.

- **One pull request:** the line. The last group adds ` Needs <!subteam^ID>` at the end of that line.
- **Several pull requests:** a bullet list of the lines, with the stack block under its header as in a plain post. The last group adds a `Needs <!subteam^ID>` line after the list, never on each bullet.
- **Why one mention.** A mention on each bullet would ping the group once per pull request. One mention per post pings it once.
- **No separate SME message.** A channel with a layout posts no SME follow-up, because the `Needs` mention already asks the team.
