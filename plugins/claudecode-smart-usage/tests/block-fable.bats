#!/usr/bin/env bats

HOOK="$BATS_TEST_DIRNAME/../hooks/block-fable.py"

setup() {
  TEST_DIR="$(mktemp -d)"
  export ORCA_MODE_CONFIG="$TEST_DIR/models.json"
  printf '{}' > "$ORCA_MODE_CONFIG"
}

teardown() {
  rm -rf "$TEST_DIR"
}

run_hook() {
  run bash -c "echo \"\$1\" | python3 \"\$2\"" -- "$1" "$HOOK"
}

agent_json() { printf '{"tool_input":{"description":"d","prompt":"p","model":"%s"}}' "$1"; }
bash_json() { printf '{"tool_input":{"command":"%s"}}' "$1"; }

@test "block fable: refuses an Agent call on fable" {
  run_hook "$(agent_json fable)"
  [ "$status" -eq 2 ]
  [[ "$output" == *"allowModels"* ]]
}

@test "block fable: refuses a fable model ID, any case" {
  run_hook "$(agent_json Claude-FABLE-5-2)"
  [ "$status" -eq 2 ]
}

@test "block fable: passes sonnet, opus and haiku" {
  for m in sonnet opus haiku claude-sonnet-5-5; do
    run_hook "$(agent_json $m)"
    [ "$status" -eq 0 ]
  done
}

@test "block fable: passes an Agent call with no model" {
  run_hook '{"tool_input":{"description":"d","prompt":"p"}}'
  [ "$status" -eq 0 ]
}

@test "block fable: passes fable when the table allows that exact model" {
  printf '{"allowModels":["claude-fable-5-2"]}' > "$ORCA_MODE_CONFIG"
  run_hook "$(agent_json claude-fable-5-2)"
  [ "$status" -eq 0 ]
  run_hook "$(agent_json fable)"
  [ "$status" -eq 2 ]
}

@test "block fable: refuses a claude launch on fable in every form the review found" {
  for cmd in \
    'claude -p hi --model claude-fable-5-2' \
    'cd x && ANTHROPIC_LOG=1 claude --model=fable -p hi' \
    'claude --model sonnet --model fable -p hi' \
    '/usr/local/bin/claude --model fable -p hi' \
    'timeout 600 claude --model fable' \
    'command claude --model fable' \
    'bash -c "claude --model fable -p hi"' \
    'claude -p "a | b" --model fable' \
    'X="a b" claude --model fable' \
    'npx @anthropic-ai/claude-code --model fable' \
    'ANTHROPIC_MODEL=claude-fable-5-2 claude -p hi' \
    'claude --fallback-model fable -p hi'; do
    run_hook "$(jq -n --arg c "$cmd" '{tool_input:{command:$c}}')"
    [ "$status" -eq 2 ] || { echo "not blocked: $cmd"; return 1; }
  done
}

@test "block fable: passes a claude launch on another model and commands that only mention fable" {
  for cmd in \
    'claude -p hi --model sonnet' \
    'echo claude --model fable' \
    'ls fable' \
    'git commit -m "docs; claude --model fable is refused"' \
    'rg "x|claude --model fable" .' \
    "cat > notes.md <<'EOF'
claude --model claude-fable-5-2
EOF"; do
    run_hook "$(jq -n --arg c "$cmd" '{tool_input:{command:$c}}')"
    [ "$status" -eq 0 ] || { echo "blocked: $cmd"; return 1; }
  done
}

@test "block fable: bad input and a malformed table never crash the hook into a silent allow of a fable agent" {
  for input in '[]' 'null' '{"tool_input":"str"}' 'not json'; do
    run_hook "$input"
    [ "$status" -eq 0 ]
  done
  for table in '{"allowModels":null}' '{"allowModels":"claude-fable-5-2"}' 'not json'; do
    printf '%s' "$table" > "$ORCA_MODE_CONFIG"
    run_hook "$(agent_json claude-fable-5-2)"
    [ "$status" -eq 2 ]
  done
  rm "$ORCA_MODE_CONFIG"
  run_hook "$(agent_json fable)"
  [ "$status" -eq 2 ]
}
