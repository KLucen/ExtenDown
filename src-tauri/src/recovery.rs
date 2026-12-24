use crate::document::{
    CommandResult, DocumentSession, LineEnding, MAX_DOCUMENT_BYTES, MarkdownFormat, bounded_read,
    filename, publish, relocated_path,
};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

const MAX_RECENT_FILES: usize = 20;
const MAX_RECOVERY_BYTES: u64 = MAX_DOCUMENT_BYTES * 6 + 32 * 1024;

#[derive(Clone, Deserialize, Serialize)]
pub struct RecentDocument {
    pub id: String,
    pub name: String,
    pub path: PathBuf,
}

#[derive(Serialize)]
pub struct DraftSummary {
    pub id: String,
    pub name: String,
    pub path: Option<PathBuf>,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct RecoveryDraft {
    pub id: String,
    pub name: String,
    pub path: Option<PathBuf>,
    pub source: String,
    pub format: MarkdownFormat,
    #[serde(default)]
    preferred_line_ending: Option<LineEnding>,
    #[serde(default)]
    line_ending_override: Option<LineEnding>,
    baseline: [u8; 32],
}

impl RecoveryDraft {
    pub fn write(
        directory: &Path,
        session: &mut DocumentSession,
        source: String,
    ) -> CommandResult<()> {
        if source.len() as u64 > MAX_DOCUMENT_BYTES || source.contains('\0') {
            return Err(if source.contains('\0') {
                "invalid-source"
            } else {
                "draft-too-large"
            });
        }
        let document = &session.document;
        let draft = Self {
            id: document.document_id.clone(),
            name: document.name.clone(),
            path: document.path.clone(),
            source,
            format: document.format,
            preferred_line_ending: Some(document.preferred_line_ending),
            line_ending_override: document.line_ending_override,
            baseline: session.baseline,
        };
        fs::create_dir_all(directory).map_err(|_| "draft-write-failed")?;
        draft.persist(directory)?;
        session.draft_source = Some(draft.source);
        Ok(())
    }

    pub fn clear_current(directory: &Path, session: &mut DocumentSession) -> CommandResult<()> {
        Self::discard(directory, &session.document.document_id)?;
        session.draft_source = None;
        Ok(())
    }

    fn persist(&self, directory: &Path) -> CommandResult<()> {
        let path = draft_path(directory, &self.id)?;
        let bytes = serde_json::to_vec(self).map_err(|_| "draft-write-failed")?;
        publish(&path, &bytes, path.is_file(), || Ok(())).map_err(|_| "draft-write-failed")
    }

    pub fn read(directory: &Path, id: &str) -> CommandResult<Self> {
        let path = draft_path(directory, id)?;
        let bytes = bounded_read(&path, MAX_RECOVERY_BYTES).map_err(|_| "draft-not-found")?;
        let draft: Self = serde_json::from_slice(&bytes).map_err(|_| "invalid-draft")?;
        if draft.id != id || draft.source.len() as u64 > MAX_DOCUMENT_BYTES {
            return Err("invalid-draft");
        }
        Ok(draft)
    }

