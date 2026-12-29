//! Versioned reads, exclusive creates and safe replacement: the rules that keep a
//! note's bytes intact. Moved out of lib.rs unchanged (P2.3), then into this crate; the tauri commands
//! that call these stay in lib.rs.

use crate::*;

/// The version of a file's exact bytes. Content-derived, so an edit made by
/// another program that left the modification time alone is still a new version.
pub fn revision_of(bytes: &[u8]) -> String {
    let len = bytes.len();
    let mut forward: u64 = 0xcbf29ce4842223f5;
    let mut back: u64 = 0x9e3779b97f4a7c15;
    for b in bytes {
        forward ^= *b as u64;
        forward = forward.wrapping_mul(0x100000001b3);
    }
    for b in bytes.iter().rev() {
        back ^= *b as u64;
        back = back.wrapping_mul(0x85ebca6b99ea9b77);
    }
    format!("v{len}-{forward:016x}-{back:016x}")
}

pub fn read_content_at(path: &Path) -> Result<FileContent, String> {
    let bytes = fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let content = String::from_utf8(bytes.clone()).map_err(|_| format!("{} is not UTF-8 text", path.display()))?;
    Ok(FileContent {
        content,
        revision: revision_of(&bytes),
        eol: {
            // B104: the file's own majority ending, ties to LF — not "any CRLF
            // wins". A note with 501 LF lines and one CRLF line saves as LF,
            // so git sees one line changed instead of 502.
            let crlf = bytes.windows(2).filter(|w| *w == b"\r\n").count();
            let lf = bytes.iter().filter(|b| **b == b'\n').count().saturating_sub(crlf);
            if crlf > lf { "crlf" } else { "lf" }.to_string()
        },
        final_newline: bytes.ends_with(b"\n"),
        bytes: bytes.len(),
        mtime_ms: mtime_ms(path),
    })
}

pub fn disk_state_at(path: &Path) -> DiskState {
    match fs::read(path) {
        Ok(bytes) => DiskState {
            exists: true,
            unreadable: false,
            revision: revision_of(&bytes),
            bytes: bytes.len(),
            mtime_ms: mtime_ms(path),
        },
        // B108: only NotFound is gone. A transient failure — a Windows file
        // lock, a dropped network drive — must not report the note as deleted.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            DiskState { exists: false, unreadable: false, revision: String::new(), bytes: 0, mtime_ms: 0 }
        }
        Err(_) => DiskState { exists: true, unreadable: true, revision: String::new(), bytes: 0, mtime_ms: 0 },
    }
}

pub fn tmp_name(target: &Path, counter: u64) -> String {
    let base = target.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    // B107: the temp name adds to the note's own name and must stay under the
    // filesystem's 255-byte component limit, so a note with a very long name
    // can still be saved. ".zephyr-tmp-" plus "-" plus a counter of at most
    // 20 digits leaves 222 bytes for the base.
    let mut end = base.len().min(222);
    while end > 0 && !base.is_char_boundary(end) {
        end -= 1;
    }
    // Nothing after the last dot, so a temp file never looks like a note or a canvas.
    format!(".zephyr-tmp-{}-{counter}", &base[..end])
}

