# Ping rules

Why each rule exists. The script applies them, so an agent never has to remember one.

- **Thread only related follow-ups.** Unrelated asks in one thread get missed, so each unrelated ask is its own top-level post. A pull request replies in an existing thread only when a pull request in its stack (its parent, ancestors or descendants) is linked there, so related follow-ups stay together. Their SME line goes in the same thread. Unrelated new pull requests in one run share one new post, and its SME line goes in that post's thread.
- **A pinged pull request stays in its thread.** A second top-level post for the same pull request is a double ping.
- **Re-ping only on a change after the later of the user's last message and the last human review.** A ping with nothing new is a nudge nobody asked for. The changes are a dismissed approval, addressed feedback, and an unanswered reviewer question in the thread. The question case becomes `needs-reply`, because the answer needs the agent's judgment. Bots and the author are not reviewers.
- **Readiness skips.** A draft, closed or merged pull request, one already approved, one with merge conflicts, failing required checks or checks still running is not ready for a reviewer's time.
- **Stacks.** A pull request based on another one in the batch appears in one block, base first, so reviewers read them in order. A child whose open parent was never pinged is skipped, because the reviewer would meet it before its base.
- **Working hours.** Outside them every send becomes a `hold`. The agent reports the holds and sends nothing.
- **Dry run.** Opt-in, for a request that says preview. A `--dry-run` plan is marked so nothing in it is sent. The readiness, hours and double-ping rules above are what make posting by default safe.
- **The text is fixed.** The script writes every message, and the agent never edits one, so the format stays the same from run to run. A `needs-reply` is the one message the agent writes.
- **Group by approval, from data.** Who must approve is decided by the changed files, the repo's CODEOWNERS and the ruleset, never by an agent's judgment, so the same pull request lands in the same group each run. A channel opts in through `layouts`, because only some channels want the split.
