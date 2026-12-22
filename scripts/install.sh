#!/bin/sh
# Everything runs from main on the last line, whose braces must be closed, so
# a download that breaks off in `curl | sh` runs nothing.
main() {
set -eu

REPO_BASE='https://github.com/stainless-code/codemap/releases/download'
LATEST_URL='https://github.com/stainless-code/codemap/releases/latest'
TAG_PREFIX='@stainless-code/codemap@'
CHECKSUMS='checksums.txt'
ARCHIVE_TEMPLATE='codemap_{version}_{goos}_{goarch}.tar.gz'
MEMBERS='codemap LICENSE README.md lib'
RELEASED_PLATFORMS='darwin/arm64 darwin/amd64 linux/amd64 linux/arm64'
BINARY='codemap'
MARKER='# codemap installer'
MODE=install; ARCHIVE=''; TMP=''; STAGE=''; TRASH=''
PROFILE_TMP=''; RECEIPT_TMP=''; PROFILE_MSG=''; LINK_TMP=''; TARGET_DIR=''; PATH_LINE_ADDED=0

die() { echo "install: $*" >&2; exit 1; }
# shellcheck disable=SC2329
roll_back() {
  if [ -d "$TRASH" ]; then
    rm -rf "$TARGET_DIR"; mv "$TRASH" "$TARGET_DIR"
  elif [ -z "$TRASH" ]; then
    # The switch is done when the link names the new folder. Then keep it.
    [ "$(readlink "$INSTALL/$BINARY" 2>/dev/null)" != "versions/$VERSION/$BINARY" ] || return 0
    rm -rf "$TARGET_DIR"
  fi
  if [ -e "$RECEIPT_TMP" ]; then :
  elif [ -f "$TMP/old-receipt" ]; then cat "$TMP/old-receipt" > "$RECEIPT"
  else rm -f "$RECEIPT"; fi
  [ "$PATH_LINE_ADDED" = 0 ] || ( remove_path_line "$PROFILE" ) >&2
}
# shellcheck disable=SC2329
cleanup() {
  trap - 0 1 2 15
  set +e
  [ -z "$LINK_TMP" ] || rm -f "$LINK_TMP"
  [ -z "$STAGE" ] || rm -rf "$STAGE"
  [ -z "$TARGET_DIR" ] || roll_back
  [ -z "$TMP" ] || rm -rf "$TMP"
  [ -z "$PROFILE_TMP" ] || rm -f "$PROFILE_TMP"
  [ -z "$RECEIPT_TMP" ] || rm -f "$RECEIPT_TMP"
}
trap cleanup 0
trap 'cleanup; exit 1' 1 2 15
ensure_tmp() {
  if [ -z "$TMP" ]; then
    TMP="$(mktemp -d "${TMPDIR:-/tmp}/codemap-install.XXXXXX")" || die "cannot create a temp dir"
  fi
}
next_step() { echo "Next: open a new shell, go to your project and run: codemap agents init"; }
usage() {
  cat <<EOF
usage: install.sh [ARCHIVE] [--no-modify-path] [--uninstall] [--help]

  (no args)         install the latest release for this OS/arch
  ARCHIVE           install a local codemap_<version>_<os>_<arch>.tar.gz
                    (with a sibling checksums.txt)
  --uninstall       remove what this script installed and the marked PATH line
  --no-modify-path  never edit shell config (same: CODEMAP_NO_MODIFY_PATH=1)
  --help            this text
  CODEMAP_VERSION (default latest), CODEMAP_INSTALL (~/.codemap-cli),
  CODEMAP_DOWNLOAD_URL (release download base)
EOF
}

NO_MODIFY_PATH=0; [ "${CODEMAP_NO_MODIFY_PATH:-0}" = 1 ] && NO_MODIFY_PATH=1
while [ $# -gt 0 ]; do
  case "$1" in
    --no-modify-path) NO_MODIFY_PATH=1 ;;
    --uninstall) MODE=uninstall ;;
    -h|--help) usage; exit 0 ;;
    -*) die "unknown flag: $1 (see --help)" ;;
    *) [ -z "$ARCHIVE" ] || die "unexpected argument: $1"; ARCHIVE="$1" ;;
  esac
  shift