/// Before 0.2.2 a Windows save moved the note aside to `.zephyr-old-<name>`
/// and then moved the new bytes in. A crash between the two left nothing at the
/// note's path: the old text in the backup, the new (already synced) text in a
/// `.zephyr-tmp-<name>-<n>` file. This puts each such note back from its backup
/// and keeps the newest temp file's text as the note's recovery draft, so the
/// journal offers it like any other unsaved draft. A backup whose note still
/// exists is left alone: the save landed and the note is the truth. Answers
/// the notes it put back.
pub fn recover_interrupted_saves(vault: &Path) -> Vec<String> {
    let mut restored = Vec::new();
    let backups: Vec<PathBuf> = WalkDir::new(vault)
        .into_iter()
        .filter_entry(|e| !(e.file_type().is_dir() && is_ignored(e.path())))
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_file() && e.file_name().to_string_lossy().starts_with(OLD_PREFIX))
        .map(|e| e.into_path())
        .collect();
    for backup in backups {
        let (Some(dir), Some(file)) = (backup.parent(), backup.file_name()) else { continue };
        let name = file.to_string_lossy()[OLD_PREFIX.len()..].to_string();
        if name.is_empty() {
            continue;
        }
        let note = dir.join(&name);
        if fs::symlink_metadata(&note).is_ok() || move_no_clobber(&backup, &note).is_err() {
            continue;
        }
        if let Some(tmp) = newest_temp_for(dir, &name) {
            let kept = fs::read_to_string(&tmp).ok();
            let current = fs::read_to_string(&note).ok();
            match kept {
                Some(text) if Some(&text) == current.as_ref() => {
                    fs::remove_file(&tmp).ok();
                }
                Some(text) => {
                    let why = "Recovered from a save that was interrupted (Zephyr 0.2.1 or earlier on Windows)";
                    if journal_write(vault, &note, &text, why).is_ok() {
                        fs::remove_file(&tmp).ok();
                    }
                }
                None => {}
            }
        }
        restored.push(note.to_string_lossy().to_string());
    }
    restored.sort();
    restored
}

const OLD_PREFIX: &str = ".zephyr-old-";

/// The most recently modified `.zephyr-tmp-<name>-<n>` in `dir`.
fn newest_temp_for(dir: &Path, name: &str) -> Option<PathBuf> {
    let prefix = format!(".zephyr-tmp-{name}-");
    fs::read_dir(dir)
        .ok()?
        .filter_map(|e| e.ok())
        .filter(|e| {
            let n = e.file_name().to_string_lossy().to_string();
            n.strip_prefix(&prefix).is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()))
        })
        .max_by_key(|e| e.metadata().and_then(|m| m.modified()).ok())
        .map(|e| e.path())
}

/// Put `tmp` in place of `target` in one step. `fs::rename` replaces an
/// existing file on every platform (on Windows it is MoveFileExW with
/// MOVEFILE_REPLACE_EXISTING), so the note's path always holds either the old
/// bytes or the new ones, never nothing.
pub fn replace_file(target: &Path, tmp: &Path) -> Result<(), String> {
    // B105: renaming over a symlink replaces the link itself and leaves the
    // real file holding the old text. Resolve the link and replace what it
    // points at instead. (A hard link still splits: atomic replacement is
    // inherently entry-level — the same trade every editor's atomic save makes.)
    let real = if fs::symlink_metadata(target).map(|m| m.file_type().is_symlink()).unwrap_or(false) {
        target.canonicalize().unwrap_or_else(|_| target.to_path_buf())
    } else {
        target.to_path_buf()
    };
    fs::rename(tmp, &real).map_err(|e| format!("could not replace {}: {e}", target.display()))?;
    sync_parent(&real);
    Ok(())
}

/// Syncs the folder that holds `target`, so the directory entry the rename just
/// changed reaches the disk too; without it a power cut soon after a save can
/// bring back the old entry, and with it the old bytes. Unix only: Windows
/// cannot open a folder as a file through std, and NTFS journals the rename.
/// Best effort: the new bytes are already in place, so a failure here is not a
/// failed save.
fn sync_parent(target: &Path) {
    #[cfg(unix)]
    if let Some(dir) = target.parent() {
        if fault("dirsync").is_err() {
            return;
        }
        if let Ok(folder) = fs::File::open(dir) {
            let _ = folder.sync_all();
            #[cfg(test)]
            SYNCED_DIRS.with(|d| d.borrow_mut().push(dir.to_path_buf()));
        }
    }
    #[cfg(not(unix))]
    let _ = target;
}

