#!/usr/bin/env bash
# Shared release signing. Never enable shell tracing in this script.
set -euo pipefail
umask 077
signing_dir="$RUNNER_TEMP/ios-signing"
mkdir -p "$signing_dir"
keychain_path="$signing_dir/signing.keychain-db"
security list-keychains -d user > "$signing_dir/original-keychains.txt"
printf '%s' "$IOS_DISTRIBUTION_CERTIFICATE_BASE64" | base64 --decode > "$signing_dir/distribution.p12"
security create-keychain -p "$IOS_KEYCHAIN_PASSWORD" "$keychain_path"
security set-keychain-settings -lut 21600 "$keychain_path"
security unlock-keychain -p "$IOS_KEYCHAIN_PASSWORD" "$keychain_path"
security import "$signing_dir/distribution.p12" -P "$IOS_DISTRIBUTION_CERTIFICATE_PASSWORD" -A -t cert -f pkcs12 -k "$keychain_path"
security list-keychains -d user -s "$keychain_path"
security set-key-partition-list -S apple-tool:,apple: -s -k "$IOS_KEYCHAIN_PASSWORD" "$keychain_path" >/dev/null
security find-identity -v -p codesigning "$keychain_path" > "$signing_dir/identities.txt"

index=0
python3 Scripts/ci/release-support.py profiles > "$signing_dir/profiles.tsv"
while IFS=$'\t' read -r bundle profile_name; do
    if (( index == 0 )); then profile_value="$IOS_APP_PROFILE_BASE64"; else profile_value="$IOS_WIDGETS_PROFILE_BASE64"; fi
    profile_path="$signing_dir/profile-$index.mobileprovision"
    plist_path="$signing_dir/profile-$index.plist"
    printf '%s' "$profile_value" | base64 --decode > "$profile_path"
    security cms -D -i "$profile_path" > "$plist_path"
    uuid=$(python3 Scripts/ci/release-support.py profile "$plist_path" "$bundle" "$profile_name" "$signing_dir/identities.txt")
    # Support both the legacy and current Xcode profile locations. Back up an
    # existing profile so cleanup never removes signing material it did not own.
    for profiles_dir in "$HOME/Library/MobileDevice/Provisioning Profiles" "$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"; do
        mkdir -p "$profiles_dir"
        destination="$profiles_dir/$uuid.mobileprovision"
        backup="$signing_dir/backup-$index-$(basename "$(dirname "$profiles_dir")").mobileprovision"
        if [[ -f "$destination" ]]; then cp "$destination" "$backup"; fi
        printf '%s\t%s\n' "$destination" "$backup" >> "$signing_dir/installed.tsv"
        cp "$profile_path" "$destination"
    done
    echo "Validated App Store profile for $bundle"
    index=$((index + 1))
done < "$signing_dir/profiles.tsv"
