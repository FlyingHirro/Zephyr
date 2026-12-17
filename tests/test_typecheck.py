"""The frontend type-checks: `tsc --noEmit -p jsconfig.json` reports nothing.

The JavaScript carries its types as JSDoc (the IPC payloads in src/core/ipc.js,
the app state in src/app/state.js, the page elements in src/app/dom.js), and
TypeScript checks them without a build step. CI runs tsc on its own; this test
runs it too when a tsc is at hand ($TSC, the project's node_modules, PATH), so
a local run sees the same failure. When there is none it fails loudly instead
of skipping — a silent skip is how the 0.2.1 type errors rode through a merge
(2026-12-17). To skip knowingly, set ZEPHYR_SKIP_TSC=1; CI never skips.
"""
import os
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


# The TypeScript the frontend is checked against, the same one CI installs (ci.yml).
# Another version reads the same JSDoc differently (an older tsc on a runner's
# PATH takes `{object}` as a closed type), so only this one has a say.
TYPESCRIPT_VERSION = "6.0.2"


def tsc_version(tsc):
    run = subprocess.run([tsc, "--version"], capture_output=True, text=True, timeout=60)
    return run.stdout.strip().removeprefix("Version ")


def find_tsc():
    """The pinned tsc: $TSC, then the project's own node_modules, then PATH, then
    a known install. (path, None) when found, (None, why) when not."""
    seen = []
    local = ROOT / "node_modules" / ".bin" / "tsc"
    for candidate in (os.environ.get("TSC"), local if local.exists() else None,
                      shutil.which("tsc"), "/opt/node-tools/node_modules/.bin/tsc"):
        if candidate and Path(candidate).exists():
            version = tsc_version(candidate)
            if version == TYPESCRIPT_VERSION:
                return candidate, None
            seen.append(f"{candidate} is {version}")
    return None, f"no TypeScript {TYPESCRIPT_VERSION} found ({'; '.join(seen) or 'no tsc'}); set $TSC"


class TypeCheckTest(unittest.TestCase):
    def test_ci_installs_the_pinned_typescript(self):
        ci = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        self.assertIn(f"typescript@{TYPESCRIPT_VERSION}", ci)
        self.assertIn("TSC=", ci, "CI hands the pinned tsc to this test")

    def test_jsconfig_checks_every_frontend_file(self):
        import json
        config = json.loads((ROOT / "jsconfig.json").read_text(encoding="utf-8"))
        self.assertTrue(config["compilerOptions"]["checkJs"])
        self.assertIn("src/**/*.js", config["include"])

    def test_tsc_reports_no_errors(self):
        tsc, why = find_tsc()
        if not tsc:
            if os.environ.get("ZEPHYR_SKIP_TSC") == "1":
                self.skipTest("ZEPHYR_SKIP_TSC=1: skipping the type check knowingly — " + why)
            self.fail("The type check did not run: " + why + ". Install the pinned "
                      "compiler once (npm install --no-save --no-package-lock "
                      f"typescript@{TYPESCRIPT_VERSION} — node_modules/ is gitignored) "
                      "or set ZEPHYR_SKIP_TSC=1 to skip knowingly. CI never skips.")
        run = subprocess.run([tsc, "--noEmit", "-p", "jsconfig.json"], cwd=ROOT,
                             capture_output=True, text=True, timeout=300)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)


if __name__ == "__main__":
    unittest.main()