// Test-only fault injection: a test names one step of write_via_temp and the
// write fails there, the way a permission error, a full disk or a refused rename
// would. Outside `cargo test` `fault` is an empty function.
#[cfg(test)]
thread_local! {
    pub(crate) static FAIL_AT: std::cell::Cell<Option<&'static str>> = const { std::cell::Cell::new(None) };
    /// Folders `sync_parent` synced on this thread, for the tests.
    pub(crate) static SYNCED_DIRS: std::cell::RefCell<Vec<std::path::PathBuf>> = const { std::cell::RefCell::new(Vec::new()) };
}

#[inline(always)]
fn fault(_step: &'static str) -> Result<(), String> {
    #[cfg(test)]
    if FAIL_AT.with(|f| f.get()) == Some(_step) {
        return Err(format!("injected failure at {_step}"));
    }
    Ok(())
}

/// The bytes land in a temporary file that is flushed and synced, the target is
/// checked again while the write gate is held, then the temp replaces it.
pub fn write_via_temp(target: &Path, tmp: &Path, bytes: &[u8], expected: Option<&str>) -> Result<(), String> {
    fault("create")?;
    let mut file =
        fs::OpenOptions::new().write(true).create_new(true).open(tmp).map_err(|e| format!("{}: {e}", tmp.display()))?;
    #[cfg(unix)]
    if let Ok(mode) = target.metadata().map(|m| m.permissions()) {
        file.set_permissions(mode).map_err(|e| e.to_string())?;
    }
    file.write_all(bytes).map_err(|e| format!("{}: {e}", tmp.display()))?;
    fault("write")?;
    file.flush().map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    fault("sync")?;
    drop(file);
    if let Some(want) = expected {
        let again = fs::read(target).ok().map(|b| revision_of(&b));
        if again.as_deref() != Some(want) {
            return Err(CONFLICT.to_string());
        }
    }
    fault("replace")?;
    replace_file(target, tmp)
}

pub fn conflict_outcome(disk: &[u8], disk_rev: &str, mine: &str, journal_warning: Option<String>) -> WriteOutcome {
    let preview: String = String::from_utf8_lossy(disk).chars().take(MAX_CONFLICT_PREVIEW).collect();
    let message = match journal_warning {
        Some(w) => format!("The file on disk changed since Zephyr read it. Nothing was written; your draft is in the editor, but the recovery copy failed: {w}"),
        None => "The file on disk changed since Zephyr read it. Nothing was written; your draft is kept.".to_string(),
    };
    WriteOutcome {
        status: CONFLICT.to_string(),
        revision: mine.to_string(),
        disk_revision: Some(disk_rev.to_string()),
        disk_content: Some(preview),
        message: Some(message),
        bytes: disk.len(),
        mtime_ms: 0,
    }
}

/// `target`'s path relative to `vault`, tolerant of the picked form:
/// `strip_prefix` first (the common case), then the canonical forms of both
/// (B92: the page's paths go through symlinks on Linux, or arrive as
/// `C:\...` against a canonical `\\?\C:\...` vault on Windows). None when the
/// target is genuinely outside the vault.
pub fn relative_to(vault: &Path, target: &Path) -> Option<PathBuf> {
    if let Ok(rel) = target.strip_prefix(vault) {
        return Some(rel.to_path_buf());
    }
    let real_target = target.canonicalize().ok()?;
    let real_vault = vault.canonicalize().ok()?;
    real_target.strip_prefix(real_vault).ok().map(Path::to_path_buf)
}

