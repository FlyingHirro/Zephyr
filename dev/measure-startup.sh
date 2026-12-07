#!/usr/bin/env bash
# Dev-only: measures how long the release app takes to open its window and
# load the UI, and how much memory it then uses (no vault open). Opens and
# closes the real window several times, so run it on a desktop session.
#
#   dev/measure-startup.sh [runs]      default 5 runs, release build
#
# Startup = from exec until the webview reports the page loaded (the app
# prints a line only when ZEPHYR_STARTUP_PROBE is set). Memory is summed over
# the app and its WebKit helper processes, 2 s after load: RSS (counts shared
# libraries in full, the number tools like top show) and PSS (shares them out,
# the fairer total).

set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
bin="$root/src-tauri/target/release/zephyr"
runs="${1:-5}"
[[ -x "$bin" ]] || { echo "Build first: cd src-tauri && cargo tauri build --no-bundle"; exit 1; }
[[ -r /proc/self/smaps_rollup ]] || { echo "Needs Linux /proc (smaps_rollup)."; exit 1; }

# PIDs of a process and all its descendants.
tree() {
    local pid=$1
    echo "$pid"
    for child in $(cat /proc/"$pid"/task/*/children 2>/dev/null); do tree "$child"; done
}

kb() { awk -v k="$1:" '$1 == k { print $2 }' "/proc/$2/smaps_rollup" 2>/dev/null || echo 0; }

starts=() rss=() pss=() procs=()
for i in $(seq 1 "$runs"); do
    log="$(mktemp)"
    t0=$(date +%s%N)
    ZEPHYR_STARTUP_PROBE=1 "$bin" 2>"$log" &
    pid=$!
    loaded=""
    for _ in $(seq 1 400); do   # up to 20 s
        if grep -q "zephyr-startup-probe: page loaded" "$log"; then loaded=$(date +%s%N); break; fi
        sleep 0.05
    done
    if [[ -z "$loaded" ]]; then
        kill "$pid" 2>/dev/null || true; cat "$log"; rm -f "$log"
        echo "run $i: the page never reported loading"; exit 1
    fi
    sleep 2
    r=0 p=0 n=0
    for q in $(tree "$pid"); do
        r=$((r + $(kb Rss "$q"))); p=$((p + $(kb Pss "$q"))); n=$((n + 1))
    done
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    rm -f "$log"
    ms=$(( (loaded - t0) / 1000000 ))
    starts+=("$ms") rss+=("$r") pss+=("$p") procs+=("$n")
    echo "run $i: startup ${ms} ms · RSS $((r / 1024)) MB · PSS $((p / 1024)) MB · ${n} processes"
    sleep 1
done

median() { printf '%s\n' "$@" | sort -n | awk '{ a[NR] = $1 } END { print a[int((NR + 1) / 2)] }'; }
echo "median of $runs: startup $(median "${starts[@]}") ms · RSS $(( $(median "${rss[@]}") / 1024 )) MB · PSS $(( $(median "${pss[@]}") / 1024 )) MB"
