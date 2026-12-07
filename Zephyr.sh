#!/usr/bin/env bash
# Run ./Zephyr.sh to launch Zephyr on Linux (or macOS).
# Rebuilds the release binary first so it includes your latest changes
# (takes a few seconds when nothing changed), then opens the app.
#
#   ./Zephyr.sh                      build, then launch
#   ./Zephyr.sh --install-desktop    build, then add Zephyr to the app menu
#                                    (Linux: a .desktop entry, no terminal)
#   ./Zephyr.sh --uninstall-desktop  remove that menu entry

set -euo pipefail
root="$(cd "$(dirname "$0")" && pwd)"
bin="$root/src-tauri/target/release/zephyr"
apps="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
entry="$apps/zephyr.desktop"

mode="${1:-run}"
case "$mode" in
    run|--install-desktop) ;;
    --uninstall-desktop)
        rm -f "$entry"
        command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$apps" >/dev/null 2>&1 || true
        echo "Removed $entry"
        exit 0
        ;;
    -h|--help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $mode (try --help)"; exit 2 ;;
esac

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

if [[ ! -x "$bin" ]]; then
    echo "Build finished but $bin is missing."
    exit 1
fi

if [[ "$mode" == "--install-desktop" ]]; then
    if [[ "$(uname -s)" != "Linux" ]]; then
        echo "--install-desktop is for Linux desktops (it writes a .desktop entry)."
        exit 2
    fi
    mkdir -p "$apps"
    # Exec/Icon paths are quoted per the Desktop Entry spec, so a repo path
    # with spaces still works. The entry points at this checkout's build.
    cat > "$entry" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Zephyr
GenericName=Markdown Notes
Comment=Lightweight local-first Markdown notes
Exec="$bin"
Icon=$root/src-tauri/icons/icon.png
Terminal=false
Categories=Office;Utility;TextEditor;
Keywords=notes;markdown;wiki;
StartupWMClass=zephyr
DESKTOP
    chmod 644 "$entry"
    command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$apps" >/dev/null 2>&1 || true
    echo "Installed $entry — Zephyr is now in your app menu (no terminal)."
    echo "It runs this checkout's build; run ./Zephyr.sh again after changing the code."
    exit 0
fi

exec "$bin"
