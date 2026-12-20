"""The real app in the real WebView: WebKitGTK on Linux, WebView2 on Windows,
WKWebView on macOS. Every other browser suite runs the page in Chromium.

`cargo build --features webview-selftest` builds the app with one addition: a
script (tests/webview/selftest.js) injected into its own WebView drives the
interface - open a vault, open a note, type, autosave, an outside change and
its conflict, the preview, a drag on the board - and reports to the app, which
prints the steps and exits 0 or 1.

A page script cannot make a real drag (B68 lived in WebView2's own drag loop),
so for the board step the app prints where to drag and this driver moves the
real mouse. It can on Windows; elsewhere the step reports itself skipped. The folder picker is skipped for ZEPHYR_SELFTEST_VAULT; nothing
else differs from the shipped app, and releases never carry the feature.

It opens a window, so it runs only when ZEPHYR_WEBVIEW_SELFTEST=1 (CI sets it,
under Xvfb on Linux). Set ZEPHYR_SELFTEST_APP to a prebuilt binary to skip the
build.
"""
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TAURI = ROOT / "src-tauri"
EXE = ".exe" if sys.platform == "win32" else ""

NOTE = """Selftest note
=============

Alpha body links to [[Beta]].

```mermaid
sequenceDiagram
  A->>B: hi
```
"""


# The board card the drag step moves from Overdue to Today: a drop rewrites
# 2020-01-02 to today's date in the file.
BETA = "Beta links back to [[Alpha]].\n\n- [ ] Ship the selftest 📅 2020-01-02\n"


def can_drive_mouse() -> bool:
    return sys.platform == "win32"


def drag(x1: int, y1: int, x2: int, y2: int) -> None:
    """A real left-button drag, through the OS input queue (Windows)."""
    import ctypes
    user32 = ctypes.windll.user32
    user32.SetProcessDPIAware()
    width, height = user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)
    MOVE, LEFTDOWN, LEFTUP, ABSOLUTE = 0x0001, 0x0002, 0x0004, 0x8000

    def move(x, y):
        user32.mouse_event(MOVE | ABSOLUTE, int(x * 65535 / (width - 1)), int(y * 65535 / (height - 1)), 0, 0)

    move(x1, y1)
    time.sleep(0.3)
    user32.mouse_event(LEFTDOWN, 0, 0, 0, 0)
    time.sleep(0.2)
    steps = 25
    for i in range(1, steps + 1):
        move(x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps)
        time.sleep(0.04)
    time.sleep(0.4)
    user32.mouse_event(LEFTUP, 0, 0, 0, 0)


def run_app(app: Path, env: dict) -> tuple[int, str]:
    """Runs the self-test build, doing each drag it asks for. Returns the exit
    code and everything it printed."""
    proc = subprocess.Popen([str(app)], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, encoding="utf-8", errors="replace", bufsize=1)
    watchdog = threading.Timer(240, proc.kill)
    watchdog.start()
    lines = []
    try:
        for line in proc.stdout:
            lines.append(line)
            if line.startswith("selftest-drag:"):
                x1, y1, x2, y2 = (int(v) for v in line.split(":", 1)[1].split())
                drag(x1, y1, x2, y2)
        return proc.wait(), "".join(lines)
    finally:
        watchdog.cancel()


def app_binary() -> Path:
    prebuilt = os.environ.get("ZEPHYR_SELFTEST_APP")
    if prebuilt:
        return Path(prebuilt).resolve()
    cargo = shutil.which("cargo")
    if not cargo:
        raise unittest.SkipTest("cargo is not installed")
    subprocess.run([cargo, "build", "--quiet", "--features", "webview-selftest", "--bin", "zephyr"],
                   cwd=TAURI, check=True)
    return TAURI / "target" / "debug" / f"zephyr{EXE}"


@unittest.skipUnless(os.environ.get("ZEPHYR_WEBVIEW_SELFTEST") == "1",
                     "opens a window: set ZEPHYR_WEBVIEW_SELFTEST=1 to run the real-WebView self-test")
class WebViewSelftest(unittest.TestCase):
    def test_the_app_passes_its_selftest_in_the_platform_webview(self):
        app = app_binary()
        with tempfile.TemporaryDirectory() as folder:
            vault = Path(folder).resolve()
            (vault / "Alpha.md").write_bytes(NOTE.encode("utf-8"))
            (vault / "Beta.md").write_bytes(BETA.encode("utf-8"))
            env = {**os.environ, "ZEPHYR_SELFTEST_VAULT": str(vault)}
            if can_drive_mouse():
                env["ZEPHYR_SELFTEST_DRIVER"] = "1"
            code, report = run_app(app, env)
            self.assertIn("selftest: done", report, f"the self-test never reported:\n{report}")
            self.assertEqual(code, 0, f"the self-test failed:\n{report}")
            # What the steps wrote, read back here from the disk, not through the app.
            final = (vault / "Alpha.md").read_bytes().decode("utf-8")
            self.assertIn("typed in the webview", final, report)
            self.assertIn("after the outside change", final, report)
            beta = (vault / "Beta.md").read_bytes().decode("utf-8")
            if can_drive_mouse():
                # B68, settled from the disk: the dragged card's date was rewritten.
                self.assertIn("ok   a card dragged with the real mouse", report)
                self.assertNotIn("2020-01-02", beta, report)
                self.assertIn("- [ ] Ship the selftest", beta, report)
            leftovers = [p.name for p in vault.iterdir() if p.name.startswith(".zephyr-tmp-") or p.name.startswith(".zephyr-old-")]
            self.assertEqual(leftovers, [], report)


if __name__ == "__main__":
    unittest.main()
