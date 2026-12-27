#!/bin/bash
# Starts the bridge relay with bridge/.env (written by ../go-live.sh). Without BRIDGE_LIVE=1 it only watches.
cd "$(dirname "$0")"
set -a; . ./.env; set +a
exec node relay.mjs
