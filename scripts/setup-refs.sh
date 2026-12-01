#!/usr/bin/env bash
# Clone the read-only reference repositories into ../refs (next to this repo)
# at the commits AGENTS.md pins, and download Better Stack's OpenAPI documents.
#
#   scripts/setup-refs.sh            clone/fetch everything (idempotent)
#   REFS_DIR=/path scripts/setup-refs.sh
#
# Nothing here is needed to build, test or use the package: the SDK output and
# the pinned specs (spec/openapi) are committed. The refs are for regenerating
# the SDK and for reading provider patterns.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
refs="${REFS_DIR:-$(dirname "$repo_root")/refs}"
mkdir -p "$refs"

# name | url | commit (keep in sync with the "Reference checkouts" table in AGENTS.md)
repos=(
  "alchemy|https://github.com/alchemy-run/alchemy.git|eb7d0a2b4d1d4ab7460481ee25aa2f175be64f0d"
  "distilled|https://github.com/alchemy-run/distilled.git|96f9f57c28fdbbe7ff982e59b39e50c78c76f86f"
  "terraform-provider-betterstack|https://github.com/BetterStackHQ/terraform-provider-betterstack.git|c538914444f2d8f9dfe1dd26ba34316db48858be"
  "pulumi-betterstack|https://github.com/BetterStackHQ/pulumi-betterstack.git|9845bf33c6b0f2169121f5eb1fe231da63ffbd68"
  "terraform-provider-better-uptime|https://github.com/BetterStackHQ/terraform-provider-better-uptime.git|0a685ff60c67b2e2f59ccf8c4fadb5b40607cf7c"
  "terraform-provider-logtail|https://github.com/BetterStackHQ/terraform-provider-logtail.git|62101342cd516c9cbfb9ddc7c52dc451ca71e9fc"
)

for entry in "${repos[@]}"; do
  IFS="|" read -r name url commit <<<"$entry"
  dir="$refs/$name"
  if [ ! -d "$dir/.git" ]; then
    echo "==> cloning $name"
    git clone --quiet --filter=blob:none "$url" "$dir"
  fi
  if [ "$(git -C "$dir" rev-parse HEAD)" != "$commit" ]; then
    echo "==> $name @ ${commit:0:8}"
    git -C "$dir" fetch --quiet origin "$commit" 2>/dev/null || git -C "$dir" fetch --quiet origin
    git -C "$dir" -c advice.detachedHead=false checkout --quiet "$commit"
  else
    echo "==> $name @ ${commit:0:8} (up to date)"
  fi
done

# Better Stack's OpenAPI 3.1 documents. These track `latest`, so compare the
# download with the pinned copy in spec/openapi before regenerating anything.
openapi="$refs/betterstack-openapi"
mkdir -p "$openapi"
for name in incidents telemetry errors; do
  echo "==> openapi/$name.json"
  curl --fail --silent --show-error --location \
    --output "$openapi/$name.json.tmp" \
    "https://betterstack.com/openapi/latest/$name.json"
  mv "$openapi/$name.json.tmp" "$openapi/$name.json"
  if ! cmp -s "$openapi/$name.json" "$repo_root/spec/openapi/$name.json" 2>/dev/null; then
    echo "    note: differs from the pinned spec/openapi/$name.json"
  fi
done

echo "refs ready in $refs"
