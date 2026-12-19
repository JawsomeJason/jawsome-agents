#!/bin/bash

INPUT=$(cat)
printf '%s' "$INPUT" | python3 -c '
import json, os, re, sys
try:
    event = json.load(sys.stdin)
except ValueError:
    sys.exit(0)
tool = event.get("tool_input") or {}
path = os.environ.get("ORCA_MODE_CONFIG") or os.path.expanduser("~/.config/orca-mode/models.json")
try:
    allow = {str(m).lower() for m in json.load(open(path)).get("allowModels", [])}
except (OSError, ValueError, AttributeError):
    allow = set()
models = []
if tool.get("model"):
    models.append(str(tool["model"]))
launch = r"(?:^|[;&|(\n])\s*(?:\w+=\S*\s+)*claude\s[^;&|\n]*?--model(?:=|\s+)[\"\x27]?([^\s\"\x27;&|]+)"
models += re.findall(launch, str(tool.get("command") or ""))
bad = [m for m in models if "fable" in m.lower() and m.lower() not in allow]
if bad:
    sys.stderr.write(
        "Blocked: the user bars the Fable model family for every subagent, reviewer and claude launch "
        f"({bad[0]}), unless they allow it for a given use. They allow it by adding the exact model "
        f"to \"allowModels\" in the model table ({path}). Use sonnet, opus or haiku.\n"
    )
    sys.exit(2)
'