/// A short stable hash for long journal names (B107). FNV-1a, the same family
/// as `revision_of`.
fn short_hash(s: &str) -> String {
    let mut h: u64 = 0xcbf29ce4842223f5;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

/// Where a draft that could not be written is kept: one entry per document,
/// replaced by the next failed save and removed once a save lands.
pub fn journal_path(vault: &Path, target: &Path) -> Option<PathBuf> {
    // Mirror the vault's own layout inside the journal. Flatting `Projects/Gamma.md`
    // to `Projects-Gamma.md` gave it the same entry as a note literally named
    // `Projects-Gamma.md`, and saving one erased the other's recovery draft.
    // B92: relative_to, not strip_prefix — the picked form (through a symlink,
    // or `C:\...` against a canonical vault) must still resolve.
    let rel = relative_to(vault, target)?;
    let mut file = vault.join(JOURNAL_DIR).join(&rel);
    // B107: the entry's name adds ".zjournal" to the note's own; a note whose
    // name is near the filesystem's 255-byte limit would overflow it (the temp
    // copy adds ".zjournal-tmp", four bytes more). Long names get a truncated
    // component plus a hash of the full relative path, so two long names
    // sharing a prefix stay told apart.
    const BUDGET: usize = 255 - ".zjournal-tmp".len();
    let name = file.file_name()?.to_string_lossy().to_string();
    if name.len() + ".zjournal".len() > BUDGET {
        let hash = short_hash(&rel.to_string_lossy());
        let mut end = BUDGET.saturating_sub(".zjournal".len() + 1 + hash.len());
        while end > 0 && !name.is_char_boundary(end) {
            end -= 1;
        }
        file.set_file_name(format!("{}-{}.zjournal", &name[..end], hash));
    } else {
        file.set_file_name(format!("{name}.zjournal"));
    }
    Some(file)
}

pub fn journal_write(vault: &Path, target: &Path, content: &str, message: &str) -> Result<(), String> {
    let Some(file) = journal_path(vault, target) else {
        // B92: a draft that cannot be placed is not kept. "Your draft is kept"
        // while keeping nothing is the data loss this guards against.
        return Err(format!("{} is not inside the vault — the draft could not be kept", target.display()));
    };
    if content.len() > JOURNAL_MAX_BYTES {
        return Err(format!("the draft is {} bytes (max {JOURNAL_MAX_BYTES}), too big to journal", content.len()));
    }
    // The journal mirrors the vault, so the entry's own folder has to exist.
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    }
    let entry = JournalEntry {
        path: target.to_string_lossy().to_string(),
        message: message.to_string(),
        saved_ms: now_ms(),
        content: content.to_string(),
    };
    let text = serde_json::to_string(&entry).map_err(|e| e.to_string())?;
    // Write beside it and move in, like every other write: a half-written journal
    // entry is a recovery copy nobody can read.
    let tmp = file.with_extension("zjournal-tmp");
    let mut handle = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&tmp)
        .map_err(|e| format!("{}: {e}", tmp.display()))?;
    handle.write_all(text.as_bytes()).map_err(|e| format!("{}: {e}", tmp.display()))?;
    handle.sync_all().map_err(|e| format!("{}: {e}", tmp.display()))?;
    drop(handle);
    fs::rename(&tmp, &file).map_err(|e| {
        fs::remove_file(&tmp).ok();
        format!("{}: {e}", file.display())
    })
}

pub fn journal_read_at(vault: &Path, target: &Path) -> Result<Option<JournalEntry>, String> {
    let Some(file) = journal_path(vault, target) else {
        return Ok(None);
    };
    if !file.exists() {
        return Ok(None);
    }
    let text = fs::read_to_string(&file).map_err(|e| format!("{}: {e}", file.display()))?;
    Ok(Some(serde_json::from_str(&text).map_err(|e| format!("{}: {e}", file.display()))?))
}

pub fn journal_clear(vault: &Path, target: &Path) {
    if let Some(file) = journal_path(vault, target) {
        fs::remove_file(file).ok();
    }
}

/// Clear the journal entry only when the save just landed the draft's own bytes
/// (B91): an unrelated save — a conflict draft kept under one name, a forced
/// overwrite of different text — must not erase a kept draft. The entry goes
/// away when the user discards it, or when its text finally reaches the disk.
pub fn journal_clear_if_saved(vault: &Path, target: &Path, content: &str) {
    if let Ok(Some(entry)) = journal_read_at(vault, target) {
        if entry.content == content {
            journal_clear(vault, target);
        }
    }
}

