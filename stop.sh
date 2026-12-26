#!/usr/bin/env bash
set -euo pipefail
PID_FILE="/home/ashinthomas305120/punchcut/logs/punchcut.pid"
if [[ -f "$PID_FILE" ]]; then
  PID="$(cat "$PID_FILE")"
  pkill -TERM -P "$PID" 2>/dev/null || true
  kill -TERM "$PID" 2>/dev/null || true
  rm -f "$PID_FILE"
  echo "PunchCut stopped."
else
  pkill -TERM -f "/home/ashinthomas305120/punchcut/server.mjs" 2>/dev/null || true
  echo "PunchCut stopped (no pid file)."
fi
