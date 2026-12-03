#!/usr/bin/env bash
# Starts a local Garage (S3-compatible) store for development and tests, with
# a dev-only bucket and key. Production uses Herman's shared Garage.
set -euo pipefail

NAME="deadwax-garage"
IMAGE="dxflrs/garage:v2.6.0@sha256:4b5a318fc9fe2fbec5d3af590eeafe05d83492e6411266fa0b9e215c20264013"
PORT="${S3_PORT:-3900}"
BUCKET="${S3_BUCKET:-deadwax-covers}"
# Development-only key; never use these values anywhere else.
KEY_ID="GK0000000000000000000000de"
SECRET="00000000000000000000000000000000000000000000000000000000000000de"

if ! [ -x "$(command -v docker)" ]; then
  echo "Docker is not installed." >&2
  exit 1
fi

if [ -z "$(docker ps -q -a -f "name=^${NAME}$")" ]; then
  config="$(mktemp -d)/garage.toml"
  cat >"$config" <<TOML
metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "lmdb"
replication_factor = 1
rpc_bind_addr = "[::]:3901"
rpc_public_addr = "127.0.0.1:3901"
rpc_secret = "$(openssl rand -hex 32)"

[s3_api]
s3_region = "garage"
api_bind_addr = "[::]:3900"
TOML
  docker create --name "$NAME" -p "127.0.0.1:${PORT}:3900" \
    -v "$NAME-meta:/var/lib/garage/meta" -v "$NAME-data:/var/lib/garage/data" \
    "$IMAGE" >/dev/null
  docker cp "$config" "$NAME:/etc/garage.toml"
  rm -f "$config"
fi
docker start "$NAME" >/dev/null

garage() { docker exec -e RUST_LOG=warn "$NAME" /garage "$@"; }
for _ in $(seq 1 30); do
  node="$(garage status 2>/dev/null | awk '/^[0-9a-f]{16}/ { print $1; exit }')" || true
  [ -n "$node" ] && break
  sleep 1
done
if [ -z "$node" ]; then
  echo "Garage did not start." >&2
  exit 1
fi
if garage status 2>/dev/null | grep -q "NO ROLE ASSIGNED"; then
  garage layout assign -z dev -c 1G "$node" >/dev/null
  garage layout apply --version 1 >/dev/null
fi
garage bucket info "$BUCKET" >/dev/null 2>&1 || garage bucket create "$BUCKET" >/dev/null
garage key info "$KEY_ID" >/dev/null 2>&1 || garage key import --yes "$KEY_ID" "$SECRET" >/dev/null
garage bucket allow --read --write "$BUCKET" --key "$KEY_ID" >/dev/null
echo "Garage is running on http://127.0.0.1:${PORT} with bucket '${BUCKET}'."