    pub fn list(directory: &Path) -> Vec<DraftSummary> {
        let Ok(entries) = fs::read_dir(directory) else {
            return Vec::new();
        };
        let mut paths = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                let id = name.strip_suffix(".json")?.to_owned();
                let modified = entry.metadata().ok()?.modified().ok()?;
                Some((modified, id))
            })
            .collect::<Vec<_>>();
        paths.sort_unstable_by(|a, b| b.0.cmp(&a.0));
        paths
            .into_iter()
            .filter_map(|(_, id)| Self::read(directory, &id).ok())
            .map(|draft| DraftSummary {
                id: draft.id,
                name: draft.name,
                path: draft.path,
            })
            .collect()
    }

    pub fn restore(self, use_path: bool) -> CommandResult<DocumentSession> {
        let attached = self
            .path
            .as_ref()
            .filter(|_| use_path)
            .and_then(|path| crate::document::existing_document_path(path).ok())
            .and_then(|path| DocumentSession::open(path).ok())
            .filter(|session| session.baseline == self.baseline);
        let mut session = attached.unwrap_or_else(DocumentSession::blank);
        let preferred = self
            .preferred_line_ending
            .filter(|ending| ending.is_uniform());
        let legacy_override = if session.document.path.is_some() {
            session.document.base_source = Some(session.document.source.clone());
            // Older builds serialized a pending mixed-file conversion as an
            // already-uniform draft format. Preserve that explicit choice.
            if session.document.format.line_ending == LineEnding::Mixed
                && self.format.line_ending.is_uniform()
            {
                Some(preferred.unwrap_or(self.format.line_ending))
            } else {
                None
            }
        } else {
            session.document.format = self.format;
            if self.format.line_ending.is_uniform() {
                session.document.preferred_line_ending = self.format.line_ending;
            }
            None
        };
        if (session.document.path.is_none()
            || session.document.format.line_ending == LineEnding::None)
            && let Some(preferred) = preferred
        {
            session.document.preferred_line_ending = preferred;
        }
        let line_ending_override = self
            .line_ending_override
            .filter(|ending| ending.is_uniform())
            .or(legacy_override);
        session.document.document_id = self.id;
        session.document.name = self.name;
        session.document.source = session.recovery_source(&self.source)?;
        session.document.line_ending_override = line_ending_override;
        session.document.format_changed = line_ending_override.is_some()
            && session.document.format.line_ending != LineEnding::None;
        session.document.recovered = true;
        Ok(session)
    }

    pub fn retarget(directory: &Path, original: &Path, target: &Path) -> CommandResult<()> {
        let entries = match fs::read_dir(directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err("draft-write-failed"),
        };
        let mut result = Ok(());
        for entry in entries {
            let Ok(entry) = entry else {
                result = Err("draft-write-failed");
                continue;
            };
            let name = entry.file_name();
            let Some(id) = name.to_str().and_then(|name| name.strip_suffix(".json")) else {
                continue;
            };
            let Ok(mut draft) = Self::read(directory, id) else {
                continue;
            };
            let Some(path) = draft
                .path
                .as_deref()
                .and_then(|path| relocated_path(path, original, target))
            else {
                continue;
            };
            draft.name = filename(&path);
            draft.path = Some(path);
            if draft.persist(directory).is_err() {
                result = Err("draft-write-failed");
            }
        }
        result
    }

    pub fn discard(directory: &Path, id: &str) -> CommandResult<()> {
        match fs::remove_file(draft_path(directory, id)?) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err("draft-remove-failed"),
        }
    }
}

fn draft_path(directory: &Path, id: &str) -> CommandResult<PathBuf> {
    let parsed = Uuid::parse_str(id).map_err(|_| "draft-not-found")?;
    Ok(directory.join(format!("{parsed}.json")))
}

pub fn recent(directory: &Path) -> Vec<RecentDocument> {
    bounded_read(&directory.join("recent.json"), 256 * 1024)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Vec<RecentDocument>>(&bytes).ok())
        .unwrap_or_default()
        .into_iter()
        .take(MAX_RECENT_FILES)
        .collect()
}

pub fn remember(directory: &Path, path: &Path) -> CommandResult<()> {
    fs::create_dir_all(directory).map_err(|_| "recent-write-failed")?;
    let mut entries = recent(directory);
    let id = entries
        .iter()
        .find(|entry| entry.path == path)
        .map(|entry| entry.id.clone())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    entries.retain(|entry| entry.path != path);
    entries.insert(
        0,
        RecentDocument {
            id,
            name: filename(path),
            path: path.to_owned(),
        },
    );
    entries.truncate(MAX_RECENT_FILES);
    let target = directory.join("recent.json");
    let bytes = serde_json::to_vec(&entries).map_err(|_| "recent-write-failed")?;
    publish(&target, &bytes, target.is_file(), || Ok(())).map_err(|_| "recent-write-failed")
}

