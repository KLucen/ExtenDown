import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { editorToSavedMarkdownText, markdownToEditorText } from '../core/editor-text';
import { decodeMarkdownBytes, detectPreferredMarkdownLineEnding, encodeMarkdownBytes, inspectMarkdownSourceFormat } from '../core/markdown-source';
import type { MarkdownSourceFormat, UniformMarkdownLineEnding } from '../core/markdown-source';
import type { SourceSelection, SourceSurfaceHandle } from '../renderer/source-surface';
import { useConfirmation } from './confirmation-dialog';
import { markdownAnchorLine } from './workspace-links';

interface NativeDocument {
  documentId: string;
  name: string;
  path: string | null;
  source: string;
  format: MarkdownSourceFormat;
  preferredLineEnding: UniformMarkdownLineEnding;
  lineEndingOverride: UniformMarkdownLineEnding | null;
  revision: number;
  recovered?: boolean;
  formatChanged?: boolean;
  baseSource?: string | null;
}

interface DocumentOpenError { name: string; reason: string }
interface WindowStartup { document: NativeDocument; openErrors: DocumentOpenError[] }

export interface DocumentView extends Omit<NativeDocument, 'documentId'> {
  key: number;
  documentId?: string;
  initialSource: string;
}

export interface RecentDocument { id: string; name: string; path: string }
export interface RecoveryDraft { id: string; name: string; path: string | null }
export interface WorkspaceLocation { documentId: string; line: number; searchPreview?: string | null }
interface WorkspaceDocumentLink { workspaceId: string; relative: string; source: string | null }
interface WorkspaceRename { relative: string; draftUpdateFailed: boolean }
export type WorkspaceDiskStatus = 'unchanged' | 'changed' | 'missing';
type CloseChoice = 'keep' | 'discard';

const EXAMPLE = [
  '# 写下你的想法', '', '在源码区编辑，预览会随草稿更新。', '',
  '- [x] 支持 GFM 任务列表', '- [ ] 开始写作', '',
  '| 视图 | 用途 |', '| --- | --- |', '| 源码 | 编辑 |', '| 预览 | 阅读 |', '',
  '~~~javascript', 'const editor = "ExtenDown";', '~~~', '',
].join('\n');
const START_SELECTION: SourceSelection = { start: 0, end: 0, direction: 'none' };
const ERRORS: Record<string, string> = {
  'external-change': '文件已在其他应用中修改。可重新载入磁盘版本，或另存当前草稿。',
  'revision-conflict': '当前修订已变更，请重新载入文档。',
  'path-already-open': '目标文件已在另一个窗口打开。',
  'invalid-utf8': '文档需要使用 UTF-8 编码。',
  'invalid-source': '文档中含有无法读取的空字符。',
  'file-too-large': '文件超过 2 MiB 上限。编辑后可保留草稿，缩短正文或改用 LF 后再保存。',
  'draft-too-large': '恢复草稿超过 2 MiB。请缩短正文后再保留草稿。',
  'invalid-line-ending': '请选择自动、LF、CRLF 或 CR 换行格式。',
  'save-failed': '无法写入文件，请检查目标是否可写。',
  'save-backup-retained': '替换文件失败。原文件已保留在同一文件夹的 .extendown-save-backup-* 目录中。',
  'draft-already-open': '这份草稿已在一个窗口中打开。请先关闭该窗口。',
  'draft-not-found': '找不到这份恢复草稿。',
  'draft-write-failed': '无法保存恢复草稿。请检查应用数据目录的写入权限。',
  'draft-remove-failed': '无法删除恢复草稿。请检查应用数据目录的写入权限。',
  'read-failed': '无法读取文件。',
  'unsupported-file-type': '请选择 .md、.markdown 或 .txt 文档。',
  'workspace-invalid-name': '请输入有效名称。新建文档须以 .md、.markdown 或 .txt 结尾。',
  'workspace-invalid-path': '工作区相对路径无效。',
  'workspace-not-selected': '请先选择工作区文件夹。',
  'workspace-unavailable': '工作区文件夹已移除或不可访问，请重新选择。',
  'workspace-outside-root': '目标位于当前工作区文件夹之外。',
  'workspace-missing': '该文件或文件夹已移走、重命名或删除。',
  'workspace-read-failed': '无法读取工作区中的目标。',
  'workspace-linked-entry': '请在链接目标的位置操作该文件夹或文件。',
  'workspace-name-exists': '同一文件夹中已有同名项目。',
  'workspace-entry-open': '请先关闭打开此文件或其子文件的窗口，再移到回收站。',
  'workspace-rename-failed': '重命名失败，请检查权限或其他应用是否正在使用此项目。',
  'workspace-trash-failed': '无法移到系统回收站。',
  'workspace-reveal-failed': '无法在系统文件管理器中显示目标。',
  'workspace-too-many-links': '链接数量或长度超出检查范围。',
  'workspace-scan-cancelled': '工作区扫描已停止，请刷新后重试。',
  'link-open-failed': '无法在系统浏览器打开此链接。',
};

