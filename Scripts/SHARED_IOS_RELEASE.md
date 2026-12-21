# Shared iOS release pipeline

The iOS build and TestFlight workflows and their signing helpers are identical
across apps after normalizing the app name. `shared-ios-release.sha256` checks
this small release core. Apps with the full account/sync scaffolding also list
these files in `shared-ios-core.sha256`. An offline app can carry the release
subset without importing backend, analytics, push, billing or widget code.

Run `sh Scripts/check-shared-ios-release.sh`. Change shared files in every app,
compare their normalized contents, refresh both applicable manifests, run the
checks/build/tests, and raise matching, cross-linked PRs. Merge them together.

App-specific release hooks:

- `Scripts/ci/prepare-release.sh` writes `Config/Secrets.xcconfig` and validates
  any required service readiness. Offline apps copy the empty example. Online
  apps retain their public HTTPS origin, PostHog token and readiness checks.
- `Scripts/ci/verify-release.sh` validates the built archive, including any
  embedded backend configuration. It receives `ARCHIVE_PATH`, `SCHEME` and
  `BUILD_NUMBER`, alongside the app's release environment.
- `Scripts/ci/ExportOptions.plist` declares manual App Store Connect signing
  and an ordered mapping: the main app first, optionally the widget second.
  The matching `PROVISIONING_PROFILE_SPECIFIER` values remain in `project.yml`.
- `project.yml` defines the bundle IDs, marketing version and Release signing.
  CI overrides team and build number at archive time, without editing the spec.
- `Config/Secrets.xcconfig.example` supports credential-free simulator builds.
- `Scripts/ci/minimum-tests` sets `IOS_TESTS`, the fewest unit tests the
  simulator job and the TestFlight release must run. Both also fail on any
  failed, skipped or retried test (`Scripts/e2e/verify-xcresult.ts`; `Scripts/e2e/verify-test-results.ts`
  checks JUnit reports the same way) and on committed focused, skipped or
  placeholder tests (`Scripts/check-test-hygiene.sh`).

The existing secret names remain unchanged: `APP_STORE_CONNECT_API_KEY_ID`,
`APP_STORE_CONNECT_API_KEY_ISSUER_ID`, `APP_STORE_CONNECT_API_KEY_P8`,
`APPLE_TEAM_ID`, `IOS_DISTRIBUTION_CERTIFICATE_BASE64`,
`IOS_DISTRIBUTION_CERTIFICATE_PASSWORD`, `IOS_KEYCHAIN_PASSWORD`,
`IOS_<APP>_PROFILE_BASE64`, and, only when exported,
`IOS_<APP>_WIDGETS_PROFILE_BASE64`. Here `<APP>` is the uppercase project name.
Backend configuration secrets belong to the app hook, not the signing core.

Pull requests and main pushes run simulator tests. Main pushes affecting app
or release files run the TestFlight workflow; a manual run on main also uploads.
TestFlight repeats the tests before signing so direct main pushes cannot skip
them. Build numbers use `<workflow run number>.<attempt>`, including retries.
Manual releases on other branches are skipped. Simulator CI and TestFlight
both use the house `xcode-27` hosted runner image, so pull requests are
checked with the same Xcode and iOS 27 SDK that releases are built with.
Simulator checks moved off `macos-26` when that pool stopped allocating
machines; a green E2E/security check does not replace a completed simulator
build/test job.

Signing checks enforce exact profile name, bundle ID and team, App Store
distribution, iOS platform, expiry and a matching valid installed identity.
Only the app profile is required for an app-only export. The temporary keychain,
P8 and installed profiles are cleaned up, restoring prior keychains/profiles.
Do not enable shell tracing or upload signing material as an artifact.

`altool --upload-package --wait` waits for Apple processing; a successful
transfer alone does not complete the release job. Delivery JSON and XCTest
results are retained for seven days. If processing exceeds the job timeout,
use the manual `verify_delivery_id` input with the delivery UUID from the log;
this runs only the status check and never uploads another build.

Apple setup remains app-specific: register the bundle ID, create its App Store
Connect app record, create an App Store distribution profile and select internal
TestFlight groups. External testers require Apple's beta review and metadata.
Workflow success does not complete external beta review or App Store submission.

Validation commands:

```sh
sh Scripts/check-shared-ios-release.sh
python3 -m unittest discover -s Scripts/ci -p 'test_*.py' -v
actionlint -config-file .github/actionlint.yaml .github/workflows/ios-build.yml .github/workflows/ios-testflight.yml
shellcheck Scripts/ci/*.sh Scripts/check-shared-ios-release.sh
plutil -lint Scripts/ci/ExportOptions.plist
```

The current GitHub [runner reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)
lists `xcode-27`; older actionlint catalogues need the supplied label declaration.
Apple documents [upload and processing](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds).
The installed Xcode 27 `xcrun altool --help` documents `--upload-package --wait`
and `--build-status --delivery-id ... --wait`.
