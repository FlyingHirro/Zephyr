#!/usr/bin/env bash
# Run ./Zephyr.sh to launch Zephyr on Linux (or macOS).
# Rebuilds the release binary first so it includes your latest changes
# (takes a few seconds when nothing changed), then opens the app.

set -euo pipefail
root="$(cd "$(dirname "$0")" && pwd)"
cd "$root/src-tauri"

# rustup lands cargo in ~/.cargo/bin and may not be on PATH
if ! command -v cargo >/dev/null 2>&1 && [[ -x "$HOME/.cargo/bin/cargo" ]]; then
    export PATH="$HOME/.cargo/bin:$PATH"
fi

if ! cargo tauri --version >/dev/null 2>&1; then
    echo "cargo tauri not found. Install it with: cargo install tauri-cli --locked"
    exit 1
fi

echo "Building Zephyr..."
cargo tauri build --no-bundle

bin="$root/src-tauri/target/release/zephyr"
if [[ ! -x "$bin" ]]; then
    echo "Build finished but $bin is missing."
    exit 1
fi

exec "$bin"
