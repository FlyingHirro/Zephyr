//! The Tauri commands, by domain. Each one is a thin wrapper: it resolves the
//! path inside the open vault and calls the code in the modules beside this one
//! or in zephyr_vault.

pub mod attachments;
pub mod canvas;
pub mod graph;
pub mod journal;
pub mod notes;
pub mod tasks;
pub mod vault;
pub mod window;
