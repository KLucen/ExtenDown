import { history, redo, undo } from '@codemirror/commands';
import { StateEffect } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { StrictMode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { editorSelectionPosition, markdownToEditorText } from '../core/editor-text';
import {
  buildSourceCommandPatch, EDITOR_COMMANDS, isSourceCommand, shortcutLabel, type EditorCommand,
  type EditorCommandId, type EditorFormattingActionId, type SourcePatch,
} from '../core/editor-commands';
import type { DocumentSnapshot } from '../core/export';
import { countMarkdownWords } from '../core/word-count';
import { projectSourceOutline, type SourceOutlineSection } from '../core/source-outline';
import { buildSectionReorderPatch, type SectionDropPlacement } from '../core/section-reorder';
import { parseMarkdownSnapshot } from '../core/markdown-snapshot';
import { sectionsFromSnapshot } from '../core/sections';
import { extraLanguagesExtension } from '../core/plugins/builtin';
import { ExportDialog } from '../renderer/export-dialog';
import { MarkdownPreview, type PreviewEditing, type PreviewSourceRange } from '../renderer/markdown-preview';
import { FormattingToolbar } from '../renderer/source-command-menu';
import { SourceSurface } from '../renderer/source-surface';
import type { SourceSurfaceHandle } from '../renderer/source-surface';
import { useDocument } from './document-session';
import { DocumentOutline } from './document-outline';
import { LineEndingDialog } from './line-ending-dialog';
import { ConfirmationDialog } from './confirmation-dialog';
import { ScriptCommands, useScriptPlugins, type ScriptRunEntry } from './script-commands';
import { Settings, useExtensions, type DefaultViewMode } from './settings';
import { CommandPalette, EditorSearch, useCommandShortcuts, useShortcuts } from './commands';
import { WorkspacePanel } from './workspace-panel';
import { ThemeCompanion } from './theme-companion';
import { ReadingSearch, usePreviewNavigation, useSplitScroll } from './preview-navigation';
import { useReadingSnapshot } from './use-reading-snapshot';
import './style.css';

type ViewMode = DefaultViewMode;
type FormattingSelection = 'source' | 'preview' | null;
const MODES = [
  { value: 'source', label: '源码', icon: 'm6 4-4 4 4 4m4-8 4 4-4 4' },
  { value: 'split', label: '并排', icon: 'M8 3v10M2 3h12v10H2z' },
  { value: 'preview', label: '预览', icon: 'M1 8s2.5-4 7-4 7 4 7 4-2.5 4-7 4-7-4-7-4Zm8.5 0a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Z' },
] as const;
const EXTRA_FENCE_LANGUAGES = ['c', 'cpp', 'csharp', 'go', 'java', 'lua', 'markdown', 'powershell'];

function App() {
  const surface = useRef<SourceSurfaceHandle>(null);
  const sourcePane = useRef<HTMLElement>(null);
  const readingPane = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDetailsElement>(null);
  const previewActivity = useRef(new Set<string>());
  const previewInputActive = () => previewActivity.current.size > 0;
  const finishPreviewInput = async () => {
    const editor = document.activeElement;
    if (!previewActivity.current.has('draft') || previewActivity.current.has('composing') ||
      !(editor instanceof HTMLElement) || !editor.matches('[data-reader-editable="true"]')) return false;
    const sourceBefore = surface.current?.text();
    editor.blur();
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    return !previewInputActive() && sourceBefore !== surface.current?.text();
  };
  const session = useDocument(surface, previewInputActive, finishPreviewInput);
  const { view, source, selection, desktop, dirty, pending, confirmClose } = session;
  const plugins = useExtensions();
  const scriptPlugins = useScriptPlugins();
  const formattingToolbar = [...new Set(scriptPlugins.records.flatMap(record =>
    record.enabled ? record.current.manifest.formattingToolbar ?? [] : []))] as EditorFormattingActionId[];
  const windowsChrome = desktop && /\bWindows\b/u.test(navigator.userAgent);
  const [mode, setMode] = useState<ViewMode>(plugins.preferences.defaultViewMode);
  const [outlineOpen, setOutlineOpen] = useState(plugins.preferences.outlineExpanded);
  const shortcuts = useShortcuts();
  const [formattingSelection, setFormattingSelection] = useState<FormattingSelection>(null);
  const [previewFormatRequest, setPreviewFormatRequest] = useState<{
    readonly sequence: number;
    readonly command: EditorFormattingActionId;
  }>();
  const previewFormatSequence = useRef(0);
  const updatePreviewFormattingSelection = useCallback((selected: boolean) => {
    setFormattingSelection(current => selected ? 'preview' : current === 'preview' ? null : current);
  }, []);
  function updateSourceFormattingSelection(selected = surface.current?.selection()) {
    if (!sourcePane.current?.contains(document.activeElement) || !selected) return;
    setFormattingSelection(selected.start !== selected.end ? 'source' : null);
  }
  const [settings, setSettings] = useState<{ tab: 'general' | 'plugins' | 'shortcuts'; query?: string } | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [scriptCommand, setScriptCommand] = useState<string | null>(null);
  const [scriptHistory, setScriptHistory] = useState<ScriptRunEntry[]>([]);
  const [exportSnapshot, setExportSnapshot] = useState<DocumentSnapshot | null>(null);
  const [lineEndingOpen, setLineEndingOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [searchMode, setSearchMode] = useState<'find' | 'replace' | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [immediateReadingRevision, setImmediateReadingRevision] = useState<number>();
  const [syncScroll, setSyncScroll] = useState(true);
  const [presentation, setPresentation] = useState(false);
  useEffect(() => {
    setFormattingSelection(null);
    setPreviewFormatRequest(undefined);
  }, [view.key]);
  const mixed = view.format.lineEnding === 'mixed';
  const saveLineEnding = view.lineEndingOverride ?? view.preferredLineEnding;
  const originalLineEndingLabel = mixed ? '混合' : view.format.lineEnding === 'none' ? '无换行' : view.format.lineEnding.toUpperCase();
  const saveLineEndingLabel = saveLineEnding.toUpperCase();
  const lineEndingLabel = mixed || (view.lineEndingOverride !== null && view.lineEndingOverride !== view.format.lineEnding)
    ? `${originalLineEndingLabel} → ${saveLineEndingLabel}` : originalLineEndingLabel;
  const focused = presentation && plugins.focusAvailable;
  const roleMode = plugins.preferences.companionMode;
  const showRole = Boolean(plugins.mascot && plugins.mascotUrl && roleMode !== 'off' && !focused);
  const activeMode = focused ? 'preview' : mode;
  const revision = session.currentRevision();
  const liveReading = useMemo(() => ({ documentKey: view.key, revision, source }), [view.key, revision, source]);
  const readingSnapshot = useReadingSnapshot(liveReading, activeMode === 'preview' || immediateReadingRevision === revision);
  const previewSource = readingSnapshot.source;
  const readingCurrent = readingSnapshot === liveReading;
  const parsedSnapshot = useMemo(() => parseMarkdownSnapshot(previewSource), [previewSource]);
  const previewVisible = activeMode !== 'source';
  const trackHeadings = outlineOpen || previewVisible;
  const outline = useMemo(() => trackHeadings
    ? projectSourceOutline(sectionsFromSnapshot(parsedSnapshot)) : [],
  [parsedSnapshot, trackHeadings]);
  const wordCount = useMemo(() => countMarkdownWords(parsedSnapshot.root), [parsedSnapshot]);
  const cursor = useMemo(() => editorSelectionPosition(source, selection.start, selection.end), [source, selection]);
  const resolveImage = session.resolveImage;
  const fenceLanguages = useMemo(() => [
    ...(plugins.markdown.some(item => item.id === extraLanguagesExtension.id) ? EXTRA_FENCE_LANGUAGES : []),
    'mermaid',
  ], [plugins.markdown]);
  const { readingOffset, previewJump, followCursor } = usePreviewNavigation(
    readingPane, view.key, readingSnapshot.revision, previewVisible, outline,
  );
  const alignSource = useSplitScroll(sourcePane, readingPane, view.key, activeMode === 'split' && syncScroll && readingCurrent);
  const pendingOutlineJump = useRef<{ documentKey: number; offset: number; sourceOnly?: boolean } | null>(null);
  const cursorOffset = selection.direction === 'forward' ? selection.end : selection.start;
  const outlineActiveOffset = readingOffset ?? cursorOffset;
  const activeHeading = outline.findLast(heading => heading.sourceOffset <= outlineActiveOffset);

  useEffect(() => {
    const target = pendingOutlineJump.current;
    pendingOutlineJump.current = null;
    if (target?.documentKey !== view.key) return;
    if (activeMode !== 'source' && !target.sourceOnly) previewJump(target.offset, false);
    if (activeMode !== 'preview') alignSource(target.offset);
  }, [source, view.key, activeMode, previewJump, alignSource]);

  useLayoutEffect(() => {
    const editor = sourcePane.current && EditorView.findFromDOM(sourcePane.current);
    if (editor) editor.dispatch({ effects: StateEffect.appendConfig.of(history()) });
  }, [view.key]);

  function openDocument() {
    if (desktop) return session.open();
    fileInput.current?.click();
  }

  function changeMode(next: ViewMode) {
    if (!session.canLeaveInput()) return;
    const offset = activeHeading?.sourceOffset ?? readingOffset;
    if (next !== activeMode && readingCurrent && offset !== undefined && offset >= 0) {
      if (activeMode === 'source' || next === 'source') {
        pendingOutlineJump.current = { documentKey: view.key, offset };
      } else if (next === 'split' && syncScroll) {
        pendingOutlineJump.current = { documentKey: view.key, offset, sourceOnly: true };
      }
    }
    setPresentation(false);
    setMode(next);
  }

  function closeSearch() {
    setSearchMode(null);
    setSearchQuery('');
  }

  function jump(start: number, end = start, focus = true) {
    if (!session.canLeaveInput()) return;
    if (mode === 'preview') setMode('split');
    setPresentation(false);
    requestAnimationFrame(() => {
      surface.current?.select({ start, end, direction: end === start ? 'none' : 'forward' }, true);
      if (focus) surface.current?.focus();
    });
  }

  const moveHistory = useCallback((direction: 'undo' | 'redo') => {
    const live = previewAuthority.current;
    if (!live.writable || !live.session.canLeaveInput()) return;
    const editor = sourcePane.current && EditorView.findFromDOM(sourcePane.current);
    if (editor && (direction === 'undo' ? undo : redo)(editor)) {
      setImmediateReadingRevision(live.session.currentRevision());
    }
  }, []);

  function exportDocument() {
    if (!session.canLeaveInput()) return;
    if (!plugins.formats.length) {
      session.setNotice('请在设置中启用至少一种导出格式。');
      return;
    }
    setExportSnapshot({
      name: view.name, source: session.currentSource(), revision: session.currentRevision(),
      dialect: 'commonmark-gfm-frontmatter', extensions: plugins.markdown, resolveImage,
    });
  }

  useEffect(() => {
    function keyboard(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229 && !previewInputActive()) {
        menu.current?.removeAttribute('open');
        if (!document.querySelector('dialog[open]')) {
          setPresentation(false);
          closeSearch();
        }
      }
    }
    window.addEventListener('keydown', keyboard);
    return () => window.removeEventListener('keydown', keyboard);
  });

  function windowAction(action: 'minimize' | 'maximize' | 'close') {
    const current = getCurrentWindow();
    const result = action === 'minimize' ? current.minimize() : action === 'maximize' ? current.toggleMaximize() : current.close();
    void result.catch(() => session.setError('无法执行窗口操作。'));
  }

  function fileAction(action: () => void) {
    menu.current?.removeAttribute('open');
    action();
  }

  const writable = !pending;

  function patchSource(patch: SourcePatch, expectedSource: string) {
    const applied = writable && session.canLeaveInput() && (surface.current?.applyPatch(patch, expectedSource) ?? false);
    if (applied) setImmediateReadingRevision(session.currentRevision());
    return applied;
  }

  function navigateOutline(heading: SourceOutlineSection) {
    if (!readingCurrent || session.currentRevision() !== readingSnapshot.revision || !session.canLeaveInput()) return;
    const offset = heading.sourceOffset;
    surface.current?.select({ start: offset, end: offset, direction: 'none' }, activeMode === 'source');
    if (activeMode !== 'preview') surface.current?.focus();
    if (previewVisible) previewJump(offset, activeMode === 'preview');
    if (activeMode === 'split') alignSource(offset);
  }

  function reorderOutline(from: string, to: string, placement: SectionDropPlacement) {
    if (!writable || focused || !readingCurrent || !session.canLeaveInput()) return false;
    const patch = buildSectionReorderPatch(source, Number(from), Number(to), placement);
    if (!patch?.selection) {
      session.setNotice('移动会改变当前 Markdown 结构，无法调整这两个章节的顺序。');
      return false;
    }
    if (!patchSource(patch, source)) return false;
    if (previewVisible) pendingOutlineJump.current = { documentKey: view.key, offset: patch.selection.start };
    else surface.current?.select(patch.selection, true);
    return true;
  }

  function sourceCommand(id: EditorCommandId) {
    if (!session.canLeaveInput() || (!writable && id !== 'edit.copy') || !surface.current) return;
    const original = session.currentSource();
    const currentSelection = surface.current.selection();
    if (id === 'edit.copy' || id === 'edit.cut' || id === 'edit.paste') {
      void (async () => {
        try {
          const { start, end } = currentSelection;
          const expected = original.slice(start, end);
          if (id === 'edit.paste') {
            const insert = markdownToEditorText(await navigator.clipboard.readText());
            if (session.currentRevision() !== revision || session.currentSource() !== original) return;
            patchSource({ start, end, expected, insert }, original);
          } else if (expected) {
            await navigator.clipboard.writeText(expected);
            if (id === 'edit.cut' && session.currentRevision() === revision) patchSource({ start, end, expected, insert: '' }, original);
          }
        } catch { session.setError('无法访问剪贴板。'); }
      })();
      return;
    }
    const patch = buildSourceCommandPatch(id, original, currentSelection);
    if (patch && patchSource(patch, original)) surface.current.focus();
  }

  function openSettings(tab: 'general' | 'plugins' | 'shortcuts' = 'general', query?: string) {
    if (!session.canLeaveInput()) return;
    void session.refreshLists();
    setSettings({ tab, query });
  }

  const handlers: Partial<Record<EditorCommandId, () => void>> = {
    'file.new': session.newDocument, 'file.open': openDocument, 'file.save': () => void session.save(),
    'file.save-as': () => void session.save(true), 'file.new-window': desktop ? session.newWindow : undefined,
    'file.reload': desktop && view.path ? session.reload : undefined, 'file.export': exportDocument,
    'edit.find': () => {
      setSearchMode('find');
      requestAnimationFrame(() => document.querySelector<HTMLInputElement>(
        activeMode === 'preview' ? 'input[aria-label="查找预览文字"]' : '#editor-search-query',
      )?.focus());
    },
    'edit.replace': () => {
      if (activeMode === 'preview') changeMode('split');
      setSearchMode('replace');
    },
    'edit.undo': () => moveHistory('undo'), 'edit.redo': () => moveHistory('redo'),
    'view.source': () => changeMode('source'), 'view.split': () => changeMode('split'),
    'view.preview': () => changeMode('preview'), 'view.outline': () => setOutlineOpen(value => !value),
    'view.focus': plugins.focusAvailable ? () => { if (session.canLeaveInput()) setPresentation(value => !value); } : undefined,
    'view.workspace': desktop ? () => setWorkspaceOpen(value => !value) : undefined,
    'app.commands': () => { if (session.canLeaveInput()) setPaletteOpen(true); },
    'app.settings': () => openSettings(), 'app.shortcuts': () => openSettings('shortcuts'),
    'app.script-history': scriptHistory.length ? () => setScriptCommand('') : undefined,
  };
  const commands: EditorCommand[] = (Object.keys(EDITOR_COMMANDS) as EditorCommandId[]).flatMap(id => {
    const item = EDITOR_COMMANDS[id];
    const sourceOnly = isSourceCommand(id);
    const run = sourceOnly ? () => sourceCommand(id) : handlers[id];
    if (!run || id === 'app.commands' && paletteOpen) return [];
    const enabled = sourceOnly ? activeMode !== 'preview' && (writable || id === 'edit.copy')
      : id === 'file.save' || id === 'edit.undo' || id === 'edit.redo' ? writable
      : id === 'file.export' ? !pending && plugins.formats.length > 0 : !pending;
    return [{ ...item, enabled, run: () => { if (session.canLeaveInput()) run(); } }];
  });
  for (const record of scriptPlugins.records) {
    if (!record.enabled) continue;
    for (const id of record.current.manifest.contributes) commands.push({
      id: 'plugin:' + id,
      label: record.current.manifest.commandLabels?.[id] ?? id,
      category: '插件',
      scope: 'app',
      source: record.current.manifest.name,
      enabled: !pending, run: () => { if (session.canLeaveInput()) setScriptCommand(id); },
    });
  }
  function runCommand(id: EditorCommandId) {
    const command = commands.find(item => item.id === id);
    if (command?.enabled) command.run();
  }
  const formattingSelectionAvailable = formattingSelection === 'source'
    ? activeMode !== 'preview' && selection.start !== selection.end
    : formattingSelection === 'preview' && activeMode !== 'source' && readingCurrent;
  const formattingActionsDisabled = !writable || focused || !formattingSelectionAvailable;
  function runFormattingAction(id: EditorFormattingActionId) {
    if (formattingActionsDisabled) return;
    if (formattingSelection === 'preview') {
      setPreviewFormatRequest({ sequence: ++previewFormatSequence.current, command: id });
      return;
    }
    runCommand(id);
  }
  const shortcut = (id: EditorCommandId) => shortcutLabel(EDITOR_COMMANDS[id], shortcuts.overrides, shortcuts.mac);
  useCommandShortcuts({
    commands, shortcuts, blocked: Boolean(settings || exportSnapshot || paletteOpen || scriptCommand !== null || lineEndingOpen || confirmClose),
    canRun: (event, command) => {
      if (document.querySelector('dialog[open]')) return false;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[data-reader-editable="true"]') &&
        (command.scope === 'source' || command.id === 'edit.undo' || command.id === 'edit.redo')) return false;
      if (previewInputActive() && command.scope === 'app') {
        session.canLeaveInput();
        return true;
      }
      if (command.scope === 'source') return Boolean(target?.closest('[data-source-input]'));
      if ((command.id === 'edit.undo' || command.id === 'edit.redo') && target?.closest('input,textarea')) return false;
      return true;
    },
  });

  const previewAuthority = useRef({ session, jump, writable, documentKey: view.key });
  useLayoutEffect(() => {
    previewAuthority.current = { session, jump, writable, documentKey: view.key };
  });
  const openPreviewLink = useCallback((reference: string) => {
    void previewAuthority.current.session.openPreviewLink(reference);
  }, []);
  const editing = useMemo<PreviewEditing>(() => {
    function previewRangeCurrent(request: PreviewSourceRange) {
      const live = previewAuthority.current;
      return String(live.documentKey) === request.documentKey && live.session.currentRevision() === request.revision &&
        live.session.currentSource().slice(request.from, request.to) === request.expected;
    }
    return {
      documentKey: String(readingSnapshot.documentKey), revision: readingSnapshot.revision,
      isCurrent: () => previewAuthority.current.session.currentRevision() === readingSnapshot.revision,
      writable: writable && !focused,
      shortcuts: shortcuts.overrides,
      formatRequest: previewFormatRequest,
      onFormatSelectionChange: updatePreviewFormattingSelection,
      onHistory: moveHistory,
      onEdit: request => {
        const live = previewAuthority.current;
        if (!live.writable || !previewRangeCurrent(request)) return null;
        const applied = surface.current?.applyPatch({
          start: request.from, end: request.to, expected: request.expected, insert: request.insert, selection: request.selection,
        }, undefined, request.typing) ?? false;
        if (!applied) return null;
        const acceptedRevision = live.session.currentRevision();
        setImmediateReadingRevision(acceptedRevision);
        return { source: live.session.currentSource(), revision: acceptedRevision };
      },
      onOpenSource: request => {
        const live = previewAuthority.current;
        if (!previewRangeCurrent(request) || !live.session.canLeaveInput()) return false;
        live.jump(request.from, request.to);
        return true;
      },
      onActivityChange: (kind, active) => {
        if (active) previewActivity.current.add(kind);
        else previewActivity.current.delete(kind);
      },
    };
  }, [readingSnapshot, writable, focused, shortcuts.overrides, previewFormatRequest, updatePreviewFormattingSelection, moveHistory]);
  return (
    <div className="app" style={plugins.style} data-dark={plugins.dark}
      data-formatting-toolbar={formattingToolbar.length > 0 || undefined}>
      <header className="topbar">
        <button className="sidebar-toggle" type="button" aria-label={outlineOpen ? '收起文档目录' : '展开文档目录'}
          title={outlineOpen ? '收起文档目录' : '展开文档目录'}
          aria-controls="document-outline" aria-expanded={outlineOpen} onClick={() => runCommand('view.outline')}>
          <span className="sidebar-glyph" aria-hidden="true" />
        </button>
        <nav className="menus" aria-label="应用操作">
          <details className="file-menu" ref={menu} onToggle={event => {
            if (event.currentTarget.open) void session.refreshLists();
          }} onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.removeAttribute('open');
          }}>
            <summary>文件</summary>
            <div className="menu-panel">
              <button type="button" onClick={() => fileAction(() => runCommand('file.new'))} disabled={pending}>新建文档 <kbd>{shortcut('file.new')}</kbd></button>
              {desktop && <button type="button" onClick={() => fileAction(session.newWindow)} disabled={pending}>新建窗口</button>}
              <button type="button" onClick={() => fileAction(() => runCommand('file.open'))} disabled={pending}>打开文件 <kbd>{shortcut('file.open')}</kbd></button>
              <button type="button" onClick={() => fileAction(() => runCommand('file.save'))} disabled={pending}>保存 <kbd>{shortcut('file.save')}</kbd></button>
              <button type="button" onClick={() => fileAction(() => runCommand('file.save-as'))} disabled={pending}>另存为 <kbd>{shortcut('file.save-as')}</kbd></button>
              {desktop && view.path && <button type="button" onClick={() => fileAction(session.reload)} disabled={pending}>从磁盘重新载入</button>}
              {session.recent.length > 0 && <div className="menu-group">
                <div className="menu-heading">最近打开</div>
                {session.recent.map(item => <button type="button" key={item.id} title={item.path}
                  onClick={() => fileAction(() => void session.openRecent(item.id))}>{item.name}</button>)}
              </div>}
              {session.drafts.length > 0 && <div className="menu-group">
                <div className="menu-heading">恢复草稿</div>
                {session.drafts.slice(0, 20).map(item => <button type="button" key={item.id} title={item.path ?? item.name}
                  onClick={() => fileAction(() => void session.restore(item.id))}>{item.name}</button>)}
              </div>}
            </div>
          </details>
          <button type="button" onClick={() => searchMode ? closeSearch() : runCommand('edit.find')} aria-expanded={Boolean(searchMode)}>查找</button>
          {plugins.focusAvailable && <button type="button" aria-pressed={focused} onClick={() => {
            if (session.canLeaveInput()) setPresentation(value => !value);
          }}>专注</button>}
          <button type="button" onClick={() => runCommand('file.export')} disabled={pending || !plugins.formats.length}>导出</button>
          <button type="button" disabled={pending} onClick={() => runCommand('app.commands')} title={shortcut('app.commands')}>命令</button>
          {desktop && <button type="button" aria-expanded={workspaceOpen} aria-controls="workspace-panel" onClick={() => runCommand('view.workspace')}>工作区</button>}
          <button type="button" onClick={() => openSettings()} title={shortcut('app.settings')}>设置</button>
        </nav>
        <div className="title-space" data-tauri-drag-region={windowsChrome || undefined}
          title={view.path ?? view.name}>{view.name}{dirty ? ' •' : ''}</div>
        {windowsChrome && <div className="window-actions" aria-label="窗口操作">
          <button type="button" aria-label="最小化" onClick={() => windowAction('minimize')}>−</button>
          <button type="button" aria-label="最大化或还原" onClick={() => windowAction('maximize')}>□</button>
          <button type="button" aria-label="关闭窗口" onClick={() => windowAction('close')}>×</button>
        </div>}
      </header>
      {formattingToolbar.length > 0 && <FormattingToolbar formattingToolbar={formattingToolbar}
        disabled={formattingActionsDisabled} preserveSelection={formattingSelection === 'preview'}
        onCommand={runFormattingAction} />}
      <main className="shell" data-expanded={outlineOpen} data-presentation={focused}>
        <DocumentOutline key={view.key} open={outlineOpen} sections={outline} activeKey={activeHeading?.key}
          reorderEnabled={writable && !focused && readingCurrent} onNavigate={navigateOutline} onReorder={reorderOutline} />
        {desktop && <WorkspacePanel open={workspaceOpen} onClose={() => setWorkspaceOpen(false)} session={session}
          onJumpToPosition={offset => jump(offset)} />}
        <section className="document" data-theme-companion={showRole || undefined}>
          {(session.notice || session.error || mixed) && <div className="document-bar">
            {mixed && <span>检测到混合换行 · {view.lineEndingOverride === null ? '编辑后' : ''}{desktop ? '保存' : '下载'}时统一为 {saveLineEndingLabel}</span>}
            {session.notice && <span className="notice" role="status">{session.notice}</span>}
            {session.error && <span className="error" role="alert">{session.error}</span>}
            {session.conflict && <>
              <button type="button" onClick={session.reload}>重新载入</button>
              <button type="button" onClick={() => void session.save(true)}>另存为</button>
            </>}
            {(session.notice || session.error) && <button className="dismiss-notice" type="button" aria-label="关闭通知" onClick={() => {
              session.setNotice('');
              session.setError('');
            }}>×</button>}
          </div>}
          {searchMode && (activeMode === 'preview'
            ? <ReadingSearch key={view.key} documentKey={String(view.key)} source={previewSource}
              query={searchQuery} onQueryChange={setSearchQuery} onClose={closeSearch} />
            : <EditorSearch key={view.key} mode={searchMode} source={source} selection={selection} query={searchQuery} onQueryChange={setSearchQuery}
              revision={revision} readRevision={session.currentRevision}
            readSource={session.currentSource} onSelect={(start, end) => jump(start, end, false)}
            onPatch={patchSource}
            onReplaceAll={(value, expected) => patchSource({ start: 0, end: expected.length, expected, insert: value }, expected)}
            readOnly={!writable} onClose={closeSearch} onModeChange={setSearchMode} />)}
          <div className="workspace" data-mode={activeMode}>
            <section className="pane source-pane" aria-label="源码编辑" hidden={activeMode === 'preview'} ref={sourcePane}
              onFocus={() => updateSourceFormattingSelection()}>
              <SourceSurface ref={surface} documentKey={String(view.key)} documentName={view.name}
                value={source} readOnly={pending} softWrap onChange={(value, next) => {
                  if (activeMode === 'source' || (activeMode === 'split' && sourcePane.current?.contains(document.activeElement))) followCursor();
                  session.edit(value, next);
                  updateSourceFormattingSelection(next);
                }}
                additionalFenceLanguages={fenceLanguages}
                onSelect={next => {
                  if (activeMode !== 'preview') followCursor();
                  session.setSelection(next);
                  updateSourceFormattingSelection(next);
                }} onKeyDown={event => {
                  if (event.key === 'Escape' && searchMode) closeSearch();
                }} onCommand={runCommand} shortcuts={shortcuts.overrides} />
            </section>
            {activeMode !== 'source' && <section className="pane preview-pane" aria-label="排版预览">
              <div key={view.key} className="reading-scroll" tabIndex={0} ref={readingPane}>
                <MarkdownPreview source={previewSource} extensions={plugins.markdown} resolveImage={resolveImage}
                  onOpenLink={desktop ? openPreviewLink : undefined}
                  editing={!focused ? editing : undefined} />
              </div>
            </section>}
            {showRole && plugins.mascot && plugins.mascotUrl && <div className="theme-companion-rail" aria-hidden="true">
              <ThemeCompanion atlasUrl={plugins.mascotUrl} mascot={plugins.mascot} mode={roleMode}
                paused={Boolean(settings || exportSnapshot || paletteOpen || scriptCommand !== null || lineEndingOpen || confirmClose)} />
            </div>}
          </div>
        </section>
      </main>
      <footer className="statusbar">
        <div className="status-actions">
          <button type="button" onClick={() => moveHistory('undo')} disabled={pending} aria-label="撤销">↶</button>
          <button type="button" onClick={() => moveHistory('redo')} disabled={pending} aria-label="重做">↷</button>
          <span>行 {cursor.line}，列 {cursor.column}</span>
          <span title="按中文字符和英文或数字词组统计，忽略标点、空白、Markdown 标记和数学公式。代码会计入。">
            字数 {wordCount.toLocaleString('zh-CN')}
          </span>
          {activeMode === 'split' && <button type="button" aria-pressed={syncScroll}
            onClick={() => setSyncScroll(value => !value)}>同步滚动</button>}
        </div>
        <div className="status-actions">
          {plugins.mascot && !focused && <button type="button" className="theme-companion-settings"
            aria-label="设置主题角色" title="设置主题角色" onClick={() => openSettings()}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
              strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
              <path d="M8 12.8V9.6C4.3 9.4 2 7 2 3.8c2.4.1 4.5 1.2 6 3.5 1.5-2.3 3.6-3.4 6-3.5 0 3.2-2.3 5.6-6 5.8" />
            </svg>
          </button>}
          <div className="status-view-modes" role="group" aria-label="编辑视图">
            {MODES.map(item => <button key={item.value} type="button" aria-label={item.label}
              title={item.label} aria-pressed={activeMode === item.value} disabled={pending}
              onClick={() => runCommand(`view.${item.value}`)}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3"
                strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d={item.icon} />
              </svg>
            </button>)}
          </div>
          <span>UTF-8{view.format.bomByteLength === 3 ? ' BOM' : ''}</span>
          <button type="button" className="status-line-ending" disabled={pending} aria-haspopup="dialog" aria-label="换行格式"
            aria-description={`检测到${originalLineEndingLabel}，保存格式${view.lineEndingOverride ? '手动选择' : '自动选择'}为 ${saveLineEndingLabel}`}
            title="查看并设置保存换行格式" onClick={() => {
              if (session.canLeaveInput()) setLineEndingOpen(true);
            }}>{lineEndingLabel}</button>
        </div>
      </footer>
      <input ref={fileInput} type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" hidden onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (file) void session.openBrowserFile(file);
      }} />
      {settings && <Settings desktop={desktop} plugins={plugins} scripts={scriptPlugins} drafts={session.drafts}
        draftBusy={pending} draftError={session.error} onDiscardDraft={session.discard}
        onRestoreDraft={async id => { if (await session.restore(id)) setSettings(null); }}
        onClose={() => setSettings(null)} launchDefaults={() => invoke('set_default_markdown_app')} shortcuts={shortcuts} commands={commands}
        onRunPluginCommand={id => setScriptCommand(id)}
        initialTab={settings.tab} pluginQuery={settings.query} />}
      {paletteOpen && <CommandPalette commands={commands} shortcuts={shortcuts} onClose={() => setPaletteOpen(false)} />}
      {scriptCommand !== null && <ScriptCommands records={scriptPlugins.records} initialCommand={scriptCommand || undefined}
        onClose={() => setScriptCommand(null)}
        history={scriptHistory} onRunEntry={entry => setScriptHistory(previous => [entry, ...previous.slice(0, 19)])}
        readDocument={() => pending || !session.canLeaveInput() ? null : {
          key: view.key, revision: session.currentRevision(), source: session.currentSource(), format: view.format,
          preferredLineEnding: saveLineEnding,
        }}
        replaceText={value => !pending && (surface.current?.replaceText(value) ?? false)} />}
      {exportSnapshot && <ExportDialog snapshot={exportSnapshot} formats={plugins.formats} onClose={() => setExportSnapshot(null)}
        onSaved={result => session.setNotice('已导出 ' + result)} />}
      {lineEndingOpen && <LineEndingDialog desktop={desktop} original={view.format.lineEnding} preferred={view.preferredLineEnding}
        override={view.lineEndingOverride} onClose={() => setLineEndingOpen(false)}
        onApply={lineEnding => { void session.setLineEndingOverride(lineEnding); }} />}
      {session.documentConfirmation}
      {confirmClose && <ConfirmationDialog title="关闭窗口" busy={pending} error={session.closeError}
        description="保留草稿后，可从「设置 → 草稿」继续编辑。「丢弃」会删除本次未保存的修改和对应的恢复草稿。"
        onCancel={session.cancelClose} actions={[
          { label: '丢弃', variant: 'danger', onClick: () => void session.closeWindow('discard') },
          { label: '关闭并保留草稿', variant: 'primary', onClick: () => void session.closeWindow('keep') },
        ]} />}
    </div>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('页面容器未找到。');
createRoot(root).render(<StrictMode><App /></StrictMode>);
