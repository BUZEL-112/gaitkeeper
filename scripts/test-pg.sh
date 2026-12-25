#!/usr/bin/env bash
# Throwaway Postgres for the tests. Usage: scripts/test-pg.sh start|stop DIR   (PG_BIN and PG_PORT are optional)
# Postgres refuses to run as root, so as root this switches to the "postgres" user.
set -euo pipefail
cmd=${1:?start or stop}; dir=${2:?data directory}
bin=${PG_BIN:-/usr/lib/postgresql/16/bin}; port=${PG_PORT:-55432}
as() { if [ "$(id -u)" = 0 ]; then runuser -u postgres -- "$@"; else "$@"; fi; }
case $cmd in
  start)
    mkdir -p "$dir"; if [ "$(id -u)" = 0 ]; then chown postgres "$dir"; fi
    [ -f "$dir/data/PG_VERSION" ] || { # a real password check, so the tests can tell a right password from a wrong one
      echo throwaway > "$dir/pw"; chmod 644 "$dir/pw"; as "$bin/initdb" -D "$dir/data" -U postgres -A scram-sha-256 --pwfile="$dir/pw" >/dev/null; }
    as "$bin/pg_ctl" -D "$dir/data" -l "$dir/log" -w -o "-p $port -c listen_addresses=127.0.0.1 -c unix_socket_directories=$dir -c fsync=off" start >/dev/null
    echo "export TEST_DATABASE_URL=postgres://postgres:throwaway@127.0.0.1:$port/postgres" ;;
  stop) as "$bin/pg_ctl" -D "$dir/data" -m fast -w stop ;;
esac
