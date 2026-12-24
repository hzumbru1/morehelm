#!/bin/sh
# Run by Claude Code at session start (.claude/settings.json) so fresh clones
# get the commit-msg hook. Never replaces hooks that are already set up.
cd "$(dirname "$0")/.." || exit 0
git config --get core.hooksPath >/dev/null && exit 0
hooks=$(git rev-parse --git-path hooks 2>/dev/null) || exit 0
ls "$hooks" 2>/dev/null | grep -qv '\.sample$' && exit 0
git config core.hooksPath .githooks
