#!/usr/bin/env bash
# Stops one stack (or all with --all): connectors first, then
# "docker compose stop". Containers and data are kept. The stack is marked
# stopped, so the watchdog does not start it again.
#
#   scripts/stop.sh <stack>
#   scripts/stop.sh --all
set -euo pipefail

cd "$(dirname "$0")/.."

if [ "$#" -ne 1 ]; then
  echo "Usage: $0 <stack|--all>" >&2
  exit 2
fi

exec node src/cli.js stop "$1"
