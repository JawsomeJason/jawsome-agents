# Install the start hook

The hook verb reads one pre-tool-use event as JSON on stdin. For a shell command that holds an `orchestration worker-start`, a `worker_done` send, or a `worktree rm` that breaks a rule (a server still listens in the worktree, for the last two), it prints a deny decision with the reason. Any other command passes silently, and text inside a heredoc is not read as a command. It fails open: when Orca does not answer, or the event does not parse, it allows the call.

Register it as a hook that runs before each shell command, in the harness settings that every Orca session loads:

```sh
node <skill folder>/scripts/orca-mode.mjs hook
```

Set `ORCA_MODE_CONFIG` in the same settings when the model table is not at `~/.config/orca-mode/models.json`, so the hook and the wrapper read the same table.

Check it with a start that breaks a rule. It must print a deny that names `[model-effort]`:

```sh
echo '{"tool_input":{"command":"orca orchestration worker-start --environment local --spec x"}}' | node <skill folder>/scripts/orca-mode.mjs hook
```
