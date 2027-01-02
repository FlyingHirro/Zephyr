//! The dev server: the real frontend in a browser, over the real commands.
//! Built only with the `dev-server` feature, never part of the app.
//!
//!     cargo run --features dev-server --bin zephyr-dev-server
//!     # http://127.0.0.1:8123/index.html
//!
//! Env: ZEPHYR_VAULT (the vault open_vault answers; default examples/vault),
//! ZEPHYR_PORT (default 8123; 0 picks a free port, printed on the first line),
//! ZEPHYR_STDIN_LIFELINE (set: exit when stdin closes, so a test runner that
//! dies takes the server with it).
//!
//! It serves src/ with a `window.__TAURI__` stand-in whose invoke() posts to
//! /ipc/<command>. Every command runs through `commands()`, the list run()
//! registers, on Tauri's mock runtime: arguments are decoded and answers encoded
//! exactly as in the app, and the handlers are the app's own. Only what needs a
//! desktop is replaced:
//!
//! - open_vault answers the configured vault instead of showing a folder picker;
//! - open_external applies the app's allowlist and opens nothing;
//! - close_window records the authorised close instead of closing a window;
//! - close_requested (a window event in the app) runs the app's close decision.
//!
//! The harness_* commands are for tests: harness_delay and harness_fail make
//! calls arrive late or fail like the filesystem would, harness_calls counts
//! what the page sent, harness_vault sets the folder the next open_vault picks and
//! harness_state reports the guard, the graph and the watcher.

use crate::*;
use std::io::{BufRead, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::Instant;
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY};
use tauri::webview::InvokeRequest;

/// Fault injection, set by harness_delay and harness_fail.
#[derive(Default)]
struct Faults {
    slow_ms: u64,
    slow_commands: Vec<String>,
    /// Only calls whose `root` is one of these are slowed (empty: any).
    slow_roots: Vec<String>,
    /// Only the next this-many matching calls are slowed (None: all).
    slow_times: Option<i64>,
    fail_times: HashMap<String, u64>,
}

#[derive(Default)]
struct Counters {
    calls: HashMap<String, u64>,
    ms: HashMap<String, f64>,
    /// Index builds: commands after which the cached index is a new one.
    builds: u64,
    /// B134: vault_index calls that asked for a full rebuild (force), counted
    /// apart so a test can tell a save's incremental refresh from a forced one.
    forced_index: u64,
    close_requests: u64,
}

struct DevServer {
    webview: tauri::WebviewWindow<MockRuntime>,
    src: PathBuf,
    csp: String,
    vault: Mutex<PathBuf>,
    /// B115: what `reopen_last_vault` answers. Nothing is remembered unless a
    /// test says so, so the browser suites keep their empty start.
    last_vault: Mutex<Option<PathBuf>>,
    faults: Mutex<Faults>,
    counters: Mutex<Counters>,
    /// One command at a time, as the app's main thread runs them.
    gate: Mutex<()>,
}

const STUB: &str = r#"window.__TAURI__ = {
  core: {
    invoke: async (cmd, args = {}) => {
      const res = await fetch('/ipc/' + encodeURIComponent(cmd), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(args)
      });
      const body = await res.json();
      if (!body.ok) throw new Error(body.error || 'IPC failed');
      return body.result;
    }
  },
  // The app listens for close-requested and vault-changed, and guards on
  // TAURI.event being there; tests emit them by hand.
  event: {
    handlers: {},
    listen: async (name, handler) => {
      const list = window.__TAURI__.event.handlers[name] || [];
      list.push(handler);
      window.__TAURI__.event.handlers[name] = list;
      return () => { window.__TAURI__.event.handlers[name] = []; };
    },
    emit: async (name, payload) => {
      for (const handler of (window.__TAURI__.event.handlers[name] || [])) {
        await handler({ event: name, payload });
      }
    }
  }
};
"#;

/// The app's CSP from tauri.conf.json, so the browser enforces the policy the
/// app does. IPC here is fetch() to this server, so connect-src is 'self'.
fn app_csp(conf: &Path) -> Result<String, String> {
    let text = fs::read_to_string(conf).map_err(|e| format!("{}: {e}", conf.display()))?;
    let json: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let csp = json["app"]["security"]["csp"].as_object().ok_or("tauri.conf.json has no app.security.csp")?;
    Ok(csp
        .iter()
        .map(|(k, v)| {
            let value = if k == "connect-src" { "'self'" } else { v.as_str().unwrap_or("") };
            format!("{k} {value}")
        })
        .collect::<Vec<_>>()
        .join("; "))
}

fn mime_of(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        _ => "application/octet-stream",
    }
}

