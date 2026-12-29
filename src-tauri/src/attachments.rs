//! Pasted and dropped files: naming, exclusive creation beside the note, MIME
//! sniffing, base64 and bounded asset reads for the preview.

use crate::*;

// Pasted attachments land in a folder beside the note that references them, so
// a note can carry its images without a cloud.
pub(crate) const ATTACHMENT_DIR: &str = ".attachments";

pub(crate) const MAX_ATTACHMENT_BYTES: usize = 6 * 1024 * 1024;

// Reading an image into the page costs a base64 string, so displayed assets are
// capped tighter than saved ones.
pub(crate) const MAX_ASSET_BYTES: usize = 4 * 1024 * 1024;

pub(crate) const MAX_ATTACHMENT_NAME: usize = 60;

/// A pasted attachment: where it went, and the path the note should reference.
#[derive(Serialize, Clone)]
pub struct Attachment {
    pub path: String,
    /// Relative to the note's own folder, for `![](...)` in the Markdown.
    pub rel: String,
    pub mime: String,
    pub bytes: usize,
}

#[derive(Serialize, Clone)]
pub struct Asset {
    pub data: String,
    pub mime: String,
    pub bytes: usize,
}

pub(crate) const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub(crate) fn base64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() / 3 * 4 + 4);
    for chunk in bytes.chunks(3) {
        let n =
            (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | (*chunk.get(2).unwrap_or(&0) as u32);
        out.push(B64[(n >> 18) as usize] as char);
        out.push(B64[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { B64[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[(n & 63) as usize] as char } else { '=' });
    }
    out
}

/// Decode base64 without a dependency: whitespace and padding are ignored, and a
/// stray character is an error rather than a silently truncated blob.
pub(crate) fn base64_decode(raw: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(raw.len() / 4 * 3 + 3);
    let mut acc = 0u32;
    let mut bits = 0u32;
    for c in raw.chars() {
        if c == '\n' || c == '\r' || c == ' ' || c == '=' {
            continue;
        }
        let Some(v) = B64.iter().position(|b| *b as char == c) else {
            return Err("Not base64".to_string());
        };
        acc = (acc << 6) | v as u32;
        bits += 6;
        if bits == 24 {
            out.push((acc >> 16) as u8);
            out.push((acc >> 8) as u8);
            out.push(acc as u8);
            acc = 0;
            bits = 0;
        }
    }
    // A tail of two or three characters carries one or two real bytes; the rest
    // of the accumulated bits is padding.
    match bits {
        0 => Ok(out),
        12 => {
            out.push((acc >> 4) as u8);
            Ok(out)
        }
        18 => {
            out.push((acc >> 10) as u8);
            out.push((acc >> 2) as u8);
            Ok(out)
        }
        _ => Err("Not base64".to_string()),
    }
}

/// MIME from the name first, then the magic bytes: a paste usually arrives
/// without a name, and an extension can lie.
pub(crate) fn mime_for(name: Option<&str>, bytes: &[u8]) -> String {
    let ext = name.and_then(|n| Path::new(n).extension()).map(|e| e.to_string_lossy().to_lowercase());
    match ext.as_deref() {
        Some("png") => return "image/png".to_string(),
        Some("jpg" | "jpeg") => return "image/jpeg".to_string(),
        Some("gif") => return "image/gif".to_string(),
        Some("webp") => return "image/webp".to_string(),
        Some("svg") => return "image/svg+xml".to_string(),
        Some("pdf") => return "application/pdf".to_string(),
        Some("bmp") => return "image/bmp".to_string(),
        _ => {}
    }
    // Signatures spelled as numbers, so no escape sequences to get wrong.
    if bytes.starts_with(&[0x89, 80, 78, 71, 13, 10, 26, 10]) {
        "image/png"
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        "image/jpeg"
    } else if bytes.starts_with(b"GIF8") {
        "image/gif"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else if bytes.starts_with(b"BM") {
        "image/bmp"
    } else if bytes.starts_with(b"%PDF") {
        "application/pdf"
    } else if bytes.starts_with(b"<svg") || bytes.starts_with(b"<?xml") {
        "image/svg+xml"
    } else {
        "application/octet-stream"
    }
    .to_string()
}

/// UTC stamp for attachment names: `2026-07-21-164502`. Hand-rolled because
/// chrono would be the heavyweight way to get one string.
pub(crate) fn timestamp_stamp() -> String {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let days = (secs / 86400) as i64;
    let time = secs % 86400;
    // Howard Hinnant's civil-from-days: no lookup table, no library.
    let z = days + 719468;
    let era = z / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100 + yoe / 400);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if month <= 2 { 1 } else { 0 };
    format!("{year:04}-{month:02}-{day:02}-{:02}{:02}{:02}", time / 3600, (time % 3600) / 60, time % 60)
}

/// Filesystem-safe name for a pasted attachment: basename only, no separators,
/// no exotic characters, and an extension matching what the bytes really are.
pub(crate) fn safe_attachment_name(raw: &str, mime: &str) -> String {
    let base = Path::new(raw).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let cleaned: String =
        base.chars().map(|c| if c.is_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '-' }).collect();
    let cleaned = cleaned.trim_matches('-').trim_matches('_').to_string();
    let stem = if cleaned.trim_matches('.').is_empty() { "paste".to_string() } else { cleaned };
    let short: String = stem.chars().take(MAX_ATTACHMENT_NAME).collect();
    if short.contains('.') {
        short
    } else {
        let suffix = match mime {
            "image/png" => "png",
            "image/jpeg" => "jpg",
            "image/gif" => "gif",
            "image/webp" => "webp",
            "image/svg+xml" => "svg",
            "image/bmp" => "bmp",
            "application/pdf" => "pdf",
            _ => "bin",
        };
        format!("{short}.{suffix}")
    }
}

/// Writes `bytes` to a new file in `dir` named `name`, or `stem-1.ext`,
/// `stem-2.ext` … when that is taken. The filesystem decides what is taken
/// (`create_new`, which fails on an existing name in the same step that creates
/// it), so two pastes landing in the same second can never overwrite each other
/// or a file put there by something else. The bytes are fsynced; a write that
/// fails removes the half-written file instead of leaving it behind.
pub(crate) fn create_unique(dir: &Path, name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    // `.hidden` has no extension; `a.tar.gz` keeps `.gz` last.
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], Some(&name[dot + 1..])),
        _ => (name, None),
    };
    for attempt in 0..=100 {
        let candidate = match (attempt, ext) {
            (0, _) => name.to_string(),
            (n, Some(ext)) => format!("{stem}-{n}.{ext}"),
            (n, None) => format!("{stem}-{n}"),
        };
        let path = dir.join(&candidate);
        let mut file = match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("{}: {e}", path.display())),
        };
        if let Err(e) = std::io::Write::write_all(&mut file, bytes).and_then(|_| file.sync_all()) {
            drop(file);
            let _ = fs::remove_file(&path);
            return Err(format!("{}: {e}", path.display()));
        }
        return Ok(path);
    }
    Err("Too many attachments already named like this".to_string())
}

