#!/usr/bin/env bash
# Builds the program of one platform as a release does it.
set -euo pipefail

[ $# -eq 1 ] || { echo "usage: npm/build.sh <target>" >&2; exit 1; }
target=$1
cd "$(dirname "$0")/../rust"

zig=$(jq -r --arg target "$target" '.[] | select(.target == $target) | .zig // empty' ../npm/platforms.json)
variable=${target//-/_}
linker="CARGO_TARGET_$(tr '[:lower:]' '[:upper:]' <<<"$variable")_LINKER"
flags="${linker%_LINKER}_RUSTFLAGS"

case $target in
  *android*)
    # Android 7, the oldest one that Termux supports.
    tools=$(echo "${ANDROID_NDK_HOME:?has to be the folder of the Android NDK}"/toolchains/llvm/prebuilt/*/bin)
    clang="$tools/${target/armv7-/armv7a-}24-clang"
    export "$linker=$clang" "CC_$variable=$clang" "AR_$variable=$tools/llvm-ar"
    # Newer devices have pages of 16 KB. From NDK 28 on, this is the default.
    [ "$target" != aarch64-linux-android ] || export "$flags=-Clink-arg=-Wl,-z,max-page-size=16384"
    ;;
  *ohos)
    native=${OHOS_SDK_NATIVE:?has to be the folder "native" of the OpenHarmony SDK}
    system="--target=aarch64-linux-ohos --sysroot=$native/sysroot"
    export "$linker=$native/llvm/bin/clang" "CC_$variable=$native/llvm/bin/clang"
    export "AR_$variable=$native/llvm/bin/llvm-ar" "CFLAGS_$variable=$system"
    export "$flags=-Clink-arg=${system/ / -Clink-arg=}"
    ;;
esac

build=(build)
[ -z "$zig" ] || build=(zigbuild)
cargo "${build[@]}" --release --locked --package codemap --target "${zig:-$target}"
