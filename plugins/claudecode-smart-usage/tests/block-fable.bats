#!/usr/bin/env bats

HOOK="$BATS_TEST_DIRNAME/../hooks/block-fable.sh"

setup() {
  TEST_DIR="$(mktemp -d)"
  export ORCA_MODE_CONFIG="$TEST_DIR/models.json"
  printf '{}' > "$ORCA_MODE_CONFIG"
}

teardown() {
  rm -rf "$TEST_DIR"
}

run_hook() {
  run bash -c "echo \"\$1\" | bash \"\$2\"" -- "$1" "$HOOK"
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

@test "block fable: refuses a claude launch with --model fable, plain or with =" {
  run_hook "$(bash_json 'claude -p hi --model claude-fable-5-2')"
  [ "$status" -eq 2 ]
  run_hook "$(bash_json 'cd x && ANTHROPIC_LOG=1 claude --model=fable -p hi')"
  [ "$status" -eq 2 ]
}

@test "block fable: passes a claude launch on another model and commands that only mention fable" {
  run_hook "$(bash_json 'claude -p hi --model sonnet')"
  [ "$status" -eq 0 ]
  run_hook "$(bash_json 'echo claude --model fable')"
  [ "$status" -eq 0 ]
  run_hook "$(bash_json 'ls fable')"
  [ "$status" -eq 0 ]
}

@test "block fable: a missing or unreadable table allows nothing extra and unparsable input passes" {
  rm "$ORCA_MODE_CONFIG"
  run_hook "$(agent_json fable)"
  [ "$status" -eq 2 ]
  run_hook 'not json'
  [ "$status" -eq 0 ]
}
