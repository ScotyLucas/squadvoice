#!/bin/sh
# Starts the SquadVoice server with its data in /data.
#
# Started as root (the default): makes /data owned by PUID:PGID (default
# 568:568, the TrueNAS "apps" user) and drops privileges before starting the
# server. This makes storage created by root work (e.g. a TrueNAS ixVolume).
# Started as another user: /data must already be writable for it.
set -e

PUID="${PUID:-568}"
PGID="${PGID:-568}"
DATA=/data

if [ "$(id -u)" = "0" ]; then
	if [ -n "$(find "$DATA" \( ! -user "$PUID" -o ! -group "$PGID" \) -print -quit 2>/dev/null)" ]; then
		echo "Setting owner of $DATA to $PUID:$PGID"
		chown -R "$PUID:$PGID" "$DATA" || echo "warning: could not change the owner of $DATA" >&2
	fi
	exec su-exec "$PUID:$PGID" squadvoice-server -config "$DATA/squadvoice.toml" "$@"
fi

if [ ! -w "$DATA" ]; then
	echo "error: $DATA is not writable for user $(id -u):$(id -g)." >&2
	echo "Give the folder/dataset to this user (TrueNAS: owner apps, uid 568) or start the container without a custom user." >&2
	exit 1
fi
exec squadvoice-server -config "$DATA/squadvoice.toml" "$@"
