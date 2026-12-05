#!/usr/bin/env bash
# The certificate of the database server (decision 094). It makes a private certificate authority, signs one server certificate with
# it for the name the containers use ("postgres"), and then destroys the authority's private key: nothing is left that could sign a
# second certificate, so there is no key to keep offline. A renewal makes a new authority and a new certificate together.
#
#   ca.crt      the authority's certificate: what the API, the worker, the migration job and the backup job trust
#   server.crt  the server's certificate, signed by it
#   server.key  the server's private key: mode 600, owned by the user PostgreSQL runs as in its container (uid 999)
#
# Usage: make-tls.sh [--renew] [folder]      (default folder: deploy/secrets/pg-tls beside this script's folder)
#   PG_TLS_NAME   the host name in the certificate (default: postgres, the compose service)
#   PG_TLS_DAYS   how long both certificates are valid (default: 3650)
#   PG_TLS_OWNER  owner of server.key as uid:gid (default: 999:999); empty leaves the owner alone (a test, or not root)
#
# After a renewal every container that holds one of the files must be made again:
#   docker compose ... up -d --force-recreate postgres api worker
set -euo pipefail

renew=0
if [ "${1:-}" = "--renew" ]; then
  renew=1
  shift
fi
if [ "$#" -gt 1 ]; then
  echo "make-tls: usage: make-tls.sh [--renew] [folder]" >&2
  exit 64
fi
here=$(cd "$(dirname "$0")" && pwd)
dir=${1:-"$here/../secrets/pg-tls"}
name=${PG_TLS_NAME:-postgres}
days=${PG_TLS_DAYS:-3650}
owner=${PG_TLS_OWNER-999:999}

case "$name" in
  '' | *[!a-z0-9.-]*)
    echo "make-tls: PG_TLS_NAME must be a host name (lower case letters, digits, dots and dashes)" >&2
    exit 64
    ;;
esac
case "$days" in
  '' | *[!0-9]*)
    echo "make-tls: PG_TLS_DAYS must be a number of days" >&2
    exit 64
    ;;
esac
command -v openssl > /dev/null || {
  echo "make-tls: openssl is not installed" >&2
  exit 69
}
if [ -e "$dir/server.key" ] && [ "$renew" -ne 1 ]; then
  echo "make-tls: $dir already holds a certificate; --renew replaces it (then make the containers again)" >&2
  exit 73
fi

umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# The authority: it may sign certificates and nothing else, and no authority below it.
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout "$work/ca.key" -out "$work/ca.crt" -days "$days" -subj "/CN=gsm database authority" \
  -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign" 2> /dev/null

# The server: its name is checked by every client (verify-full), so it must be the name they connect to.
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout "$work/server.key" -out "$work/server.csr" -subj "/CN=$name" 2> /dev/null
printf 'subjectAltName=DNS:%s\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n' \
  "$name" > "$work/server.ext"
openssl x509 -req -in "$work/server.csr" -CA "$work/ca.crt" -CAkey "$work/ca.key" -CAcreateserial \
  -out "$work/server.crt" -days "$days" -extfile "$work/server.ext" 2> /dev/null
openssl verify -CAfile "$work/ca.crt" "$work/server.crt" > /dev/null

# The authority's key has done its one job.
if command -v shred > /dev/null; then shred -u "$work/ca.key"; else rm -f "$work/ca.key"; fi

mkdir -p "$dir"
install -m 644 "$work/ca.crt" "$dir/ca.crt"
install -m 644 "$work/server.crt" "$dir/server.crt"
install -m 600 "$work/server.key" "$dir/server.key"
if [ -n "$owner" ]; then chown "$owner" "$dir/server.key"; fi

echo "make-tls: wrote ca.crt, server.crt and server.key to $dir"
echo "make-tls: name $name, valid until $(openssl x509 -in "$dir/server.crt" -noout -enddate | cut -d= -f2)"
echo "make-tls: authority $(openssl x509 -in "$dir/ca.crt" -noout -fingerprint -sha256 | cut -d= -f2)"