done
[ -n "${HOME:-}" ] || die "HOME is unset"
INSTALL="${CODEMAP_INSTALL:-$HOME/.codemap-cli}"
case "$INSTALL" in
  /*) ;;
  *) die "CODEMAP_INSTALL must be an absolute path (got $INSTALL)" ;;
esac
case "/$INSTALL/" in
  */../*) die "CODEMAP_INSTALL must not contain .. (got $INSTALL)" ;;
esac
[ "$INSTALL" != / ] || die "refusing to install into /"
RECEIPT="$INSTALL/.codemap-installer"

profile_path() {
  case "$(basename "${SHELL:-sh}")" in
    zsh) PROFILE="${ZDOTDIR:-$HOME}/.zshrc" ;;
    bash) if [ -f "$HOME/.bashrc" ]; then PROFILE="$HOME/.bashrc"
          elif [ -f "$HOME/.bash_profile" ]; then PROFILE="$HOME/.bash_profile"
          else PROFILE="$HOME/.bashrc"; fi ;;
    *) PROFILE="$HOME/.profile" ;;
  esac
}
path_line() {
  # shellcheck disable=SC2016
  printf 'export PATH="%s:$PATH" %s\n' \
    "$(printf '%s' "$INSTALL" | sed -e 's/[\\"$`]/\\&/g')" "$MARKER"
}
fail_profile() {
  rm -f "$PROFILE_TMP"; PROFILE_TMP=''
  die "could not replace $1 safely; profile unchanged"
}
resolve_link() {
  p="$1"; hops=0
  while [ -L "$p" ]; do
    hops=$((hops + 1)); [ "$hops" -le 40 ] || return 1
    t="$(readlink "$p")" || return 1
    case "$t" in
      /*) p="$t" ;;
      *) p="$(dirname "$p")/$t" ;;
    esac
  done
  printf '%s' "$p"
}
safe_replace_profile() {
  eff="$(resolve_link "$1")" || die "cannot resolve $1; profile unchanged"
  dir="$(dirname "$eff")"
  [ -d "$dir" ] && [ -w "$dir" ] || die "cannot write a new profile next to $eff; profile unchanged"
  tmp_new="$(mktemp "$dir/.codemap-profile.XXXXXX")" || die "cannot create a new profile next to $eff; profile unchanged"
  PROFILE_TMP="$tmp_new"
  if [ -f "$eff" ]; then
    mode="$(stat -c '%a' "$eff" 2>/dev/null || stat -f '%Lp' "$eff" 2>/dev/null || true)"
    [ -z "$mode" ] || chmod "$mode" "$tmp_new" || fail_profile "$eff"
    uid="$(stat -c '%u' "$eff" 2>/dev/null || stat -f '%u' "$eff" 2>/dev/null || true)"
    if [ -n "$uid" ] && [ "$uid" != "$(id -u)" ]; then chown "$uid" "$tmp_new" 2>/dev/null || true; fi
  else
    chmod 644 "$tmp_new" || fail_profile "$eff"
  fi
  cat "$2" > "$tmp_new" || fail_profile "$eff"
  cmp -s "$tmp_new" "$2" || fail_profile "$eff"
  mv "$tmp_new" "$eff" || fail_profile "$eff"
  PROFILE_TMP=''
}
remove_path_line() {
  line="$(path_line)"
  for PROFILE in "$@"; do
    [ -f "$PROFILE" ] || continue
    grep -Fxq "$line" "$PROFILE" || continue
    set +e; grep -Fvx "$line" "$PROFILE" > "$TMP/pruned-profile"; rc=$?; set -e
    [ "$rc" -le 1 ] || die "could not read $PROFILE; profile unchanged"
    safe_replace_profile "$PROFILE" "$TMP/pruned-profile"
    echo "install: removed the marked PATH line from $PROFILE"
  done
}

uninstall() {
  ensure_tmp
  [ "$NO_MODIFY_PATH" = 1 ] || remove_path_line "${ZDOTDIR:-$HOME}/.zshrc" "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile"
  if [ ! -f "$RECEIPT" ]; then
    if [ -e "$INSTALL/$BINARY" ] || [ -L "$INSTALL/$BINARY" ]; then
      die "refusing to remove $INSTALL/$BINARY: no installer receipt (not installed by this script)"
    fi
    echo "install: nothing to uninstall in $INSTALL"
    return 0
  fi
  if [ -L "$INSTALL/$BINARY" ]; then
    link_target="$(readlink "$INSTALL/$BINARY")"
    case "$link_target" in
      versions/*/codemap) ;;
      "$INSTALL"/versions/*/codemap) ;;
      *) die "refusing to remove $INSTALL/$BINARY: it does not point into $INSTALL/versions (not installed by this script)" ;;
    esac
  elif [ -e "$INSTALL/$BINARY" ]; then
    die "refusing to remove $INSTALL/$BINARY: not a link into $INSTALL/versions (not installed by this script)"
  fi
  rm -f "$INSTALL/$BINARY" "$RECEIPT" "$INSTALL"/.codemap-link.*
  if [ -d "$INSTALL/versions" ]; then
    for version_dir in "$INSTALL"/versions/*; do
      [ -d "$version_dir" ] || continue
      [ -f "$version_dir/.codemap-installer" ] || continue
      rm -rf "$version_dir"
    done
    rm -rf "$INSTALL"/versions/.stage.* "$INSTALL"/versions/.old.*
    rmdir "$INSTALL/versions" 2>/dev/null || true
  fi
  rmdir "$INSTALL" 2>/dev/null || true
  echo "install: removed $INSTALL/$BINARY"
  return 0
}
[ "$MODE" = uninstall ] && { uninstall; exit 0; }

os_raw="$(uname -s)"; machine="$(uname -m)"
case "$os_raw" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  MINGW*|MSYS*|CYGWIN*) die "no standalone archive for Windows shells yet; install with npm install -g @stainless-code/codemap" ;;
  *) die "no standalone archive for $os_raw yet; install with npm install -g @stainless-code/codemap" ;;
esac
case "$machine" in
  x86_64|amd64) arch=amd64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) die "no standalone archive for $os/$machine yet; install with npm install -g @stainless-code/codemap" ;;
esac
if [ "$os" = darwin ] && [ "$arch" = amd64 ] && command -v sysctl >/dev/null 2>&1 \
  && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
  arch=arm64
  echo "install: running under Rosetta 2; installing the native darwin/arm64 build" >&2
fi
if [ "$os" = linux ]; then
  # A glibc system can have the musl loader too (musl-tools), so ask ldd first.
  case "$(ldd --version 2>&1 || true)" in
    *musl*) musl=1 ;;
    *GNU*|*GLIBC*|*glibc*) musl=0 ;;
    *) musl=0; for f in /lib/ld-musl-*.so.1; do [ ! -e "$f" ] || musl=1; done ;;
  esac
  [ "$musl" = 0 ] || die "no standalone archive for musl Linux (the bundled Node needs glibc); install with npm install -g @stainless-code/codemap"
fi
case " $RELEASED_PLATFORMS " in
  *" $os/$arch "*) ;;
  *) die "no standalone archive for $os/$arch yet; install with npm install -g @stainless-code/codemap" ;;
esac

if command -v shasum >/dev/null 2>&1; then
  sha256_of() { shasum -a 256 "$1"; }
elif command -v sha256sum >/dev/null 2>&1; then
  sha256_of() { sha256sum "$1"; }
else
  die "need shasum or sha256sum to verify the download; nothing installed"
fi
command -v tar >/dev/null 2>&1 || die "need tar to unpack the archive; nothing installed"
command -v find >/dev/null 2>&1 || die "need find to check the archive; nothing installed"
command -v cmp >/dev/null 2>&1 || die "need cmp to write profiles safely; nothing installed"

validate_version() {
  case "$VERSION" in
    ''|[!0-9]*|*[!0-9A-Za-z.+-]*) die "bad version: $VERSION (use X.Y.Z)" ;;
  esac
}
build_archive_name() {
  printf '%s' "$ARCHIVE_TEMPLATE" \
    | sed -e "s/{version}/$VERSION/g" -e "s/{goos}/$os/g" -e "s/{goarch}/$arch/g"
}
FETCH_HTTP=''
FETCH_REASON=''
fetch_file() {
  FETCH_HTTP=''
  FETCH_REASON=''
  fetch_out="$(curl -sSL -o "$2" -w '\n__CM_HTTP__%{http_code}' "$1" 2>&1)" && fetch_ok=1 || fetch_ok=0
  case "$fetch_out" in
    *__CM_HTTP__*)
      FETCH_HTTP="${fetch_out##*__CM_HTTP__}"
      FETCH_REASON="$(printf '%s' "${fetch_out%__CM_HTTP__*}" | tr '\n' ' ' | sed -e 's/  */ /g' -e 's/^ //' -e 's/ $//')"
      ;;
    *) FETCH_REASON="$(printf '%s' "$fetch_out" | tr '\n' ' ' | sed -e 's/  */ /g' -e 's/^ //' -e 's/ $//')" ;;
  esac
  [ "$fetch_ok" = 1 ] || return 1
  # curl's exit code decides; the status only explains a failure. file://
  # transfers report 000 although they succeed.
  case "$FETCH_HTTP" in 2*|000) return 0 ;; *) return 1 ;; esac
}
die_download_failed() {
  # $1 = url that failed, $2 = message for a true 404 response
  if [ "$FETCH_HTTP" = 404 ]; then
    die "$2"
  fi
  if [ -n "$FETCH_REASON" ]; then
    detail=" ($FETCH_REASON)"
  elif [ -n "$FETCH_HTTP" ] && [ "$FETCH_HTTP" != 000 ]; then
    detail=" (HTTP $FETCH_HTTP)"
  else
    detail=''
  fi
  die "download failed: $1$detail; install with npm: npm install -g @stainless-code/codemap"
}