/// Pasted and dropped files go to `.attachments/` beside the note that received
/// them, and the note links to them as `.attachments/<name>`. (A single vault-wide
/// folder was considered: it would turn every link into `../../.attachments/…`,
/// which breaks as soon as the note's folder moves; per-folder attachments move
/// with their folder. Any image path relative to the note, the vault-wide
/// `.attachments/` of other apps included, is read the same way by read_asset.)
pub(crate) fn save_attachment_at(note: &Path, name: &str, bytes: &[u8]) -> Result<Attachment, String> {
    if bytes.is_empty() {
        return Err("Nothing to save".to_string());
    }
    if bytes.len() > MAX_ATTACHMENT_BYTES {
        return Err(format!("Attachment is {} bytes (max {MAX_ATTACHMENT_BYTES})", bytes.len()));
    }
    let dir = note.parent().ok_or_else(|| "No parent directory".to_string())?.join(ATTACHMENT_DIR);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mime = mime_for(Some(name), bytes);
    let stem = safe_attachment_name(name, &mime);
    let stamp = timestamp_stamp();
    let file = create_unique(&dir, &format!("{stamp}-{stem}"), bytes)?;
    Ok(Attachment {
        rel: format!(
            "{ATTACHMENT_DIR}/{}",
            file.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
        ),
        mime,
        bytes: bytes.len(),
        path: file.to_string_lossy().to_string(),
    })
}

/// The file `![[name]]` means, seen from `note`: beside the note, in its
/// `.attachments/`, at that path in the vault, and then anywhere in the vault,
/// the shallowest first. None when there is no such file.
pub(crate) fn find_asset_at(root: &Path, note: &Path, name: &str) -> Option<PathBuf> {
    let name = name.trim().replace('\\', "/");
    if !is_image_name(&name) || name.split('/').any(|p| matches!(p, "" | "." | "..")) {
        return None;
    }
    let dir = note.parent()?;
    let near = [dir.join(&name), dir.join(".attachments").join(&name), root.join(&name)];
    if let Some(hit) = near.into_iter().find(|p| p.is_file()) {
        return Some(hit);
    }
    let tail = format!("/{}", name.to_lowercase());
    WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| !e.file_type().is_dir() || !is_ignored(e.path()) || e.file_name() == ".attachments")
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_file())
        .filter(|e| format!("/{}", e.path().to_string_lossy().replace('\\', "/").to_lowercase()).ends_with(&tail))
        .min_by_key(|e| (e.depth(), e.path().to_path_buf()))
        .map(|e| e.into_path())
}

pub(crate) fn read_asset_at(path: &Path) -> Result<Asset, String> {
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_ASSET_BYTES {
        return Err(format!("Asset is {} bytes (max {MAX_ASSET_BYTES})", bytes.len()));
    }
    Ok(Asset { data: base64_encode(&bytes), mime: mime_for(Some(&path.to_string_lossy()), &bytes), bytes: bytes.len() })
}
