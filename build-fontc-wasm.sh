#!/bin/bash
# Build fontc with babelfont-rs integration to WebAssembly
# Based on Simon Cozens' fontc-web approach with direct babelfont JSON support

set -e  # Exit on error

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WEBAPP_DIR="$SCRIPT_DIR/webapp"
WASM_DIR="$SCRIPT_DIR/babelfont-fontc-build"

BUILD_NODE_WASM="${BUILD_NODE_WASM:-0}"
SKIP_WASM_OPT="${SKIP_WASM_OPT:-0}"
CARGO_PROFILE="${CARGO_PROFILE:-release}"
for arg in "$@"; do
    case "$arg" in
        --with-node) BUILD_NODE_WASM=1 ;;
        --no-opt) SKIP_WASM_OPT=1 ;;
        --dev)
            SKIP_WASM_OPT=1
            CARGO_PROFILE="dev-fast"
            ;;
        *)
            echo "❌ Unknown option: $arg (supported: --with-node, --no-opt, --dev)"
            exit 1
            ;;
    esac
done

# Check if Rust is installed
if ! command -v rustc &> /dev/null; then
    echo "❌ Rust is not installed. Please install it from https://rustup.rs/"
    exit 1
fi

echo "✓ Rust is installed: $(rustc --version)"

# Install wasm-pack if not present
if ! command -v wasm-pack &> /dev/null; then
    echo "📦 Installing wasm-pack..."
    cargo install wasm-pack --locked
else
    echo "✓ wasm-pack is installed: $(wasm-pack --version)"
fi

# Check for nightly toolchain + required components (avoid running
# `rustup toolchain install nightly` unconditionally, which upgrades nightly
# in-place and invalidates sccache + target/ whenever a new nightly drops).
if rustup toolchain list | grep -q '^nightly' \
    && rustup component list --toolchain nightly --installed | grep -q '^rust-src' \
    && rustup target list --toolchain nightly --installed | grep -q '^wasm32-unknown-unknown$'; then
    echo "✓ Rust nightly + rust-src + wasm32-unknown-unknown already installed"
else
    echo "📦 Installing Rust nightly + rust-src + wasm32-unknown-unknown..."
    rustup toolchain install nightly --profile minimal --component rust-std --component rust-src --target wasm32-unknown-unknown
fi

# Create build directory
mkdir -p "$WASM_DIR"
cd "$WASM_DIR"

# Prefer sibling checkouts of babelfont-rs, norad and glyphslib-rs (work in
# progress) over the pins. CI has no siblings, so it keeps the pins.
WORKSPACE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
LOCAL_BABELFONT="${LOCAL_BABELFONT:-$WORKSPACE_DIR/babelfont-rs/babelfont}"
LOCAL_NORAD="$WORKSPACE_DIR/norad"
LOCAL_GLYPHSLIB="$WORKSPACE_DIR/glyphslib-rs"
LOCAL_PATCHES=""

# CI builds the pins, so say when a local checkout is not the same code.
# Usage: warn_unless_pinned <checkout> <repo name> <Cargo.toml with the pin>
warn_unless_pinned() {
    local pin head
    pin="$(sed -n "s|.*github.com/yanone/$2\".*rev = \"\([0-9a-f]*\)\".*|\1|p" "$3" 2>/dev/null | head -n 1)"
    head="$(git -C "$1" rev-parse HEAD 2>/dev/null || true)"
    if [ -z "$pin" ] || [ -z "$head" ]; then
        echo "⚠️  Could not compare local $2 with its pin in $3"
    elif [ "$head" != "$pin" ]; then
        echo "⚠️  Local $2 is at ${head:0:8}, but CI builds the pin ${pin:0:8}"
    fi
    if [ -n "$(git -C "$1" status --porcelain 2>/dev/null)" ]; then
        echo "⚠️  Local $2 has uncommitted changes that CI does not build"
    fi
}

if [ -d "$LOCAL_BABELFONT" ]; then
    echo "✓ Using local babelfont-rs: $LOCAL_BABELFONT"
    warn_unless_pinned "$LOCAL_BABELFONT" "babelfont-rs" "$WASM_DIR/Cargo.toml"
    LOCAL_PATCHES+="[patch.\"https://github.com/yanone/babelfont-rs\"]
