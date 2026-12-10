#!/bin/sh
# Shared release subset, also included by the full shared iOS core manifests.
set -eu
repo=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
app=$(sed -n 's/^name: *//p' "$repo/project.yml" | head -1)
upper=$(printf '%s' "$app" | tr '[:lower:]' '[:upper:]')
normalized=$(mktemp)
trap 'rm -f "$normalized"' EXIT
status=0
while read -r expected path; do
    case "$path" in
        .github/workflows/*) sed "s/$upper/@APP_UPPER@/g; s/$app/@APP@/g" "$repo/$path" > "$normalized"; file=$normalized ;;
        *) file="$repo/$path" ;;
    esac
    actual=$(shasum -a 256 "$file" | cut -d ' ' -f 1)
    if [ "$actual" = "$expected" ]; then echo "$path: OK"; else echo "$path: FAILED" >&2; status=1; fi
done < "$repo/Scripts/shared-ios-release.sha256"
exit "$status"
