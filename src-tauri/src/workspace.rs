use crate::document::{
    CommandResult, MAX_DOCUMENT_BYTES, OpenedDocument, WorkspaceLocation, WorkspacePosition,
    bounded_read, filename, publish, relocated_path, supported_path,
};
use crate::{draft_dir, lock_store, open_canonical_path, recovery};
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, WebviewWindow};
use uuid::Uuid;

#[derive(Default)]
pub struct Workspaces(Mutex<HashMap<String, Root>>);

impl Workspaces {
    pub fn remove(&self, window: &str) {
        if let Ok(mut roots) = self.0.lock() {
            if let Some(root) = roots.remove(window) {
                root.cancel_scan(None);
            }
        }
    }
}

fn retarget_roots(
    roots: &mut HashMap<String, Root>,
    original: &Path,
    target: &Path,
) -> Vec<(String, RenamedRoot)> {
    let mut renamed = Vec::new();
    for (label, root) in roots {
        let Some(path) = relocated_path(&root.path, original, target) else {
            continue;
        };
        let updated = Root::new(Uuid::new_v4().to_string(), path);
        let previous = std::mem::replace(root, updated);
        previous.cancel_scan(None);
        renamed.push((
            label.clone(),
            RenamedRoot {
                previous_id: previous.id,
                root: root.view(),
            },
        ));
    }
    renamed
}

