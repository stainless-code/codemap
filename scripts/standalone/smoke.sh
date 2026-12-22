#!/bin/sh
set -eu

fail() {
  echo "smoke: $*" >&2
  exit 1
}

# --no-run: only check the contents, for an archive that was built on another platform.
run=yes
if [ "${1:-}" = --no-run ]; then
  run=no
  shift
fi
[ $# -eq 1 ] && [ -f "$1" ] || fail "usage: smoke.sh [--no-run] <archive.tar.gz> (with the checksums file next to it)"
archive_dir=$(cd "$(dirname "$1")" && pwd)
archive=$(basename "$1")
contract=$(cd "$(dirname "$0")/../../release" && pwd)/contract.json

# Plain images have no JSON parser, so read the contract line by line.
file_template="codemap_{version}_${archive#codemap_*_}"
checksums=$(sed -n 's/^  "checksums": "\(.*\)",$/\1/p' "$contract")
members=$(sed -n "/\"file\": \"$file_template\"/,/}/s/.*\"members\": \[\(.*\)\].*/\1/p" "$contract" |
  tr -d ' "' | tr ',' '\n' | sort)
[ -n "$checksums" ] || fail "no checksums file name in $contract"
[ -n "$members" ] || fail "$archive is not listed in $contract"

work=$(mktemp -d)
trap 'rm -rf "${work:?}"' EXIT

if command -v shasum >/dev/null; then sha256='shasum -a 256'; else sha256=sha256sum; fi
awk -v f="$archive" '$2 == f' "$archive_dir/$checksums" >"$work/expected-checksum"
(cd "$archive_dir" && $sha256 -c "$work/expected-checksum") || fail "checksum mismatch"

tar -tzf "$archive_dir/$archive" >"$work/members"
actual_members=$(sed 's|/.*||' "$work/members" | sort -u)
[ "$actual_members" = "$members" ] || fail "unexpected top-level members: $actual_members"

native_modules=$(grep -c '\.node$' "$work/members")
[ "$native_modules" -eq 4 ] || fail "expected 4 native modules, got $native_modules"

if [ "$run" = no ]; then
  tar -xzf "$archive_dir/$archive" -C "$work" codemap lib/runtime/node
  [ -x "$work/codemap" ] && [ -x "$work/lib/runtime/node" ] || fail "launcher or runtime is not executable"
  echo "smoke: contents of $archive are complete (not run on this platform)"
  exit 0
fi

mkdir "$work/unpacked dir" "$work/home" "$work/bin" "$work/project" "$work/project/src"
tar -xzf "$archive_dir/$archive" -C "$work/unpacked dir"
symlinks=$(find "$work/unpacked dir" -type l)
[ -z "$symlinks" ] || fail "archive contains symlinks: $symlinks"
ln -s "../unpacked dir/codemap" "$work/bin/codemap"

# More than 12 files, so that parsing goes through workers.
i=1
while [ "$i" -le 14 ]; do
  if [ "$i" -gt 1 ]; then
    printf 'import { f%s } from "./f%s";\n' "$((i - 1))" "$((i - 1))"
    printf 'export function f%s() { return f%s(); }\n' "$i" "$((i - 1))"
  else
    printf 'export function f1() { return 1; }\n'
  fi >"$work/project/src/f$i.ts"
  i=$((i + 1))
done
printf ':root { --accent: red; }\n' >"$work/project/src/theme.css"
printf '.card { color: var(--accent); }\n' >"$work/project/src/card.css"

cd "$work/project"
codemap() {
  env -i PATH=/usr/bin:/bin HOME="$work/home" "$work/bin/codemap" "$@"
}

version=$(codemap --version)
[ "$archive" = "$(echo "$file_template" | sed "s/{version}/$version/")" ] ||
  fail "$archive reports version $version"

codemap --full

counts=$(codemap query --json "SELECT
  (SELECT COUNT(*) FROM files) AS files,
  (SELECT COUNT(*) FROM symbols) AS symbols,
  (SELECT COUNT(*) FROM imports) AS imports,
  (SELECT COUNT(*) FROM dependencies) AS dependencies,
  (SELECT COUNT(*) FROM css_variables) AS css_variables,
  (SELECT COUNT(*) FROM css_classes) AS css_classes")
expected='[{"files":16,"symbols":14,"imports":13,"dependencies":13,"css_variables":1,"css_classes":1}]'
[ "$counts" = "$expected" ] || fail "expected $expected, got $counts"

recipe_rows=$(codemap query --recipe files-hashes --json | grep -o '"path":' | wc -l)
[ "$recipe_rows" -eq 16 ] || fail "files-hashes returned $recipe_rows rows, expected 16"

codemap skill >"$work/skill.md"
grep -q '^# Codemap' "$work/skill.md" || fail "codemap skill did not print the skill"

echo "smoke: $archive passed"