babelfont = { path = \"$LOCAL_BABELFONT\" }
"
fi
if [ -d "$LOCAL_NORAD" ]; then
    echo "✓ Using local norad: $LOCAL_NORAD"
    warn_unless_pinned "$LOCAL_NORAD" "norad" "$LOCAL_BABELFONT/Cargo.toml"
    LOCAL_PATCHES+="[patch.\"https://github.com/yanone/norad\"]
norad = { path = \"$LOCAL_NORAD\" }
"
fi
if [ -d "$LOCAL_GLYPHSLIB/glyphslib" ]; then
    echo "✓ Using local glyphslib-rs: $LOCAL_GLYPHSLIB"
    warn_unless_pinned "$LOCAL_GLYPHSLIB" "glyphslib-rs" "$LOCAL_BABELFONT/Cargo.toml"
    LOCAL_PATCHES+="[patch.\"https://github.com/yanone/glyphslib-rs\"]
glyphslib = { path = \"$LOCAL_GLYPHSLIB/glyphslib\" }
openstep-plist = { path = \"$LOCAL_GLYPHSLIB/openstep-plist\" }
"
fi
if [ -n "$LOCAL_PATCHES" ]; then
    mkdir -p "$SCRIPT_DIR/.cargo"
    TMP_CARGO_CFG="$SCRIPT_DIR/.cargo/config.toml.tmp"
    printf '%s' "$LOCAL_PATCHES" > "$TMP_CARGO_CFG"
    if [ ! -f "$SCRIPT_DIR/.cargo/config.toml" ] || ! cmp -s "$TMP_CARGO_CFG" "$SCRIPT_DIR/.cargo/config.toml"; then
        mv "$TMP_CARGO_CFG" "$SCRIPT_DIR/.cargo/config.toml"
    else
        rm -f "$TMP_CARGO_CFG"
    fi
    # A patch whose version differs from Cargo.lock is silently ignored, so
    # check that every local checkout is really in the build.
    if cargo metadata --format-version 1 --manifest-path "$SCRIPT_DIR/Cargo.toml" 2>&1 >/dev/null \
        | grep "was not used in the crate graph"; then
        echo "❌ A local checkout is not used; update Cargo.lock, e.g. cargo update -p babelfont"
        exit 1
    fi
fi

echo ""
echo "🔨 Building shared-memory WASM module (SharedArrayBuffer + atomics + harfrust)..."
echo "This may take several minutes (first build downloads dependencies)..."
echo ""

# Ensure wasm-bindgen CLI matches Cargo.lock
if ! command -v wasm-bindgen &> /dev/null; then
    echo "📦 Installing wasm-bindgen-cli..."
    cargo install wasm-bindgen-cli --version 0.2.112 --locked
fi

# Build shared-memory WASM so main thread (model + harfrust) and fontc-worker
# share a single WebAssembly.Memory (SharedArrayBuffer) with zero font copies.
echo "⚙️  Cargo profile: $CARGO_PROFILE (wasm-opt: $([ "$SKIP_WASM_OPT" = "1" ] && echo "skipped" || echo "enabled"))"
# Panic messages name source files. Shorten those paths: they take space, and
# they would tell the world the builder's home folder.
SYSROOT="$(rustup run nightly rustc --print sysroot)"
CARGO_DIR="${CARGO_HOME:-$HOME/.cargo}"
REMAP="--remap-path-prefix=$HOME=~ --remap-path-prefix=$WORKSPACE_DIR=ws"
for dir in "$CARGO_DIR"/registry/src/*/; do
    [ -d "$dir" ] && REMAP+=" --remap-path-prefix=${dir%/}=crates"
done
REMAP+=" --remap-path-prefix=$CARGO_DIR/git/checkouts=git"
REMAP+=" --remap-path-prefix=$SYSROOT/lib/rustlib/src/rust=rust"
RUSTFLAGS="-C target-feature=+atomics,+bulk-memory,+mutable-globals $REMAP" \
    rustup run nightly cargo rustc --profile "$CARGO_PROFILE" --lib --target wasm32-unknown-unknown \
    -Z build-std=panic_abort,std -- \
    -C link-arg=--shared-memory \
    -C link-arg=--import-memory \
    -C link-arg=--max-memory=2147483648 \
    -C link-arg=--export=__heap_base \
    -C link-arg=--export=__wasm_init_tls \
    -C link-arg=--export=__tls_size \
    -C link-arg=--export=__tls_align \
    -C link-arg=--export=__tls_base

mkdir -p "$WASM_DIR/pkg"
wasm-bindgen "$SCRIPT_DIR/target/wasm32-unknown-unknown/$CARGO_PROFILE/babelfont_fontc_web.wasm" \
    --out-dir "$WASM_DIR/pkg" \
    --typescript \
    --target web

# Optimize WASM binary size with wasm-opt for release builds (skip with --no-opt / --dev / SKIP_WASM_OPT=1)
if [ "$SKIP_WASM_OPT" = "1" ]; then
    echo "⚡ Skipping wasm-opt (dev build: --no-opt / SKIP_WASM_OPT=1)"
else
    WASM_OPT_BIN="$(command -v wasm-opt || find "$HOME/.cache/.wasm-pack" "$HOME/Library/Caches/.wasm-pack" -name wasm-opt 2>/dev/null | head -n 1 || true)"
    if [ -n "$WASM_OPT_BIN" ] && [ -x "$WASM_OPT_BIN" ]; then
        echo "🗜️  Optimizing WASM with $WASM_OPT_BIN -Os..."
        "$WASM_OPT_BIN" -Os \
            --enable-threads \
            --enable-bulk-memory \
            --enable-mutable-globals \
            --enable-nontrapping-float-to-int \
            --enable-sign-ext \
            -o "$WASM_DIR/pkg/babelfont_fontc_web_bg.wasm.opt" \
            "$WASM_DIR/pkg/babelfont_fontc_web_bg.wasm"
        mv "$WASM_DIR/pkg/babelfont_fontc_web_bg.wasm.opt" "$WASM_DIR/pkg/babelfont_fontc_web_bg.wasm"
    fi
fi

if [ $? -eq 0 ]; then
    echo ""
    echo "✅ WASM build completed!"
    echo ""
    echo "📦 Copying WASM files to project..."
    
    # Copy the built files to our wasm-dist directory in webapp
    mkdir -p "$WEBAPP_DIR/wasm-dist"
    cp -r pkg/* "$WEBAPP_DIR/wasm-dist/"
    cat > "$WEBAPP_DIR/wasm-dist/package.json" <<'EOF'
{
  "name": "babelfont-fontc-web",
  "type": "module",
  "version": "0.1.0",
  "files": [
    "babelfont_fontc_web_bg.wasm",
    "babelfont_fontc_web.js",
    "babelfont_fontc_web.d.ts"
  ],
  "main": "babelfont_fontc_web.js",
  "types": "babelfont_fontc_web.d.ts",
  "sideEffects": [
    "./snippets/*"
  ]
}
EOF

    # Also build a standard (non-shared-memory) Node-target WASM bundle for Jest
    # unit/integration tests when --with-node is passed (or BUILD_NODE_WASM=1).
    # Use a separate CARGO_TARGET_DIR so non-atomics Node builds never clobber
    # Cargo fingerprints for the +atomics browser build in editor/target/.
    if [ "$BUILD_NODE_WASM" = "1" ]; then
        NODE_TARGET_DIR="$SCRIPT_DIR/target-node-wasm"
        echo ""
        echo "🔨 Building Node-target WASM module for Jest (webapp/wasm-dist-node, profile: $CARGO_PROFILE)..."
        CARGO_TARGET_DIR="$NODE_TARGET_DIR" \
            rustup run nightly cargo rustc --profile "$CARGO_PROFILE" --lib --target wasm32-unknown-unknown
        mkdir -p "$WASM_DIR/pkg-node"
        wasm-bindgen "$NODE_TARGET_DIR/wasm32-unknown-unknown/$CARGO_PROFILE/babelfont_fontc_web.wasm" \
            --out-dir "$WASM_DIR/pkg-node" \
            --typescript \
            --target nodejs
        mkdir -p "$WEBAPP_DIR/wasm-dist-node"
        cp -r pkg-node/* "$WEBAPP_DIR/wasm-dist-node/"
        echo "✅ Node-target WASM copied to: $WEBAPP_DIR/wasm-dist-node/"
    fi
    
    echo ""
    echo "✅ Build complete!"
    echo "📦 WASM files copied to: $WEBAPP_DIR/wasm-dist/"
    echo ""
    echo "Files created:"
    ls -lh "$WEBAPP_DIR/wasm-dist/"
    echo ""
    echo "Use the provided server: cd webapp && npm install && npm run dev"
    
    exit 0
else
    echo ""
    echo "❌ Build failed."
    echo ""
    echo "Common issues:"
    echo "  - Make sure you have Rust nightly installed"
    echo "  - Check that wasm-pack is up to date: cargo install wasm-pack --force"
    echo "  - Some fontc dependencies may not be WASM-compatible yet"
    echo ""
    echo "Check the error messages above for details."
    exit 1
fi
