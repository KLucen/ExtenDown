use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub const MAX_DOCUMENT_BYTES: u64 = 2 * 1024 * 1024;
const BOM: &[u8] = &[0xef, 0xbb, 0xbf];

pub type CommandResult<T> = Result<T, &'static str>;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LineEnding {
    None,
    Lf,
    Crlf,
    Cr,
    Mixed,
}

impl LineEnding {
    pub fn is_uniform(self) -> bool {
        matches!(self, Self::Lf | Self::Crlf | Self::Cr)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkdownFormat {
    pub bom_byte_length: u8,
    pub line_ending: LineEnding,
    pub has_trailing_line_ending: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedDocument {
    pub document_id: String,
    pub name: String,
    pub path: Option<PathBuf>,
    pub source: String,
    pub format: MarkdownFormat,
    pub preferred_line_ending: LineEnding,
    pub line_ending_override: Option<LineEnding>,
    pub revision: u64,
    pub format_changed: bool,
    pub recovered: bool,
    pub base_source: Option<String>,
}

pub struct DocumentSession {
    pub document: OpenedDocument,
    pub baseline: [u8; 32],
    // The native session outlives a WebView reload. Keep the last successful
    // autosave separate from the saved document and its disk fingerprint.
    pub draft_source: Option<String>,
}

impl DocumentSession {
    pub fn blank() -> Self {
        Self {
            document: OpenedDocument {
                document_id: Uuid::new_v4().to_string(),
                name: "未命名.md".into(),
                path: None,
                source: String::new(),
                format: detect_format("", false).0,
                preferred_line_ending: LineEnding::Lf,
                line_ending_override: None,
                revision: 0,
                format_changed: false,
                recovered: false,
                base_source: None,
            },
            baseline: digest(&[]),
            draft_source: None,
        }
    }

    pub fn open(path: PathBuf) -> CommandResult<Self> {
        let bytes = bounded_read(&path, MAX_DOCUMENT_BYTES)?;
        let (source, format, preferred) = decode(&bytes)?;
        let mut session = Self::blank();
        session.document.name = filename(&path);
        session.document.path = Some(path);
        session.document.source = source;
        session.document.format = format;
        session.document.preferred_line_ending = preferred;
        session.baseline = digest(&bytes);
        Ok(session)
    }

    pub fn snapshot(&self) -> CommandResult<OpenedDocument> {
        let mut document = self.document.clone();
        if let Some(draft) = &self.draft_source {
            let source = self.recovery_source(draft)?;
            if !document.recovered && document.path.is_some() {
                document.base_source = Some(document.source);
            }
            document.source = source;
            document.recovered = true;
        }
        Ok(document)
    }

    pub fn recovery_source(&self, source: &str) -> CommandResult<String> {
        // For mixed files the draft has no on-disk line ending sequence. Keep
        // the LF buffer separate from the original format until a real save.
        let line_ending = if self.document.format.line_ending == LineEnding::Mixed {
            LineEnding::Lf
        } else {
            self.document.preferred_line_ending
        };
        convert_line_endings(source, line_ending)
    }

    pub fn set_line_ending(
        &mut self,
        line_ending: Option<LineEnding>,
        revision: u64,
    ) -> CommandResult<OpenedDocument> {
        if revision != self.document.revision {
            return Err("revision-conflict");
        }
        if line_ending.is_some_and(|ending| !ending.is_uniform()) {
            return Err("invalid-line-ending");
        }
        let line_ending = line_ending.filter(|&ending| {
            self.document.format.line_ending == LineEnding::Mixed
                || self.document.preferred_line_ending != ending
        });
        if self.document.line_ending_override != line_ending {
            self.document.line_ending_override = line_ending;
            self.document.format_changed =
                line_ending.is_some() && self.document.format.line_ending != LineEnding::None;
            self.document.revision += 1;
        }
        self.snapshot()
    }

    pub fn save(
        &mut self,
        path: PathBuf,
        source: &str,
        revision: u64,
    ) -> CommandResult<OpenedDocument> {
        if revision != self.document.revision {
            return Err("revision-conflict");
        }
        let current_target = self.document.path.as_ref() == Some(&path);
        let save_ending = self
            .document
            .line_ending_override
            .unwrap_or(self.document.preferred_line_ending);
        let base_source = self.document.base_source.as_deref().or_else(|| {
            (!self.document.recovered && self.document.path.is_some())
                .then_some(self.document.source.as_str())
        });
        let unchanged_mixed = base_source.filter(|text| {
            self.document.format.line_ending == LineEnding::Mixed
                && self.document.line_ending_override.is_none()
                && (source == *text || source == editor_source(text))
        });
        let bytes = if let Some(text) = unchanged_mixed {
            encode_verbatim(text, self.document.format.bom_byte_length == 3)?
        } else {
            encode(
                source,
                MarkdownFormat {
                    line_ending: save_ending,
                    ..self.document.format
                },
            )?
        };
        let baseline = if current_target {
            verify_baseline(&path, Some(self.baseline))?;
            Some(self.baseline)
        } else {
            optional_digest(&path)?
        };
        let candidate_digest = digest(&bytes);
        let (disk_source, disk_format, detected_ending) = decode(&bytes)?;
        if baseline != Some(candidate_digest) {
            publish(&path, &bytes, baseline.is_some(), || {
                verify_baseline(&path, baseline)
            })?;
        }
        self.document.path = Some(path.clone());
        self.document.name = filename(&path);
        self.document.source = disk_source;
        self.document.format = disk_format;
        self.document.preferred_line_ending = if disk_format.line_ending == LineEnding::None {
            save_ending
        } else {
            detected_ending
        };
        self.document.line_ending_override = None;
        self.document.revision += 1;
        self.document.format_changed = false;
        self.document.recovered = false;
        self.document.base_source = None;
        self.baseline = candidate_digest;
        self.draft_source = None;
        Ok(self.document.clone())
    }
}

#[derive(Default)]
pub struct DocumentStore {
    pub windows: HashMap<String, DocumentSession>,
    pub workspace_locations: HashMap<String, WorkspaceLocation>,
    pub startup_errors: Vec<DocumentOpenError>,
    pub main_ready: bool,
}

#[derive(Clone, Serialize)]
pub struct DocumentOpenError {
    pub name: String,
    pub reason: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowStartup {
    pub document: OpenedDocument,
    pub open_errors: Vec<DocumentOpenError>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePosition {
    pub line: u32,
    pub search_preview: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLocation {
    pub document_id: String,
    #[serde(flatten)]
    pub position: WorkspacePosition,
}

impl DocumentStore {
    pub fn startup(&mut self, window: &str) -> CommandResult<WindowStartup> {
        let document = self
            .windows
            .entry(window.to_owned())
            .or_insert_with(DocumentSession::blank)
            .snapshot()?;
        let open_errors = if window == "main" {
            self.main_ready = true;
            std::mem::take(&mut self.startup_errors)
        } else {
            Vec::new()
        };
        Ok(WindowStartup {
            document,
            open_errors,
        })
    }

    pub fn get_mut(&mut self, window: &str, id: &str) -> CommandResult<&mut DocumentSession> {
        self.windows
            .get_mut(window)
            .filter(|session| session.document.document_id == id)
            .ok_or("document-not-found")
    }

    pub fn owner(&self, path: &Path) -> Option<&str> {
        self.windows
            .iter()
            .find(|(_, session)| session.document.path.as_ref() == Some(&path.to_path_buf()))
            .map(|(label, _)| label.as_str())
    }
}

pub fn filename(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "未命名.md".into())
}

pub fn relocated_path(path: &Path, original: &Path, target: &Path) -> Option<PathBuf> {
    let suffix = path.strip_prefix(original).ok()?;
    Some(if suffix.as_os_str().is_empty() {
        target.to_owned()
    } else {
        target.join(suffix)
    })
}

pub fn supported_path(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            ["md", "markdown", "txt"]
                .iter()
                .any(|item| item.eq_ignore_ascii_case(ext))
        })
}

pub fn existing_document_path(path: &Path) -> CommandResult<PathBuf> {
    let target = path.canonicalize().map_err(|_| "read-failed")?;
    if !supported_path(path) || !supported_path(&target) {
        return Err("unsupported-file-type");
    }
    Ok(target)
}

pub fn save_document_path(path: &Path) -> CommandResult<PathBuf> {
    let path = if path.extension().is_none() {
        path.with_extension("md")
    } else {
        path.to_path_buf()
    };
    if !supported_path(&path) {
        return Err("unsupported-file-type");
    }
    match fs::symlink_metadata(&path) {
        Ok(_) => existing_document_path(&path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let parent = path.parent().ok_or("invalid-path")?;
            let parent = parent
                .canonicalize()
                .map_err(|_| "path-resolution-failed")?;
            Ok(parent.join(path.file_name().ok_or("invalid-path")?))
        }
        Err(_) => Err("path-resolution-failed"),
    }
}

pub fn bounded_read(path: &Path, limit: u64) -> CommandResult<Vec<u8>> {
    let file = File::open(path).map_err(|_| "read-failed")?;
    let metadata = file.metadata().map_err(|_| "read-failed")?;
    if !metadata.is_file() {
        return Err("read-failed");
    }
    if metadata.len() > limit {
        return Err("file-too-large");
    }
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "read-failed")?;
    if bytes.len() as u64 > limit {
        return Err("file-too-large");
    }
    Ok(bytes)
}

fn detect_format(source: &str, has_bom: bool) -> (MarkdownFormat, LineEnding) {
    let mut counts = [0; 3];
    let mut first_occurrences = [usize::MAX; 3];
    let mut next_rank = 0;
    let mut bytes = source.bytes().peekable();
    while let Some(byte) = bytes.next() {
        let index = match byte {
            b'\r' if bytes.peek() == Some(&b'\n') => {
                bytes.next();
                1
            }
            b'\r' => 2,
            b'\n' => 0,
            _ => continue,
        };
        if counts[index] == 0 {
            first_occurrences[index] = next_rank;
            next_rank += 1;
        }
        counts[index] += 1;
    }
    let mut best = 0;
    for index in 1..counts.len() {
        if counts[index] > counts[best]
            || counts[index] == counts[best] && first_occurrences[index] < first_occurrences[best]
        {
            best = index;
        }
    }
    let preferred = [LineEnding::Lf, LineEnding::Crlf, LineEnding::Cr][best];
    let line_ending = match next_rank {
        0 => LineEnding::None,
        1 => preferred,
        _ => LineEnding::Mixed,
    };
    (
        MarkdownFormat {
            bom_byte_length: if has_bom { 3 } else { 0 },
            line_ending,
            has_trailing_line_ending: source.ends_with(['\r', '\n']),
        },
        preferred,
    )
}

fn decode(bytes: &[u8]) -> CommandResult<(String, MarkdownFormat, LineEnding)> {
    let has_bom = bytes.starts_with(BOM);
    let source = std::str::from_utf8(bytes.strip_prefix(BOM).unwrap_or(bytes))
        .map_err(|_| "invalid-utf8")?;
    if source.contains('\0') {
        return Err("invalid-source");
    }
    let (format, preferred) = detect_format(source, has_bom);
    Ok((source.to_owned(), format, preferred))
}

fn editor_source(source: &str) -> String {
    source.replace("\r\n", "\n").replace('\r', "\n")
}

fn encode_verbatim(source: &str, has_bom: bool) -> CommandResult<Vec<u8>> {
    if source.contains('\0') {
        return Err("invalid-source");
    }
    let extra = if has_bom { BOM.len() } else { 0 };
    if (source.len() + extra) as u64 > MAX_DOCUMENT_BYTES {
        return Err("file-too-large");
    }
    let mut result = Vec::with_capacity(source.len() + extra);
    if has_bom {
        result.extend_from_slice(BOM);
    }
    result.extend_from_slice(source.as_bytes());
    Ok(result)
}

fn encode(source: &str, format: MarkdownFormat) -> CommandResult<Vec<u8>> {
    if source.len() as u64 > MAX_DOCUMENT_BYTES {
        return Err("file-too-large");
    }
    let converted = convert_line_endings(source, format.line_ending)?;
    encode_verbatim(&converted, format.bom_byte_length == 3)
}

fn convert_line_endings(source: &str, line_ending: LineEnding) -> CommandResult<String> {
    if source.contains('\0') {
        return Err("invalid-source");
    }
    let normalized = editor_source(source);
    Ok(match line_ending {
        LineEnding::Cr => normalized.replace('\n', "\r"),
        LineEnding::Crlf => normalized.replace('\n', "\r\n"),
        LineEnding::None | LineEnding::Lf => normalized,
        LineEnding::Mixed => return Err("invalid-line-ending"),
    })
}

fn digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

fn optional_digest(path: &Path) -> CommandResult<Option<[u8; 32]>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => {
            Ok(Some(digest(&bounded_read(path, MAX_DOCUMENT_BYTES)?)))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        _ => Err("read-failed"),
    }
}

fn verify_baseline(path: &Path, baseline: Option<[u8; 32]>) -> CommandResult<()> {
    if baseline.is_some() && path.canonicalize().ok().as_deref() != Some(path) {
        return Err("external-change");
    }
    if optional_digest(path).map_err(|_| "external-change")? != baseline {
        return Err("external-change");
    }
    Ok(())
}

pub fn disk_status(path: &Path, baseline: [u8; 32]) -> &'static str {
    match optional_digest(path) {
        Ok(Some(current)) if current == baseline => "unchanged",
        Ok(None) => "missing",
        _ => "changed",
    }
}

