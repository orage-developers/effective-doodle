#!/usr/bin/env bash
# Starts one stack (or all with --all): docker compose up, then its
# connectors. Writes the PIDs to state/<stack>.env for the watchdog.
#
#   scripts/start.sh <stack>
#   scripts/start.sh --all
set -euo pipefail

cd "$(dirname "$0")/.."

if [ "$#" -ne 1 ]; then
  echo "Usage: $0 <stack|--all>" >&2
  echo "Stacks:" >&2
  node src/cli.js stacks >&2
  exit 2
fi

exec node src/cli.js start "$1"
