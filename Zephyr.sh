#!/usr/bin/env bash
# Run ./Zephyr.sh to launch Zephyr on Linux (or macOS).
# Rebuilds the release binary first so it includes your latest changes
# (takes a few seconds when nothing changed), then opens the app.
#
#   ./Zephyr.sh                      build, then launch
#   ./Zephyr.sh --install            build, then install it as an app:
#                                    an app-menu entry (Linux) plus
#                                    `zephyr` and `zephyr-cli` on PATH
#                                    (symlinks in ~/.local/bin)
#   ./Zephyr.sh --install-desktop    build, then only add the app-menu entry
#   ./Zephyr.sh --uninstall          remove the menu entry and the PATH links
#   ./Zephyr.sh --uninstall-desktop  remove only the menu entry

set -euo pipefail
root="$(cd "$(dirname "$0")" && pwd)"
bin="$root/src-tauri/target/release/zephyr"
cli="$root/src-tauri/target/release/zephyr-cli"
apps="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
entry="$apps/zephyr.desktop"
bindir="${XDG_BIN_HOME:-$HOME/.local/bin}"

mode="${1:-run}"
case "$mode" in
    run|--install|--install-desktop) ;;
    --uninstall|--uninstall-desktop)
        rm -f "$entry"
        # Only delete the links that point at this checkout, never someone else's.
        for link in "$bindir/zephyr" "$bindir/zephyr-cli"; do
            target="$(readlink -f "$link" 2>/dev/null || readlink "$link" 2>/dev/null || true)"
            if [[ "$target" == "$bin" || "$target" == "$cli" ]]; then
                rm -f "$link"
                echo "Removed $link"
            elif [[ -e "$link" ]]; then
                echo "Left $link alone (it points elsewhere)."
            fi
        done
        command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$apps" >/dev/null 2>&1 || true
        echo "Removed $entry"
        exit 0
        ;;
    -h|--help) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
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
# zephyr-cli lives in its own crate (src-tauri/crates/vault), which the app build
# does not produce; it lands beside the app in the same target folder.
( cd "$root/src-tauri" && cargo build --release -p zephyr-vault --bin zephyr-cli ) \
    || echo "zephyr-cli did not build; the app is unaffected."

if [[ ! -x "$bin" ]]; then
    echo "Build finished but $bin is missing."
    exit 1
fi

if [[ "$mode" == "--install" || "$mode" == "--install-desktop" ]]; then
    if [[ "$(uname -s)" == "Linux" ]]; then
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
StartupNotify=true
Categories=Utility;
Keywords=notes;markdown;wiki;
StartupWMClass=zephyr
DESKTOP
        chmod 644 "$entry"
        if command -v desktop-file-validate >/dev/null 2>&1; then
            desktop-file-validate "$entry" || echo "desktop-file-validate reported problems (the entry still works)."
        fi
        command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$apps" >/dev/null 2>&1 || true
        echo "Installed $entry — Zephyr is now in your app menu (no terminal)."
    elif [[ "$mode" == "--install-desktop" ]]; then
        echo "--install-desktop is for Linux desktops (it writes a .desktop entry)."
        exit 2
    else
        echo "Not Linux: skipped the .desktop entry, installed the PATH links only."
    fi

    if [[ "$mode" == "--install" ]]; then
        mkdir -p "$bindir"
        ln -sf "$bin" "$bindir/zephyr"
        if [[ -x "$cli" ]]; then
            ln -sf "$cli" "$bindir/zephyr-cli"
            echo "Linked $bindir/zephyr-cli"
        else
            echo "No zephyr-cli in this build; skipped that link."
        fi
        echo "Linked $bindir/zephyr — you can now run \`zephyr\` from anywhere."
        echo "It runs this checkout's build; run ./Zephyr.sh --install again after changing the code."
    fi
    exit 0
fi

exec "$bin"
