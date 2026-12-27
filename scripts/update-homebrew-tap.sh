#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

VERSION="${VERSION:-}"
TAP_REMOTE_URL="${TAP_REMOTE_URL:-https://github.com/stainless-code/homebrew-tap.git}"
TAP_BRANCH="${TAP_BRANCH:-main}"
FORMULA_PATH="${FORMULA_PATH:-Formula/codemap.rb}"
NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmjs.org}"
WAIT_TIMEOUT_SECONDS="${WAIT_TIMEOUT_SECONDS:-1200}"
POLL_INTERVAL_SECONDS="${POLL_INTERVAL_SECONDS:-60}"

WORK_DIR=""
cleanup() {
  if [ -n "$WORK_DIR" ]; then rm -rf "$WORK_DIR"; fi
}
trap cleanup EXIT

die() {
  echo "update-homebrew-tap: $*" >&2
  exit 1
}

[ -n "$VERSION" ] || die "VERSION is not set; pass the published codemap version to update the tap for"

case "$TAP_REMOTE_URL" in
  https://*)
    if [ -z "${TAP_GITHUB_TOKEN:-}" ]; then
      echo "::notice::TAP_GITHUB_TOKEN is not set; skipping Homebrew tap update for codemap $VERSION"
      exit 0
    fi
    ;;
esac

REGISTRY_BASE="${NPM_REGISTRY%/}"
TARBALL_URL="$REGISTRY_BASE/@stainless-code/codemap/-/codemap-${VERSION}.tgz"

CHECKOUT_VERSION="$(node -p 'require(process.argv[1]).version' "$ROOT/package.json")"

wait_deadline=$((SECONDS + WAIT_TIMEOUT_SECONDS))
until status="$(curl -sSfIL --max-time 15 -o /dev/null -w '%{http_code}' "$TARBALL_URL")"; do
  # External: npm lists a new version only minutes after it accepted it, so a
  # missing version is wrong only when it isn't the one of this release.
  if [ "$status" = 404 ] && [ "$VERSION" != "$CHECKOUT_VERSION" ]; then
    die "codemap $VERSION doesn't exist: $TARBALL_URL is missing, and this checkout releases $CHECKOUT_VERSION"
  fi
  if [ "$SECONDS" -ge "$wait_deadline" ]; then
    die "timed out after ${WAIT_TIMEOUT_SECONDS}s waiting for the npm tarball at $TARBALL_URL"
  fi
  echo "update-homebrew-tap: waiting for npm to serve codemap $VERSION, ${SECONDS}s of at most ${WAIT_TIMEOUT_SECONDS}s"
  sleep "$POLL_INTERVAL_SECONDS"
done
echo "update-homebrew-tap: npm tarball for codemap $VERSION is available at $TARBALL_URL"

WORK_DIR="$(mktemp -d)"
GENERATED="$WORK_DIR/codemap.rb"
node "$ROOT/scripts/generate-formula.mjs" \
  --version "$VERSION" \
  --registry "$REGISTRY_BASE" \
  --out "$GENERATED"

# The token reaches git through a credential helper configured in the
# environment, so it never appears in a URL, argv, or file.
git_tap() {
  case "$TAP_REMOTE_URL" in
    https://*)
      local count="${GIT_CONFIG_COUNT:-0}"
      env GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 \
        GIT_CONFIG_COUNT=$((count + 2)) \
        "GIT_CONFIG_KEY_${count}=credential.helper" \
        "GIT_CONFIG_VALUE_${count}=" \
        "GIT_CONFIG_KEY_$((count + 1))=credential.helper" \
        "GIT_CONFIG_VALUE_$((count + 1))=!sh -c 'grep -xF host=github.com >/dev/null && test \"\$1\" = get && echo username=x-access-token && echo \"password=\$TAP_GITHUB_TOKEN\"' tap-helper" \
        git "$@"
      ;;
    *)
      env GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 git "$@"
      ;;
  esac
}

TAP_DIR="$WORK_DIR/tap"
git_tap clone --quiet "$TAP_REMOTE_URL" "$TAP_DIR"
# Saved in the clone, because the rebase below needs an identity too.
git_tap -C "$TAP_DIR" config user.name "codemap-release"
git_tap -C "$TAP_DIR" config user.email "codemap-release@users.noreply.github.com"

if [ -f "$TAP_DIR/$FORMULA_PATH" ] && cmp -s "$GENERATED" "$TAP_DIR/$FORMULA_PATH"; then
  echo "update-homebrew-tap: tap already carries the codemap $VERSION formula; nothing to push"
  exit 0
fi

mkdir -p "$TAP_DIR/$(dirname "$FORMULA_PATH")"
cp "$GENERATED" "$TAP_DIR/$FORMULA_PATH"
git_tap -C "$TAP_DIR" add "$FORMULA_PATH"
git_tap -C "$TAP_DIR" commit --quiet -m "codemap ${VERSION}"

attempt=1
until git_tap -C "$TAP_DIR" push origin "HEAD:${TAP_BRANCH}"; do
  if [ "$attempt" -ge 3 ]; then
    die "tap push to $TAP_REMOTE_URL still rejected after ${attempt} attempts"
  fi
  attempt=$((attempt + 1))
  git_tap -C "$TAP_DIR" pull --rebase --quiet origin "$TAP_BRANCH"
done

echo "update-homebrew-tap: pushed codemap $VERSION to $TAP_REMOTE_URL ($FORMULA_PATH)"