if [ -n "$ARCHIVE" ]; then
  [ -f "$ARCHIVE" ] || die "no such archive: $ARCHIVE"
  archive_dir="$(CDPATH='' cd -- "$(dirname -- "$ARCHIVE")" && pwd)"
  archive_name="$(basename "$ARCHIVE")"
  case "$archive_name" in
    codemap_*.tar.gz) ;;
    *) die "local archives must be named codemap_<version>_<os>_<arch>.tar.gz (got $archive_name)" ;;
  esac
  VERSION="${archive_name#codemap_}"; VERSION="${VERSION%%_*}"
  validate_version
  expected_name="$(build_archive_name)"
  [ "$archive_name" = "$expected_name" ] \
    || die "$archive_name is not the $os/$arch build (expected $expected_name)"
else
  command -v curl >/dev/null 2>&1 || die "network installs need curl (or pass a local archive)"
  base="${CODEMAP_DOWNLOAD_URL:-$REPO_BASE}"; base="${base%/}"
  VERSION="${CODEMAP_VERSION:-latest}"
  if [ "$VERSION" = latest ]; then
    latest_url="$LATEST_URL"; [ "$base" = "$REPO_BASE" ] || latest_url="$base/latest"
    FETCH_HTTP=''
    FETCH_REASON=''
    ensure_tmp
    latest_err="$(mktemp "$TMP/codemap-latest.XXXXXX")" || die "could not create a temp file"
    latest_out="$(curl -sSLI -o /dev/null -w '%{url_effective}\n__CM_HTTP__%{http_code}' "$latest_url" 2>"$latest_err")" && latest_ok=1 || latest_ok=0
    FETCH_REASON="$(tr '\n' ' ' < "$latest_err" | sed -e 's/  */ /g' -e 's/^ //' -e 's/ $//')"
    rm -f "$latest_err"
    case "$latest_out" in
      *__CM_HTTP__*)
        FETCH_HTTP="${latest_out##*__CM_HTTP__}"
        effective="$(printf '%s' "${latest_out%__CM_HTTP__*}")"
        ;;
      *) effective='' ;;
    esac
    if [ "$latest_ok" != 1 ]; then
      die_download_failed "$latest_url" "no standalone archive for codemap (latest release) yet; install with npm: npm install -g @stainless-code/codemap"
    fi
    case "$FETCH_HTTP" in
      2*|000) ;;
      *) die_download_failed "$latest_url" "no standalone archive for codemap (latest release) yet; install with npm: npm install -g @stainless-code/codemap" ;;
    esac
    effective="$(printf '%s' "$effective" | sed 's:/*$::')"
    segment="${effective##*/}"
    segment="$(printf '%s' "$segment" | sed -e 's/%2f/\//g' -e 's/%2F/\//g' -e 's/%40/@/g')"
    case "$segment" in
      *"@"*) VERSION="${segment##*@}" ;;
      *) die "could not parse a version from the latest release redirect: $effective" ;;
    esac
  fi
  VERSION="${VERSION#v}"
  validate_version
  archive_name="$(build_archive_name)"
