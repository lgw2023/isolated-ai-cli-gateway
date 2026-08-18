#!/bin/sh

set -eu

: "${CODEX_HOME:=/codex-home}"
export CODEX_HOME

if [ ! -r /auth/auth.json ]; then
  printf '%s\n' 'codex-api: /auth/auth.json is missing or unreadable' >&2
  exit 1
fi

install -m 600 /auth/auth.json "$CODEX_HOME/auth.json"

exec node /usr/local/lib/codex-qa/codex-openai-api.js
