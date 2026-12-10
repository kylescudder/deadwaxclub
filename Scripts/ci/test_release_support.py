"""Signing failure cases use synthetic profiles, never real signing material."""
import copy
import datetime
import hashlib
import importlib.util
import plistlib
import secrets
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("release_support", Path(__file__).with_name("release-support.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class SigningTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime.datetime(2026, 12, 10, tzinfo=datetime.timezone.utc)
        self.profile = {
            "Name": "Sample App Store", "UUID": "12345678-1234-1234-1234-123456789ABC",
            "TeamIdentifier": ["ABCDE12345"], "Platform": ["iOS"],
            "ExpirationDate": datetime.datetime(2027, 12, 10),
            "Entitlements": {"application-identifier": "ABCDE12345.example.app", "get-task-allow": False},
            "DeveloperCertificates": [b"synthetic certificate"],
        }
        self.identities = {hashlib.sha1(b"synthetic certificate").hexdigest().upper()}

    def validate(self):
        release.validate_profile(self.profile, "example.app", "Sample App Store", "ABCDE12345", self.identities, self.now)

    def test_accepts_app_store_profile_with_matching_identity(self):
        self.validate()

    def test_rejects_wrong_profile_name(self):
        self.profile["Name"] = "Another profile"
        with self.assertRaisesRegex(ValueError, "name"): self.validate()

    def test_rejects_wrong_team(self):
        self.profile["TeamIdentifier"] = ["OTHER12345"]
        with self.assertRaisesRegex(ValueError, "team"): self.validate()

    def test_rejects_wrong_bundle_and_wildcards(self):
        for app_id in ("ABCDE12345.other.app", "ABCDE12345.*"):
            self.profile["Entitlements"]["application-identifier"] = app_id
            with self.assertRaisesRegex(ValueError, "bundle"): self.validate()

    def test_rejects_development_profile(self):
        self.profile["Entitlements"]["get-task-allow"] = True
        with self.assertRaisesRegex(ValueError, "debugging"): self.validate()

    def test_rejects_missing_distribution_entitlement(self):
        del self.profile["Entitlements"]["get-task-allow"]
        with self.assertRaisesRegex(ValueError, "debugging"): self.validate()

    def test_rejects_ad_hoc_profile(self):
        self.profile["ProvisionedDevices"] = ["synthetic device"]
        with self.assertRaisesRegex(ValueError, "Ad hoc"): self.validate()

    def test_rejects_enterprise_profile(self):
        self.profile["ProvisionsAllDevices"] = True
        with self.assertRaisesRegex(ValueError, "enterprise"): self.validate()

    def test_rejects_expired_profile(self):
        self.profile["ExpirationDate"] = self.now.replace(tzinfo=None)
        with self.assertRaisesRegex(ValueError, "expired"): self.validate()

    def test_rejects_missing_expiry(self):
        del self.profile["ExpirationDate"]
        with self.assertRaisesRegex(ValueError, "expired"): self.validate()

    def test_rejects_uninstalled_certificate(self):
        self.identities = set()
        with self.assertRaisesRegex(ValueError, "identity"): self.validate()

    def test_rejects_wrong_certificate(self):
        self.profile["DeveloperCertificates"] = [b"different certificate"]
        with self.assertRaisesRegex(ValueError, "identity"): self.validate()

    def test_rejects_wrong_platform(self):
        self.profile["Platform"] = ["OSX"]
        with self.assertRaisesRegex(ValueError, "iOS"): self.validate()

    def test_rejects_invalid_uuid(self):
        self.profile["UUID"] = "../../unrelated-file"
        with self.assertRaisesRegex(ValueError, "UUID"): self.validate()


class PreflightTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.export = Path(self.temp.name) / "ExportOptions.plist"
        self.options = {"method": "app-store-connect", "signingStyle": "manual", "provisioningProfiles": {"example.app": "Sample App Store"}}
        self.write_options()
        self.env = {
            "EXPORT_OPTIONS": str(self.export), "APP_STORE_KEY_ID": "EXAMPLEKEY1",
            "APP_STORE_ISSUER_ID": "12345678-1234-1234-1234-123456789ABC", "API_KEY_P8": "synthetic key",
            "APP_STORE_TEAM_ID": "ABCDE12345", "IOS_DISTRIBUTION_CERTIFICATE_BASE64": "synthetic certificate",
            "IOS_DISTRIBUTION_CERTIFICATE_PASSWORD": secrets.token_hex(16), "IOS_APP_PROFILE_BASE64": "synthetic profile",
            "IOS_KEYCHAIN_PASSWORD": secrets.token_hex(16), "BUILD_NUMBER": "1.2",
        }

    def write_options(self):
        self.export.write_bytes(plistlib.dumps(self.options))

    def test_app_only_needs_no_widget_or_backend_credentials(self):
        release.preflight(self.env)

    def test_requires_widgets_only_for_two_exported_targets(self):
        self.options["provisioningProfiles"]["example.app.widgets"] = "Sample Widgets App Store"
        self.write_options()
        with self.assertRaisesRegex(ValueError, "IOS_WIDGETS_PROFILE_BASE64"): release.preflight(self.env)
        self.env["IOS_WIDGETS_PROFILE_BASE64"] = "synthetic widget profile"
        release.preflight(self.env)

    def test_reports_all_missing_secrets_without_values(self):
        del self.env["API_KEY_P8"]
        del self.env["APP_STORE_TEAM_ID"]
        with self.assertRaises(ValueError) as failure: release.preflight(self.env)
        self.assertIn("API_KEY_P8", str(failure.exception))
        self.assertIn("APP_STORE_TEAM_ID", str(failure.exception))
        self.assertNotIn("synthetic", str(failure.exception))

    def test_validates_issuer_team_and_run_attempt(self):
        for key in ("APP_STORE_ISSUER_ID", "APP_STORE_TEAM_ID", "BUILD_NUMBER", "APP_STORE_KEY_ID"):
            env = copy.copy(self.env)
            env[key] = "untrusted/path"
            with self.assertRaises(ValueError): release.preflight(env)

    def test_rejects_automatic_or_non_store_exports(self):
        for key, value in (("method", "development"), ("signingStyle", "automatic")):
            options = copy.deepcopy(self.options)
            options[key] = value
            self.export.write_bytes(plistlib.dumps(options))
            with self.assertRaises(ValueError): release.export_profiles(self.export)

    def test_rejects_missing_profiles(self):
        self.options["provisioningProfiles"] = {}
        self.write_options()
        with self.assertRaises(ValueError): release.export_profiles(self.export)

    def test_rejects_profile_path_injection(self):
        self.options["provisioningProfiles"] = {"example.app": "../../other"}
        self.write_options()
        with self.assertRaises(ValueError): release.export_profiles(self.export)
