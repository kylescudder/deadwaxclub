#!/usr/bin/env bash
set -euo pipefail
python3 - <<'PYCONFIG'
import os
import plistlib
from pathlib import Path

info_path = Path(os.environ["ARCHIVE_PATH"]) / "Products/Applications" / f"{os.environ['SCHEME']}.app" / "Info.plist"
with info_path.open("rb") as info_file:
    info = plistlib.load(info_file)
for key, variable in (
    ("API_URL", "API_BASE_URL"),
    ("POWERSYNC_URL", "POWERSYNC_BASE_URL"),
    ("POSTHOG_HOST", "POSTHOG_HOST"),
    ("POSTHOG_PROJECT_TOKEN", "POSTHOG_PROJECT_TOKEN"),
):
    if not os.environ[variable] or info.get(key) != os.environ[variable]:
        raise SystemExit(f"::error::Archived {key} does not match {variable}")
PYCONFIG