/// Every journaled draft in the vault, by path.
pub fn journal_entries(vault: &Path) -> Vec<JournalEntry> {
    let dir = vault.join(JOURNAL_DIR);
    if !dir.is_dir() {
        return Vec::new();
    }
    let mut out = Vec::new();
    for entry in WalkDir::new(&dir).into_iter().filter_map(|e| e.ok()) {
        if !entry.file_type().is_file() {
            continue;
        }
        if let Ok(text) = fs::read_to_string(entry.path()) {
            if let Ok(item) = serde_json::from_str::<JournalEntry>(&text) {
                out.push(item);
            }
        }
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

/// Save `content` over `path`. The caller must already hold `state.gate`; the
/// version check, the temp write and the replace happen under that one lock.
pub fn save_locked(
    vault: &Path,
    state: &Store,
    path: &Path,
    content: &str,
    expected: Option<&str>,
) -> Result<WriteOutcome, String> {
    let bytes = content.as_bytes();
    let mine = revision_of(bytes);
    let disk = match fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            // The file is gone but the draft is real: keep it, or the draft dies with
            // the answer.
            let note = match journal_write(vault, path, content, "the file vanished before this save could land") {
                Ok(()) => "Your draft is kept in .zephyr-journal/.".to_string(),
                Err(j) => format!("Your draft could not be journaled: {j}"),
            };
            return Ok(WriteOutcome {
                status: "missing".to_string(),
                revision: mine,
                disk_revision: None,
                disk_content: None,
                message: Some(format!(
                    "There is no file at {} anymore. Zephyr did not create one. {note}",
                    path.display()
                )),
                bytes: bytes.len(),
                mtime_ms: 0,
            });
        }
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    let disk_rev = revision_of(&disk);
    if expected.is_some() && expected != Some(disk_rev.as_str()) {
        // A failed recovery copy is reported, not swallowed: "nothing was written" is
        // a promise the user is entitled to check.
        let warning = journal_write(vault, path, content, "the file on disk changed before this save could land").err();
        return Ok(conflict_outcome(&disk, &disk_rev, &mine, warning));
    }
    if disk == bytes {
        journal_clear_if_saved(vault, path, content);
        return Ok(WriteOutcome {
            status: "saved".to_string(),
            revision: disk_rev.clone(),
            disk_revision: Some(disk_rev),
            disk_content: None,
            message: None,
            bytes: bytes.len(),
            mtime_ms: mtime_ms(path),
        });
    }
    let parent = path.parent().ok_or_else(|| "No parent directory".to_string())?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = parent.join(tmp_name(path, state.tmp.fetch_add(1, Ordering::Relaxed)));
    if let Err(e) = write_via_temp(path, &tmp, bytes, expected) {
        fs::remove_file(&tmp).ok();
        let warning = journal_write(vault, path, content, &e).err();
        if e.starts_with(CONFLICT) {
            return Ok(conflict_outcome(&disk, &disk_rev, &mine, warning));
        }
        return Err(match warning {
            Some(w) => format!("{e} (and the recovery copy failed: {w})"),
            None => e,
        });
    }
    journal_clear_if_saved(vault, path, content);
    mark_path_changed(&state.changes, path);
    Ok(WriteOutcome {
        status: "saved".to_string(),
        revision: mine.clone(),
        disk_revision: Some(mine),
        disk_content: None,
        message: None,
        bytes: bytes.len(),
        mtime_ms: mtime_ms(path),
    })
}

pub fn save_at(state: &Store, path: &Path, content: &str, expected: Option<&str>) -> Result<WriteOutcome, String> {
    let vault = state.vault.lock().map_err(|e| e.to_string())?.clone().ok_or_else(|| "No vault is open".to_string())?;
    let _gate = state.gate.lock().map_err(|e| e.to_string())?;
    save_locked(&vault, state, path, content, expected)
}

/// Exclusive creation: `create_new` means the file is never overwritten, and the
/// bytes are flushed and synced before the outcome is reported.
pub fn create_at(state: &Store, path: &Path, text: &str) -> Result<WriteOutcome, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| format!("{} already exists or could not be created: {e}", path.display()))?;
    let written = (|| -> Result<(), String> {
        fault("create-write")?;
        file.write_all(text.as_bytes()).map_err(|e| format!("{}: {e}", path.display()))?;
        fault("create-sync")?;
        file.sync_all().map_err(|e| e.to_string())?;
        Ok(())
    })();
    if let Err(e) = written {
        drop(file);
        // B106: the note is ours alone (create_new), so a failed write removes
        // it instead of leaving a truncated file that blocks the next attempt.
        let _ = fs::remove_file(path);
        return Err(e);
    }
    mark_path_changed(&state.changes, path);
    Ok(WriteOutcome {
        status: "created".to_string(),
        revision: revision_of(text.as_bytes()),
        disk_revision: None,
        disk_content: None,
        message: None,
        bytes: text.len(),
        mtime_ms: mtime_ms(path),
    })
}