impl DevServer {
    fn state(&self) -> tauri::State<'_, AppState> {
        self.webview.state::<AppState>()
    }

    /// Which index the store holds, by address: a new one means a build.
    fn cached_index(&self) -> Option<usize> {
        let state = self.state();
        let cache = state.store.cache.lock().ok()?;
        cache.as_ref().map(|index| Arc::as_ptr(index) as usize)
    }

    /// Runs one command through the app's handlers on the mock runtime.
    fn invoke(&self, cmd: &str, args: serde_json::Value) -> Result<serde_json::Value, String> {
        let request = InvokeRequest {
            cmd: cmd.to_string(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().map_err(|e| format!("{e}"))?,
            body: InvokeBody::Json(args),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        };
        match get_ipc_response(&self.webview, request) {
            Ok(body) => body.deserialize::<serde_json::Value>().map_err(|e| e.to_string()),
            Err(serde_json::Value::String(message)) => Err(message),
            Err(other) => Err(other.to_string()),
        }
    }

    /// The commands a browser stands in for, and the harness_* commands.
    /// None: not one of them, so the app's own handler answers.
    fn special(&self, cmd: &str, args: &serde_json::Value) -> Option<Result<serde_json::Value, String>> {
        let state = self.state();
        let text = |key: &str| args.get(key).and_then(|v| v.as_str()).unwrap_or("").to_string();
        Some(match cmd {
            "open_vault" => {
                let vault = self.vault.lock().unwrap().clone();
                set_vault(&state, &vault).map(serde_json::Value::from)
            }
            "open_external" => external_url_allowed(&text("url")).map(|_| serde_json::Value::Null),
            "close_window" => {
                state.close_state.store(CLOSE_AUTHORIZED, Ordering::Release);
                Ok(serde_json::Value::Null)
            }
            "close_requested" => {
                if close_deferred(&state) {
                    self.counters.lock().unwrap().close_requests += 1;
                    Ok(serde_json::json!({ "prevented": true, "emit": "close-requested" }))
                } else {
                    Ok(serde_json::json!({ "prevented": false, "emit": null }))
                }
            }
            // What the folder picker answers next. The open vault only changes when
            // the page asks for open_vault, as in the app.
            "harness_vault" => {
                *self.vault.lock().unwrap() = PathBuf::from(text("root"));
                Ok(serde_json::Value::from(text("root")))
            }
            // B115: the remembered vault, as the real command answers it.
            "reopen_last_vault" => Ok(match self.last_vault.lock().unwrap().clone() {
                Some(path) => serde_json::Value::from(path.to_string_lossy().to_string()),
                None => serde_json::Value::Null,
            }),
            "harness_last_vault" => {
                *self.last_vault.lock().unwrap() = Some(PathBuf::from(text("root")));
                Ok(serde_json::Value::from(text("root")))
            }
            "harness_state" => Ok(self.report(&state)),
            "harness_delay" => Ok(self.delay(args)),
            "harness_fail" => {
                let times = args.get("times").and_then(|v| v.as_u64()).unwrap_or(1);
                let mut faults = self.faults.lock().unwrap();
                for name in args.get("commands").and_then(|v| v.as_array()).into_iter().flatten() {
                    faults.fail_times.insert(name.as_str().unwrap_or_default().to_string(), times);
                }
                Ok(serde_json::json!(faults.fail_times))
            }
            "harness_calls" => {
                let mut counters = self.counters.lock().unwrap();
                let answer = if args.get("detail").and_then(|v| v.as_bool()).unwrap_or(false) {
                    let ms: HashMap<&String, f64> =
                        counters.ms.iter().map(|(k, v)| (k, (v * 100.0).round() / 100.0)).collect();
                    serde_json::json!({ "calls": counters.calls, "ms": ms, "builds": counters.builds,
                                        "forced_index": counters.forced_index })
                } else {
                    serde_json::json!(counters.calls)
                };
                if args.get("reset").and_then(|v| v.as_bool()).unwrap_or(false) {
                    counters.calls.clear();
                    counters.ms.clear();
                    counters.builds = 0;
                    counters.forced_index = 0;
                }
                Ok(answer)
            }
            _ => return None,
        })
    }

    fn delay(&self, args: &serde_json::Value) -> serde_json::Value {
        let strings = |key: &str| -> Vec<String> {
            args.get(key)
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default()
        };
        let mut faults = self.faults.lock().unwrap();
        faults.slow_ms = args.get("ms").and_then(|v| v.as_u64()).unwrap_or(0);
        let commands = strings("commands");
        faults.slow_commands = if commands.is_empty() {
            vec!["read_file".into(), "read_canvas".into(), "file_state".into()]
        } else {
            commands
        };
        faults.slow_roots = strings("roots");
        faults.slow_times = args.get("times").and_then(|v| v.as_i64());
        serde_json::json!({
            "ms": faults.slow_ms, "commands": faults.slow_commands,
            "roots": faults.slow_roots, "times": faults.slow_times,
        })
    }

    fn report(&self, state: &AppState) -> serde_json::Value {
        let close = match state.close_state.load(Ordering::Acquire) {
            CLOSE_IDLE => "idle",
            CLOSE_WAITING => "waiting",
            _ => "authorized",
        };
        let graph = state.graph.lock().map(|slot| slot.sim.is_some()).unwrap_or(false);
        let watched =
            state.watcher.lock().ok().and_then(|slot| slot.as_ref().map(|w| w.root.to_string_lossy().to_string()));
        serde_json::json!({
            "close_state": close,
            "close_requests": self.counters.lock().unwrap().close_requests,
            "graph": graph,
            "watched": watched,
            "limits": {
                "attachment_dir": ATTACHMENT_DIR,
                "max_attachment_bytes": MAX_ATTACHMENT_BYTES,
                "max_asset_bytes": MAX_ASSET_BYTES,
                "max_canvas_bytes": MAX_CANVAS_BYTES,
                "max_graph_nodes": MAX_GRAPH_NODES,
            },
        })
    }

    /// How long this call waits first (harness_delay), counting it against `times`.
    fn wait_for(&self, cmd: &str, args: &serde_json::Value) -> u64 {
        let mut faults = self.faults.lock().unwrap();
        if faults.slow_ms == 0 || !faults.slow_commands.iter().any(|c| c == cmd) {
            return 0;
        }
        if !faults.slow_roots.is_empty() {
            let root = args.get("root").and_then(|v| v.as_str()).unwrap_or("");
            if !faults.slow_roots.iter().any(|r| r == root) {
                return 0;
            }
        }
        if let Some(times) = faults.slow_times.as_mut() {
            if *times <= 0 {
                return 0;
            }
            *times -= 1;
        }
        faults.slow_ms
    }

    fn ipc(&self, cmd: &str, raw: &[u8]) -> Result<serde_json::Value, String> {
        let args: serde_json::Value = if raw.is_empty() {
            serde_json::json!({})
        } else {
            serde_json::from_slice(raw).map_err(|e| format!("Bad arguments for {cmd}: {e}"))?
        };
        let args = if args.is_null() { serde_json::json!({}) } else { args };
        let counted = !cmd.starts_with("harness_");
        if counted {
            *self.counters.lock().unwrap().calls.entry(cmd.to_string()).or_default() += 1;
        }
        if cmd == "vault_index" && args.get("force").and_then(|v| v.as_bool()).unwrap_or(false) {
            self.counters.lock().unwrap().forced_index += 1;
        }
        // Slept outside the gate, so a slow call does not hold up every other one.
        let wait = self.wait_for(cmd, &args);
        if wait > 0 {
            thread::sleep(Duration::from_millis(wait));
        }
        {
            let mut faults = self.faults.lock().unwrap();
            if let Some(left) = faults.fail_times.get_mut(cmd).filter(|n| **n > 0) {
                *left -= 1;
                return Err(format!("Simulated filesystem failure for {cmd}"));
            }
        }
        let started = Instant::now();
        let index_before = self.cached_index();
        let result = {
            let _gate = self.gate.lock().unwrap_or_else(|e| e.into_inner());
            match self.special(cmd, &args) {
                Some(answer) => answer,
                None => self.invoke(cmd, args),
            }
        };
        let index_after = self.cached_index();
        if index_after.is_some() && index_after != index_before {
            self.counters.lock().unwrap().builds += 1;
        }
        if counted {
            *self.counters.lock().unwrap().ms.entry(cmd.to_string()).or_default() +=
                started.elapsed().as_secs_f64() * 1000.0;
        }
        result
    }

    /// One connection, one request: read it, answer it, close.
    fn serve(&self, mut stream: TcpStream) {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
        let response = match read_request(&mut stream) {
            Ok(request) => self.answer(request),
            Err(e) => Response::new(400, e.to_string().into_bytes(), "text/plain"),
        };
        let _ = response.write_to(&mut stream);
    }

    fn answer(&self, request: Request) -> Response {
        let url = request.target.split('?').next().unwrap_or("/").to_string();
        if request.method == "POST" && url.starts_with("/ipc/") {
            let cmd = percent_decode(&url["/ipc/".len()..]);
            let payload = match self.ipc(&cmd, &request.body) {
                Ok(result) => serde_json::json!({ "ok": true, "result": result }),
                Err(error) => serde_json::json!({ "ok": false, "error": error }),
            };
            return Response::new(200, payload.to_string().into_bytes(), "application/json");
        }
        self.file(&url)
    }

    fn file(&self, url: &str) -> Response {
        if url == "/harness-stub.js" {
            return Response::new(200, STUB.as_bytes().to_vec(), mime_of(Path::new("x.js")));
        }
        if url == "/" || url == "/index.html" {
            return match fs::read_to_string(self.src.join("index.html")) {
                Ok(html) => {
                    let html = html.replacen("<script", "<script src=\"harness-stub.js\"></script>\n    <script", 1);
                    Response::new(200, html.into_bytes(), "text/html; charset=utf-8").csp(&self.csp)
                }
                Err(e) => Response::new(500, e.to_string().into_bytes(), "text/plain"),
            };
        }
        let relative = percent_decode(url.trim_start_matches(['/', ':']));
        let candidate = self.src.join(relative);
        // Only files inside src/ (symlinks resolved), never anything beside it.
        let inside = candidate.canonicalize().ok().filter(|real| real.starts_with(&self.src) && real.is_file());
        match inside.and_then(|real| fs::read(&real).ok().map(|bytes| (real, bytes))) {
            Some((real, bytes)) => {
                let response = Response::new(200, bytes, mime_of(&real));
                if response.mime.starts_with("text/html") {
                    response.csp(&self.csp)
                } else {
                    response
                }
            }
            None => Response::new(404, b"not found".to_vec(), "text/plain"),
        }
    }
}