fi

ensure_tmp
if [ -n "$ARCHIVE" ]; then
  archive_path="$archive_dir/$archive_name"
  CHECKSUMS_PATH="$archive_dir/$CHECKSUMS"
else
  archive_path="$TMP/$archive_name"
  CHECKSUMS_PATH="$TMP/$CHECKSUMS"
  echo "install: downloading codemap $VERSION ($os/$arch)" >&2
  fetch_file "$base/$TAG_PREFIX$VERSION/$archive_name" "$archive_path" \
    || die_download_failed "$base/$TAG_PREFIX$VERSION/$archive_name" "no standalone archive for codemap $VERSION ($os/$arch) yet; install with npm: npm install -g @stainless-code/codemap"
  fetch_file "$base/$TAG_PREFIX$VERSION/$CHECKSUMS" "$CHECKSUMS_PATH" \
    || die_download_failed "$base/$TAG_PREFIX$VERSION/$CHECKSUMS" "no standalone archive for codemap $VERSION ($os/$arch) yet; install with npm: npm install -g @stainless-code/codemap"
fi

[ -f "$CHECKSUMS_PATH" ] || die "missing $CHECKSUMS beside the archive; nothing installed"
expected_checksum="$(awk -v f="$archive_name" '$2 == f { print $1; exit }' "$CHECKSUMS_PATH")"
[ -n "$expected_checksum" ] || die "$CHECKSUMS has no entry for $archive_name; nothing installed"
actual_checksum="$(sha256_of "$archive_path" | awk '{ print $1 }')"
[ "$actual_checksum" = "$expected_checksum" ] \
  || die "SHA-256 mismatch for $archive_name (expected $expected_checksum, got $actual_checksum); nothing installed"

