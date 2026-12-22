#!/usr/bin/env bash
# LLMPool single-file desktop builds via Node SEA (Single Executable
# Applications). No Rust, no Electron: the official Node binary for each
# platform gets our bundled app + UI assets injected into it with postject.
#
# Usage:
#   scripts/build-sea.sh                 # all four targets
#   scripts/build-sea.sh linux-x64       # one target
#   scripts/build-sea.sh win-x64 darwin-arm64 darwin-x64
#
# Targets: linux-x64 | win-x64 | darwin-arm64 | darwin-x64
# Output:  dist/llmpool-<platform>[-<arch>][.exe]
#
# Env:
#   NODE_VERSION   Node release to embed (default v24.22.1). The host
#                  `node` generating the SEA blob should be this exact
#                  version; the script warns if it is not.
#   KEEP_TMP=1     Keep dist/.build-tmp (downloads, bundle, blob) for
#                  debugging. Default: removed on exit.
#
# Requirements: bash, curl, tar, unzip (win target is a bare .exe, no
# unzip needed), node + npx (esbuild and postject are fetched via npx).
# macOS targets are ad-hoc re-signed after injection: with `codesign`
# on a Mac host, or with a pinned `rcodesign` download on Linux x64.
# See dist/BUILD.md for the unsigned-binary warnings end users will see.
set -euo pipefail

NODE_VERSION="${NODE_VERSION:-v24.22.1}"
ESBUILD_VERSION="0.28.2"
POSTJECT_VERSION="1.0.0-alpha.6"
RCODESIGN_VERSION="0.29.0"
SEA_FUSE="NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST="$ROOT/dist"
TMP="$DIST/.build-tmp"
mkdir -p "$DIST"
rm -rf "$TMP"
mkdir -p "$TMP"
if [ "${KEEP_TMP:-}" != "1" ]; then
  trap 'rm -rf "$TMP"' EXIT
fi

TARGETS=("$@")
if [ "${#TARGETS[@]}" -eq 0 ]; then
  TARGETS=(linux-x64 win-x64 darwin-arm64 darwin-x64)
fi

HOST_NODE="$(node --version)"
if [ "$HOST_NODE" != "$NODE_VERSION" ]; then
  echo "WARNING: host node is $HOST_NODE but embedding $NODE_VERSION." >&2
  echo "         SEA blobs should be generated with the target Node version." >&2
fi

# --- 1. Bundle ESM -> one CJS file -------------------------------------
# src/catalog.json is imported by providers.js, so esbuild inlines it
# into the bundle. It is ALSO embedded as a SEA asset below, per spec.
echo "==> Bundling src/server.js (esbuild $ESBUILD_VERSION)"
npx -y "esbuild@$ESBUILD_VERSION" "$ROOT/src/server.js" \
  --bundle --platform=node --format=cjs --target=node24 \
  --outfile="$TMP/bundle.cjs"

# --- 2. SEA blob ---------------------------------------------------------
# useCodeCache/useSnapshot MUST stay false: both are architecture
# specific and would break reusing one blob across all four targets.
cat > "$TMP/sea-config.json" <<EOF
{
  "main": "$TMP/bundle.cjs",
  "output": "$TMP/sea-prep.blob",
  "disableExperimentalSEAWarning": true,
  "useSnapshot": false,
  "useCodeCache": false,
  "assets": {
    "public/index.html": "$ROOT/public/index.html",
    "assets/logo.svg": "$ROOT/assets/logo.svg",
    "assets/logo-512.png": "$ROOT/assets/logo-512.png",
    "assets/logo-180.png": "$ROOT/assets/logo-180.png",
    "assets/favicon.ico": "$ROOT/assets/favicon.ico",
    "src/catalog.json": "$ROOT/src/catalog.json"
  }
}
EOF
echo "==> Generating SEA blob (node $HOST_NODE)"
node --experimental-sea-config "$TMP/sea-config.json"

# --- helpers -------------------------------------------------------------
echo "==> Fetching SHASUMS256.txt for $NODE_VERSION"
curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" -o "$TMP/SHASUMS256.txt"

verify_sha256() { # <file> <path-in-SHASUMS256.txt>
  local file="$1" name="$2" expected actual
  expected="$(awk -v n="$name" '$2 == n { print $1 }' "$TMP/SHASUMS256.txt")"
  if [ -z "$expected" ]; then
    echo "ERROR: $name not found in SHASUMS256.txt" >&2; exit 1
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file" | awk '{ print $1 }')"
  else
    actual="$(shasum -a 256 "$file" | awk '{ print $1 }')"
  fi
  if [ "$actual" != "$expected" ]; then
    echo "ERROR: SHA256 mismatch for $name" >&2
    echo "  expected $expected" >&2
    echo "  actual   $actual" >&2
    exit 1
  fi
  echo "    sha256 OK ($name)"
}

