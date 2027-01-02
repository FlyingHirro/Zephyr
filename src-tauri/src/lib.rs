// Zephyr backend — plain .md files on disk plus a cached vault index
// (wiki-links, tasks, stats). No database, no cloud, no async runtime.
//
// This file is the bootstrap: the shared imports, the module list and run(),
// which registers every command. The modules are glob-imported here and each one
// starts with `use crate::*;`, so they see one flat namespace, as when all of
// this lived in one file:
//
//   state        AppState, vault scoping, the close guard
//   commands/    the Tauri commands, one file per domain (thin wrappers)
//   files        renames and directory entries     canvas    .canvas documents
//   metadata     frontmatter rows for the table    graph     the layout physics
//   attachments  pasted files and asset reads      watcher   the notify watcher
//   zephyr_vault storage, index, prose, search, tasks (shared with zephyr-cli)

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use walkdir::WalkDir;
pub use zephyr_vault::cli;
pub use zephyr_vault::*;

mod attachments;
mod canvas;
mod commands;
#[cfg(feature = "dev-server")]
pub mod dev_server;
mod files;
mod graph;
mod metadata;
#[cfg(feature = "webview-selftest")]
mod selftest;
mod state;
mod watcher;

use attachments::*;
use canvas::*;
use commands::attachments::*;
use commands::canvas::*;
use commands::graph::*;
use commands::journal::*;
use commands::notes::*;
use commands::tasks::*;
use commands::vault::*;
use commands::window::*;
use files::*;
use graph::*;
use metadata::*;
use state::*;
use watcher::*;

pub fn run() {
    let builder = tauri::Builder::default().plugin(tauri_plugin_dialog::init());
    #[cfg(feature = "webview-selftest")]
    let builder = builder.plugin(selftest::plugin()).invoke_handler(selftest::with_commands(commands()));
    #[cfg(not(feature = "webview-selftest"))]
    let builder = builder.invoke_handler(commands());
    builder
        // Dev measurement hook (dev/measure-startup.sh): with ZEPHYR_STARTUP_PROBE
        // set, report when the page has finished loading. Silent otherwise.
        .on_page_load(|_webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Finished
                && std::env::var_os("ZEPHYR_STARTUP_PROBE").is_some()
            {
                eprintln!("zephyr-startup-probe: page loaded");
            }
        })
        // A close request goes to the page first: Zephyr resolves unsaved work and
        // answers with close_window. Only that authorized close goes through. Any other
        // request is deferred again - including a repeat while a dialog is open, which
        // re-emits so the dialog can be found - so cancelling a save cannot leave the
        // next close unprotected.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let state = window.state::<AppState>();
                if !close_deferred(&state) {
                    return;
                }
                api.prevent_close();
                let _ = window.app_handle().emit("close-requested", ());
                // B149: a page that stops answering - its process gone, or a
                // save that never lands - must not make the window unclosable.
                // After CLOSE_GRACE_MS the offer goes out natively: the page
                // has no voice left to answer with. One timer per episode.
                if state.close_timer.compare_exchange(false, true,
                        Ordering::AcqRel, Ordering::Acquire).is_ok()
                {
                    let app = window.app_handle().clone();
                    let close_state = state.close_state.clone();
                    let close_timer = state.close_timer.clone();
                    thread::spawn(move || {
                        thread::sleep(Duration::from_millis(CLOSE_GRACE_MS));
                        // Only while the page has not answered: an authorized
                        // or cancelled close needs no offer, and the window
                        // may be gone already.
                        if close_state.load(Ordering::Acquire) == CLOSE_WAITING {
                            let st = close_state.clone();
                            let tmr = close_timer.clone();
                            let ap = app.clone();
                            use tauri_plugin_dialog::{MessageDialogButtons, MessageDialogKind};
                            app.dialog()
                                .message("The page is not responding. Close anyway? Drafts journaled before this stay in the journal; anything newer is lost with the page.")
                                .title("Zephyr")
                                .buttons(MessageDialogButtons::OkCancel)
                                .kind(MessageDialogKind::Warning)
                                .show(move |ok| {
                                    if ok {
                                        let _ = crate::authorize_and_close(&ap, &st);
                                    } else {
                                        // Back to idle: the next close request
                                        // gets the same protection instead of
                                        // slipping past it.
                                        st.store(CLOSE_IDLE, Ordering::Release);
                                    }
                                    tmr.store(false, Ordering::Release);
                                });
                        } else {
                            close_timer.store(false, Ordering::Release);
                        }
                    });
                }
            }
        })
        .manage(AppState::default())
        .run(tauri::generate_context!())
        .expect("error while running Zephyr");
}

/// Every command the page may invoke. One list, registered by run() and by the
/// dev server (src/dev_server.rs), so the browser tests call the same handlers.
pub(crate) fn commands<R: tauri::Runtime>() -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        open_vault,
        reopen_last_vault,
        open_external,
        close_window,
        list_dir,
        read_file,
        file_state,
        write_file,
        delete_file,
        create_file,
        create_folder,
        rename_folder,
        move_path,
        list_folders,
        create_canvas,
        close_cancel,
        journal_list,
        journal_read,
        journal_save,
        journal_discard,
        search_files,
        vault_index,
        vault_index_delta,
        get_backlinks,
        apply_task_edit,
        rename_note,
        read_canvas,
        save_canvas,
        list_canvas,
        get_folder_metadata,
        save_attachment,
        read_asset,
        graph_seed,
        graph_edges,
        graph_tick,
        graph_stop,
        watch_vault
    ]
}

#[cfg(test)]
mod tests;
