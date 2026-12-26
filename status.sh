#!/usr/bin/env bash
set -euo pipefail
PORT="${PORT:-4321}"
curl -fsS "http://127.0.0.1:$PORT/api/health" && echo "" || { echo "PunchCut is NOT responding on port $PORT"; exit 1; }
