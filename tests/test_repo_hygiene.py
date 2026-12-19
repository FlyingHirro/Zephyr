"""What a stranger meets first: the scripts the README tells them to run, the
sample vault, the README's own warning, and how releases are published.

From the 2026-12-19 review: `./Zephyr.sh` failed on a fresh clone because git
held it as 100644 (B46), the sample vault linked to a note that does not exist
(B45), and releases went out as "Latest" with no checksums and no word that
the builds are unsigned alpha builds.
"""
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from devserver import DevServer

ROOT = Path(__file__).resolve().parent.parent


def tracked_modes():
    """{path: mode} for every file git tracks."""
    if not shutil.which("git") or not (ROOT / ".git").exists():
        raise unittest.SkipTest("not a git checkout")
    out = subprocess.run(["git", "ls-files", "-s"], cwd=ROOT, capture_output=True, text=True, check=True).stdout
    modes = {}
    for line in out.splitlines():
        meta, path = line.split("\t", 1)
        modes[path] = meta.split()[0]
    return modes


class RepoHygieneTest(unittest.TestCase):
    def test_every_tracked_script_with_a_shebang_is_executable_in_git(self):
        # B46: git keeps the mode, so a fresh clone gets exactly what is committed.
        not_executable = []
        for path, mode in tracked_modes().items():
            file = ROOT / path
            if file.is_file() and file.read_bytes()[:2] == b"#!" and mode != "100755":
                not_executable.append(path)
        self.assertEqual(not_executable, [], "run `git update-index --chmod=+x` on these")

    def test_the_sample_vault_links_only_to_notes_it_has(self):
        # B45. demos.md shows an unresolved link on purpose; nothing else may be one.
        with tempfile.TemporaryDirectory() as folder:
            vault = Path(folder).resolve() / "vault"
            shutil.copytree(ROOT / "examples" / "vault", vault)
            with DevServer(vault) as server:
                index = server.call("vault_index", {"root": str(vault), "force": True})
        ghosts = sorted(n["name"] for n in index["nodes"] if not n["resolved"])
        self.assertEqual(ghosts, ["does not exist"])

    def test_the_readme_says_what_state_the_app_is_in(self):
        top = (ROOT / "README.md").read_text(encoding="utf-8")[:1500].lower()
        for words in ("alpha", "unsigned", "back up"):
            self.assertIn(words, top, f"the README's opening should say {words!r}")

    def test_releases_are_published_as_pre_releases_with_checksums(self):
        release = (ROOT / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
        self.assertIn("prerelease: true", release)
        self.assertNotIn("prerelease: false", release)
        self.assertIn("SHA256SUMS", release, "the release should carry a checksum file")
        self.assertIn("sha256sum", release)
        self.assertNotIn("webview-selftest", release, "the self-test build must never be released")


if __name__ == "__main__":
    unittest.main()
