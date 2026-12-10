#!/usr/bin/env bash
set -euo pipefail
# App hook: retain the existing public backend and analytics release checks.
if [ -z "${IOS_SECRETS}" ]; then
  echo "::error::IOS_SECRETS_XCCONFIG secret is empty"
  exit 1
fi
mkdir -p Config
python3 - <<'PYCONFIG'
import os
import re
from pathlib import Path

config = os.environ["IOS_SECRETS"]

def replace(setting, value):
    global config
    config = re.sub(rf"(?m)^[ \t]*{setting}[ \t]*=[^\n]*(?:\n|$)", "", config)
    config = f"{config.rstrip(chr(10))}\n{setting} = {value}\n"

origins = {
    "API_URL": "API_BASE_URL",
    "POWERSYNC_URL": "POWERSYNC_BASE_URL",
    "POSTHOG_HOST": "POSTHOG_HOST",
}
for setting, variable in origins.items():
    origin = os.environ[variable]
    if not re.fullmatch(r"https://[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+", origin):
        raise SystemExit(f"::error::{variable} must be a public HTTPS origin")
    replace(setting, origin.replace("//", "/$()/", 1))
# The project token ships in the app, so only accept a public
# phc_ project token, never a personal phx_ API key.
token = os.environ["POSTHOG_PROJECT_TOKEN"]
if not re.fullmatch(r"phc_[A-Za-z0-9]+", token):
    raise SystemExit("::error::POSTHOG_PROJECT_TOKEN must be a PostHog project token (phc_...)")
replace("POSTHOG_PROJECT_TOKEN", token)
Path("Config/Secrets.xcconfig").write_text(config)
PYCONFIG
set -euo pipefail
api_status="$(curl --silent --show-error --max-time 20 -w '%{http_code}' -o "$RUNNER_TEMP/api-health.json" "$API_BASE_URL/health/ready")"
[[ "$api_status" == 200 ]]
jq -e '.ok == true' "$RUNNER_TEMP/api-health.json" >/dev/null
sync_status="$(curl --silent --show-error --max-time 20 -w '%{http_code}' -o /dev/null "$POWERSYNC_BASE_URL/probes/readiness")"
[[ "$sync_status" == 200 ]]
