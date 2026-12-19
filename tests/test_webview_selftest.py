"""The real app in the real WebView: WebKitGTK on Linux, WebView2 on Windows,
WKWebView on macOS. Every other browser suite runs the page in Chromium.

`cargo build --features webview-selftest` builds the app with one addition: a
script (tests/webview/selftest.js) injected into its own WebView drives the
interface - open a vault, open a note, type, autosave, an outside change and
its conflict, the preview - and reports to the app, which prints the steps and
exits 0 or 1. The folder picker is skipped for ZEPHYR_SELFTEST_VAULT; nothing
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
            (vault / "Beta.md").write_bytes(b"Beta links back to [[Alpha]].\n")
            env = {**os.environ, "ZEPHYR_SELFTEST_VAULT": str(vault)}
            done = subprocess.run([str(app)], env=env, capture_output=True, text=True, timeout=240)
            report = done.stdout + done.stderr
            self.assertIn("selftest: done", report, f"the self-test never reported:\n{report}")
            self.assertEqual(done.returncode, 0, f"the self-test failed:\n{report}")
            # What the steps wrote, read back here from the disk, not through the app.
            final = (vault / "Alpha.md").read_bytes().decode("utf-8")
            self.assertIn("typed in the webview", final, report)
            self.assertIn("after the outside change", final, report)
            leftovers = [p.name for p in vault.iterdir() if p.name.startswith(".zephyr-tmp-") or p.name.startswith(".zephyr-old-")]
            self.assertEqual(leftovers, [], report)


if __name__ == "__main__":
    unittest.main()
