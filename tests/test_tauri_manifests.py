"""The Tauri manifest files have to agree with the app the code actually ships.

The checks that need build-time codegen (`src-tauri/gen/schemas/*.json`) live in their
own class: that folder is generated and gitignored, so a clean checkout skips it with a
reason instead of failing on a file that does not exist. The checks that read committed
files - the capability, the config, and the commands the page invokes - run everywhere.
"""
import json
import re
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

    def test_the_config_points_the_frontend_at_src_and_keeps_the_csp(self):
        conf = load(TAURI / "tauri.conf.json")
        self.assertEqual(conf["build"]["frontendDist"], "../src")
        csp = conf["app"]["security"]["csp"]
        self.assertIn("script-src", csp)
        self.assertIn("connect-src", csp)

    def test_every_command_the_page_invokes_is_registered_in_rust(self):
        # A command the frontend invokes and the backend never registered rejects at
        # runtime, which no frontend test can see. Both sides are read from source.
        sources = [ROOT / "src" / "main.js", *sorted((ROOT / "src" / "app").glob("*.js"))]
        page = "\n".join(path.read_text(encoding="utf-8") for path in sources)
        invoked = set(re.findall(r"invoke\(\s*['\"]([a-z0-9_]+)['\"]", page))
        self.assertTrue(invoked, "no invoke() call found in src/main.js or src/app/")
        backend = (TAURI / "src" / "lib.rs").read_text(encoding="utf-8")
        handler = backend.split("tauri::generate_handler![", 1)[1].split("]", 1)[0]
        registered = {token for token in (part.strip() for part in handler.split(","))
                      if re.fullmatch(r"[a-z0-9_]+", token)}
        self.assertTrue(registered, "no invoke_handler found in src-tauri/src/lib.rs")
        missing = sorted(invoked - registered)
        self.assertEqual(missing, [], f"the page invokes commands Rust never registered: {missing}")


class ReleaseVersionGuardTest(unittest.TestCase):
    """B69: the v0.2.0 installers were named 0.1.0 because the tag said one
    thing and the version files said another — the bundler names artifacts from
    tauri.conf.json and never reads the tag. The release workflow now refuses
    to build when they disagree; these pin the guard's existence and that the
    files agree today."""

    def test_the_release_workflow_refuses_a_tag_that_does_not_match_the_version(self):
        release = (ROOT / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
        self.assertIn("check-version", release)
        self.assertIn("needs: check-version", release, "the builds wait for the version check")
        self.assertIn("GITHUB_REF_NAME", release)
        self.assertIn("tauri.conf.json", release)
        self.assertIn("src-tauri/Cargo.toml", release)

    def test_the_version_files_agree_today(self):
        # The same parsing the workflow does: the first `version = "` line in
        # Cargo.toml is the [package] version.
        conf = load(TAURI / "tauri.conf.json")["version"]
        cargo = next(line for line in (TAURI / "Cargo.toml").read_text(encoding="utf-8").splitlines()
                     if line.startswith("version = \"")).split('"')[1]
        self.assertEqual(conf, cargo,
                         "tauri.conf.json and Cargo.toml disagree — the release guard would fire")


class InstallerSidecarTest(unittest.TestCase):
    """tauri-build refuses to compile the app when an externalBin file is missing,
    and src-tauri/binaries is staged only by the release workflow. So the sidecar
    lives in an overlay that only the installers' build reads."""

    def test_a_clean_checkout_builds_without_the_staged_cli(self):
        conf = load(TAURI / "tauri.conf.json")
        self.assertNotIn("externalBin", conf["bundle"],
                         "every cargo build would need src-tauri/binaries; "
                         "put it in tauri.installers.conf.json")

    def test_the_installers_still_carry_the_cli(self):
        overlay = load(TAURI / "tauri.installers.conf.json")
        self.assertEqual(overlay["bundle"]["externalBin"], ["binaries/zephyr-cli"])
        release = (ROOT / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
        self.assertIn("--config src-tauri/tauri.installers.conf.json", release)


class GeneratedSchemaTest(unittest.TestCase):
    """These three read codegen output. Run `cargo test` (or a Tauri build) first."""

    def setUp(self):
        if not SCHEMAS.is_dir():
            self.skipTest(
                "src-tauri/gen/schemas is generated by cargo/tauri and is not in the "
                "repository; build the backend to run these checks")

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


if __name__ == "__main__":
    unittest.main()
