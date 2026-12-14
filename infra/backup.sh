#!/bin/sh
set -eu
umask 077

: "${BACKUP_DATABASE_URL:?Configure BACKUP_DATABASE_URL}"
: "${BACKUP_DIRECTORY:?Configure BACKUP_DIRECTORY}"
timestamp=$(date -u +%Y%m%dT%H%M%SZ)
destination="$BACKUP_DIRECTORY/vrstore-$timestamp.dump"
partial="$destination.partial"
trap 'test ! -f "$partial" || rm -f -- "$partial"' EXIT HUP INT TERM

pg_dump --no-password --format=custom --file="$partial" --dbname="$BACKUP_DATABASE_URL"
pg_restore --list "$partial" >/dev/null
mv -n -- "$partial" "$destination"
