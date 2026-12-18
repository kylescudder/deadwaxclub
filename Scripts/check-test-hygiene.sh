#!/bin/sh
# Fails when committed tests are focused, skipped, disabled or placeholders.
#
#   sh Scripts/check-test-hygiene.sh <test folder>...
#
# The only permitted skip is an environment-gated alias written as an
# assignment, for example `const integration = url ? test : test.skip`; each
# results check still fails the run if such a test actually skips. Kept
# identical in every app: pass the app's test folders as arguments.
set -eu

if [ "$#" -eq 0 ]; then
  echo "usage: sh Scripts/check-test-hygiene.sh <test folder>..." >&2
  exit 2
fi

status=0
report() {
  echo "$1" >&2
  status=1
}

for folder in "$@"; do
  if [ ! -d "$folder" ]; then
    report "check-test-hygiene: $folder is not a folder"
    continue
  fi
  scripts=$(find "$folder" -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.js' -o -name '*.mjs' \) \
    -not -path '*/node_modules/*')
  swift=$(find "$folder" -type f -name '*.swift')

  for file in $scripts; do
    # Focused, skipped, todo, conditional or expected-to-fail Bun, Jest and
    # Playwright tests, except the assignment-form environment gate.
    matches=$(grep -nE '\b(test|it|describe)\.(only|skip|todo|fixme|skipIf|todoIf|if|failing)\b|\b(xit|xtest|xdescribe|fit|fdescribe)[[:space:]]*\(|\bretry[[:space:]]*:' "$file" |
      grep -vE '=[[:space:]]*[^?]+\?[[:space:]]*test[[:space:]]*:[[:space:]]*test\.skip[[:space:]]*;?[[:space:]]*$' || true)
    if [ -n "$matches" ]; then
      report "$file: focused, skipped, todo or retried test
$matches"
    fi
  done

  for file in $swift; do
    matches=$(grep -nE 'XCTSkip|XCTExpectFailure|\.disabled[[:space:]]*\(|\.disabled\b|func[[:space:]]+(DISABLED_|x)test' "$file" || true)
    if [ -n "$matches" ]; then
      report "$file: skipped, disabled or expected-failure test
$matches"
    fi
    case "$(basename "$file")" in
      *Placeholder*) report "$file: placeholder test file" ;;
    esac
  done
done

if [ "$status" -eq 0 ]; then
  echo "Test hygiene check passed for: $*"
fi
exit "$status"