pub fn retarget_recent(directory: &Path, original: &Path, target: &Path) -> CommandResult<()> {
    let mut entries = recent(directory);
    let mut changed = false;
    for entry in &mut entries {
        let Some(path) = relocated_path(&entry.path, original, target) else {
            continue;
        };
        entry.path = path;
        entry.name = filename(&entry.path);
        changed = true;
    }
    if changed {
        let path = directory.join("recent.json");
        let bytes = serde_json::to_vec(&entries).map_err(|_| "recent-write-failed")?;
        publish(&path, &bytes, true, || Ok(())).map_err(|_| "recent-write-failed")?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::DocumentStore;

    #[test]
    fn reloading_an_open_window_keeps_the_latest_autosave_and_the_disk_baseline() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("notes.md");
        fs::write(&path, b"\xef\xbb\xbfOriginal\r\n").unwrap();
        let path = path.canonicalize().unwrap();
        let mut store = DocumentStore::default();
        let mut session = DocumentSession::open(path.clone()).unwrap();
        let id = session.document.document_id.clone();
        let drafts = directory.path().join("drafts");
        RecoveryDraft::write(&drafts, &mut session, "First".into()).unwrap();
        RecoveryDraft::write(&drafts, &mut session, "Second\n".into()).unwrap();
        store.windows.insert("main".into(), session);
        fs::write(&path, b"External").unwrap();

        for _ in 0..2 {
            let document = store.startup("main").unwrap().document;
            assert_eq!(document.document_id, id);
            assert!(document.recovered);
            assert_eq!(document.source, "Second\r\n");
            assert_eq!(document.base_source.as_deref(), Some("Original\r\n"));
            assert_eq!(document.format.bom_byte_length, 3);
        }
        let session = store.get_mut("main", &id).unwrap();
        assert_eq!(
            session.save(path.clone(), "Second\n", 0).err(),
            Some("external-change")
        );
        assert_eq!(fs::read(&path).unwrap(), b"External");
        assert!(session.snapshot().unwrap().recovered);
        let copy = directory.path().join("copy.md");
        session.save(copy.clone(), "Second\n", 0).unwrap();
        assert_eq!(fs::read(copy).unwrap(), b"\xef\xbb\xbfSecond\r\n");
        assert!(!session.snapshot().unwrap().recovered);
    }

    #[test]
    fn failed_autosave_preserves_the_previous_draft_and_undo_clears_both_copies() {
        let directory = tempfile::tempdir().unwrap();
        let mut session = DocumentSession::blank();
        let id = session.document.document_id.clone();
        RecoveryDraft::write(directory.path(), &mut session, "Latest".into()).unwrap();
        let invalid = directory.path().join("file");
        fs::write(&invalid, b"occupied").unwrap();
        assert_eq!(
            RecoveryDraft::write(&invalid, &mut session, "Failed".into()).err(),
            Some("draft-write-failed")
        );
        assert_eq!(session.snapshot().unwrap().source, "Latest");
        assert_eq!(
            RecoveryDraft::read(directory.path(), &id).unwrap().source,
            "Latest"
        );
        RecoveryDraft::clear_current(directory.path(), &mut session).unwrap();
        let document = session.snapshot().unwrap();
        assert!(!document.recovered);
        assert!(document.source.is_empty());
        assert!(RecoveryDraft::read(directory.path(), &id).is_err());
    }

    #[test]
    fn lists_older_drafts_and_discards_only_the_requested_draft() {
        let directory = tempfile::tempdir().unwrap();
        let ids = (0..22)
            .map(|index| {
                let mut session = DocumentSession::blank();
                RecoveryDraft::write(directory.path(), &mut session, format!("Draft {index}"))
                    .unwrap();
                session.document.document_id
            })
            .collect::<Vec<_>>();

        assert_eq!(RecoveryDraft::list(directory.path()).len(), ids.len());
        RecoveryDraft::discard(directory.path(), &ids[0]).unwrap();
        assert!(RecoveryDraft::read(directory.path(), &ids[0]).is_err());
        assert_eq!(RecoveryDraft::list(directory.path()).len(), ids.len() - 1);
        assert_eq!(
            RecoveryDraft::read(directory.path(), &ids[1])
                .unwrap()
                .source,
            "Draft 1"
        );
    }

    #[test]
    fn restores_a_draft_against_its_baseline_and_detaches_after_external_changes() {
        let directory = tempfile::tempdir().unwrap();
        let original = directory.path().join("example.md");
        fs::write(&original, b"\xef\xbb\xbf# Base\r\n").unwrap();
        let mut session = DocumentSession::open(original.clone()).unwrap();
        let id = session.document.document_id.clone();
        let drafts = directory.path().join("drafts");
        RecoveryDraft::write(&drafts, &mut session, "# Restored\n".into()).unwrap();
        let restored = RecoveryDraft::read(&drafts, &id)
            .unwrap()
            .restore(true)
            .unwrap();
        assert!(restored.document.path.is_some());
        assert_eq!(restored.document.source, "# Restored\r\n");
        assert_eq!(restored.document.base_source.as_deref(), Some("# Base\r\n"));
        fs::write(&original, b"external").unwrap();
        let detached = RecoveryDraft::read(&drafts, &id)
            .unwrap()
            .restore(true)
            .unwrap();
        assert!(detached.document.path.is_none());
        assert_eq!(detached.document.source, "# Restored\r\n");
        assert_eq!(fs::read(original).unwrap(), b"external");
    }

    #[test]
    fn retargets_detached_drafts_after_document_and_parent_renames() {
        let directory = tempfile::tempdir().unwrap();
        let drafts = directory.path().join("drafts");
        let original = directory.path().join("original");
        fs::create_dir(&original).unwrap();
        let source = original.join("original.md");
        fs::write(&source, b"# Saved\r\n").unwrap();
        let original = original.canonicalize().unwrap();
        let source = source.canonicalize().unwrap();
        let mut session = DocumentSession::open(source.clone()).unwrap();
        let id = session.document.document_id.clone();
        RecoveryDraft::write(&drafts, &mut session, "# Unsaved\n".into()).unwrap();
        drop(session);

        let renamed = original.join("renamed.md");
        fs::rename(&source, &renamed).unwrap();
        RecoveryDraft::retarget(&drafts, &source, &renamed).unwrap();
        let moved = original.with_file_name("moved");
        fs::rename(&original, &moved).unwrap();
        RecoveryDraft::retarget(&drafts, &original, &moved).unwrap();

        let recovered = RecoveryDraft::read(&drafts, &id)
            .unwrap()
            .restore(true)
            .unwrap();
        assert_eq!(
            recovered.document.path.as_ref(),
            Some(&moved.join("renamed.md"))
        );
        assert_eq!(recovered.document.name, "renamed.md");
        assert_eq!(recovered.document.source, "# Unsaved\r\n");
        assert_eq!(
            recovered.document.base_source.as_deref(),
            Some("# Saved\r\n")
        );
    }

    #[test]
    fn keeps_the_preferred_line_ending_when_recovering_a_single_line_draft() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("line-ending.md");
        fs::write(&path, b"First\r\nSecond\r\n").unwrap();
        let path = path.canonicalize().unwrap();
        let mut session = DocumentSession::open(path.clone()).unwrap();
        session.save(path.clone(), "Single line", 0).unwrap();
        let id = session.document.document_id.clone();
        let drafts = directory.path().join("drafts");
        RecoveryDraft::write(&drafts, &mut session, "Unsaved line".into()).unwrap();

        let mut recovered = RecoveryDraft::read(&drafts, &id)
            .unwrap()
            .restore(true)
            .unwrap();
        assert_eq!(recovered.document.format.line_ending, LineEnding::None);
        recovered.save(path.clone(), "New\nLines", 0).unwrap();
        assert_eq!(fs::read(path).unwrap(), b"New\r\nLines");
    }

    #[test]
    fn restores_crlf_draft_that_only_exceeds_the_disk_limit_after_encoding() {
        let directory = tempfile::tempdir().unwrap();
        let original = directory.path().join("nearly-full.md");
        let line_count = MAX_DOCUMENT_BYTES as usize / 3;
        let original_source = "a\r\n".repeat(line_count);
        fs::write(&original, &original_source).unwrap();
        let original = original.canonicalize().unwrap();
        let mut session = DocumentSession::open(original.clone()).unwrap();
        let mut draft = "a\n".repeat(line_count);
        draft.push_str("end");
        let id = session.document.document_id.clone();

        let drafts = directory.path().join("drafts");
        RecoveryDraft::write(&drafts, &mut session, draft.clone()).unwrap();
        assert_eq!(RecoveryDraft::list(&drafts).len(), 1);
        let mut restored = RecoveryDraft::read(&drafts, &id)
            .unwrap()
            .restore(true)
            .unwrap();
        assert_eq!(restored.document.source, original_source.clone() + "end");
        assert_eq!(
            restored.save(original.clone(), &draft, 0).err(),
            Some("file-too-large")
        );
        assert_eq!(fs::read_to_string(&original).unwrap(), original_source);
    }

    #[test]
    fn recovers_a_line_ending_conversion_without_content_changes() {
        let directory = tempfile::tempdir().unwrap();
        let original = directory.path().join("mixed.md");
        let bytes = b"\xef\xbb\xbf# A\r\nB\n";
        fs::write(&original, bytes).unwrap();
        let original = original.canonicalize().unwrap();
        let mut session = DocumentSession::open(original.clone()).unwrap();
        let draft = session.set_line_ending(Some(LineEnding::Crlf), 0).unwrap();
        let drafts = directory.path().join("drafts");
        RecoveryDraft::write(&drafts, &mut session, "# A\nB\n".into()).unwrap();
        assert_eq!(fs::read(&original).unwrap(), bytes);

        let mut recovered = RecoveryDraft::read(&drafts, &draft.document_id)
            .unwrap()
            .restore(true)
            .unwrap();
        assert_eq!(recovered.document.path.as_deref(), Some(original.as_path()));
        assert_eq!(recovered.document.format, draft.format);
        assert_eq!(recovered.document.preferred_line_ending, LineEnding::Crlf);
        assert_eq!(
            recovered.document.line_ending_override,
            Some(LineEnding::Crlf)
        );
        assert!(recovered.document.format_changed);
        assert!(recovered.document.recovered);
        recovered.save(original.clone(), "# A\nB\n", 0).unwrap();
        assert_eq!(fs::read(original).unwrap(), b"\xef\xbb\xbf# A\r\nB\r\n");
    }

    #[test]
    fn autosaves_mixed_edited_source_without_rewriting_original_and_restores_auto_mode() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("mixed.md");
        let raw = b"\xef\xbb\xbfA\r\nB \nC\nD";
        fs::write(&path, raw).unwrap();
        let path = path.canonicalize().unwrap();
        let mut session = DocumentSession::open(path.clone()).unwrap();
        let drafts = directory.path().join("drafts");
        let id = session.document.document_id.clone();
        let edited = "AA\nB \nC\nD";
        RecoveryDraft::write(&drafts, &mut session, edited.into()).unwrap();

        let snapshot = session.snapshot().unwrap();
        assert_eq!(snapshot.source, edited);
        assert_eq!(snapshot.base_source.as_deref(), Some("A\r\nB \nC\nD"));
        assert_eq!(snapshot.format.line_ending, LineEnding::Mixed);
        assert_eq!(snapshot.preferred_line_ending, LineEnding::Lf);
        assert_eq!(snapshot.line_ending_override, None);
        assert_eq!(fs::read(&path).unwrap(), raw);

        let mut restored = RecoveryDraft::read(&drafts, &id)
            .unwrap()
            .restore(true)
            .unwrap();
        assert_eq!(restored.document.base_source, snapshot.base_source);
        assert_eq!(restored.document.source, edited);
        restored.save(path.clone(), "A\nB \nC\nD", 0).unwrap();
        assert_eq!(fs::read(&path).unwrap(), raw);
        restored.save(path.clone(), edited, 1).unwrap();
        assert_eq!(fs::read(path).unwrap(), b"\xef\xbb\xbfAA\nB \nC\nD");
    }

    #[test]
    fn attaches_legacy_mixed_conversion_drafts_as_pending_overrides() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("mixed.md");
        fs::write(&path, b"A\r\nB\nC").unwrap();
        let path = path.canonicalize().unwrap();
        let session = DocumentSession::open(path.clone()).unwrap();
        let draft = RecoveryDraft {
            id: session.document.document_id.clone(),
            name: session.document.name.clone(),
            path: Some(path.clone()),
            source: "A\nB\nC".into(),
            format: MarkdownFormat {
                line_ending: LineEnding::Lf,
                ..session.document.format
            },
            baseline: session.baseline,
            preferred_line_ending: Some(LineEnding::Lf),
            line_ending_override: None,
        };
        let mut restored = draft.restore(true).unwrap();
        assert_eq!(restored.document.format.line_ending, LineEnding::Mixed);
        assert_eq!(restored.document.preferred_line_ending, LineEnding::Crlf);
        assert_eq!(restored.document.line_ending_override, Some(LineEnding::Lf));
        restored.save(path.clone(), "A\nB\nC", 0).unwrap();
        assert_eq!(fs::read(path).unwrap(), b"A\nB\nC");
    }
}
