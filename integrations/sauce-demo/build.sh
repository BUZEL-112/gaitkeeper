#!/usr/bin/env bash
# Builds the practice shop: fetch one exact upstream commit, apply our patches, build, keep only what we serve.
# Usage: build.sh OUTPUT_DIR     Needs git and Node 24.9 or later. SAUCE_DEMO_REPO can point to a local clone.
set -euo pipefail
out=$(realpath -m "${1:?output directory}")
here=$(cd "$(dirname "$0")" && pwd)
repo=${SAUCE_DEMO_REPO:-https://github.com/saucelabs/sample-app-web}
commit=443de3baab509d1aab62c4f80d8792422622cda2

[ ! -e "$out" ] || { echo "$out already exists" >&2; exit 1; }
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
cd "$work"
git init -q .
git fetch -q --depth 1 "$repo" "$commit"
git checkout -q --detach FETCH_HEAD
[ "$(git rev-parse HEAD)" = "$commit" ] || { echo "Fetched the wrong commit" >&2; exit 1; }

for patch in "$here"/patches/*.patch; do
  echo "Applying $(basename "$patch")"
  git apply --whitespace=nowarn "$patch" || { echo "Patch no longer applies: $(basename "$patch"). Nothing was built." >&2; exit 1; }
done

npm ci --ignore-scripts --no-audit --no-fund --loglevel=error
npx vite build --logLevel warn

# Upstream's stand-alone demo pages load fonts from Google and do not show our notice. The other files are for GitHub Pages.
rm -rf build/frames build/shadow-dom build/mixed-nesting build/404.html build/CNAME build/robots.txt
cp LICENSE build/LICENSE.txt
grep -q '<!-- telemetry-tag -->' build/index.html || { echo "No place for the telemetry tag in index.html" >&2; exit 1; }
if grep -rlE 'backtrace\.io|googleapis\.com|gstatic\.com' build; then echo "A third-party address is still in the files above" >&2; exit 1; fi
mkdir -p "$(dirname "$out")"
mv build "$out"
echo "Built $out"
