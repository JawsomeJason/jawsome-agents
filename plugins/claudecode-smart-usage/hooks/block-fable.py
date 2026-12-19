#!/usr/bin/env python3
import json
import os
import re
import shlex
import sys

BARRED = "fable"
WRAPPERS = {"command", "exec", "env", "nohup", "time", "sudo", "timeout", "nice", "npx", "pnpx", "bunx", "dlx"}
LAUNCHER = re.compile(r"^claude(-code)?$")
MODEL_FLAGS = ("--model", "--fallback-model")


def table_path():
    return os.environ.get("ORCA_MODE_CONFIG") or os.path.expanduser("~/.config/orca-mode/models.json")


def allowed():
    try:
        with open(table_path()) as f:
            listed = json.load(f).get("allowModels")
    except (OSError, ValueError, AttributeError):
        return set()
    return {str(m).lower() for m in listed} if isinstance(listed, list) else set()


def strip_heredocs(command):
    out, end = [], None
    for line in command.split("\n"):
        if end:
            if line.strip() == end:
                end = None
            continue
        out.append(line)
        m = re.search(r"<<-?\s*['\"]?([A-Za-z_][A-Za-z0-9_]*)['\"]?", line)
        if m:
            end = m.group(1)
    return out


def segments(line):
    lexer = shlex.shlex(line, posix=True, punctuation_chars=True)
    lexer.whitespace_split = True
    seg = []
    for token in lexer:
        if token and set(token) <= set(";&|()"):
            if seg:
                yield seg
            seg = []
        else:
            seg.append(token)
    if seg:
        yield seg


def launch_models(seg):
    env = []
    i = 0
    while i < len(seg) and re.match(r"^[A-Za-z_]\w*=", seg[i]):
        env.append(seg[i])
        i += 1
    wrapped = False
    while i < len(seg) and (seg[i] in WRAPPERS or (wrapped and (seg[i].startswith("-") or seg[i].isdigit()))):
        wrapped = True
        i += 1
    if i >= len(seg) or not LAUNCHER.match(os.path.basename(seg[i])):
        return
    rest = seg[i + 1:]
    for e in env:
        if e.startswith("ANTHROPIC_MODEL="):
            yield e.split("=", 1)[1]
    for j, t in enumerate(rest):
        for flag in MODEL_FLAGS:
            if t == flag and j + 1 < len(rest):
                yield rest[j + 1]
            elif t.startswith(flag + "="):
                yield t.split("=", 1)[1]


def shell_models(command, depth=0):
    for line in strip_heredocs(command):
        try:
            segs = list(segments(line))
        except ValueError:
            continue
        for seg in segs:
            yield from launch_models(seg)
            for j, t in enumerate(seg[:-1]):
                if depth < 3 and re.match(r"^-[a-z]*c$", t) and seg[0] in ("bash", "sh", "zsh", "dash"):
                    yield from shell_models(seg[j + 1], depth + 1)


def main():
    try:
        tool = json.load(sys.stdin).get("tool_input")
    except (ValueError, AttributeError):
        return 0
    if not isinstance(tool, dict):
        return 0
    models = []
    if isinstance(tool.get("model"), str):
        models.append(tool["model"])
    if isinstance(tool.get("command"), str):
        models += shell_models(tool["command"])
    ok = allowed()
    bad = [m for m in models if BARRED in m.lower() and m.lower() not in ok]
    if not bad:
        return 0
    sys.stderr.write(
        "Blocked: the user bars the Fable model family for every subagent, reviewer and claude launch "
        f"({bad[0]}), unless they allow it for a given use. They allow it by adding the exact model "
        f'to "allowModels" in the model table ({table_path()}). Use sonnet, opus or haiku.\n'
    )
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        sys.exit(0)
