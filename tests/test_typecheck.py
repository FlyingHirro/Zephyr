"""The frontend type-checks: `tsc --noEmit -p jsconfig.json` reports nothing.

The JavaScript carries its types as JSDoc (the IPC payloads in src/core/ipc.js,
the app state in src/app/state.js, the page elements in src/app/dom.js), and
TypeScript checks them without a build step. CI runs tsc on its own; this test
runs it too when a tsc is at hand (on PATH, or named by $TSC), so a local run
sees the same failure, and skips otherwise.
"""
import os
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def find_tsc():
    for candidate in (os.environ.get("TSC"), shutil.which("tsc"), "/opt/node-tools/node_modules/.bin/tsc"):
        if candidate and Path(candidate).exists():
            return candidate
    return None


class TypeCheckTest(unittest.TestCase):
    def test_jsconfig_checks_every_frontend_file(self):
        import json
        config = json.loads((ROOT / "jsconfig.json").read_text(encoding="utf-8"))
        self.assertTrue(config["compilerOptions"]["checkJs"])
        self.assertIn("src/**/*.js", config["include"])

    def test_tsc_reports_no_errors(self):
        tsc = find_tsc()
        if not tsc:
            self.skipTest("no tsc found (set $TSC, or CI's type-check step covers it)")
        run = subprocess.run([tsc, "--noEmit", "-p", "jsconfig.json"], cwd=ROOT,
                             capture_output=True, text=True, timeout=300)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)


if __name__ == "__main__":
    unittest.main()
