#!/bin/sh
# Starts a program once: its version, a full index of a small project, one question.
set -eu

fail() {
  echo "smoke: $*" >&2
  exit 1
}

[ $# -ge 2 ] || fail "usage: smoke.sh <version> <command> [<arguments>]"
version=$1
shift

reported=$("$@" --version)
[ "$reported" = "$version" ] || fail "expected version $version, got $reported"

project=$(mktemp -d "${TMPDIR:-/tmp}/codemap-smoke.XXXXXX")
trap 'rm -rf "${project:?}"' EXIT
# External: a program for Windows doesn't know the folders of Git Bash.
if command -v cygpath >/dev/null; then project=$(cygpath -m "$project"); fi
mkdir "$project/src"
printf 'export function f1() { return 1; }\n' >"$project/src/f1.ts"
i=2
while [ "$i" -le 40 ]; do
  printf 'import { f%s } from "./f%s";\n/** 😀 é */ export function f%s() { return f%s(); }\n' \
    "$((i - 1))" "$((i - 1))" "$i" "$((i - 1))" >"$project/src/f$i.ts"
  i=$((i + 1))
done
printf ':root { --accent: red; }\n.card { color: var(--accent); }\n' >"$project/src/card.css"

export CODEMAP_ROOT="$project"
"$@" --full
counts=$("$@" query --json "SELECT
  (SELECT COUNT(*) FROM files) AS files,
  (SELECT COUNT(*) FROM symbols) AS symbols,
  (SELECT COUNT(*) FROM dependencies) AS dependencies,
  (SELECT COUNT(*) FROM calls) AS calls,
  (SELECT COUNT(*) FROM css_variables) AS css_variables,
  (SELECT content_hash FROM files WHERE path = 'src/card.css') AS hash")
hash=85770e65c2a83b616ec8e406dcfe6b8ffe8a63fa5842c3ba7c8d2877812f479e
expected="[{\"files\":41,\"symbols\":40,\"dependencies\":39,\"calls\":39,\"css_variables\":1,\"hash\":\"$hash\"}]"
[ "$counts" = "$expected" ] || fail "expected $expected, got $counts"
echo "smoke: $reported starts, indexes and answers"
