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

    def test_the_readme_states_its_limits(self):
        # 2026-12-20 review: the README called the Mermaid and LaTeX support
        # "flowcharts" and "math" with no word that both are partial, never
        # said what Zephyr does not do, and left the .rpm out of the downloads.
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        lower = readme.lower()
        self.assertIn("## what it is not", lower)
        for missing in ("sync", "mobile", "plugin"):
            section = lower.split("## what it is not", 1)[1].split("\n## ", 1)[0]
            self.assertIn(missing, section, f"'What it is not' should mention {missing!r}")
        features = lower.split("## features", 1)[1].split("\n## ", 1)[0]
        self.assertRegex(features, r"subset[^\n]*mermaid|mermaid[^\n]*subset")
        self.assertIn(".rpm", readme)

    def test_the_readme_quotes_no_startup_time_measured_before_the_editor(self):
        # The 0.37 s figure predates CodeMirror (ARCHITECTURE.md said so) while
        # the README advertised it as current.
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        self.assertNotIn("0.37 s", readme)
        perf = (ROOT / "docs" / "ARCHITECTURE.md").read_text(encoding="utf-8").split("## Performance", 1)[1]
        startup = next(line for line in perf.splitlines() if line.startswith("- **Startup:**"))
        self.assertNotIn("before the CodeMirror editor", startup)

    def test_python_test_dependencies_live_in_one_file_ci_installs(self):
        # The browser suites needed packages listed only in prose and in CI.
        reqs = ROOT / "tests" / "requirements.txt"
        self.assertTrue(reqs.is_file(), "tests/requirements.txt is missing")
        names = {line.split(">")[0].split("=")[0].split("<")[0].strip().lower()
                 for line in reqs.read_text(encoding="utf-8").splitlines()
                 if line.strip() and not line.startswith("#")}
        self.assertIn("playwright", names)
        ci = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        self.assertIn("pip install -r tests/requirements.txt", ci)
        self.assertNotIn("pip install pytest playwright", ci)
        self.assertIn("tests/requirements.txt", (ROOT / "docs" / "ARCHITECTURE.md").read_text(encoding="utf-8"))

    def test_releases_are_published_as_pre_releases_with_checksums(self):
        release = (ROOT / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
        self.assertIn("prerelease: true", release)
        self.assertNotIn("prerelease: false", release)
        self.assertIn("SHA256SUMS", release, "the release should carry a checksum file")
        self.assertIn("sha256sum", release)
        self.assertNotIn("webview-selftest", release, "the self-test build must never be released")

    def test_the_arch_installer_job_ships_a_real_package(self):
        # 0.2.4: the release workflow grew an Arch job, and a broken PKGBUILD
        # would only surface at tag time, months after the edit. Pin the pieces
        # that make the package installable: a quoted heredoc (makepkg must
        # read $pkgdir; the shell must not expand it), the desktop entry inside
        # the package, the unprivileged build makepkg insists on, and the
        # upload that attaches the .pkg.tar.zst before checksums runs.
        release = (ROOT / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
        self.assertIn("archlinux:latest", release)
        self.assertIn("<<\\PKGBUILD", release, "the heredoc must be quoted: $pkgdir belongs to makepkg")
        self.assertIn('sed -i "s/__TAG__/$TAG/; s|__REPO__|$REPO|" PKGBUILD', release)
        self.assertIn("packaging/arch/zephyr.desktop", release, "the package carries the launcher entry")
        self.assertIn("su builder -c", release, "makepkg refuses to run as root")
        self.assertIn("makepkg", release)
        self.assertIn("gh release upload", release)
        self.assertIn("needs: [build, arch]", release, "checksums must wait for the Arch package")
        desktop = (ROOT / "packaging" / "arch" / "zephyr.desktop").read_text(encoding="utf-8")
        self.assertIn("[Desktop Entry]", desktop)
        self.assertIn("Exec=zephyr", desktop)

    def test_the_arch_container_script_has_no_stray_apostrophes(self):
        # v0.2.6: a comment inside the single-quoted container script said
        # "image's" - the apostrophe silently ended the string, the container
        # received half a script, and the runner tried to run pacman itself
        # (exit 127). The script region between the two delimiters may hold
        # no apostrophes at all; this is the pin that would have caught it.
        release = (ROOT / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
        script = release.split("bash -ec '\n", 1)[1].split("\n            '\n", 1)[0]
        self.assertNotIn("'", script, "an apostrophe inside the container script silently ends its quoting")


if __name__ == "__main__":
    unittest.main()