pub fn publish(
    path: &Path,
    bytes: &[u8],
    overwrite: bool,
    validate: impl FnOnce() -> CommandResult<()>,
) -> CommandResult<()> {
    let parent = path.parent().ok_or("save-failed")?;
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|_| "save-failed")?;
    temp.write_all(bytes).map_err(|_| "save-failed")?;
    if overwrite {
        let metadata = fs::metadata(path).map_err(|_| "save-failed")?;
        if !metadata.is_file() || metadata.permissions().readonly() {
            return Err("save-failed");
        }
        #[cfg(not(windows))]
        temp.as_file()
            .set_permissions(metadata.permissions())
            .map_err(|_| "save-failed")?;
    }
    temp.as_file().sync_all().map_err(|_| "save-failed")?;
    if overwrite {
        replace_existing(path, temp, validate)?;
    } else {
        validate()?;
        temp.persist_noclobber(path).map_err(|error| {
            if error.error.kind() == std::io::ErrorKind::AlreadyExists {
                "external-change"
            } else {
                "save-failed"
            }
        })?;
    }
    Ok(())
}

#[cfg(not(windows))]
fn replace_existing(
    path: &Path,
    temp: tempfile::NamedTempFile,
    validate: impl FnOnce() -> CommandResult<()>,
) -> CommandResult<()> {
    validate()?;
    temp.persist(path).map_err(|_| "save-failed")?;
    Ok(())
}