# Download the official Node binary for a target into $TMP/node-<target>
fetch_node() { # <target>
  local target="$1" archive member
  case "$target" in
    linux-x64)    archive="node-$NODE_VERSION-linux-x64.tar.xz";   member="node-$NODE_VERSION-linux-x64/bin/node" ;;
    darwin-arm64) archive="node-$NODE_VERSION-darwin-arm64.tar.gz"; member="node-$NODE_VERSION-darwin-arm64/bin/node" ;;
    darwin-x64)   archive="node-$NODE_VERSION-darwin-x64.tar.gz";   member="node-$NODE_VERSION-darwin-x64/bin/node" ;;
    win-x64)
      echo "==> Downloading node.exe ($NODE_VERSION win-x64)"
      curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/win-x64/node.exe" -o "$TMP/node-$target"
      verify_sha256 "$TMP/node-$target" "win-x64/node.exe"
      return
      ;;
    *) echo "ERROR: unknown target '$target' (linux-x64|win-x64|darwin-arm64|darwin-x64)" >&2; exit 1 ;;
  esac
  echo "==> Downloading $archive"
  curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/$archive" -o "$TMP/$archive"
  verify_sha256 "$TMP/$archive" "$archive"
  tar --no-same-owner -xf "$TMP/$archive" -C "$TMP" "$member"
  mv "$TMP/$member" "$TMP/node-$target"
  rm -rf "$TMP/node-$NODE_VERSION-$target" "$TMP/$archive"
}

# Ad-hoc re-sign a macOS binary after injection. Injecting into the
# signed official binary invalidates Apple's signature; Apple Silicon
# refuses to run a binary with an invalid signature, so this step is
# not optional for darwin-arm64. Ad-hoc != notarized: Gatekeeper will
# still warn on first launch (see dist/BUILD.md).
adhoc_sign_macos() { # <binary>
  local bin="$1"
  if command -v codesign >/dev/null 2>&1; then
    codesign --sign - --force "$bin"
    echo "    ad-hoc signed with codesign"
  elif command -v rcodesign >/dev/null 2>&1; then
    rcodesign sign "$bin" "$bin.signed" >/dev/null
    mv "$bin.signed" "$bin"
    echo "    ad-hoc signed with rcodesign (PATH)"
  elif [ "$(uname -s)-$(uname -m)" = "Linux-x86_64" ]; then
    if [ ! -x "$TMP/rcodesign" ]; then
      echo "    fetching rcodesign $RCODESIGN_VERSION for ad-hoc signing"
      curl -fsSL "https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F$RCODESIGN_VERSION/apple-codesign-$RCODESIGN_VERSION-x86_64-unknown-linux-musl.tar.gz" \
        -o "$TMP/rcodesign.tar.gz"
      tar --no-same-owner -xzf "$TMP/rcodesign.tar.gz" -C "$TMP" --strip-components=1 \
        "apple-codesign-$RCODESIGN_VERSION-x86_64-unknown-linux-musl/rcodesign"
      rm -f "$TMP/rcodesign.tar.gz"
    fi
    "$TMP/rcodesign" sign "$bin" "$bin.signed" >/dev/null
    mv "$bin.signed" "$bin"
    echo "    ad-hoc signed with rcodesign $RCODESIGN_VERSION"
  else
    echo "WARNING: no codesign/rcodesign available; $bin keeps an invalid" >&2
    echo "         signature and may not run, especially on Apple Silicon." >&2
    echo "         On a Mac run: codesign --sign - --force <binary>" >&2
  fi
}

# Windows version-resource metadata (CompanyName/ProductName/versions).
# Required for a professional signed exe; version comes from package.json.
# rcedit only runs on Windows hosts (incl. the GitHub Actions windows
# runner used for signed release builds) — elsewhere warn and continue,
# the exe still works, it just keeps Node's default resource strings.
set_exe_metadata() { # <exe>
  local exe="$1" version
  version="$(node -p "require('$ROOT/package.json').version")"
  if npx -y rcedit "$exe" \
      --set-version-string CompanyName "VisualFizz" \
      --set-version-string ProductName "LLMPool" \
      --set-version-string FileDescription "LLMPool — Free LLM API router" \
      --set-version-string LegalCopyright "Copyright (c) VisualFizz. MIT License." \
      --set-file-version "$version" \
      --set-product-version "$version" 2>/dev/null; then
    echo "    exe metadata set (VisualFizz / LLMPool / $version)"
  else
    echo "WARNING: rcedit unavailable on this host; $exe keeps default" >&2
    echo "         version-resource strings. Signed release builds run" >&2
    echo "         on the Windows CI runner, where rcedit applies them." >&2
  fi
}

# --- 3. Inject blob into each platform binary ----------------------------
for target in "${TARGETS[@]}"; do
  case "$target" in
    linux-x64)    out="$DIST/llmpool-linux-x64" ;;
    win-x64)      out="$DIST/llmpool-windows-x64.exe" ;;
    darwin-arm64) out="$DIST/llmpool-macos-arm64" ;;
    darwin-x64)   out="$DIST/llmpool-macos-x64" ;;
    *) echo "ERROR: unknown target '$target'" >&2; exit 1 ;;
  esac
  fetch_node "$target"
  cp "$TMP/node-$target" "$out"
  chmod +x "$out"
  if [ "$target" = "win-x64" ]; then
    set_exe_metadata "$out"
  fi
  echo "==> Injecting SEA blob into $(basename "$out") (postject $POSTJECT_VERSION)"
  if [ "${target#darwin}" != "$target" ]; then
    npx -y "postject@$POSTJECT_VERSION" "$out" NODE_SEA_BLOB "$TMP/sea-prep.blob" \
      --sentinel-fuse "$SEA_FUSE" --macho-segment-name NODE_SEA
    adhoc_sign_macos "$out"
    chmod +x "$out"
  else
    npx -y "postject@$POSTJECT_VERSION" "$out" NODE_SEA_BLOB "$TMP/sea-prep.blob" \
      --sentinel-fuse "$SEA_FUSE"
  fi
  rm -f "$TMP/node-$target"
  echo "    done: $out ($(du -h "$out" | awk '{ print $1 }'))"
done

echo
echo "Artifacts in $DIST:"
ls -lh "$DIST" | grep -v '^total'