/// The vault's trash folder: a deleted file is moved there rather than removed,
/// and the index skips it, so one careless click is not a data loss. The file
/// keeps the folder it was deleted from (`Projects/Alpha.md` goes to
/// `.trash/Projects/Alpha.md`), the way `.zephyr-journal/` mirrors the vault,
/// so two notes with the same name in different folders stay told apart. A name
/// already in the trash is never overwritten: the newcomer becomes `Alpha.md~2`.
pub fn move_to_trash(vault: &Path, path: &Path) -> Result<PathBuf, String> {
    // B92: relative_to, not strip_prefix — the picked form (through a symlink,
    // or `C:\...` against a canonical vault) must still resolve, or every
    // delete fails with "not inside the vault".
    let rel = relative_to(vault, path).ok_or_else(|| format!("{} is not inside the vault", path.display()))?;
    if rel.components().next().is_some_and(|c| c.as_os_str() == TRASH_DIR) {
        return Err(format!("{} is already in the trash", path.display()));
    }
    let name = rel.file_name().map(|n| n.to_string_lossy().to_string()).ok_or_else(|| "No file name".to_string())?;
    let dir = match rel.parent() {
        Some(parent) => vault.join(TRASH_DIR).join(parent),
        None => vault.join(TRASH_DIR),
    };
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    for n in 1..=100 {
        let target = if n == 1 { dir.join(&name) } else { dir.join(format!("{name}~{n}")) };
        match move_no_clobber(path, &target) {
            Ok(()) => return Ok(target),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("{}: {e}", path.display())),
        }
    }
    Err(format!("too many files already named {name} in {}", dir.display()))
}

/// Move a file to `to` only if nothing is there, decided by the filesystem in
/// one step rather than by an `exists()` check a moment earlier: a hard link
/// fails with `AlreadyExists` on an occupied name, and the original is removed
/// only once the link is in place. Where hard links are not available (another
/// volume, FAT, some network shares) it falls back to a checked rename.
pub fn move_no_clobber(from: &Path, to: &Path) -> std::io::Result<()> {
    let taken = || std::io::Error::new(std::io::ErrorKind::AlreadyExists, format!("{} exists", to.display()));
    let meta = fs::symlink_metadata(from)?;
    if meta.is_file() {
        match fs::hard_link(from, to) {
            Ok(()) => {
                if let Err(e) = fs::remove_file(from) {
                    // Leave things as they were rather than with two names.
                    let _ = fs::remove_file(to);
                    return Err(e);
                }
                return Ok(());
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Err(e),
            Err(_) => {}
        }
    }
    if fs::symlink_metadata(to).is_ok() {
        return Err(taken());
    }
    fs::rename(from, to)
}