/// The part of an HTTP/1.1 request the dev server reads.
struct Request {
    method: String,
    target: String,
    body: Vec<u8>,
}

fn read_request(stream: &mut TcpStream) -> std::io::Result<Request> {
    let bad = |what: &str| std::io::Error::new(std::io::ErrorKind::InvalidData, what.to_string());
    let mut reader = std::io::BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let mut parts = line.split_whitespace();
    let method = parts.next().ok_or_else(|| bad("no method"))?.to_string();
    let target = parts.next().ok_or_else(|| bad("no target"))?.to_string();
    let mut length = 0usize;
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 || line.trim_end().is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                length = value.trim().parse().map_err(|_| bad("bad content-length"))?;
            }
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body)?;
    Ok(Request { method, target, body })
}

struct Response {
    code: u16,
    body: Vec<u8>,
    mime: &'static str,
    csp: Option<String>,
}

impl Response {
    fn new(code: u16, body: Vec<u8>, mime: &'static str) -> Self {
        Response { code, body, mime, csp: None }
    }

    fn csp(mut self, policy: &str) -> Self {
        self.csp = Some(policy.to_string());
        self
    }

    fn write_to(&self, stream: &mut TcpStream) -> std::io::Result<()> {
        let reason = match self.code {
            200 => "OK",
            400 => "Bad Request",
            404 => "Not Found",
            _ => "Internal Server Error",
        };
        let mut head = format!(
            "HTTP/1.1 {} {reason}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n",
            self.code,
            self.mime,
            self.body.len()
        );
        if let Some(csp) = &self.csp {
            head.push_str(&format!("Content-Security-Policy: {csp}\r\n"));
        }
        head.push_str("\r\n");
        stream.write_all(head.as_bytes())?;
        stream.write_all(&self.body)?;
        stream.flush()
    }
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(byte) = u8::from_str_radix(&text[i + 1..i + 3], 16) {
                out.push(byte);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Runs the dev server until the process is stopped.
pub fn main() -> Result<(), String> {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let src = manifest.join("../src").canonicalize().map_err(|e| format!("src/: {e}"))?;
    let vault =
        std::env::var_os("ZEPHYR_VAULT").map(PathBuf::from).unwrap_or_else(|| manifest.join("../examples/vault"));
    let port: u16 = std::env::var("ZEPHYR_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(8123);
    let csp = app_csp(&manifest.join("tauri.conf.json"))?;

    let app = mock_builder()
        .invoke_handler(commands())
        .manage(AppState::default())
        .build(mock_context(noop_assets()))
        .map_err(|e| e.to_string())?;
    let webview =
        tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().map_err(|e| e.to_string())?;
    // As if the folder had been picked: the commands scope every path to it.
    set_vault(&webview.state::<AppState>(), &vault)?;

    let listener = TcpListener::bind(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    let bound = listener.local_addr().map(|a| a.port()).unwrap_or(port);
    println!("Zephyr dev server: http://127.0.0.1:{bound}/index.html  vault={}", vault.display());
    let _ = std::io::stdout().flush();

    if std::env::var_os("ZEPHYR_STDIN_LIFELINE").is_some() {
        thread::spawn(|| {
            let _ = std::io::stdin().read_to_end(&mut Vec::new());
            std::process::exit(0);
        });
    }

    let server = Arc::new(DevServer {
        webview,
        src,
        csp,
        vault: Mutex::new(vault),
        last_vault: Mutex::new(None),
        faults: Mutex::new(Faults::default()),
        counters: Mutex::new(Counters::default()),
        gate: Mutex::new(()),
    });
    for stream in listener.incoming().flatten() {
        let server = server.clone();
        thread::spawn(move || server.serve(stream));
    }
    drop(app);
    Ok(())
}
