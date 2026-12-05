#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

compose=(docker compose -f docker-compose.yml)
"${compose[@]}" pull smsbridge
if ! "${compose[@]}" up -d --wait --wait-timeout 60 smsbridge; then
  "${compose[@]}" logs --tail=30 smsbridge >&2
  exit 1
fi
"${compose[@]}" ps smsbridge
