#!/bin/sh
set -eu

repository="https://github.com/microsoft/FreeHand"
version="${FREEHAND_VERSION:-latest}"
dir="${FREEHAND_INSTALL_DIR:-${XDG_BIN_HOME:-$HOME/.local/bin}}"
caller_path="$PATH"

fail() {
    echo "error: $*" >&2
    exit 1
}

if [ -n "${FREEHAND_DOWNLOAD_BASE:-}" ]; then
    base="${FREEHAND_DOWNLOAD_BASE%/}"
elif [ "$version" = latest ]; then
    base="$repository/releases/latest/download"
else
    base="$repository/releases/download/v${version#v}"
fi

os="$(uname -s)"
arch="$(uname -m)"
case "$os" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) fail "Freehand runs on Linux and macOS (on Windows, inside WSL2); this machine is $os" ;;
esac
case "$arch" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail "Freehand runs on x64 and arm64 processors; this machine is $arch" ;;
esac
if [ "$os-$arch" = darwin-x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
    arch=arm64
fi
libc=""
if [ "$os" = linux ]; then
    if ldd --version 2>&1 | grep -qi musl || ls /lib/ld-musl-* >/dev/null 2>&1; then
        libc="-musl"
    fi
fi
asset="freehand-$os-$arch$libc"

fetch() {
    case "$1" in
        http://* | https://*)
            if command -v curl >/dev/null 2>&1; then
                curl -fsSL --retry 3 -o "$2" "$1"
            elif command -v wget >/dev/null 2>&1; then
                wget -q -O "$2" "$1"
            else
                fail "neither curl nor wget is available to download Freehand"
            fi ;;
        *) cp "$1" "$2" ;;
    esac
}

sha256() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | cut -d' ' -f1
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$1" | cut -d' ' -f1
    else
        fail "neither sha256sum nor shasum is available to verify the download"
    fi
}

mkdir -p "$dir"
download="$dir/.freehand-download.$$"
sums="$dir/.freehand-sha256sums.$$"
trap 'rm -f "$download" "$sums"' EXIT
trap 'exit 1' HUP INT TERM

echo "Downloading $asset from $base..."
fetch "$base/$asset" "$download" || fail "could not download $base/$asset"
fetch "$base/SHA256SUMS" "$sums" || fail "could not download $base/SHA256SUMS"
expected="$(awk -v name="$asset" '$2 == name { print $1 }' "$sums")"
[ -n "$expected" ] || fail "SHA256SUMS lists no $asset"
[ "$(sha256 "$download")" = "$expected" ] || fail "$asset does not match its checksum in SHA256SUMS"
chmod 755 "$download"
if ! shown="$("$download" --version 2>&1)"; then
    echo "$shown" >&2
    if [ -n "$libc" ]; then
        fail "$asset does not start here; on Alpine, install its C++ runtime first: apk add libstdc++ libgcc"
    fi
    fail "$asset does not start here"
fi
mv -f "$download" "$dir/freehand"

echo
echo "Installed $shown at $dir/freehand. Next:"
case ":$caller_path:" in
    *":$dir:"*) ;;
    *) echo "  export PATH=\"$dir:\$PATH\"   ($dir is not on PATH: add this line to your shell's startup file)" ;;
esac
echo "  freehand login   (Continue with ChatGPT, or an API key: freehand login openai | anthropic)"
echo "  cd your/project && freehand"