tar -tzf "$archive_path" > "$TMP/members" 2>/dev/null \
  || die "not a valid tar.gz archive: $archive_name"
SEEN=''
while IFS= read -r member || [ -n "$member" ]; do
  case "$member" in
    /*|../*|*/../*|*/..|..|'') die "archive member escapes the install folder: $member" ;;
  esac
  top="${member%%/*}"
  case " $MEMBERS " in
    *" ${top%% *} "*) [ "$top" = "${top%% *}" ] || die "archive has unexpected member: $member" ;;
    *) die "archive has unexpected member: $member" ;;
  esac
  case " $SEEN " in
    *" $top "*) ;;
    *) SEEN="$SEEN $top" ;;
  esac
done < "$TMP/members"
for required in $MEMBERS; do
  case " $SEEN " in
    *" $required "*) ;;
    *) die "archive does not contain $required" ;;
  esac
done

existing="$(readlink "$INSTALL/$BINARY" 2>/dev/null || true)"
if [ -e "$INSTALL/$BINARY" ] || [ -n "$existing" ]; then
  case "$existing" in versions/*/"$BINARY") ;; *) die "$INSTALL/$BINARY exists and was not installed by this script; remove it or set CODEMAP_INSTALL to another folder" ;; esac
fi
mkdir -p "$INSTALL/versions" || die "cannot create $INSTALL/versions; old version kept"
[ -w "$INSTALL/versions" ] || die "$INSTALL/versions is not writable (set CODEMAP_INSTALL; no root needed); old version kept"
for stale in "$INSTALL"/versions/.stage.* "$INSTALL"/versions/.old.*; do
  [ -d "$stale" ] || continue
  rm -rf "$stale" || die "could not remove stale staging folder $stale; old version kept"
done
STAGE="$(mktemp -d "$INSTALL/versions/.stage.XXXXXX")" || die "cannot stage in $INSTALL/versions; old version kept"
tar -xzf "$archive_path" -C "$STAGE" 2>/dev/null \
  || die "could not extract $archive_name; nothing installed"
bad="$(find "$STAGE" ! -type f ! -type d -print)" || die "could not check the extracted archive; nothing installed"
[ -z "$bad" ] || die "archive contains a link or a special file; nothing installed"
bad="$(find "$STAGE" -type f -links +1 -print)" || die "could not check the extracted archive; nothing installed"
[ -z "$bad" ] || die "archive contains a file with hard links; nothing installed"
[ -f "$STAGE/$BINARY" ] && [ ! -L "$STAGE/$BINARY" ] \
  || die "extracted $BINARY is not a regular file; nothing installed"
[ -d "$STAGE/lib" ] && [ ! -L "$STAGE/lib" ] \
  || die "extracted lib is not a directory; nothing installed"
chmod 0755 "$STAGE/$BINARY"
printf '%s\n' "{\"binary\":\"codemap\",\"version\":\"$VERSION\",\"installed_by\":\"install.sh\"}" > "$STAGE/.codemap-installer"
sync 2>/dev/null || true
reported="$("$STAGE/$BINARY" --version 2>/dev/null)" \
  || die "staged codemap $VERSION does not answer --version; nothing installed and the old version is kept"
[ -n "$reported" ] || die "staged codemap $VERSION does not answer --version; nothing installed and the old version is kept"
[ "$reported" = "$VERSION" ] \
  || die "staged codemap reports version $reported, expected $VERSION; nothing installed and the old version is kept"

printf '%s\n' "{\"binary\":\"codemap\",\"version\":\"$VERSION\",\"installed_by\":\"install.sh\"}" > "$TMP/receipt-content"
RECEIPT_TMP="$(mktemp "$INSTALL/.codemap-receipt.XXXXXX")" || die "cannot write $RECEIPT; old version kept"
cat "$TMP/receipt-content" > "$RECEIPT_TMP" || die "cannot write $RECEIPT; old version kept"
cmp -s "$RECEIPT_TMP" "$TMP/receipt-content" || die "new receipt next to $RECEIPT is incomplete; old version kept"

update_profile() {
  if [ "$NO_MODIFY_PATH" = 1 ]; then
    if [ "${CODEMAP_NO_MODIFY_PATH:-0}" = 1 ]; then knob='CODEMAP_NO_MODIFY_PATH'; else knob='--no-modify-path'; fi
    PROFILE_MSG="install: PATH not modified ($knob). Add: export PATH=\"$INSTALL:\$PATH\""
    return
  fi
  case ":$PATH:" in
    *":$INSTALL:"*) PROFILE_MSG="install: $INSTALL is already on PATH"; return ;;
  esac
  if [ "$(basename "${SHELL:-sh}")" = fish ]; then
    PROFILE_MSG="install: PATH not modified for fish. Run: fish_add_path \"$INSTALL\""
    return
  fi
  profile_path
  if [ -f "$PROFILE" ] && grep -Fxq "$(path_line)" "$PROFILE"; then
    PROFILE_MSG="install: $PROFILE already adds $INSTALL to PATH"
    return
  fi
  : > "$TMP/new-profile"
  if [ -f "$PROFILE" ]; then
    cat "$PROFILE" > "$TMP/new-profile" || die "could not read $PROFILE; profile unchanged and old version kept"
    if [ -s "$PROFILE" ] && [ -n "$(tail -c 1 "$PROFILE")" ]; then echo >> "$TMP/new-profile"; fi
  fi
  path_line >> "$TMP/new-profile" || die "could not prepare the new $PROFILE; profile unchanged and old version kept"
  PATH_LINE_ADDED=1
  safe_replace_profile "$PROFILE" "$TMP/new-profile"
  PROFILE_MSG="install: appended $INSTALL to PATH in $PROFILE (restart your shell)"
}

# From here to the switch, cleanup undoes every step.
previous_target="$(readlink "$INSTALL/$BINARY" 2>/dev/null || true)"
previous="${previous_target%/"$BINARY"}"; previous="${previous##*/}"
if [ -f "$RECEIPT" ]; then cp "$RECEIPT" "$TMP/old-receipt" || die "could not read $RECEIPT; old version kept"; fi
TARGET_DIR="$INSTALL/versions/$VERSION"
if [ -e "$TARGET_DIR" ]; then
  rm -rf "$INSTALL/versions/.old.$$"; TRASH="$INSTALL/versions/.old.$$"
  mv "$TARGET_DIR" "$TRASH" || die "could not set aside the existing $VERSION folder; the old version is untouched"