#[derive(Clone)]
struct Root {
    id: String,
    path: PathBuf,
    scan: Arc<Mutex<Option<Arc<ScanSession>>>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootView {
    id: String,
    name: String,
    path: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RenamedRoot {
    previous_id: String,
    root: RootView,
}

fn display_path(path: &Path) -> String {
    let display = path.to_string_lossy();
    if cfg!(windows) {
        if let Some(network) = display.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{network}");
        }
        if let Some(drive) = display.strip_prefix(r"\\?\") {
            return drive.into();
        }
    }
    display.into_owned()
}

fn relative_string(path: &Path) -> Option<String> {
    path.iter()
        .map(|component| component.to_str())
        .collect::<Option<Vec<_>>>()
        .map(|components| components.join("/"))
}

fn valid_component(name: &str) -> bool {
    if name.is_empty() || matches!(name, "." | "..") || name.contains(['/', '\\', '\0']) {
        return false;
    }
    if !cfg!(windows) {
        return true;
    }
    let base = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    let device = matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ["COM", "LPT"].iter().any(|prefix| {
            base.strip_prefix(prefix).is_some_and(|suffix| {
                matches!(
                    suffix,
                    "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
        });
    !device
        && !name.ends_with(['.', ' '])
        && !name.contains([':', '*', '?', '"', '<', '>', '|'])
        && !name.chars().any(char::is_control)
}

fn relative_path(value: &str) -> CommandResult<PathBuf> {
    if value.is_empty() {
        return Ok(PathBuf::new());
    }
    if value.len() > 32_768
        || value.split('/').count() > 64
        || !value.split('/').all(valid_component)
    {
        return Err("workspace-invalid-path");
    }
    Ok(value.split('/').collect())
}

impl Root {
    fn new(id: String, path: PathBuf) -> Self {
        Self {
            id,
            path,
            scan: Arc::default(),
        }
    }

    fn view(&self) -> RootView {
        RootView {
            id: self.id.clone(),
            name: self
                .path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|| display_path(&self.path)),
            path: display_path(&self.path),
        }
    }

    fn cancel_scan(&self, id: Option<Uuid>) {
        if let Ok(mut active) = self.scan.lock() {
            if active
                .as_ref()
                .is_some_and(|scan| id.is_none_or(|id| scan.id == id))
            {
                if let Some(scan) = active.take() {
                    scan.cancelled.store(true, Ordering::Relaxed);
                }
            }
        }
    }

    fn document_scan(&self, id: Option<Uuid>) -> CommandResult<Arc<ScanSession>> {
        let mut active = self.scan.lock().map_err(|_| "state-failed")?;
        if let Some(id) = id {
            return active
                .as_ref()
                .filter(|scan| scan.id == id)
                .cloned()
                .ok_or("workspace-scan-cancelled");
        }
        let scan = Arc::new(ScanSession {
            id: Uuid::new_v4(),
            cancelled: AtomicBool::new(false),
            scanner: Mutex::new(DocumentScan::new(MAX_WORKSPACE_SCAN_ENTRIES)),
        });
        if let Some(previous) = active.replace(scan.clone()) {
            previous.cancelled.store(true, Ordering::Relaxed);
        }
        Ok(scan)
    }

    fn ensure_available(&self) -> CommandResult<()> {
        if self.path.canonicalize().ok().as_ref() != Some(&self.path) || !self.path.is_dir() {
            return Err("workspace-unavailable");
        }
        Ok(())
    }

    fn resolve(&self, relative: &Path) -> CommandResult<PathBuf> {
        let candidate = self.path.join(relative);
        let canonical = candidate.canonicalize().map_err(|error| {
            if error.kind() == ErrorKind::NotFound {
                "workspace-missing"
            } else {
                "workspace-read-failed"
            }
        })?;
        if !canonical.starts_with(&self.path) {
            return Err("workspace-outside-root");
        }
        Ok(canonical)
    }

    fn mutable_entry(&self, relative: &Path) -> CommandResult<PathBuf> {
        let name = relative.file_name().ok_or("workspace-invalid-path")?;
        let parent = self.resolve(relative.parent().ok_or("workspace-invalid-path")?)?;
        let path = parent.join(name);
        let metadata = fs::symlink_metadata(&path).map_err(|_| "workspace-missing")?;
        if linked_entry(&metadata) {
            return Err("workspace-linked-entry");
        }
        self.resolve(relative)
    }
}

fn selected_root(window: &WebviewWindow, id: Option<&str>) -> CommandResult<Root> {
    let state = window.state::<Workspaces>();
    let root = state
        .0
        .lock()
        .map_err(|_| "state-failed")?
        .get(window.label())
        .filter(|root| id.is_none_or(|id| root.id == id))
        .cloned()
        .ok_or("workspace-not-selected")?;
    Ok(root)
}

fn workspace(window: &WebviewWindow, id: &str) -> CommandResult<Root> {
    let root = selected_root(window, Some(id))?;
    root.ensure_available()?;
    Ok(root)
}

#[tauri::command]
pub async fn choose_workspace(window: WebviewWindow) -> CommandResult<Option<RootView>> {
    let Some(folder) = rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .pick_folder()
        .await
    else {
        return Ok(None);
    };
    let path = folder
        .path()
        .canonicalize()
        .map_err(|_| "workspace-unavailable")?;
    let root = Root::new(Uuid::new_v4().to_string(), path);
    root.ensure_available()?;
    let selected = root.view();
    let previous = window
        .state::<Workspaces>()
        .0
        .lock()
        .map_err(|_| "state-failed")?
        .insert(window.label().into(), root);
    if let Some(previous) = previous {
        previous.cancel_scan(None);
    }
    Ok(Some(selected))
}

#[tauri::command]
pub fn close_workspace(window: WebviewWindow, workspace_id: String) -> CommandResult<()> {
    let state = window.state::<Workspaces>();
    let mut roots = state.0.lock().map_err(|_| "state-failed")?;
    if roots
        .get(window.label())
        .is_some_and(|root| root.id == workspace_id)
    {
        if let Some(root) = roots.remove(window.label()) {
            root.cancel_scan(None);
        }
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    name: String,
    path: String,
    directory: bool,
    document: bool,
    linked: bool,
}

fn directory_entry(root: &Root, parent: &Path, entry: fs::DirEntry) -> Option<Entry> {
    let name = entry.file_name().into_string().ok()?;
    if !valid_component(&name) {
        return None;
    }
    let relative = parent.join(&name);
    let kind = entry.file_type().ok()?;
    let linked = kind.is_symlink()
        || (cfg!(windows)
            && entry
                .metadata()
                .is_ok_and(|metadata| linked_entry(&metadata)));
    let (directory, document) = if linked {
        let target = root.resolve(&relative).ok()?;
        (
            target.is_dir(),
            target.is_file() && supported_path(&relative) && supported_path(&target),
        )
    } else {
        if !kind.is_dir() && !kind.is_file() {
            return None;
        }
        (kind.is_dir(), kind.is_file() && supported_path(&relative))
    };
    Some(Entry {
        name,
        path: relative_string(&relative)?,
        directory,
        document,
        linked,
    })
}

fn entries(
    root: &Root,
    parent: &Path,
    canonical: &Path,
    limit: usize,
) -> CommandResult<DirectoryListing> {
    let listing = fs::read_dir(canonical).map_err(|_| "workspace-read-failed")?;
    let mut entries = Vec::new();
    let mut limited = false;
    let mut scanned = 0;
    for entry in listing {
        if scanned == limit {
            limited = true;
            break;
        }
        scanned += 1;
        if let Some(entry) = entry
            .ok()
            .and_then(|entry| directory_entry(root, parent, entry))
        {
            entries.push(entry);
        }
    }
    entries.sort_by_cached_key(|entry| {
        (
            !entry.directory,
            entry.name.to_lowercase(),
            entry.name.clone(),
        )
    });
    Ok(DirectoryListing {
        entries,
        limited,
        scanned,
    })
}

fn linked_entry(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    if std::os::windows::fs::MetadataExt::file_attributes(metadata) & 0x400 != 0 {
        return true;
    }
    metadata.is_symlink()
}

#[tauri::command]
pub async fn workspace_list(
    window: WebviewWindow,
    workspace_id: String,
    relative: String,
) -> CommandResult<DirectoryListing> {
    let root = workspace(&window, &workspace_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let relative = relative_path(&relative)?;
        let canonical = root.resolve(&relative)?;
        entries(&root, &relative, &canonical, MAX_DIRECTORY_ENTRIES)
    })
    .await
    .map_err(|_| "workspace-read-failed")?
}

#[tauri::command]
pub fn workspace_initial_location(
    window: WebviewWindow,
) -> CommandResult<Option<WorkspaceLocation>> {
    Ok(lock_store(window.app_handle())?
        .workspace_locations
        .remove(window.label()))
}

#[tauri::command]
pub async fn workspace_open(
    window: WebviewWindow,
    workspace_id: String,
    relative: String,
    new_window: bool,
    position: Option<WorkspacePosition>,
) -> CommandResult<Option<OpenedDocument>> {
    let root = workspace(&window, &workspace_id)?;
    let relative = relative_path(&relative)?;
    let path = root.resolve(&relative)?;
    if !supported_path(&relative) || !supported_path(&path) || !path.is_file() {
        return Err("unsupported-file-type");
    }
    let opened = open_canonical_path(
        window.app_handle(),
        path,
        (!new_window).then_some(window.label()),
        position.filter(|position| {
            position.line > 0
                && position.search_preview.as_ref().is_none_or(|preview| {
                    !preview.is_empty() && preview.len() <= MAX_SEARCH_PREVIEW * 4
                })
        }),
    )?;
    Ok(if new_window { None } else { opened })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentWorkspaceFile {
    relative: String,
    status: &'static str,
}

#[tauri::command]
pub async fn workspace_current_file(
    window: WebviewWindow,
    workspace_id: String,
    document_id: String,
) -> CommandResult<Option<CurrentWorkspaceFile>> {
    let root = workspace(&window, &workspace_id)?;
    let mut store = lock_store(window.app_handle())?;
    let session = store.get_mut(window.label(), &document_id)?;
    let Some(path) = session.document.path.as_ref() else {
        return Ok(None);
    };
    let Some(relative) = path.strip_prefix(&root.path).ok().and_then(relative_string) else {
        return Ok(None);
    };
    let (path, baseline) = (path.clone(), session.baseline);
    drop(store);
    let status = match root.resolve(&relative_path(&relative)?) {
        Ok(resolved) if resolved == path => crate::document::disk_status(&path, baseline),
        Err("workspace-missing") => "missing",
        _ => "changed",
    };
    Ok(Some(CurrentWorkspaceFile { relative, status }))
}

#[tauri::command]
pub async fn workspace_create(
    window: WebviewWindow,
    workspace_id: String,
    parent: String,
    name: String,
) -> CommandResult<String> {
    if !valid_component(&name) || !supported_path(Path::new(&name)) {
        return Err("workspace-invalid-name");
    }
    let root = workspace(&window, &workspace_id)?;
    let parent = relative_path(&parent)?;
    let canonical = root.resolve(&parent)?;
    let target = canonical.join(&name);
    let relative = relative_string(&parent.join(name)).ok_or("workspace-invalid-path")?;
    publish(&target, b"", false, || {
        if root.resolve(&parent)? != canonical {
            return Err("workspace-outside-root");
        }
        Ok(())
    })
    .map_err(|error| {
        if error == "external-change" {
            "workspace-name-exists"
        } else {
            error
        }
    })?;
    Ok(relative)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RenamedDocument {
    document_id: String,
    path: PathBuf,
    name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRename {
    relative: String,
    draft_update_failed: bool,
}

fn rename_entry(path: &Path, target: &Path) -> CommandResult<()> {
    if path == target {
        return Ok(());
    }
    let same_entry = match fs::symlink_metadata(target) {
        Ok(metadata)
            if !linked_entry(&metadata) && target.canonicalize().ok().as_deref() == Some(path) =>
        {
            true
        }
        Ok(_) => return Err("workspace-name-exists"),
        Err(error) if error.kind() != ErrorKind::NotFound => return Err("workspace-rename-failed"),
        _ => false,
    };
    if cfg!(windows) && same_entry {
        let temporary =
            path.with_file_name(format!(".extendown-rename-{}", Uuid::new_v4().simple()));
        fs::rename(path, &temporary).map_err(|_| "workspace-rename-failed")?;
        if fs::rename(&temporary, target).is_err() {
            let _ = fs::rename(&temporary, path);
            return Err("workspace-rename-failed");
        }
        return Ok(());
    }
    fs::rename(path, target).map_err(|_| "workspace-rename-failed")
}

#[tauri::command]
pub async fn workspace_rename(
    window: WebviewWindow,
    workspace_id: String,
    relative: String,
    name: String,
) -> CommandResult<WorkspaceRename> {
    if !valid_component(&name) {
        return Err("workspace-invalid-name");
    }
    let root = workspace(&window, &workspace_id)?;
    let relative = relative_path(&relative)?;
    let path = root.mutable_entry(&relative)?;
    if path.is_file() && supported_path(&path) && !supported_path(Path::new(&name)) {
        return Err("workspace-invalid-name");
    }
    let target = path.with_file_name(&name);
    let relative =
        relative_string(&relative.with_file_name(name)).ok_or("workspace-invalid-path")?;
    if path == target {
        return Ok(WorkspaceRename {
            relative,
            draft_update_failed: false,
        });
    }
    let app = window.app_handle();
    let mut store = lock_store(app)?;
    let renamed_roots = {
        let workspaces = app.state::<Workspaces>();
        let mut roots = workspaces.0.lock().map_err(|_| "state-failed")?;
        rename_entry(&path, &target)?;
        retarget_roots(&mut roots, &path, &target)
    };
    for (label, session) in &mut store.windows {
        let Some(new_path) = session
            .document
            .path
            .as_deref()
            .and_then(|current| relocated_path(current, &path, &target))
        else {
            continue;
        };
        session.document.path = Some(new_path.clone());
        session.document.name = filename(&new_path);
        let document_id = session.document.document_id.clone();
        let _ = app.emit_to(
            label,
            "extendown://workspace-renamed",
            RenamedDocument {
                document_id,
                path: new_path,
                name: session.document.name.clone(),
            },
        );
    }
    if let Ok(directory) = crate::data_dir(app) {
        let _ = recovery::retarget_recent(&directory, &path, &target);
    }
    let draft_update_failed = draft_dir(app)
        .and_then(|directory| recovery::RecoveryDraft::retarget(&directory, &path, &target))
        .is_err();
    for (label, root) in renamed_roots {
        let _ = app.emit_to(&label, "extendown://workspace-root-renamed", root);
    }
    Ok(WorkspaceRename {
        relative,
        draft_update_failed,
    })
}

#[tauri::command]
pub async fn workspace_trash(
    window: WebviewWindow,
    workspace_id: String,
    relative: String,
) -> CommandResult<()> {
    let root = workspace(&window, &workspace_id)?;
    let relative = relative_path(&relative)?;
    let path = root.mutable_entry(&relative)?;
    let store = lock_store(window.app_handle())?;
    if store.windows.values().any(|session| {
        session
            .document
            .path
            .as_ref()
            .is_some_and(|p| p.starts_with(&path))
    }) {
        return Err("workspace-entry-open");
    }
    let path = if cfg!(windows) && display_path(&path).encode_utf16().count() < 260 {
        PathBuf::from(display_path(&path))
    } else {
        path
    };
    trash::delete(path).map_err(|_| "workspace-trash-failed")
}

#[tauri::command]
pub async fn workspace_reveal(
    window: WebviewWindow,
    workspace_id: String,
    relative: String,
) -> CommandResult<()> {
    let root = workspace(&window, &workspace_id)?;
    let path = root.resolve(&relative_path(&relative)?)?;
    reveal(&path)
}

fn reveal(path: &Path) -> CommandResult<()> {
    use std::process::Command;
    #[cfg(windows)]
    let mut process = {
        use std::os::windows::process::CommandExt;
        let mut process = Command::new("explorer.exe");
        let path = display_path(path);
        if Path::new(&path).is_dir() {
            process.arg(path);
        } else {
            process.raw_arg(format!("/select,\"{path}\""));
        }
        process.creation_flags(0x0800_0000);
        process
    };
    #[cfg(target_os = "macos")]
    let mut process = {
        let mut process = Command::new("open");
        process.arg("-R").arg(path);
        process
    };
    #[cfg(all(not(windows), not(target_os = "macos")))]
    let mut process = {
        let mut process = Command::new("xdg-open");
        process.arg(if path.is_dir() {
            path
        } else {
            path.parent().ok_or("workspace-invalid-path")?
        });
        process
    };
    process
        .spawn()
        .map(|_| ())
        .map_err(|_| "workspace-reveal-failed")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    path: String,
    line: Option<usize>,
    preview: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResults {
    hits: Vec<SearchHit>,
    limited: bool,
    skipped: usize,
}

const MAX_SEARCH_ENTRIES: usize = 20_000;
const MAX_SEARCH_BYTES: u64 = 128 * 1024 * 1024;
const MAX_SEARCH_RESULTS: usize = 200;
const MAX_SEARCH_PREVIEW: usize = 180;
const MAX_DIRECTORY_ENTRIES: usize = 10_000;
const MAX_WORKSPACE_DOCUMENTS: usize = 20_000;
const MAX_WORKSPACE_SCAN_ENTRIES: usize = 50_000;
const SCAN_BATCH_WORK: usize = 512;
const SCAN_BATCH_DOCUMENTS: usize = 100;

#[derive(Serialize)]
pub struct DirectoryListing {
    entries: Vec<Entry>,
    limited: bool,
    #[serde(skip)]
    scanned: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentListing {
    entries: Vec<Entry>,
    limited: bool,
    skipped: usize,
    scan_id: Option<String>,
}

struct ScanSession {
    id: Uuid,
    cancelled: AtomicBool,
    scanner: Mutex<DocumentScan>,
}

struct ScannedDirectory {
    path: PathBuf,
    listing: fs::ReadDir,
    scanned: usize,
}

struct DocumentScan {
    queue: VecDeque<PathBuf>,
    visited: HashSet<PathBuf>,
    current: Option<ScannedDirectory>,
    remaining: usize,
    found: usize,
    limited: bool,
    skipped: usize,
}

impl DocumentScan {
    fn new(limit: usize) -> Self {
        Self {
            queue: VecDeque::from([PathBuf::new()]),
            visited: HashSet::new(),
            current: None,
            remaining: limit,
            found: 0,
            limited: false,
            skipped: 0,
        }
    }

    fn batch(
        &mut self,
        root: &Root,
        scan_id: Uuid,
        cancelled: &AtomicBool,
        work_budget: usize,
    ) -> CommandResult<DocumentListing> {
        let mut entries = Vec::new();
        for _ in 0..work_budget {
            if cancelled.load(Ordering::Relaxed) {
                return Err("workspace-scan-cancelled");
            }
            let Some(directory) = self.current.as_mut() else {
                let Some(path) = self.queue.pop_front() else {
                    break;
                };
                let listing = root.resolve(&path).and_then(|canonical| {
                    if !self.visited.insert(canonical.clone()) {
                        return Ok(None);
                    }
                    fs::read_dir(canonical)
                        .map(Some)
                        .map_err(|_| "workspace-read-failed")
                });
                match listing {
                    Ok(Some(listing)) => {
                        self.current = Some(ScannedDirectory {
                            path,
                            listing,
                            scanned: 0,
                        })
                    }
                    Ok(None) => (),
                    Err(error) if path.as_os_str().is_empty() => return Err(error),
                    Err(_) => self.skipped += 1,
                }
                continue;
            };
            let Some(entry) = directory.listing.next() else {
                self.current = None;
                continue;
            };
            if self.remaining == 0 || self.found == MAX_WORKSPACE_DOCUMENTS {
                self.limited = true;
                self.current = None;
                self.queue.clear();
                break;
            }
            self.remaining -= 1;
            if directory.scanned == MAX_DIRECTORY_ENTRIES {
                self.limited = true;
                self.current = None;
                continue;
            }
            directory.scanned += 1;
            let Some(entry) = entry
                .ok()
                .and_then(|entry| directory_entry(root, &directory.path, entry))
            else {
                continue;
            };
            if entry.directory {
                if !entry.linked {
                    if let Ok(path) = relative_path(&entry.path) {
                        self.queue.push_back(path);
                    } else {
                        self.limited = true;
                    }
                }
            } else if entry.document {
                self.found += 1;
                entries.push(entry);
                if entries.len() == SCAN_BATCH_DOCUMENTS {
                    break;
                }
            }
        }
        entries.sort_by_cached_key(|entry| (entry.path.to_lowercase(), entry.path.clone()));
        let has_more = self.current.is_some() || !self.queue.is_empty();
        Ok(DocumentListing {
            entries,
            limited: self.limited,
            skipped: self.skipped,
            scan_id: has_more.then(|| scan_id.to_string()),
        })
    }
}

#[tauri::command]
pub async fn workspace_documents(
    window: WebviewWindow,
    workspace_id: String,
    scan_id: Option<String>,
) -> CommandResult<DocumentListing> {
    let root = workspace(&window, &workspace_id)?;
    let id = scan_id
        .as_deref()
        .map(Uuid::parse_str)
        .transpose()
        .map_err(|_| "workspace-scan-cancelled")?;
    let scan = root.document_scan(id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let batch = scan.scanner.lock().map_err(|_| "state-failed")?.batch(
            &root,
            scan.id,
            &scan.cancelled,
            SCAN_BATCH_WORK,
        );
        if batch.as_ref().map_or(true, |batch| batch.scan_id.is_none()) {
            root.cancel_scan(Some(scan.id));
        }
        batch
    })
    .await
    .map_err(|_| "workspace-read-failed")?
}

#[tauri::command]
pub fn workspace_cancel_documents(
    window: WebviewWindow,
    workspace_id: String,
    scan_id: String,
) -> CommandResult<()> {
    let root = selected_root(&window, Some(&workspace_id))?;
    let id = Uuid::parse_str(&scan_id).map_err(|_| "workspace-scan-cancelled")?;
    root.cancel_scan(Some(id));
    Ok(())
}

fn search(root: &Root, query: &str, in_contents: bool) -> CommandResult<SearchResults> {
    let mut result = SearchResults {
        hits: Vec::new(),
        limited: false,
        skipped: 0,
    };
    let query = query.trim().to_lowercase();
    if query.is_empty() || query.len() > 1024 {
        return Ok(result);
    }
    let mut queue = vec![PathBuf::new()];
    let mut visited = HashSet::new();
    let mut count = 0;
    let mut bytes = 0;
    while let Some(directory) = queue.pop() {
        let canonical = root.resolve(&directory);
        let Some(canonical) = canonical.ok().filter(|path| visited.insert(path.clone())) else {
            continue;
        };
        let Ok(files) = entries(
            root,
            &directory,
            &canonical,
            MAX_DIRECTORY_ENTRIES.min(MAX_SEARCH_ENTRIES - count),
        ) else {
            result.skipped += 1;
            continue;
        };
        count += files.scanned;
        result.limited |= files.limited;
        for entry in files.entries {
            if bytes >= MAX_SEARCH_BYTES || result.hits.len() >= MAX_SEARCH_RESULTS {
                result.limited = true;
                return Ok(result);
            }
            if entry.directory {
                if !entry.linked {
                    if let Ok(path) = relative_path(&entry.path) {
                        queue.push(path);
                    } else {
                        result.limited = true;
                    }
                }
                continue;
            }
            if !entry.document {
                continue;
            }
            if in_contents {
                let source = relative_path(&entry.path)
                    .and_then(|path| root.resolve(&path))
                    .and_then(|path| {
                        bounded_read(&path, MAX_DOCUMENT_BYTES.min(MAX_SEARCH_BYTES - bytes))
                    });
                let Ok(source) = source else {
                    result.skipped += 1;
                    continue;
                };
                bytes += source.len() as u64;
                let Ok(source) = String::from_utf8(source) else {
                    result.skipped += 1;
                    continue;
                };
                for (number, line) in source
                    .trim_start_matches('\u{feff}')
                    .replace("\r\n", "\n")
                    .split(['\n', '\r'])
                    .enumerate()
                {
                    if !line.to_lowercase().contains(&query) {
                        continue;
                    }
                    if result.hits.len() >= MAX_SEARCH_RESULTS {
                        result.limited = true;
                        return Ok(result);
                    }
                    result.hits.push(SearchHit {
                        path: entry.path.clone(),
                        line: Some(number + 1),
                        preview: Some(line.trim().chars().take(MAX_SEARCH_PREVIEW).collect()),
                    });
                }
            } else if entry.path.to_lowercase().contains(&query) {
                result.hits.push(SearchHit {
                    path: entry.path,
                    line: None,
                    preview: None,
                });
            }
        }
        if count == MAX_SEARCH_ENTRIES {
            result.limited |= !queue.is_empty();
            break;
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn workspace_search(
    window: WebviewWindow,
    workspace_id: String,
    query: String,
    in_contents: bool,
) -> CommandResult<SearchResults> {
    let root = workspace(&window, &workspace_id)?;
    tauri::async_runtime::spawn_blocking(move || search(&root, &query, in_contents))
        .await
        .map_err(|_| "workspace-read-failed")?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkTarget {
    path: String,
    with_fragment: bool,
}

#[derive(Serialize)]
pub struct CheckedLink {
    status: &'static str,
    target: Option<String>,
    source: Option<String>,
}

fn link_path(root: &Root, document: &Path, reference: &str) -> CommandResult<PathBuf> {
    if reference.len() > 8192 {
        return Err("workspace-invalid-path");
    }
    let decoded = percent_decode_str(reference)
        .decode_utf8()
        .map_err(|_| "workspace-invalid-path")?;
    if decoded.starts_with('/') || decoded.contains(['\\', ':', '\0']) {
        return Err("workspace-outside-root");
    }
    let mut target = document
        .parent()
        .ok_or("workspace-invalid-path")?
        .strip_prefix(&root.path)
        .map_err(|_| "workspace-outside-root")?
        .to_path_buf();
    for part in decoded.split('/') {
        match part {
            "." | "" => {}
            ".." if target.pop() => {}
            ".." => return Err("workspace-outside-root"),
            name if valid_component(name) => target.push(name),
            _ => return Err("workspace-invalid-path"),
        }
    }
    root.resolve(&target)
}

fn reference_parts(reference: &str) -> (&str, Option<&str>) {
    let reference = reference.trim();
    let (before_fragment, fragment) = reference
        .split_once('#')
        .map_or((reference, None), |(path, fragment)| (path, Some(fragment)));
    let path = before_fragment
        .split_once('?')
        .map_or(before_fragment, |(path, _)| path);
    (path, fragment.filter(|fragment| !fragment.is_empty()))
}

pub fn workspace_image_path(
    window: &WebviewWindow,
    document: &Path,
    reference: &str,
) -> Option<CommandResult<PathBuf>> {
    let root = selected_root(window, None).ok()?;
    if !document.starts_with(&root.path) {
        return None;
    }
    Some(root.ensure_available().and_then(|()| {
        let (path, _) = reference_parts(reference);
        link_path(&root, document, path)
    }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentLink {
    workspace_id: String,
    relative: String,
    source: Option<String>,
}

#[tauri::command]
pub async fn workspace_resolve_document_link(
    window: WebviewWindow,
    document_id: String,
    reference: String,
) -> CommandResult<DocumentLink> {
    if reference.len() > 8192 {
        return Err("workspace-invalid-path");
    }
    let root = selected_root(&window, None)?;
    let document = lock_store(window.app_handle())?
        .get_mut(window.label(), &document_id)?
        .document
        .path
        .clone()
        .ok_or("workspace-invalid-path")?;
    tauri::async_runtime::spawn_blocking(move || {
        root.ensure_available()?;
        let (reference, fragment) = reference_parts(&reference);
        if reference.is_empty() {
            return Err("workspace-invalid-path");
        }
        let path = link_path(&root, &document, reference)?;
        if !path.is_file() || !supported_path(&path) {
            return Err("unsupported-file-type");
        }
        let relative = path
            .strip_prefix(&root.path)
            .ok()
            .and_then(relative_string)
            .filter(|value| relative_path(value).is_ok())
            .ok_or("workspace-invalid-path")?;
        let source = fragment.and_then(|_| {
            bounded_read(&path, MAX_DOCUMENT_BYTES)
                .ok()
                .and_then(|bytes| String::from_utf8(bytes).ok())
        });
        Ok(DocumentLink {
            workspace_id: root.id,
            relative,
            source,
        })
    })
    .await
    .map_err(|_| "workspace-read-failed")?
}

#[tauri::command]
pub async fn workspace_check_links(
    window: WebviewWindow,
    workspace_id: String,
    document_id: String,
    links: Vec<LinkTarget>,
) -> CommandResult<Vec<CheckedLink>> {
    let root = workspace(&window, &workspace_id)?;
    if links.len() > 500 || links.iter().any(|link| link.path.len() > 8192) {
        return Err("workspace-too-many-links");
    }
    let document = {
        let mut store = lock_store(window.app_handle())?;
        store
            .get_mut(window.label(), &document_id)?
            .document
            .path
            .clone()
            .filter(|path| path.starts_with(&root.path))
            .ok_or("workspace-invalid-path")?
    };
    tauri::async_runtime::spawn_blocking(move || {
        let mut remaining_bytes = 4 * 1024 * 1024;
        let mut checked = Vec::with_capacity(links.len());
        for link in links {
            let mut entry = CheckedLink {
                status: "ok",
                target: None,
                source: None,
            };
            match link_path(&root, &document, &link.path) {
                Ok(path) => {
                    entry.target = if path.is_file() && supported_path(&path) {
                        path.strip_prefix(&root.path).ok().and_then(relative_string)
                    } else {
                        None
                    };
                    if link.with_fragment && entry.target.is_some() {
                        let source = bounded_read(&path, MAX_DOCUMENT_BYTES.min(remaining_bytes))
                            .and_then(|bytes| String::from_utf8(bytes).map_err(|_| "invalid-utf8"));
                        if let Ok(source) = source {
                            remaining_bytes -= source.len() as u64;
                            entry.source = Some(source);
                        } else {
                            entry.status = "unverified";
                        }
                    }
                }
                Err("workspace-outside-root") => entry.status = "outside",
                Err("workspace-missing") => entry.status = "missing",
                Err(_) => entry.status = "unverified",
            }
            checked.push(entry);
        }
        checked
    })
    .await
    .map_err(|_| "workspace-read-failed")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(path: &Path) -> Root {
        Root::new("test".into(), path.canonicalize().unwrap())
    }

    #[test]
    fn lists_one_level_and_searches_documents_recursively() {
        let folder = tempfile::tempdir().unwrap();
        let root = root(folder.path());
        fs::create_dir(root.path.join("notes")).unwrap();
        fs::write(
            root.path.join("notes/中文.md"),
            "\u{feff}# 标题\r\nabc\r命中",
        )
        .unwrap();
        let listing = entries(&root, Path::new(""), &root.path, MAX_DIRECTORY_ENTRIES).unwrap();
        assert_eq!(listing.entries.len(), 1);
        assert_eq!(listing.entries[0].path, "notes");
        assert_eq!(
            search(&root, "中文", false).unwrap().hits[0].path,
            "notes/中文.md"
        );
        assert_eq!(search(&root, "命中", true).unwrap().hits[0].line, Some(3));
    }

    #[test]
    fn retargets_nested_workspace_roots_and_cancels_their_old_scans() {
        let folder = tempfile::tempdir().unwrap();
        let root = root(folder.path());
        let original = root.path.join("old");
        let target = root.path.join("new");
        fs::create_dir_all(original.join("nested")).unwrap();
        let selected = Root::new("nested-root".into(), original.join("nested"));
        let scan = selected.document_scan(None).unwrap();
        let mut roots = HashMap::from([("parent".into(), root), ("nested".into(), selected)]);

        fs::rename(&original, &target).unwrap();
        let updates = retarget_roots(&mut roots, &original, &target);

        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0].0, "nested");
        assert_eq!(updates[0].1.previous_id, "nested-root");
        assert_eq!(roots["parent"].id, "test");
        assert_eq!(roots["nested"].path, target.join("nested"));
        assert_eq!(roots["nested"].id, updates[0].1.root.id);
        assert!(scan.cancelled.load(Ordering::Relaxed));
        assert!(roots["nested"].ensure_available().is_ok());
    }

    #[test]
    fn lists_all_markdown_documents_recursively() {
        let folder = tempfile::tempdir().unwrap();
        let root = root(folder.path());
        fs::create_dir_all(root.path.join("docs/nested")).unwrap();
        fs::write(root.path.join("README.md"), "# root").unwrap();
        fs::write(root.path.join("docs/guide.markdown"), "# guide").unwrap();
        fs::write(root.path.join("docs/nested/plain.txt"), "text").unwrap();
        fs::write(root.path.join("docs/nested/image.png"), b"png").unwrap();

        let mut scan = DocumentScan::new(MAX_WORKSPACE_SCAN_ENTRIES);
        let listing = scan
            .batch(
                &root,
                Uuid::new_v4(),
                &AtomicBool::new(false),
                SCAN_BATCH_WORK,
            )
            .unwrap();
        assert!(!listing.limited);
        assert!(listing.scan_id.is_none());
        assert_eq!(listing.skipped, 0);
        assert_eq!(
            listing
                .entries
                .iter()
                .map(|entry| entry.path.as_str())
                .collect::<Vec<_>>(),
            vec!["docs/guide.markdown", "docs/nested/plain.txt", "README.md"]
        );
        assert!(
            listing
                .entries
                .iter()
                .all(|entry| entry.document && !entry.directory)
        );
    }

    #[test]
    fn recursive_scan_resumes_and_is_cancelled_by_its_own_cursor() {
        let folder = tempfile::tempdir().unwrap();
        let root = root(folder.path());
        fs::create_dir(root.path.join("notes")).unwrap();
        for name in ["one.md", "notes/two.md", "notes/three.md"] {
            fs::write(root.path.join(name), "# heading").unwrap();
        }
        let scan = root.document_scan(None).unwrap();
        let mut seen = HashSet::new();
        let mut calls = 0;
        loop {
            let page = scan
                .scanner
                .lock()
                .unwrap()
                .batch(&root, scan.id, &scan.cancelled, 2)
                .unwrap();
            calls += 1;
            assert!(!page.limited);
            for entry in page.entries {
                assert!(seen.insert(entry.path));
            }
            let Some(cursor) = page.scan_id else { break };
            assert_eq!(cursor, scan.id.to_string());
            assert!(Arc::ptr_eq(
                &scan,
                &root.document_scan(Some(scan.id)).unwrap()
            ));
        }
        assert!(calls > 1);
        assert_eq!(seen.len(), 3);
        root.cancel_scan(Some(Uuid::new_v4()));
        assert!(!scan.cancelled.load(Ordering::Relaxed));
        root.cancel_scan(Some(scan.id));
        assert!(matches!(
            root.document_scan(Some(scan.id)),
            Err("workspace-scan-cancelled")
        ));
        assert!(matches!(
            scan.scanner
                .lock()
                .unwrap()
                .batch(&root, scan.id, &scan.cancelled, 2),
            Err("workspace-scan-cancelled")
        ));
    }

    #[test]
    fn recursive_scan_counts_unsupported_and_nested_entries_toward_its_budget() {
        let folder = tempfile::tempdir().unwrap();
        let root = root(folder.path());
        for dirname in ["first", "second"] {
            let directory = root.path.join(dirname);
            fs::create_dir(&directory).unwrap();
            for name in ["one.bin", "two.bin"] {
                fs::write(directory.join(name), b"").unwrap();
            }
        }
        let page = DocumentScan::new(4)
            .batch(
                &root,
                Uuid::new_v4(),
                &AtomicBool::new(false),
                SCAN_BATCH_WORK,
            )
            .unwrap();
        assert!(page.limited);
        assert!(page.scan_id.is_none());
        assert!(page.entries.is_empty());
    }

    #[test]
    fn validates_relative_paths_and_link_targets() {
        let folder = tempfile::tempdir().unwrap();
        let root = root(folder.path());
        for path in [
            "../escape.md",
            "/absolute.md",
            "docs//name.md",
            r"docs\name.md",
        ] {
            assert!(relative_path(path).is_err(), "{path}");
        }
        fs::create_dir(root.path.join("notes")).unwrap();
        fs::write(root.path.join("引用 文件.md"), "# Title").unwrap();
        let document = root.path.join("notes/active.md");
        assert!(link_path(&root, &document, "../引用%20文件.md").is_ok());
        fs::create_dir(root.path.join("assets")).unwrap();
        let image = root.path.join("assets/local #.png");
        fs::write(&image, b"image").unwrap();
        let (reference, fragment) = reference_parts("../assets/local%20%23.png?raw=1#figure");
        assert_eq!(fragment, Some("figure"));
        assert_eq!(link_path(&root, &document, reference).unwrap(), image);
        assert_eq!(
            link_path(&root, &document, "../../outside.md").err(),
            Some("workspace-outside-root")
        );
        assert_eq!(
            link_path(&root, &document, "%2e%2e/%2e%2e/outside.md").err(),
            Some("workspace-outside-root")
        );
    }

    #[cfg(windows)]
    #[test]
    fn rejects_outside_junctions_and_handles_case_only_rename() {
        use std::os::windows::process::CommandExt;
        let folder = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let root = root(folder.path());
        let make_junction = |path: &Path, target: &Path| {
            assert!(
                std::process::Command::new("cmd.exe")
                    .args(["/D", "/C", "mklink", "/J"])
                    .arg(path)
                    .arg(target)
                    .creation_flags(0x0800_0000)
                    .output()
                    .unwrap()
                    .status
                    .success()
            );
        };
        let path = folder.path().join("external");
        make_junction(&path, outside.path());
        assert_eq!(
            root.resolve(Path::new("external")).err(),
            Some("workspace-outside-root")
        );
        assert!(root.mutable_entry(Path::new("external")).is_err());
        fs::write(outside.path().join("outside.png"), b"image").unwrap();
        assert_eq!(
            link_path(&root, &root.path.join("example.md"), "external/outside.png"),
            Err("workspace-outside-root")
        );
        fs::remove_dir(path).unwrap();
        let target = folder.path().join("target");
        let alias = folder.path().join("alias");
        fs::create_dir(&target).unwrap();
        make_junction(&alias, &target);
        assert_eq!(
            rename_entry(&target.canonicalize().unwrap(), &root.path.join("alias")),
            Err("workspace-name-exists")
        );
        assert!(target.is_dir());
        fs::remove_dir(alias).unwrap();
        let original = root.path.join("Mixed.md");
        fs::write(&original, "Example").unwrap();
        rename_entry(&original, &root.path.join("mixed.md")).unwrap();
        assert!(
            fs::read_dir(&root.path)
                .unwrap()
                .any(|entry| entry.unwrap().file_name() == "mixed.md")
        );
    }
}
