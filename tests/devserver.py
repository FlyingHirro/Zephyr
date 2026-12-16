"""Start the Rust dev server (src-tauri/src/dev_server.rs) for a test or a dev script.

The server runs the app's own command handlers on Tauri's mock runtime behind
HTTP, so the browser suites exercise the real backend. The binary is built once
per process with `cargo build --features dev-server`; set ZEPHYR_DEV_SERVER to
the path of a prebuilt binary to skip the build.

    with DevServer(vault) as server:
        page.goto(server.url)
        server.invoke("vault_index", {"root": str(vault), "force": True})
"""
import json
import os
import shutil
import subprocess
import sys
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parent.parent
TAURI = ROOT / "src-tauri"
EXE = ".exe" if sys.platform == "win32" else ""
_built = None


def binary() -> Path:
    """The dev server binary, built on first use."""
    global _built
    prebuilt = os.environ.get("ZEPHYR_DEV_SERVER")
    if prebuilt:
        return Path(prebuilt)
    if _built is None:
        cargo = shutil.which("cargo")
        if not cargo:
            raise unittest.SkipTest("cargo is not installed: the browser suites run against the Rust dev server")
        subprocess.run([cargo, "build", "--quiet", "--features", "dev-server", "--bin", "zephyr-dev-server"],
                       cwd=TAURI, check=True)
        _built = TAURI / "target" / "debug" / f"zephyr-dev-server{EXE}"
    return _built


class DevServer:
    """One dev server process on a free port, serving src/ over `vault`."""

    def __init__(self, vault, timeout=10.0):
        self.vault = Path(vault)
        self.timeout = timeout
        self.process = None
        self.port = None

    def __enter__(self):
        env = {**os.environ, "ZEPHYR_VAULT": str(self.vault), "ZEPHYR_PORT": "0", "ZEPHYR_STDIN_LIFELINE": "1"}
        self.process = subprocess.Popen([str(binary())], env=env, stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, text=True)
        line = self.process.stdout.readline()
        if "127.0.0.1:" not in line:
            self.__exit__(None, None, None)
            raise RuntimeError(f"the dev server did not start: {line!r}")
        self.port = int(line.split("127.0.0.1:", 1)[1].split("/", 1)[0])
        return self

    def __exit__(self, *exc):
        if self.process:
            try:
                self.process.stdin.close()   # the lifeline: the server exits on EOF
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
            self.process.stdout.close()
            self.process = None

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}/"

    def invoke(self, cmd, args=None, timeout=None):
        """The raw answer: {"ok": true, "result": ...} or {"ok": false, "error": ...}."""
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/ipc/{quote(cmd)}", method="POST",
            data=json.dumps(args or {}).encode("utf-8"), headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=timeout or self.timeout) as response:
            return json.loads(response.read().decode("utf-8"))

    def call(self, cmd, args=None):
        """The result, or an AssertionError carrying the backend's message."""
        answer = self.invoke(cmd, args)
        if not answer["ok"]:
            raise AssertionError(f"{cmd} failed: {answer['error']}")
        return answer["result"]

    def set_vault(self, root):
        """The folder the next open_vault answers (the picker's stand-in)."""
        return self.call("harness_vault", {"root": str(root)})

    def state(self):
        """The close guard, the graph layout, the watcher and the backend's limits."""
        return self.call("harness_state")


class DevServerCase(unittest.TestCase):
    """A test that talks to a dev server over `self.vault`, one server per test."""

    REQUEST_TIMEOUT = 3.0

    def serve(self, vault):
        self.vault = Path(vault).resolve()
        self.server = DevServer(self.vault, timeout=self.REQUEST_TIMEOUT).__enter__()
        self.addCleanup(self.server.__exit__, None, None, None)
        self.port = self.server.port
        self.limits = self.server.state()["limits"]

    def invoke(self, cmd, args=None):
        try:
            return self.server.invoke(cmd, args)
        except urllib.error.HTTPError as exc:
            self.fail(f"{cmd} returned HTTP {exc.code}")
        except Exception as exc:
            self.fail(f"{cmd} did not answer within {self.REQUEST_TIMEOUT}s: {exc!r}")
