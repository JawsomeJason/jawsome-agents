# What the audit found

`scripts/audit.mjs` scored one long orchestration run: the coordinator's transcript and the 36 worker transcripts it found on the same machine, 16 of which started helpers. Every start is scored against the rules as they stand now, so a start made before a rule existed counts as a break of it.

## Coordinator, 68 starts

62 starts broke at least one rule.

| Rule                                       | Broke              | Rate  |
| ------------------------------------------ | ------------------ | ----- |
| headroom: two readings on the target first | 46 of 63 primaries | 73.0% |
| model-effort                               | 44 of 68           | 64.7% |
| remote-first                               | 24 of 63 primaries | 38.1% |
| brief: required lines present              | 21 of 68           | 30.9% |
| pin-local                                  | 7 of 68            | 10.3% |
| nest                                       | 5 of 68            | 7.4%  |
| model-table                                | 1 of 68            | 1.5%  |

13 escalations, 7 `terminal_not_found` errors and 3 lost workers. The word match flagged 18 user messages as corrections, and 14 of them are real corrections about orchestration, on placement, headroom, models, helpers, releases and skill use.

## Helpers, 74 starts by workers

70 starts broke at least one rule.

| Rule          | Broke    | Rate  |
| ------------- | -------- | ----- |
| pin-local     | 65 of 74 | 87.8% |
| model-table   | 28 of 74 | 37.8% |
| brief         | 24 of 74 | 32.4% |
| nest          | 12 of 74 | 16.2% |
| model-effort  | 4 of 74  | 5.4%  |
| worker-remote | 0 of 74  | 0%    |

The brief rate is a floor. The audit reads a brief only when the same command wrote it. A start that takes its placement from a shell variable, such as `$(echo $E)`, is not scored for pin-local, because the transcript does not show the value.

## Replayed through the scripts

The 51 distinct calls behind those numbers, with names and paths replaced, live in the plugin's `tests/replay.json`, and the tests replay them:

- Helper starts: the hook refuses all 26 that broke a rule, naming each broken rule, and passes the 4 clean ones.
- Coordinator starts: the hook sends all 18 primaries to the wrapper. The wrapper corrects placement and nesting for 7 and refuses 11 for a missing or unlisted model pair or a top-level worktree. The 3 restarts in an existing terminal pass.

No replayed call reaches Orca with a rule the scripts enforce still broken.

To regenerate the numbers, run `node scripts/audit.mjs <coordinator transcript> --workers <transcripts folder>` with the model table in `ORCA_MODE_CONFIG`, then `node --test` on the plugin's tests for the replay counts.
