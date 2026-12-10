"""Shared, dependency-free release validation. App behavior belongs in the hooks."""
import argparse
import datetime
import hashlib
import os
import plistlib
import re
from pathlib import Path


def export_profiles(path):
    with Path(path).open("rb") as source:
        options = plistlib.load(source)
    if options.get("method") != "app-store-connect" or options.get("signingStyle") != "manual":
        raise ValueError("Export must use manual App Store Connect signing")
    profiles = options.get("provisioningProfiles", {})
    if not 1 <= len(profiles) <= 2:
        raise ValueError("Expected an app profile and optionally one widget profile")
    for bundle, name in profiles.items():
        if not re.fullmatch(r"[A-Za-z0-9.-]+", bundle) or not re.fullmatch(r"[A-Za-z0-9 ._-]+", name):
            raise ValueError("Invalid bundle ID or provisioning profile name")
    return list(profiles.items())


def validate_profile(profile, bundle, name, team, identities, now=None):
    if profile.get("Name") != name:
        raise ValueError("Provisioning profile name does not match ExportOptions.plist")
    if profile.get("TeamIdentifier") != [team]:
        raise ValueError("Provisioning profile belongs to a different Apple team")
    entitlements = profile.get("Entitlements", {})
    if entitlements.get("application-identifier") != f"{team}.{bundle}":
        raise ValueError("Provisioning profile has the wrong bundle identifier")
    if entitlements.get("get-task-allow") is not False:
        raise ValueError("Provisioning profile allows debugging; use App Store distribution")
    if "ProvisionedDevices" in profile or profile.get("ProvisionsAllDevices"):
        raise ValueError("Ad hoc, development and enterprise profiles cannot ship to TestFlight")
    if "iOS" not in profile.get("Platform", []):
        raise ValueError("Provisioning profile must target iOS")
    expiry = profile.get("ExpirationDate")
    now = now or datetime.datetime.now(datetime.timezone.utc)
    if not isinstance(expiry, datetime.datetime) or expiry.replace(tzinfo=datetime.timezone.utc) <= now:
        raise ValueError("Provisioning profile has expired")
    certificates = {hashlib.sha1(cert).hexdigest().upper() for cert in profile.get("DeveloperCertificates", [])}
    if not certificates.intersection(identities):
        raise ValueError("No valid installed signing identity matches the provisioning profile")
    if not re.fullmatch(r"[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}", profile.get("UUID", "")):
        raise ValueError("Provisioning profile UUID is invalid")


def preflight(env):
    required = [
        "APP_STORE_KEY_ID", "APP_STORE_ISSUER_ID", "API_KEY_P8", "APP_STORE_TEAM_ID",
        "IOS_DISTRIBUTION_CERTIFICATE_BASE64", "IOS_DISTRIBUTION_CERTIFICATE_PASSWORD",
        "IOS_APP_PROFILE_BASE64", "IOS_KEYCHAIN_PASSWORD",
    ]
    if len(export_profiles(env["EXPORT_OPTIONS"])) == 2:
        required.append("IOS_WIDGETS_PROFILE_BASE64")
    missing = [name for name in required if not env.get(name, "").strip()]
    if missing:
        raise ValueError("Missing release secrets: " + ", ".join(missing))
    if not re.fullmatch(r"[A-Z0-9]{10}", env["APP_STORE_TEAM_ID"]):
        raise ValueError("APPLE_TEAM_ID must contain ten uppercase letters or digits")
    if not re.fullmatch(r"[A-Z0-9]+", env["APP_STORE_KEY_ID"]):
        raise ValueError("Invalid App Store Connect key ID")
    if not re.fullmatch(r"[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}", env["APP_STORE_ISSUER_ID"]):
        raise ValueError("App Store Connect issuer ID must be a UUID")
    if not re.fullmatch(r"[1-9][0-9]*\.[1-9][0-9]*", env["BUILD_NUMBER"]):
        raise ValueError("BUILD_NUMBER must be the run number and attempt")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["preflight", "profiles", "profile"])
    parser.add_argument("args", nargs="*")
    args = parser.parse_args()
    if args.command == "preflight":
        preflight(os.environ)
        print("Release secret presence and export configuration: OK")
    elif args.command == "profiles":
        for bundle, name in export_profiles(os.environ["EXPORT_OPTIONS"]):
            print(f"{bundle}\t{name}")
    else:
        path, bundle, name, identities_path = args.args
        with Path(path).open("rb") as source:
            profile = plistlib.load(source)
        identities = set(re.findall(r"\b[A-F0-9]{40}\b", Path(identities_path).read_text()))
        validate_profile(profile, bundle, name, os.environ["APP_STORE_TEAM_ID"], identities)
        print(profile["UUID"])


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, plistlib.InvalidFileException) as error:
        raise SystemExit(f"::error::{error}")
