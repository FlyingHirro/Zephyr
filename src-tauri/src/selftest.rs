//! The real-WebView self-test (feature `webview-selftest`, never in a release).
//!
//! Every browser suite runs the page in Chromium; users get WebKitGTK, WebView2
//! or WKWebView. This build injects `tests/webview/selftest.js` into the app's
//! own WebView, where it drives the interface and reports here. The app prints
//! each step to stdout and exits 0 (passed), 1 (a step failed) or 2 (no report
//! within the time limit). `tests/test_webview_selftest.py` runs it.
//!
//! The only other difference from the shipped app: `open_vault` takes
//! `ZEPHYR_SELFTEST_VAULT` instead of showing the folder picker.
//!
//! A page script cannot make a real drag: a synthetic `DragEvent` skips the
//! platform's own drag-and-drop loop, which is where Windows broke the board
//! (B68). So for the board step the app prints where to drag, in screen pixels,
//! and the test driver moves the real mouse (`ZEPHYR_SELFTEST_DRIVER=1`).

use crate::*;
use std::io::Write;

const SCRIPT: &str = include_str!("../../tests/webview/selftest.js");
const TIME_LIMIT: Duration = Duration::from_secs(120);

/// The folder `open_vault` opens without a picker, when the self-test runs.
pub(crate) fn vault() -> Option<PathBuf> {
    std::env::var_os("ZEPHYR_SELFTEST_VAULT").map(PathBuf::from)
}

/// Injects the script into every page load and arms the time limit.
pub(crate) fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("zephyr-selftest")
        .js_init_script(SCRIPT.to_string())
        .setup(|app, _| {
            let app = app.clone();
            thread::spawn(move || {
                thread::sleep(TIME_LIMIT);
                println!("selftest: no report within {}s", TIME_LIMIT.as_secs());
                println!("selftest: done");
                std::io::stdout().flush().ok();
                app.exit(2);
            });
            Ok(())
        })
        .build()
}

/// The app's commands plus the two the script reports and acts through.
pub(crate) fn with_commands<R: tauri::Runtime>(
    base: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    let own = own_commands::<R>();
    move |invoke: tauri::ipc::Invoke<R>| {
        if invoke.message.command().starts_with("selftest_") {
            own(invoke)
        } else {
            base(invoke)
        }
    }
}

fn own_commands<R: tauri::Runtime>() -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![selftest_report, selftest_touch, selftest_vault, selftest_drag]
}

/// The folder the self-test opened, as the page got it from `open_vault`.
#[tauri::command]
fn selftest_vault() -> Option<String> {
    vault().map(|p| p.to_string_lossy().to_string())
}

/// The script's verdict: every step it ran, then exit.
#[tauri::command]
fn selftest_report<R: tauri::Runtime>(app: tauri::AppHandle<R>, ok: bool, steps: Vec<String>) {
    for step in &steps {
        println!("selftest: {step}");
    }
    println!("selftest: {}", if ok { "passed" } else { "FAILED" });
    println!("selftest: done");
    std::io::stdout().flush().ok();
    app.exit(if ok { 0 } else { 1 });
}

/// An outside change, the way another program would make it: plain bytes on
/// disk, not through the app's save path. Only inside the open vault.
#[tauri::command]
fn selftest_touch(path: String, text: String, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let path = vault_path(&state, &path)?;
    fs::write(&path, text).map_err(|e| e.to_string())
}

/// Asks the test driver for a real mouse drag between two points of the page
/// (CSS pixels from the top left of the window's content). Prints them in
/// physical screen pixels and returns true, or returns false when no driver
/// moves the mouse on this platform.
#[tauri::command]
fn selftest_drag<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    from: (f64, f64),
    to: (f64, f64),
) -> Result<bool, String> {
    if std::env::var("ZEPHYR_SELFTEST_DRIVER").as_deref() != Ok("1") {
        return Ok(false);
    }
    let origin = window.inner_position().map_err(|e| e.to_string())?;
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let at = |(x, y): (f64, f64)| (origin.x + (x * scale).round() as i32, origin.y + (y * scale).round() as i32);
    let (a, b) = (at(from), at(to));
    println!("selftest-drag: {} {} {} {}", a.0, a.1, b.0, b.1);
    std::io::stdout().flush().ok();
    Ok(true)
}
