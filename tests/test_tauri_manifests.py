"""The Tauri manifest files have to agree with the app the code actually ships.

Two of these come from build-time codegen (`src-tauri/gen/schemas/*.json`), so they are
easy to leave stale. They are read here rather than trusted: a capability file without
permissions, or a schema that stops describing the window API, would break the build or
the quit path (`close_window` is a window command), and neither shows up in the frontend
tests.
"""
import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TAURI = ROOT / "src-tauri"
SCHEMAS = TAURI / "gen" / "schemas"


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


class TauriManifestTest(unittest.TestCase):
    def test_the_default_capability_declares_permissions_for_the_main_window(self):
        capability = load(TAURI / "capabilities" / "default.json")
        identifiers = [p if isinstance(p, str) else p.get("identifier")
                       for p in capability["permissions"]]
        self.assertIn("core:default", identifiers,
                      "without core:default the app cannot invoke its own commands")
        self.assertEqual(capability["windows"], ["main"])

    def test_the_generated_capability_schema_agrees_with_the_capability_file(self):
        generated = load(SCHEMAS / "capabilities.json")
        self.assertIn("default", generated)
        self.assertEqual(generated["default"]["identifier"], "default")
        self.assertEqual(generated["default"]["windows"], ["main"])
        self.assertIn("core:default", generated["default"]["permissions"])

    def test_the_acl_manifest_describes_the_core_permissions_the_app_uses(self):
        manifests = load(SCHEMAS / "acl-manifests.json")
        self.assertIn("core", manifests)
        permissions = manifests["core"]["default_permission"]["permissions"]
        # The frontend needs paths (vault-relative resolution) and events (the
        # close-requested notice), both of which come from the core plugin set.
        self.assertIn("core:path:default", permissions)
        self.assertIn("core:event:default", permissions)

    def test_both_platform_schemas_offer_the_window_api_the_quit_path_needs(self):
        for name in ["desktop-schema.json", "linux-schema.json"]:
            schema = json.dumps(load(SCHEMAS / name))
            # Closing the window (the quit path) and listening for close-requested
            # both have to be describable permissions on every platform we ship.
            self.assertIn("core:window:allow-close", schema,
                          f"{name} no longer offers the window close permission")
            self.assertIn("core:event:allow-listen", schema,
                          f"{name} no longer offers event listening")

    def test_the_config_points_the_frontend_at_src_and_keeps_the_csp(self):
        conf = load(TAURI / "tauri.conf.json")
        self.assertEqual(conf["build"]["frontendDist"], "../src")
        csp = conf["app"]["security"]["csp"]
        self.assertIn("script-src", csp)
        self.assertIn("connect-src", csp)


if __name__ == "__main__":
    unittest.main()
