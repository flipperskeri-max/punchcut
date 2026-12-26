#!/usr/bin/env bash
set -euo pipefail
APP_DIR="/home/ashinthomas305120/punchcut"
LOG_FILE="$APP_DIR/logs/server.log"
PID_FILE="$APP_DIR/logs/punchcut.pid"
export PORT="${PORT:-4321}"
export HOST="${HOST:-0.0.0.0}"
export PATH="/home/ashinthomas305120/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

mkdir -p "$APP_DIR/logs"

if [[ -f "$PID_FILE" ]] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  echo "PunchCut already running (PID $(cat "$PID_FILE")) at http://localhost:$PORT"
  exit 0
fi

cd "$APP_DIR"
# Supervisor loop keeps the site active all the time even if a crash ever occurs
nohup bash -c '
  while true; do
    echo "[$(date -Is)] Starting PunchCut server on port '"$PORT"'..." >> "'"$LOG_FILE"'"
    node "'"$APP_DIR"'/server.mjs" >> "'"$LOG_FILE"'" 2>&1
    EXIT_CODE=$?
    echo "[$(date -Is)] Server exited ($EXIT_CODE), restarting in 2s..." >> "'"$LOG_FILE"'"
    sleep 2
  done
' </dev/null >/dev/null 2>&1 &
echo $! > "$PID_FILE"
sleep 1
echo "PunchCut started (supervisor PID $(cat "$PID_FILE")) -> http://localhost:$PORT"