export function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return ERRORS[error] ?? fallback + '（' + error + '）';
  return fallback;
}

function openErrorMessage({ name, reason }: DocumentOpenError) {
  return `无法打开“${name}”。${errorMessage(reason, '读取文档失败。')}`;
}

function localDocument(name: string, source: string): NativeDocument {
  return {
    documentId: '', name, path: null, source, revision: 0,
    format: inspectMarkdownSourceFormat(source, 0),
    preferredLineEnding: detectPreferredMarkdownLineEnding(source), lineEndingOverride: null,
  };
}

export function downloadMarkdown(view: DocumentView, current: string): void {
  const content = editorToSavedMarkdownText(current, view.source, view.preferredLineEnding, view.lineEndingOverride);
  const bytes = Uint8Array.from(encodeMarkdownBytes(content, view.format.bomByteLength));
  const url = URL.createObjectURL(new Blob([bytes], { type: 'text/markdown;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = view.name.replace(/\.(?:md|markdown|txt)$/iu, '') + '.md';
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function useDocument(surface: RefObject<SourceSurfaceHandle | null>,
  previewInputActive?: () => boolean, finishPreviewInput?: () => Promise<boolean>) {
  const desktop = isTauri();
  const [view, setView] = useState<DocumentView>(() => {
    const document = localDocument(desktop ? '未命名.md' : '示例.md', desktop ? '' : EXAMPLE);
    return { ...document, key: 0, initialSource: document.source };
  });
  const [source, setSource] = useState(view.initialSource);
  const [selection, setSelection] = useState(START_SELECTION);
  const [draftDirty, setDraftDirty] = useState(false);
  const [pending, setPending] = useState(desktop);
  const [confirmClose, setConfirmClose] = useState(false);
  const [closeError, setCloseError] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [recent, setRecent] = useState<RecentDocument[]>([]);
  const [drafts, setDrafts] = useState<RecoveryDraft[]>([]);
  const [workspaceLocation, setWorkspaceLocation] = useState<WorkspaceLocation | null>(null);
  const [workspaceImageScope, setWorkspaceImageScope] = useState<string | null>(null);
  const { confirm, dialog: documentConfirmation } = useConfirmation();
  const operation = useRef(false);
  const editVersion = useRef(0);
  const keyCounter = useRef(0);
  const draftWork = useRef<Promise<unknown>>(Promise.resolve());
  const dirtyDraft = useRef<{ documentId: string; clearing: boolean } | null>(null);
  const draftWaiting = useRef<{ documentId: string; started: number } | null>(null);
  const lastDiskStatus = useRef<WorkspaceDiskStatus>('unchanged');
  const startup = useRef<Promise<WindowStartup> | null>(null);
  const protection = useRef({ dirty: false, saving: false });
  const previewInput = useRef(previewInputActive);
  previewInput.current = previewInputActive;
  const finishPreview = useRef(finishPreviewInput);
  finishPreview.current = finishPreviewInput;
  const dirty = draftDirty || Boolean(view.formatChanged) || source !== view.initialSource;
  protection.current = { dirty, saving: pending };

  async function keepDraft(requireCurrent = false) {
    await draftWork.current;
    if (desktop && dirty && view.documentId) {
      await invoke('write_markdown_draft', {
        documentId: view.documentId, source: surface.current?.text() ?? source, revision: view.revision, requireCurrent,
      });
    } else if (desktop && view.documentId) {
      await invoke('clear_markdown_draft', { documentId: view.documentId });
    }
  }
  const closeDraft = useRef(keepDraft);
  closeDraft.current = keepDraft;
  const closingDocumentId = useRef(view.documentId);
  closingDocumentId.current = view.documentId;

  const closeWindow = useCallback(async (choice?: CloseChoice) => {
    if (operation.current || protection.current.saving || surface.current?.composing() || previewInput.current?.()) {
      if (choice) setCloseError('请先完成当前操作或输入法候选。');
      return;
    }
    operation.current = true;
    setPending(true);
    setCloseError('');
    try {
      if (choice === 'discard') {
        const documentId = closingDocumentId.current;
        await draftWork.current;
        if (documentId) await invoke('clear_markdown_draft', { documentId });
      } else {
        await closeDraft.current(true);
      }
      await getCurrentWindow().destroy();
    } catch (reason) {
      operation.current = false;
      setPending(false);
      const message = errorMessage(reason, '无法关闭窗口。');
      if (choice) setCloseError(message);
      else setError(message);
    }
  }, [surface]);

  function applyOpened(opened: NativeDocument) {
    const normalized = markdownToEditorText(opened.source);
    const initialSource = opened.recovered ? markdownToEditorText(opened.baseSource ?? '') : normalized;
    keyCounter.current += 1;
    editVersion.current += 1;
    setView({ ...opened, key: keyCounter.current, initialSource });
    setSource(normalized);
    setDraftDirty(Boolean(opened.recovered));
    setSelection(START_SELECTION);
    setConflict(false);
    lastDiskStatus.current = 'unchanged';
  }

  async function refreshLists() {
    if (!desktop) return;
    const results = await Promise.allSettled([
      invoke<RecentDocument[]>('recent_markdown'),
      invoke<RecoveryDraft[]>('recover_markdown_drafts'),
    ]);
    if (results[0].status === 'fulfilled') setRecent(results[0].value);
    if (results[1].status === 'fulfilled') setDrafts(results[1].value);
  }

  useEffect(() => {
    if (!desktop) {
      function beforeUnload(event: BeforeUnloadEvent) {
        if (!protection.current.dirty && !surface.current?.composing() && !previewInput.current?.()) return;
        event.preventDefault();
        event.returnValue = '';
      }
      window.addEventListener('beforeunload', beforeUnload);
      return () => window.removeEventListener('beforeunload', beforeUnload);
    }

    let active = true;
    const nativeWindow = getCurrentWindow();
    const openErrors = listen<DocumentOpenError>('extendown://document-open-error', event => {
      if (active) setError(openErrorMessage(event.payload));
    });
    startup.current ??= openErrors.catch(() => undefined).then(() => invoke<WindowStartup>('current_document'));
    void startup.current.then(({ document, openErrors }) => {
      if (!active) return;
      applyOpened(document);
      if (document.recovered) setNotice('已恢复上次自动保存的草稿。请确认内容后再保存。');
      if (openErrors.length) setError(openErrors.map(openErrorMessage).join(' '));
    }, reason => {
      if (active) setError(errorMessage(reason, '无法初始化文档会话。'));
    }).finally(() => {
      if (active) {
        setPending(false);
        void refreshLists();
        void invoke<WorkspaceLocation | null>('workspace_initial_location').then(location => {
          if (active && location) setWorkspaceLocation(location);
        }).catch(reason => {
          if (active) setError(errorMessage(reason, '无法定位搜索结果。'));
        });
      }
    });
    const subscriptions = [
      nativeWindow.onCloseRequested(async event => {
        event.preventDefault();
        const canClose = () => !protection.current.saving && !operation.current && !surface.current?.composing();
        if (!canClose() || (previewInput.current?.() && !await finishPreview.current?.()) || !canClose()) {
          setNotice('请先完成当前操作或输入法候选。');
          return;
        }
        if (protection.current.dirty) {
          setConfirmClose(true);
          return;
        }
        await closeWindow();
      }),
      openErrors,
      listen<WorkspaceLocation>('extendown://workspace-location', event => {
        if (active) setWorkspaceLocation(event.payload);
      }),
      listen<{ documentId: string; path: string; name: string }>('extendown://workspace-renamed', event => {
        if (!active) return;
        const { documentId, path, name } = event.payload;
        setView(previous => previous.documentId === documentId ? { ...previous, path, name } : previous);
        void refreshLists();
      }),
    ];
    for (const subscription of subscriptions) {
      void subscription.catch(reason => {
        if (active) setError(errorMessage(reason, '无法注册窗口事件。'));
      });
    }
    return () => {
      active = false;
      for (const subscription of subscriptions) void subscription.then(unlisten => unlisten()).catch(() => undefined);
    };
  }, [closeWindow, desktop, surface]);

  useEffect(() => {
    if (!desktop || !view.documentId) {
      draftWaiting.current = null;
      return;
    }
    const documentId = view.documentId;
    if (!dirty || draftWaiting.current?.documentId !== documentId) draftWaiting.current = null;
    if (!dirty) {
      const draft = dirtyDraft.current;
      if (draft?.documentId !== documentId || draft.clearing) return;
      // Returning to the save point must invalidate a previous autosave even
      // if another operation cancels the debounce timer on the next render.
      draft.clearing = true;
      draftWork.current = draftWork.current.then(() => invoke('clear_markdown_draft', { documentId }))
        .then(() => {
          if (dirtyDraft.current === draft) dirtyDraft.current = null;
        }).catch(reason => {
          draft.clearing = false;
          setError(errorMessage(reason, '无法删除恢复草稿。'));
        });
      return;
    }
    dirtyDraft.current = { documentId, clearing: false };
    if (pending) return;
    const started = draftWaiting.current?.started ?? Date.now();
    draftWaiting.current = { documentId, started };
    const timer = window.setTimeout(() => {
      if (operation.current) return;
      draftWaiting.current = null;
      draftWork.current = draftWork.current.then(() => invoke('write_markdown_draft', {
        documentId, source, revision: view.revision,
      })).catch(reason => {
        setError(errorMessage(reason, '无法更新恢复草稿。'));
      });
    }, Math.max(0, Math.min(450, started + 3000 - Date.now())));
    return () => window.clearTimeout(timer);
  }, [desktop, view.documentId, view.path, view.revision, source, dirty, pending]);

  function canLeaveInput(): boolean {
    if (!surface.current?.composing() && !previewInput.current?.()) return true;
    setNotice('请先完成当前输入。');
    return false;
  }

  async function perform<T>(action: () => Promise<T>, fallback: string) {
    if (operation.current || pending || !canLeaveInput()) return;
    operation.current = true;
    setPending(true);
    setError('');
    setNotice('');
    try {
      await draftWork.current;
      return await action();
    } catch (reason) {
      setConflict(reason === 'external-change' || reason === 'revision-conflict');
      setError(errorMessage(reason, fallback));
    } finally {
      operation.current = false;
      setPending(false);
    }
  }

  async function replace(action: () => Promise<NativeDocument | null>) {
    return perform(async () => {
      if (dirty && !await confirm({
        title: '切换文档',
        description: desktop ? '当前修改将保留为恢复草稿。' : '切换文档将丢弃当前未保存的修改。',
        confirmLabel: desktop ? '切换并保留草稿' : '丢弃并切换',
        variant: desktop ? 'primary' : 'danger',
      })) return;
      await keepDraft();
      const opened = await action();
      if (opened) applyOpened(opened);
      await refreshLists();
      return opened;
    }, '无法打开文档。');
  }

  async function openBrowserFile(file: File) {
    await replace(async () => {
      if (!/\.(?:md|markdown|txt)$/iu.test(file.name)) throw new Error(ERRORS['unsupported-file-type']);
      if (file.size > 2 * 1024 * 1024) throw new Error('浏览器入口最多打开 2 MiB 的文档。');
      const opened = decodeMarkdownBytes(new Uint8Array(await file.arrayBuffer()));
      return {
        documentId: '', name: file.name, path: null, source: opened.content, format: opened.format, revision: 0,
        preferredLineEnding: detectPreferredMarkdownLineEnding(opened.content), lineEndingOverride: null,
      };
    });
  }

  function setLineEndingOverride(lineEnding: UniformMarkdownLineEnding | null) {
    if (view.lineEndingOverride === lineEnding) return;
    return perform(async () => {
      const choice = desktop
        ? await invoke<Pick<NativeDocument, 'revision' | 'formatChanged' | 'lineEndingOverride'>>('set_markdown_line_ending', {
          documentId: view.documentId, revision: view.revision, lineEnding,
        })
        : { lineEndingOverride: lineEnding, formatChanged: lineEnding !== null && view.format.lineEnding !== 'none' &&
          lineEnding !== view.format.lineEnding, revision: view.revision };
      const { revision, formatChanged, lineEndingOverride } = choice;
      setView(previous => ({ ...previous, revision, formatChanged, lineEndingOverride }));
      setNotice(lineEnding ? `${desktop ? '保存' : '下载'}时使用 ${lineEnding.toUpperCase()} 换行。` : '已恢复自动选择换行格式。');
    }, '无法更改保存换行格式。');
  }

  async function save(asCopy = false) {
    await perform(async () => {
      const snapshot = surface.current?.text() ?? source;
      if (!desktop) {
        downloadMarkdown(view, snapshot);
        setNotice('已请求下载 Markdown 副本。');
        return;
      }
      const version = editVersion.current;
      const saved = await invoke<NativeDocument | null>(asCopy || !view.path ? 'save_markdown_as' : 'save_markdown', {
        documentId: view.documentId || null, source: snapshot, revision: view.revision,
      });
      if (!saved) return;
      const initialSource = markdownToEditorText(saved.source);
      setView(previous => ({ ...previous, ...saved, initialSource }));
      if (editVersion.current === version) {
        if (initialSource !== snapshot) {
          editVersion.current += 1;
          setSource(initialSource);
          const { start, end, direction } = surface.current?.selection() ?? selection;
          setSelection({ start: Math.min(start, initialSource.length), end: Math.min(end, initialSource.length), direction });
        }
        setDraftDirty(false);
      }
      setConflict(false);
      setNotice('已保存 ' + saved.name);
      await refreshLists();
    }, '无法保存文档。');
  }

  function edit(value: string, selected: SourceSelection) {
    editVersion.current += 1;
    setSource(value);
    setSelection(selected);
  }

  function noteWorkspaceDiskStatus(status: WorkspaceDiskStatus) {
    if (status === lastDiskStatus.current) return;
    lastDiskStatus.current = status;
    if (status === 'unchanged') return;
    setConflict(true);
    setError(status === 'missing'
      ? '当前文件已在工作区外部移动、重命名或删除。可将当前草稿另存。'
      : ERRORS['external-change']);
  }

  async function openWorkspaceFile(workspaceId: string, relative: string, newWindow = false, line?: number, searchPreview?: string) {
    const position = line === undefined ? undefined : { line, searchPreview };
    const request = () => invoke<NativeDocument | null>('workspace_open', { workspaceId, relative, newWindow, position });
    if (newWindow) {
      await perform(request, '无法在新窗口打开文档。');
    } else {
      await replace(async () => {
        const opened = await request();
        if (opened && position) setWorkspaceLocation({ documentId: opened.documentId, ...position });
        return opened;
      });
    }
  }

  async function openPreviewLink(reference: string) {
    if (/^https:\/\//iu.test(reference)) {
      await perform(() => invoke('open_external_document_link', { reference }), '无法打开链接。');
      return;
    }
    const documentId = view.documentId;
    if (!documentId || !view.path) return;
    const hash = reference.indexOf('#');
    const fragment = hash === -1 ? '' : reference.slice(hash + 1);
    const link = await perform(async () => {
      const target = await invoke<WorkspaceDocumentLink>('workspace_resolve_document_link', { documentId, reference });
      const line = fragment && target.source !== null ? markdownAnchorLine(target.source, fragment) : undefined;
      return { ...target, line };
    }, '无法解析工作区链接。');
    if (link) await openWorkspaceFile(link.workspaceId, link.relative, false, link.line);
  }

  function renameWorkspaceEntry(workspaceId: string, relative: string, name: string) {
    return perform(async () => {
      if (dirty && view.documentId) {
        await invoke('write_markdown_draft', {
          documentId: view.documentId, source: surface.current?.text() ?? source, revision: view.revision,
        });
      }
      const renamed = await invoke<WorkspaceRename>('workspace_rename', { workspaceId, relative, name });
      if (renamed.draftUpdateFailed) setNotice('项目已重命名，部分恢复草稿仍关联原路径。');
      return renamed.relative;
    }, '无法重命名项目。');
  }

  const resolveImage = useMemo(() => {
    const documentId = view.documentId;
    if (!documentId || !view.path) return undefined;
    return (reference: string) => invoke<string | null>('read_document_image', { documentId, reference });
  }, [view.documentId, view.path, workspaceImageScope]);

  return {
    desktop, view, source, selection, setSelection, dirty, pending, notice, setNotice, error, setError, conflict, recent, drafts,
    canLeaveInput, edit, openBrowserFile, setLineEndingOverride, save, perform,
    confirmClose, closeError, documentConfirmation,
    closeWindow,
    cancelClose: () => {
      if (operation.current) return;
      setConfirmClose(false);
      setCloseError('');
    },
    openWorkspaceFile, renameWorkspaceEntry, workspaceLocation, noteWorkspaceDiskStatus,
    openPreviewLink, setWorkspaceImageScope,
    open: () => replace(() => invoke('open_markdown')),
    newDocument: () => replace(() => desktop ? invoke('new_markdown') : Promise.resolve(localDocument('未命名.md', ''))),
    newWindow: () => perform(() => invoke('new_document_window'), '无法新建窗口。'),
    reload: () => perform(async () => {
      if (dirty && !await confirm({
        title: '从磁盘重新载入',
        description: '编辑器将打开磁盘上的版本。当前修改将保留为恢复草稿。',
        confirmLabel: '重新载入并保留草稿',
      })) return;
      await keepDraft();
      applyOpened(await invoke<NativeDocument>('reload_markdown', { documentId: view.documentId }));
      await refreshLists();
    }, '无法重新载入文档。'),
    openRecent: (id: string) => replace(() => invoke('open_recent_markdown', { id })),
    restore: (id: string) => replace(() => invoke('restore_markdown_draft', { id })),
    discard: (id: string) => perform(async () => {
      await invoke('discard_markdown_draft', { id });
      await refreshLists();
    }, '无法移除恢复草稿。'),
    refreshLists,
    currentSource: () => surface.current?.text() ?? source,
    currentRevision: () => editVersion.current,
    resolveImage,
  };
}