fi
mv "$STAGE" "$TARGET_DIR" || die "could not move the staged folder into place; the old version is kept"
STAGE=''
LINK_TMP="$INSTALL/.codemap-link.$$"; rm -f "$LINK_TMP"
ln -s "versions/$VERSION/$BINARY" "$LINK_TMP" || die "could not create the $BINARY link in $INSTALL; old version kept"
mv "$RECEIPT_TMP" "$RECEIPT" || die "could not write $RECEIPT; old version kept"
RECEIPT_TMP=''
update_profile
mv -f "$LINK_TMP" "$INSTALL/$BINARY" || die "could not switch $INSTALL/$BINARY to version $VERSION; old version kept"
TARGET_DIR=''; LINK_TMP=''
if [ -n "$TRASH" ]; then rm -rf "$TRASH" || true; TRASH=''; fi
if [ -n "$previous" ] && [ "$previous" != "$VERSION" ]; then
  for version_dir in "$INSTALL"/versions/*; do
    case "${version_dir##*/}" in "$VERSION"|"$previous") continue ;; esac
    [ ! -f "$version_dir/.codemap-installer" ] || rm -rf "$version_dir" || true
  done
fi
echo "install: installed codemap $VERSION to $INSTALL/$BINARY (SHA-256 verified; reports $reported)"
echo "$PROFILE_MSG"
next_step
exit 0
}

{ main "$@"; }
