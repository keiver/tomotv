#!/usr/bin/env bash

set -euo pipefail

if [[ ! "${1:-}" =~ ^[0-9]+$ ]]; then
  echo "Usage: npm run testflight -- <buildNumber> [--no-testflight] [--nuke-node-modules]" >&2
  echo "Builds iOS, Mac Catalyst and tvOS, uploads the three builds and submits them for TestFlight beta review." >&2
  echo "Nothing on the App Store listing is opened or changed." >&2
  exit 1
fi

cd "$(dirname "$0")/.."
exec bash scripts/archive-both.sh "$1" --upload --no-listing "${@:2}"
