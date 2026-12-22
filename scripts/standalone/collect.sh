#!/bin/sh
set -eu

fail() {
  echo "collect: $*" >&2
  exit 1
}

[ $# -eq 2 ] && [ -d "$1" ] || fail "usage: collect.sh <build-results-dir> <release-assets-dir>"
root=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$2"

version=$(jq -r .version "$root/package.json")
checksums=$(jq -r .checksums "$root/release/contract.json")
cat "$1"/*/"$checksums" | sort -k 2 >"$2/$checksums"

expected=$(jq -r --arg version "$version" '[.archives[].file | split("{version}") | join($version)] | sort[]' "$root/release/contract.json")
listed=$(awk '{ print $2 }' "$2/$checksums" | LC_ALL=C sort)
[ "$listed" = "$expected" ] || fail "archives do not match release/contract.json: $listed"
for file in $expected; do cp "$1"/*/"$file" "$2"; done
(cd "$2" && shasum -a 256 -c "$checksums") || fail "checksum mismatch"
