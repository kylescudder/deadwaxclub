#!/usr/bin/env bash
set -euo pipefail
signing_dir="$RUNNER_TEMP/ios-signing"
if [[ -f "$signing_dir/installed.tsv" ]]; then
    while IFS=$'\t' read -r destination backup; do
        if [[ -f "$backup" ]]; then cp "$backup" "$destination"; else rm -f "$destination"; fi
    done < "$signing_dir/installed.tsv"
fi
if [[ -f "$signing_dir/original-keychains.txt" ]]; then
    keychains=()
    while IFS= read -r keychain; do keychains+=("$keychain"); done < <(python3 -c 'import shlex,sys; print("\n".join(shlex.split(sys.stdin.read())))' < "$signing_dir/original-keychains.txt")
    security list-keychains -d user -s "${keychains[@]}"
fi
if [[ -f "$signing_dir/signing.keychain-db" ]]; then
    security delete-keychain "$signing_dir/signing.keychain-db"
fi
rm -rf "$signing_dir"
if [[ -n "${APP_STORE_KEY_ID:-}" && "$APP_STORE_KEY_ID" =~ ^[A-Z0-9]+$ ]]; then
    rm -f "$HOME/.appstoreconnect/private_keys/AuthKey_${APP_STORE_KEY_ID}.p8"
fi