#[cfg(windows)]
fn replace_existing(
    path: &Path,
    temp: tempfile::NamedTempFile,
    validate: impl FnOnce() -> CommandResult<()>,
) -> CommandResult<()> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null_mut;

    const FILE_ATTRIBUTE_NORMAL: u32 = 0x80;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetFileAttributesW(path: *const u16, attributes: u32) -> i32;
        fn ReplaceFileW(
            replaced: *const u16,
            replacement: *const u16,
            backup: *const u16,
            flags: u32,
            exclude: *mut c_void,
            reserved: *mut c_void,
        ) -> i32;
    }

    let parent = path.parent().ok_or("save-failed")?;
    let directory = tempfile::Builder::new()
        .prefix(".extendown-save-backup-")
        .tempdir_in(parent)
        .map_err(|_| "save-failed")?;
    let backup = directory
        .path()
        .join(path.file_name().ok_or("save-failed")?);
    let temp = temp.into_temp_path();
    let wide = |path: &Path| {
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>()
    };
    let path_wide = wide(path);
    let backup_wide = wide(&backup);
    let temp_wide = wide(&temp);

    // The path remains alive and NUL-terminated. Clear tempfile's temporary
    // flag before Windows merges the original metadata into the new file.
    if unsafe { SetFileAttributesW(temp_wide.as_ptr(), FILE_ATTRIBUTE_NORMAL) } == 0 {
        return Err("save-failed");
    }
    validate()?;
    // All path pointers refer to live, NUL-terminated buffers.
    let replaced = unsafe {
        ReplaceFileW(
            path_wide.as_ptr(),
            temp_wide.as_ptr(),
            backup_wide.as_ptr(),
            0,
            null_mut(),
            null_mut(),
        ) != 0
    };
    if replaced {
        return Ok(());
    }

    // A failed replacement can already have moved the original into the backup.
    // A hard link restores its original name and cannot overwrite a new entry.
    match fs::symlink_metadata(&backup) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err("save-failed"),
        Ok(metadata) if metadata.is_file() && fs::hard_link(&backup, path).is_ok() => {
            Err("save-failed")
        }
        _ => {
            let _retained = directory.keep();
            Err("save-backup-retained")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saves_bom_and_crlf_without_touching_unchanged_file() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("round-trip.md");
        let original = b"\xef\xbb\xbf# One\r\n";
        fs::write(&path, original).unwrap();
        let path = path.canonicalize().unwrap();
        let before = fs::metadata(&path).unwrap().modified().unwrap();
        let mut document = DocumentSession::open(path.clone()).unwrap();
        document.save(path.clone(), "# One\n", 0).unwrap();
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), before);
        document.save(path.clone(), "# Two\n", 1).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"\xef\xbb\xbf# Two\r\n");
    }

    #[test]
    fn remembers_crlf_while_a_document_has_no_line_endings() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("line-ending.md");
        fs::write(&path, b"First\r\nSecond\r\n").unwrap();
        let path = path.canonicalize().unwrap();
        let mut session = DocumentSession::open(path.clone()).unwrap();

        let saved = session.save(path.clone(), "Single line", 0).unwrap();
        assert_eq!(saved.format.line_ending, LineEnding::None);
        assert_eq!(fs::read(&path).unwrap(), b"Single line");

        let saved = session.save(path.clone(), "New\nLines", 1).unwrap();
        assert_eq!(saved.format.line_ending, LineEnding::Crlf);
        assert_eq!(fs::read(path).unwrap(), b"New\r\nLines");
    }

    #[cfg(windows)]
    #[test]
    fn preserves_named_streams_when_replacing_a_document() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("metadata.md");
        fs::write(&path, b"Original text").unwrap();
        let path = path.canonicalize().unwrap();
        let mut stream = path.as_os_str().to_os_string();
        stream.push(":test-metadata");
        fs::write(&stream, b"Original metadata").unwrap();

        let mut session = DocumentSession::open(path.clone()).unwrap();
        session.save(path.clone(), "New text", 0).unwrap();

        assert_eq!(fs::read(path).unwrap(), b"New text");
        assert_eq!(fs::read(stream).unwrap(), b"Original metadata");
        assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 1);
    }

    #[test]
    fn detects_external_changes_and_allows_save_as() {
        let folder = tempfile::tempdir().unwrap();
        let original = folder.path().join("external.md");
        let copy = folder.path().join("copy.md");
        fs::write(&original, b"# Original\n").unwrap();
        let mut document = DocumentSession::open(original.clone()).unwrap();
        fs::write(&original, b"# External\n").unwrap();
        assert_eq!(
            document.save(original.clone(), "# Draft\n", 0).err(),
            Some("external-change")
        );
        document.save(copy.clone(), "# Draft\n", 0).unwrap();
        assert_eq!(fs::read(original).unwrap(), b"# External\n");
        assert_eq!(fs::read(copy).unwrap(), b"# Draft\n");
    }

    #[test]
    fn external_rename_reports_missing_and_preserves_a_dirty_draft() {
        let folder = tempfile::tempdir().unwrap();
        let original = folder.path().join("original.md");
        let moved = folder.path().join("moved.md");
        fs::write(&original, b"# Original\n").unwrap();
        let original = original.canonicalize().unwrap();
        let mut session = DocumentSession::open(original.clone()).unwrap();
        let drafts = folder.path().join("drafts");
        use crate::recovery::RecoveryDraft;
        RecoveryDraft::write(&drafts, &mut session, "# Unsaved\n".into()).unwrap();
        fs::rename(&original, &moved).unwrap();
        assert_eq!(disk_status(&original, session.baseline), "missing");
        assert_eq!(
            session.save(original, "# Unsaved\n", 0).err(),
            Some("external-change")
        );
        let recovered = RecoveryDraft::read(&drafts, &session.document.document_id)
            .unwrap()
            .restore(true)
            .unwrap();
        assert!(recovered.document.path.is_none());
        assert_eq!(recovered.document.source, "# Unsaved\n");
        assert_eq!(fs::read(moved).unwrap(), b"# Original\n");
    }

    #[test]
    fn preserves_exact_mixed_bytes_when_saving_or_copying_unchanged_source() {
        let folder = tempfile::tempdir().unwrap();
        let original = folder.path().join("mixed.md");
        let copy = folder.path().join("copy.md");
        let raw = b"\xef\xbb\xbf# A\r\nB  \nC";
        fs::write(&original, raw).unwrap();
        let original = original.canonicalize().unwrap();
        let before = fs::metadata(&original).unwrap().modified().unwrap();
        let mut document = DocumentSession::open(original.clone()).unwrap();
        let saved = document.save(original.clone(), "# A\nB  \nC", 0).unwrap();
        assert_eq!(saved.format.line_ending, LineEnding::Mixed);
        assert_eq!(fs::read(&original).unwrap(), raw);
        assert_eq!(fs::metadata(&original).unwrap().modified().unwrap(), before);
        document.save(copy.clone(), "# A\nB  \nC", 1).unwrap();
        assert_eq!(fs::read(copy).unwrap(), raw);
    }

    #[test]
    fn detects_majority_and_normalizes_mixed_endings_on_edited_save() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("majority.md");
        let original = b"\xef\xbb\xbfA\r\nB\nC  \nD";
        fs::write(&path, original).unwrap();
        let path = path.canonicalize().unwrap();
        let mut session = DocumentSession::open(path.clone()).unwrap();
        assert_eq!(session.document.format.line_ending, LineEnding::Mixed);
        assert_eq!(session.document.preferred_line_ending, LineEnding::Lf);
        assert_eq!(fs::read(&path).unwrap(), original);
        let saved = session.save(path.clone(), "AA\nB\nC  \nD", 0).unwrap();
        assert_eq!(saved.format.line_ending, LineEnding::Lf);
        assert!(!saved.format.has_trailing_line_ending);
        assert_eq!(fs::read(path).unwrap(), b"\xef\xbb\xbfAA\nB\nC  \nD");
    }

    #[test]
    fn keeps_first_occurrence_on_tie_and_manual_choice_until_explicit_save() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("mixed.md");
        let original = b"\xef\xbb\xbf# A\r\nB\nC\r";
        fs::write(&path, original).unwrap();
        let path = path.canonicalize().unwrap();
        let mut session = DocumentSession::open(path.clone()).unwrap();
        let baseline = session.baseline;
        assert_eq!(session.document.preferred_line_ending, LineEnding::Crlf);

        assert_eq!(
            session.set_line_ending(Some(LineEnding::Mixed), 0).err(),
            Some("invalid-line-ending")
        );
        let draft = session.set_line_ending(Some(LineEnding::Cr), 0).unwrap();
        assert_eq!(draft.source, "# A\r\nB\nC\r");
        assert_eq!(draft.format.bom_byte_length, 3);
        assert_eq!(draft.format.line_ending, LineEnding::Mixed);
        assert_eq!(draft.line_ending_override, Some(LineEnding::Cr));
        assert!(draft.format.has_trailing_line_ending);
        assert!(draft.format_changed);
        assert_eq!(draft.revision, 1);
        assert_eq!(session.baseline, baseline);
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(
            session.save(path.clone(), "# Edited\nB\nC\n", 0).err(),
            Some("revision-conflict")
        );
        let saved = session.save(path.clone(), "# A\nB\nC\n", 1).unwrap();
        assert!(!saved.format_changed);
        assert_eq!(saved.format.line_ending, LineEnding::Cr);
        assert_eq!(saved.line_ending_override, None);
        assert_eq!(fs::read(path).unwrap(), b"\xef\xbb\xbf# A\rB\rC\r");
    }

    #[test]
    fn returning_to_auto_cancels_pending_override_without_rewriting_bytes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("mixed.md");
        let original = b"# A\r\nB\nC";
        fs::write(&path, original).unwrap();
        let path = path.canonicalize().unwrap();
        let mut session = DocumentSession::open(path.clone()).unwrap();
        let explicit = session.set_line_ending(Some(LineEnding::Crlf), 0).unwrap();
        assert!(explicit.format_changed);
        let auto = session.set_line_ending(None, explicit.revision).unwrap();
        assert!(!auto.format_changed);
        assert_eq!(auto.line_ending_override, None);
        session
            .save(path.clone(), "# A\nB\nC", auto.revision)
            .unwrap();
        assert_eq!(fs::read(path).unwrap(), original);
    }

    #[test]
    fn can_override_a_uniform_file_and_remember_choice_on_single_line() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("uniform.md");
        fs::write(&path, b"A\nB").unwrap();
        let path = path.canonicalize().unwrap();
        let mut session = DocumentSession::open(path.clone()).unwrap();
        let already_lf = session.set_line_ending(Some(LineEnding::Lf), 0).unwrap();
        assert_eq!(already_lf.revision, 0);
        assert!(!already_lf.format_changed);
        let explicit = session.set_line_ending(Some(LineEnding::Crlf), 0).unwrap();
        assert!(explicit.format_changed);
        let saved = session.save(path.clone(), "A", explicit.revision).unwrap();
        assert_eq!(saved.format.line_ending, LineEnding::None);
        assert_eq!(saved.preferred_line_ending, LineEnding::Crlf);
        session.save(path.clone(), "A\nB", saved.revision).unwrap();
        assert_eq!(fs::read(path).unwrap(), b"A\r\nB");
    }

    #[test]
    fn line_ending_conversion_preserves_external_change_protection() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("mixed.md");
        fs::write(&path, b"# A\r\nB\nC").unwrap();
        let path = path.canonicalize().unwrap();
        let mut session = DocumentSession::open(path.clone()).unwrap();
        let draft = session.set_line_ending(Some(LineEnding::Lf), 0).unwrap();
        assert_eq!(draft.source, "# A\r\nB\nC");
        assert!(!draft.format.has_trailing_line_ending);

        fs::write(&path, b"# External\r\n").unwrap();
        assert_eq!(
            session
                .save(path.clone(), &draft.source, draft.revision)
                .err(),
            Some("external-change")
        );
        let copy = directory.path().join("copy.md");
        session
            .save(copy.clone(), &draft.source, draft.revision)
            .unwrap();
        assert_eq!(fs::read(path).unwrap(), b"# External\r\n");
        assert_eq!(fs::read(copy).unwrap(), b"# A\nB\nC");
    }

    #[test]
    fn failed_validation_preserves_existing_document() {
        let folder = tempfile::tempdir().unwrap();
        let original = folder.path().join("existing.md");
        fs::write(&original, b"original").unwrap();
        assert_eq!(
            publish(&original, b"new", true, || Err("external-change")),
            Err("external-change")
        );
        assert_eq!(fs::read(original).unwrap(), b"original");
    }
}
