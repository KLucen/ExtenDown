import { Children, createContext, createElement, isValidElement, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import type { Components, ExtraProps } from 'react-markdown';
import type { Element, Root } from 'hast';
import { buildPreviewProjection, resolvePreviewFragment } from '../core/preview-projection.ts';
import { parseMarkdownSnapshot } from '../core/markdown-snapshot.ts';
import { mermaidSource } from '../core/plugins/mermaid.ts';
import { READING_EXTENSION_CSS, type ReadingOptions } from '../core/plugins/reading-extensions.ts';
import {
  buildPreviewParagraphSplitPatch, buildPreviewTextPatch, collectPreviewEdits, PREVIEW_FORMAT_COMMANDS, type EditablePreviewTable,
  type PreviewFormatCommand,
  type PreviewSourcePatch, type PreviewSourceSpan,
} from '../core/preview-edit.ts';
import { buildPreviewCellPatch, collectPreviewTableCells, type EditablePreviewCell } from '../core/preview-table-cell.ts';
import { buildPreviewLeafPatch, type EditablePreviewLeaf } from '../core/preview-inline-leaf.ts';
import type { PreviewInlineText } from '../core/preview-inline-text.ts';
import {
  EDITOR_COMMANDS, commandShortcut, shortcutForKey,
  type EditorCommandId, type EditorSelection, type ShortcutOverrides, type SourcePatch,
} from '../core/editor-commands.ts';
import { buildPreviewBlockCommandPatch } from '../core/preview-block-commands.ts';
import { buildMappedPreviewFormatPatch, buildPreviewRangePatch, buildPreviewReplacementPatch, mapPreviewTextSelection, type PreviewRangePatch, type PreviewRangePoint } from '../core/preview-selection.ts';
import { PreviewLinkDialog, previewSelectionPoint, readPreviewSelection, selectionTouchesProtectedElement, type PreviewTextSelection } from './preview-selection-actions';
import { SelectionCommandMenu } from './source-command-menu';
import { ReaderEditableBlock, readerCaretOffset, readerCaretRange } from './reader-editable-block';
import { ReaderMarkdown } from './reader-markdown';
import { PreviewTableEditor } from './preview-table-editor';
import { PreviewCodeBlock } from './preview-code-block';
import { addPreviewAnchors, buildPreviewLayout, expandPreviewAncestors, type EmptyPreviewDraft } from './preview-layout';
import './preview-edit.css';

const extensionLabels = { 'wiki-link': 'Wiki 链接', directive: '指令语法' } as const;

type HeadingTag = 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
type HeadingProps = ComponentProps<'h1'> & ExtraProps;

type ImageResolver = (reference: string) => Promise<string | null>;

interface PreviewVersion {
  readonly documentKey: string;
  readonly revision: number;
}

export type PreviewSourceRange = PreviewVersion & PreviewSourceSpan;
interface PreviewPatch extends PreviewSourcePatch {
  readonly selection?: EditorSelection;
  readonly typing?: boolean;
}
export type PreviewRangeEdit = PreviewVersion & PreviewPatch;
type PreviewActivity = 'composing' | 'committing' | 'draft';

interface PreviewSnapshot {
  readonly source: string;
  readonly revision: number;
}

export interface PreviewEditing extends PreviewVersion {
  readonly writable: boolean;
  readonly isCurrent: () => boolean;
  readonly onEdit: (request: PreviewRangeEdit) => PreviewSnapshot | null;
  readonly onOpenSource: (range: PreviewSourceRange) => boolean;
  readonly onHistory?: (direction: 'undo' | 'redo') => void;
  readonly shortcuts?: ShortcutOverrides;
  readonly formatRequest?: { readonly sequence: number; readonly command: PreviewFormatCommand };
  readonly onFormatSelectionChange: (selected: boolean) => void;
  readonly onActivityChange: (kind: PreviewActivity, active: boolean) => void;
}

interface ActiveText extends PreviewVersion {
  readonly offset: number;
  readonly initialCaret?: number;
  readonly source: string;
  readonly reading: ReadingOptions;
  accepted: PreviewSnapshot & { text: string; leaf?: EditablePreviewLeaf };
}

interface ActiveCell extends PreviewVersion {
  readonly cell: EditablePreviewCell;
  readonly source: string;
  readonly reading: ReadingOptions;
  readonly initialCaret?: number;
  accepted: PreviewSnapshot & { cell: EditablePreviewCell };
}

interface PreviewCellPress {
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  readonly documentKey: string;
  readonly text: string;
  readonly column: number;
  readonly caret: number;
  rowStart: number;
  source: string;
  released: boolean;
}

interface PreviewTextPress {
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  readonly documentKey: string;
  readonly text: string;
  readonly caret: number;
  offset: number;
  source: string;
  released: boolean;
}

interface PreviewEditControls {
  readonly documentKey: string;
  readonly revision: number;
  readonly ready: boolean;
  readonly activeText: ActiveText | null;
  readonly focusBlock: (offset: number) => void;
  readonly startText: (offset: number) => void;
  readonly finishText: (offset: number) => void;
  readonly commitText: (offset: number, next: string, inline?: PreviewInlineText, live?: boolean) => boolean;
  readonly splitText: (offset: number, next: string, selection: EditorSelection, inline?: PreviewInlineText) => boolean;
  readonly setDraft: (dirty: boolean) => void;
  readonly setActivity: (kind: PreviewActivity, active: boolean) => void;
  readonly report: (offset: number, reason: string, draft?: string) => void;
  readonly apply: (patch: PreviewPatch, version: PreviewVersion) => boolean;
}

interface PreviewBlockMenuRequest {
  readonly version: PreviewVersion;
  readonly returnFocus: HTMLElement | MathMLElement;
  readonly x: number;
  readonly y: number;
  readonly span: PreviewSourceSpan;
  readonly sourceLabel: string;
  readonly table?: EditablePreviewTable;
}

interface PreviewCommandTarget {
  readonly version: PreviewVersion;
  readonly source: string;
  readonly selected: Omit<PreviewTextSelection, 'range' | 'anchor' | 'editElement'>;
  readonly mapped: ReturnType<typeof mapPreviewTextSelection>;
  readonly protectedElement: boolean;
}

interface PreviewSelectionMenuRequest extends PreviewCommandTarget {
  readonly x: number;
  readonly y: number;
  readonly returnFocus: HTMLElement;
}

const PreviewEditContext = createContext<PreviewEditControls | null>(null);
const TaskSpanContext = createContext<PreviewSourcePatch | undefined>(undefined);
interface PreviewCellControls {
  readonly documentKey: string;
  readonly active?: ActiveCell;
  readonly ready: boolean;
  readonly start: (cell: EditablePreviewCell) => void;
  readonly finish: (id: string) => void;
  readonly commit: (cell: EditablePreviewCell, text: string, inline?: PreviewInlineText, live?: boolean) => boolean;
  readonly setDraft: (dirty: boolean) => void;
  readonly setActivity: (kind: PreviewActivity, active: boolean) => void;
  readonly report: (offset: number, reason: string, draft?: string) => void;
}
const PreviewCellContext = createContext<PreviewCellControls | null>(null);
const TableCellContext = createContext<EditablePreviewCell | undefined>(undefined);

function PreviewCell({ children }: { readonly children: ReactNode }) {
  const controls = useContext(PreviewCellContext);
  const cell = useContext(TableCellContext);
  if (!controls || !cell) return children;

  const active = controls.active?.cell.id === cell.id;
  return <span className="preview-cell-target" data-preview-cell={cell.id}>
    <ReaderEditableBlock as="span" blockStart={cell.offset ?? -1} sourceText={cell.text}
    documentKey={controls.documentKey} enabled={active} tabIndex={controls.ready || active ? 0 : undefined}
    initialCaret={active ? controls.active?.initialCaret : undefined}
    className="preview-cell-editor" onStart={controls.ready || active ? () => controls.start(cell) : undefined}
    onCommit={(text, inline, live) => controls.commit(cell, text, inline, live)} onDraftChange={controls.setDraft}
    onActivityChange={controls.setActivity} onRestricted={controls.report} onFinish={() => controls.finish(cell.id)}>
      {children}
    </ReaderEditableBlock>
  </span>;
}

function PreviewInlineEditor({ leaf, children }: { readonly leaf: EditablePreviewLeaf; readonly children: ReactNode }) {
  const controls = useContext(PreviewEditContext);
  if (!controls) return children;
  const { offset, text } = leaf;
  const active = controls.activeText?.offset === offset;
  return <ReaderEditableBlock as="span" blockStart={offset} sourceText={text}
    documentKey={controls.documentKey} enabled={active} tabIndex={controls.ready || active ? 0 : undefined}
    initialCaret={active ? controls.activeText?.initialCaret : undefined}
    className="preview-inline-editor" allowMultiline={/[\r\n]/u.test(text)}
    onStart={controls.ready || active ? () => controls.startText(offset) : undefined}
    onCommit={(next, inline, live) => controls.commitText(offset, next, inline, live)}
    onDraftChange={controls.setDraft} onActivityChange={controls.setActivity} onRestricted={controls.report}
    onCancel={() => controls.focusBlock(offset)} onFinish={() => controls.finishText(offset)}>
    {children}
  </ReaderEditableBlock>;
}

function PreviewText({ as, offset, text, splittable = false, children, ...props }: HeadingProps & {
  readonly as: 'p' | HeadingTag;
  readonly offset?: number;
  readonly text?: string;
  readonly splittable?: boolean;
}) {
  const controls = useContext(PreviewEditContext);
  const active = Boolean(controls?.activeText && controls.activeText.offset === offset);
  const available = controls && offset !== undefined && text !== undefined;
  if (!available) {
    const Tag = as;
    return <Tag {...props} tabIndex={offset === undefined ? props.tabIndex : -1}>{children}</Tag>;
  }
  return <><ReaderEditableBlock as={as} blockStart={offset} documentKey={controls.documentKey}
    enabled={active} initialCaret={active ? controls.activeText?.initialCaret : undefined}
    sourceText={text} allowMultiline={/[\r\n]/u.test(text)} id={props.id} className={props.className} tabIndex={0}
    anchor={(props as { 'data-preview-anchor'?: number })['data-preview-anchor']}
    onCommit={(next, inline, live) => controls.commitText(offset, next, inline, live)}
    onDraftChange={controls.setDraft} onActivityChange={controls.setActivity}
    onSplit={splittable ? (next, selection, inline) => controls.splitText(offset, next, selection, inline) : undefined}
    onRestricted={controls.report} onFinish={() => controls.finishText(offset)}
    onCancel={() => controls.focusBlock(offset)}
    onStart={controls.ready || active ? () => controls.startText(offset) : undefined}>
    {children}
  </ReaderEditableBlock>
  </>;
}

function PreviewTask({ checked }: { readonly checked?: boolean }) {
  const controls = useContext(PreviewEditContext);
  const patch = useContext(TaskSpanContext);
  const editable = controls?.ready && patch;
  return <input type="checkbox" checked={Boolean(checked)} disabled={!editable}
    aria-label="任务完成状态" onChange={() => {
      if (editable) controls.apply(patch, { documentKey: controls.documentKey, revision: controls.revision });
    }} />;
}

function PreviewBlockMenu({ request, onClose, onOpenSource, onOpenTable }: {
  readonly request: PreviewBlockMenuRequest;
  readonly onClose: () => void;
  readonly onOpenSource: () => void;
  readonly onOpenTable: (table: EditablePreviewTable) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    const { width, height } = element.getBoundingClientRect();
    element.style.left = `${Math.max(6, Math.min(request.x, window.innerWidth - width - 6))}px`;
    element.style.top = `${Math.max(6, Math.min(request.y, window.innerHeight - height - 6))}px`;
    element.querySelector('button')?.focus({ preventScroll: true });
  }, [request]);
  useEffect(() => {
    function onOutside(event: Event) {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) onClose();
    }
    window.addEventListener('pointerdown', onOutside, true);
    window.addEventListener('scroll', onOutside, true);
    window.addEventListener('resize', onClose);
    return () => {
      window.removeEventListener('pointerdown', onOutside, true);
      window.removeEventListener('scroll', onOutside, true);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);

  const returnToAnchor = () => {
    onClose();
    if (request.returnFocus.isConnected) request.returnFocus.focus({ preventScroll: true });
  };
  const { table } = request;
  return <div ref={menu} className="preview-block-menu" role="menu" aria-label={table ? '表格操作' : '预览操作'}
    onContextMenu={event => event.preventDefault()} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) onClose();
    }} onKeyDown={event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        returnToAnchor();
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const items = Array.from(event.currentTarget.querySelectorAll('button'));
      const index = items.indexOf(event.target as HTMLButtonElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    }}>
    {table && <button type="button" role="menuitem" tabIndex={-1} onClick={() => {
      returnToAnchor();
      onOpenTable(table);
    }}>编辑表格</button>}
    <button type="button" role="menuitem" tabIndex={-1} onClick={() => {
      returnToAnchor();
      onOpenSource();
    }}>{request.sourceLabel}</button>
  </div>;
}

function exactPreviewText(node: Element | undefined, expected: string | undefined): string | undefined {
  if (expected === undefined || !node) return undefined;
  const read = (child: Element['children'][number]): string | undefined => {
    if (child.type === 'text') return child.value;
    if (child.type !== 'element' || !['strong', 'em', 'del'].includes(child.tagName)) return undefined;
    const inner = child.children.map(read);
    return inner.includes(undefined) ? undefined : inner.join('');
  };
  const fragments = node.children.map(read);
  const rendered = fragments.includes(undefined) ? undefined : fragments.join('');
  return rendered === expected ? expected : undefined;
}

function previewDiagrams(tree: Root): ReadonlyMap<number, string> {
  // Preview anchors copy the rendered elements while keeping their source positions.
  const diagrams = new Map<number, string>();
  function visit(parent: Root | Element) {
    for (const child of parent.children) {
      if (child.type !== 'element') continue;
      const source = mermaidSource(child);
      const offset = child.position?.start.offset;
      if (source && offset !== undefined) diagrams.set(offset, source);
      else visit(child);
    }
  }
  visit(tree);
  return diagrams;
}

function PreviewImage({ reference, alt, title, resolveImage }: {
  readonly reference?: string;
  readonly alt?: string;
  readonly title?: string;
  readonly resolveImage?: ImageResolver;
}) {
  const [resolved, setResolved] = useState<{ reference: string; resolver: ImageResolver; url: string }>();
  useEffect(() => {
    if (!reference || !resolveImage || /^(?:[a-z][a-z0-9+.-]*:|\/\/|[\\/])/iu.test(reference)) return;
    let active = true;
    void resolveImage(reference).then(url => {
      if (active && url && /^data:image\/(?:png|jpeg|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon);base64,[\w+/]+={0,2}$/u.test(url)) {
        setResolved({ reference, resolver: resolveImage, url });
      }
    }).catch(() => {});
    return () => { active = false; };
  }, [reference, resolveImage]);
  if (resolved && resolved.reference === reference && resolved.resolver === resolveImage) {
    return <img src={resolved.url} alt={alt ?? ''} title={title} loading="lazy" />;
  }
  return <span className="image-placeholder" role="img" aria-label={alt || '图片'}>{alt || '图片'}（未加载）</span>;
}

function openablePreviewLink(href?: string): href is string {
  if (!href || href.startsWith('#') || /^[\\/]/u.test(href) || href.includes('\\')) return false;
  if (/^https:\/\//iu.test(href)) return true;
  if (/^[a-z][a-z0-9+.-]*:/iu.test(href)) return false;
  try {
    const path = decodeURIComponent(href.split(/[?#]/u, 1)[0]);
    return !/^[\\/]/u.test(path) && !path.includes('\\') && /\.(md|markdown|txt)$/iu.test(path);
  } catch {
    return false;
  }
}

export const MarkdownPreview = memo(function MarkdownPreview({ source, extensions, highlightCode = true, resolveImage, onOpenLink, editing }: ReadingOptions & {
  readonly source: string;
  readonly resolveImage?: ImageResolver;
  readonly onOpenLink?: (reference: string) => void;
  readonly editing?: PreviewEditing;
}) {
  const [activeText, setActiveText] = useState<ActiveText | null>(null);
  const [emptyParagraph, setEmptyParagraph] = useState<EmptyPreviewDraft & { source: string; documentKey: string }>();
  const [activeTable, setActiveTable] = useState<{ table: EditablePreviewTable; version: PreviewVersion }>();
  const [activeCell, setActiveCell] = useState<ActiveCell>();
  const [feedback, setFeedback] = useState<{ reason: string; draft?: string }>();
  const [blockMenu, setBlockMenu] = useState<PreviewBlockMenuRequest>();
  const [selectionMenu, setSelectionMenu] = useState<PreviewSelectionMenuRequest>();
  const [linkTarget, setLinkTarget] = useState<PreviewCommandTarget>();
  const closeBlockMenu = useCallback(() => setBlockMenu(undefined), []);
  const authority = useRef(editing);
  authority.current = editing;
  // A new desktop link callback must not remount contenteditable on every keystroke.
  const openLink = useRef(onOpenLink);
  openLink.current = onOpenLink;
  const canOpenLink = Boolean(onOpenLink);
  const activity = useRef(new Set<PreviewActivity>());
  const activeEdit = activeText ?? activeCell;
  const activeSource = activeEdit?.source ?? source;
  const activeExtensions = activeEdit ? activeEdit.reading.extensions : extensions;
  const activeHighlight = activeEdit ? activeEdit.reading.highlightCode : highlightCode;
  const math = true;
  const projection = useMemo(() => buildPreviewProjection(activeSource, { extensions: activeExtensions, highlightCode: activeHighlight }),
    [activeSource, activeExtensions, activeHighlight]);
  const editable = Boolean(editing?.writable);
  const edits = useMemo(() => editable ? collectPreviewEdits(projection.snapshot) : undefined, [projection.snapshot, editable]);
  const tableCells = useMemo(() => editable ? collectPreviewTableCells(projection.snapshot) : undefined,
    [projection.snapshot, editable]);
  const markdownCode = useMemo(() => {
    const entries = new Map<number, { language?: string; value: string }>();
    function collect(node: import('mdast').Nodes) {
      if (node.type === 'code' && node.position?.start.offset !== undefined) {
        entries.set(node.position.start.offset, { language: node.lang ?? undefined, value: node.value });
      }
      if ('children' in node) node.children.forEach(collect);
    }
    collect(projection.snapshot.root);
    return entries;
  }, [projection.snapshot]);
  const frontmatter = projection.snapshot.root.children.find(node => node.type === 'yaml');
  const previewId = useId();
  const article = useRef<HTMLElement>(null);
  const handledFormatRequest = useRef(0);
  const restoreFocus = useRef<number | undefined>(undefined);
  const rangeCaret = useRef<{ documentKey: string; source: string; caret: PreviewRangePoint } | undefined>(undefined);
  const rangePress = useRef<{ pointerId: number; element: HTMLElement; anchor: PreviewRangePoint; x: number; y: number } | undefined>(undefined);
  const rangeDrag = useRef<{ documentKey: string; source: string; anchor: PreviewRangePoint; focus: PreviewRangePoint } | undefined>(undefined);
  const textPress = useRef<PreviewTextPress | null>(null);
  const splitTarget = useRef<{ documentKey: string; source: string; offset: number } | null>(null);
  const cellPress = useRef<PreviewCellPress | null>(null);
  useLayoutEffect(() => {
    if (activeText || restoreFocus.current === undefined) return;
    const offset = restoreFocus.current;
    restoreFocus.current = undefined;
    const anchor = offset + Number(source.startsWith('\uFEFF'));
    const element = article.current?.querySelector<HTMLElement>(`[data-source-block-start="${offset}"]`) ??
      article.current?.querySelector<HTMLElement>(`[data-preview-anchor="${anchor}"][tabindex]`);
    element?.focus({ preventScroll: true });
  });
  const diagrams = useMemo(() => previewDiagrams(projection.renderTree), [projection]);

  useEffect(() => {
    const change = editing?.onFormatSelectionChange;
    if (!change || !editable) return;
    function update() {
      const selected = readPreviewSelection(article.current, projection.snapshot.bomOffset);
      change?.(selected?.blockStart !== undefined && selected.selection.end > selected.selection.start);
    }
    update();
    document.addEventListener('selectionchange', update);
    return () => {
      document.removeEventListener('selectionchange', update);
      change(false);
    };
  }, [editable, editing?.onFormatSelectionChange, projection.snapshot.bomOffset]);
  const setActivity = useCallback((kind: PreviewActivity, active: boolean) => {
    if (activity.current.has(kind) === active) return;
    if (active) activity.current.add(kind);
    else activity.current.delete(kind);
    authority.current?.onActivityChange(kind, active);
  }, []);
  useEffect(() => () => {
    for (const kind of activity.current) setActivity(kind, false);
  }, [setActivity]);
  const setDraft = useCallback((dirty: boolean) => setActivity('draft', dirty), [setActivity]);
  const report = useCallback((_offset: number, reason: string, draft?: string) => {
    if (draft !== undefined) {
      textPress.current = null;
      cellPress.current = null;
    }
    setFeedback({ reason, draft });
  }, []);
  const applyPatch = (patch: PreviewPatch, version: PreviewVersion, editedSource: string) => {
    const updated = authority.current?.onEdit({ ...patch, documentKey: version.documentKey, revision: version.revision });
    if (!updated) return null;
    const press = textPress.current;
    if (press?.documentKey === version.documentKey && press.source === editedSource) {
      if (press.offset + Number(editedSource.startsWith('\uFEFF')) >= patch.to) {
        press.offset += updated.source.length - editedSource.length;
      }
      press.source = updated.source;
    }
    const pendingCell = cellPress.current;
    if (pendingCell?.documentKey === version.documentKey && pendingCell.source === editedSource) {
      if (pendingCell.rowStart + Number(editedSource.startsWith('\uFEFF')) >= patch.to) {
        pendingCell.rowStart += updated.source.length - editedSource.length;
      }
      pendingCell.source = updated.source;
    }
    return updated;
  };
  const apply = (patch: PreviewPatch, version: PreviewVersion) =>
    Boolean(applyPatch(patch, version, activeEdit?.accepted.source ?? source));
  const offsetShift = (offset: number) => {
    const activeOffset = activeText?.offset ?? activeCell?.cell.rowStart;
    if (!activeEdit || activeOffset === undefined || offset <= activeOffset) return 0;
    return activeEdit.accepted.source.length - activeEdit.source.length;
  };
  const ready = Boolean(editing?.writable && !activeText && !activeTable && !activeCell);
  const canEditSelection = () => Boolean(authority.current?.writable && authority.current.isCurrent() && !activeTable &&
    !activity.current.has('composing') && !activity.current.has('committing') && !activity.current.has('draft'));
  const selectionTarget = (selected: PreviewTextSelection): PreviewCommandTarget | undefined => {
    if (!editing?.isCurrent()) return;
    const accepted = activeEdit?.accepted;
    const blockStart = selected.blockStart === undefined ? undefined
      : selected.blockStart + offsetShift(selected.blockStart - projection.snapshot.bomOffset);
    const activeElement = selected.editElement;
    const activeSelection = activeElement?.contains(selected.range.endContainer) &&
      (activeText?.offset === Number(activeElement.dataset.sourceBlockStart) ||
        activeCell?.cell.offset === Number(activeElement.dataset.sourceBlockStart));
    const currentSource = accepted?.source ?? source;
    const version = { documentKey: editing.documentKey, revision: accepted?.revision ?? editing.revision };
    const mapped = blockStart !== undefined && (activeSelection || currentSource === source)
      ? mapPreviewTextSelection(parseMarkdownSnapshot(currentSource),
        blockStart - Number(currentSource.startsWith('\uFEFF')), selected.text, selected.selection)
      : undefined;
    const shift = (point: PreviewRangePoint) => ({ ...point, blockStart: point.blockStart + offsetShift(point.blockStart) });
    const endpoints = selected.endpoints && { start: shift(selected.endpoints.start), end: shift(selected.endpoints.end) };
    return { source: currentSource, version, mapped, protectedElement: selectionTouchesProtectedElement(selected.range),
      selected: { blockStart, text: selected.text, quote: selected.quote, selection: selected.selection, endpoints } };
  };
  const targetCurrent = (target: PreviewCommandTarget) => {
    const current = authority.current;
    return current?.documentKey === target.version.documentKey && current.revision === target.version.revision && current.isCurrent();
  };
  const applySelectionPatch = (patch: PreviewRangePatch, target: PreviewCommandTarget, resume = false) => {
    if (!targetCurrent(target) || !canEditSelection()) return false;
    const { start, end, expected, insert, selection } = patch;
    const updated = applyPatch({ from: start, to: end, expected, insert, selection }, target.version, target.source);
    if (!updated) return false;
    article.current?.ownerDocument.getSelection()?.removeAllRanges();
    setDraft(false);
    setFeedback(undefined);
    if (activeText) setActiveText(null);
    if (activeCell) setActiveCell(undefined);
    if (resume && target.selected.endpoints) {
      const caret = patch.caret ?? { blockStart: target.selected.endpoints.start.blockStart, offset: 0 };
      rangeCaret.current = { ...target.version, source: updated.source, caret };
      setEmptyParagraph(patch.caret ? undefined : {
        offset: caret.blockStart, source: updated.source, documentKey: target.version.documentKey,
      });
    } else if (target.selected.blockStart !== undefined) {
      restoreFocus.current = target.selected.blockStart - Number(target.source.startsWith('\uFEFF'));
    }
    return true;
  };
  const replacementPatch = (target: PreviewCommandTarget, insert: string) => {
    if (target.protectedElement) return;
    const { selected, source: selectedSource } = target;
    const patch = selected.endpoints && buildPreviewRangePatch(selectedSource, selected.endpoints, insert);
    if (patch) return { patch, resume: true };
    if (selected.blockStart === undefined || !target.mapped?.replace) return;
    const snapshot = parseMarkdownSnapshot(selectedSource);
    const fallback = buildPreviewReplacementPatch(snapshot, selected.blockStart - snapshot.bomOffset, selected.text, selected.selection, insert);
    if (fallback) return { patch: fallback, resume: false };
  };
  const replaceSelection = (target: PreviewCommandTarget, insert: string, copy?: () => void) => {
    if (!targetCurrent(target) || !canEditSelection()) return false;
    const result = replacementPatch(target, insert);
    if (result) {
      try { copy?.(); } catch {
        report(target.selected.blockStart ?? 0, '无法访问剪贴板。');
        return false;
      }
      if (applySelectionPatch(result.patch, target, result.resume)) return true;
    }
    report(target.selected.blockStart ?? 0, '当前选区无法安全替换，请在源码中继续。', insert || undefined);
    return false;
  };
  useLayoutEffect(() => {
    const root = article.current;
    if (!root || !editable) return;
    const owner = root.ownerDocument;
    const selectionFor = (event: Event) => {
      const element = event.target;
      if (event.defaultPrevented || !(element instanceof HTMLElement) ||
        !(root.contains(element) || element === root.parentElement || element === owner.body) ||
        element.closest('input, textarea, select, button, [data-preview-chrome], dialog') || !canEditSelection()) return;
      return readPreviewSelection(root, projection.snapshot.bomOffset);
    };
    const nativeLeaf = (event: Event, selected: PreviewTextSelection) => {
      const element = selected.editElement;
      return Boolean(element?.contains(selected.range.endContainer) && element.contains(event.target as Node) &&
        element.matches('.preview-inline-editor, .preview-cell-editor'));
    };
    const change = (event: Event, selected: PreviewTextSelection, insert: string, copy?: () => void) => {
      if (nativeLeaf(event, selected)) return;
      const target = selectionTarget(selected);
      if (!target) return;
      event.preventDefault();
      replaceSelection(target, insert, copy);
    };
    const keyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const element = event.target;
      if (authority.current?.onHistory && canEditSelection() && element instanceof HTMLElement &&
        root.contains(element) && element.closest('[data-reader-editable="true"]')) {
        const mac = /Macintosh|Mac OS X/u.test(navigator.userAgent);
        const shortcut = shortcutForKey(event, mac);
        const overrides = editing?.shortcuts ?? {};
        const undo = shortcut && commandShortcut(EDITOR_COMMANDS['edit.undo'], overrides, mac) === shortcut;
        const redo = shortcut && (commandShortcut(EDITOR_COMMANDS['edit.redo'], overrides, mac) === shortcut ||
          !mac && shortcut === 'Mod+Shift+Z' && !Object.hasOwn(overrides, 'edit.redo'));
        if (undo || redo) {
          event.preventDefault();
          setActiveText(null);
          setActiveCell(undefined);
          setEmptyParagraph(undefined);
          root.parentElement?.focus({ preventScroll: true });
          authority.current.onHistory(undo ? 'undo' : 'redo');
          return;
        }
      }
      const selected = selectionFor(event);
      if (!selected) return;
      if (event.key === 'Backspace' || event.key === 'Delete') change(event, selected, '');
      else if (!event.ctrlKey && !event.metaKey && !event.altKey && !selected.editElement &&
        Array.from(event.key).length === 1) change(event, selected, event.key);
    };
    const beforeInput = (event: InputEvent) => {
      if (event.isComposing || !event.cancelable) return;
      const selected = selectionFor(event);
      if (!selected) return;
      if ((event.inputType === 'insertText' || event.inputType === 'insertReplacementText') && event.data) {
        change(event, selected, event.data);
      } else if (event.inputType.startsWith('delete')) {
        change(event, selected, '');
      }
    };
    const clipboard = (event: ClipboardEvent) => {
      const selected = selectionFor(event);
      if (!selected || !event.clipboardData) return;
      if (event.type === 'paste') {
        const insert = event.clipboardData.getData('text/plain');
        if (insert) change(event, selected, insert);
      } else if (selected.quote) {
        change(event, selected, '', () => event.clipboardData?.setData('text/plain', selected.quote));
      }
    };
    owner.addEventListener('keydown', keyDown, true);
    owner.addEventListener('beforeinput', beforeInput, true);
    owner.addEventListener('cut', clipboard, true);
    owner.addEventListener('paste', clipboard, true);
    return () => {
      owner.removeEventListener('keydown', keyDown, true);
      owner.removeEventListener('beforeinput', beforeInput, true);
      owner.removeEventListener('cut', clipboard, true);
      owner.removeEventListener('paste', clipboard, true);
    };
  });
  useLayoutEffect(() => {
    const pending = rangeDrag.current;
    const root = article.current;
    if (!pending || !root || !ready || !editing) return;
    rangeDrag.current = undefined;
    if (pending.documentKey !== editing.documentKey || pending.source !== source) return;
    const caret = ({ blockStart, text, offset }: PreviewRangePoint) => {
      const element = root.querySelector<HTMLElement>(
        `:is(p, h1, h2, h3, h4, h5, h6)[data-preview-anchor="${blockStart + projection.snapshot.bomOffset}"]`);
      if (element && element.textContent === text) return readerCaretRange(element, offset);
    };
    const anchor = caret(pending.anchor);
    const focus = caret(pending.focus);
    if (!anchor || !focus) return;
    root.ownerDocument.getSelection()?.setBaseAndExtent(anchor.startContainer, anchor.startOffset, focus.startContainer, focus.startOffset);
  });
  const formatSelection = (command: PreviewFormatCommand, target: PreviewCommandTarget, destination?: string) => {
    const { selected, source: selectedSource } = target;
    if (!targetCurrent(target) || !canEditSelection() || selected.blockStart === undefined) return false;
    const snapshot = parseMarkdownSnapshot(selectedSource);
    const blockStart = selected.blockStart - snapshot.bomOffset;
    const patch = buildMappedPreviewFormatPatch(snapshot, blockStart, selected.text, selected.selection, command, destination);
    return Boolean(patch && applySelectionPatch(patch, target));
  };
  const formatFromSelection = (command: PreviewFormatCommand, target: PreviewCommandTarget | undefined) => {
    if (!target) return;
    if (!canEditSelection()) {
      report(target.selected.blockStart ?? 0, '请先完成当前输入，再应用格式。');
      return;
    }
    if (command === 'format.link' && target.mapped?.inline) setLinkTarget(target);
    else if (!formatSelection(command, target)) {
      report(target.selected.blockStart ?? 0, '当前选区无法安全应用此格式，请缩小选区或在源码中编辑。');
    }
  };
  const formatRequest = editing?.formatRequest;
  useEffect(() => {
    if (!formatRequest || formatRequest.sequence <= handledFormatRequest.current) return;
    handledFormatRequest.current = formatRequest.sequence;
    const selected = readPreviewSelection(article.current, projection.snapshot.bomOffset);
    if (selected) formatFromSelection(formatRequest.command, selectionTarget(selected));
  }, [formatRequest]);

  const closeSelectionMenu = useCallback((restore: boolean) => {
    setSelectionMenu(undefined);
    if (!restore || !selectionMenu?.returnFocus.isConnected) return;
    selectionMenu.returnFocus.focus({ preventScroll: true });
  }, [selectionMenu]);
  const openSelectionMenu = (clicked: EventTarget, position?: { x: number; y: number }) => {
    const selected = readPreviewSelection(article.current, projection.snapshot.bomOffset);
    if (!selected?.quote || !(clicked instanceof Node) ||
      (position && !selected.range.intersectsNode(clicked))) return false;
    const target = selectionTarget(selected);
    if (!target) return false;
    const bounds = selected.range.getBoundingClientRect();
    setBlockMenu(undefined);
    setSelectionMenu({ ...target, x: position?.x ?? bounds.left, y: position?.y ?? bounds.bottom,
      returnFocus: clicked instanceof HTMLElement && clicked.tabIndex >= 0 ? clicked : selected.anchor });
    return true;
  };
  const commandEnabled = (id: EditorCommandId, target: PreviewCommandTarget) => {
    if (id === 'edit.copy') return Boolean(target.selected.quote);
    if (!canEditSelection() || !targetCurrent(target)) return false;
    if (id === 'edit.cut' || id === 'edit.paste') return Boolean(replacementPatch(target, id === 'edit.cut' ? '' : 'x'));
    if (!target.mapped) return false;
    if (id === 'format.inline-code' && !target.mapped.inline && target.selected.blockStart !== undefined) {
      const snapshot = parseMarkdownSnapshot(target.source);
      return Boolean(buildMappedPreviewFormatPatch(snapshot, target.selected.blockStart - snapshot.bomOffset,
        target.selected.text, target.selected.selection, id));
    }
    if (id.startsWith('format.')) return Boolean(target.mapped.inline);
    if (id.startsWith('paragraph.')) return target.mapped.topLevel && target.mapped.kind === 'paragraph';
    if (id === 'insert.math' || id === 'insert.code') {
      return Boolean(target.mapped.replace && (id === 'insert.math' || target.mapped.kind === 'paragraph' && target.mapped.topLevel));
    }
    return id.startsWith('insert.');
  };
  const runSelectionCommand = async (id: EditorCommandId, target: PreviewCommandTarget) => {
    if (!commandEnabled(id, target)) return;
    const { selected, mapped, source: selectedSource } = target;
    if (id === 'edit.copy' || id === 'edit.cut' || id === 'edit.paste') {
      try {
        if (id === 'edit.copy') { await navigator.clipboard.writeText(selected.quote); return; }
        const input = id === 'edit.paste' ? await navigator.clipboard.readText() : '';
        if (id === 'edit.paste' && !input) return;
        if (!targetCurrent(target) || !canEditSelection()) return;
        if (id === 'edit.cut' && replacementPatch(target, input)) await navigator.clipboard.writeText(selected.quote);
        replaceSelection(target, input);
      } catch { report(selected.blockStart ?? 0, '无法访问剪贴板。'); }
      return;
    }
    const format = PREVIEW_FORMAT_COMMANDS.find(command => command === id);
    if (format) { formatFromSelection(format, target); return; }
    if (!mapped) return;
    const patch = buildPreviewBlockCommandPatch(parseMarkdownSnapshot(selectedSource), id, mapped);
    if (!patch || !applySelectionPatch(patch, target)) report(selected.blockStart ?? 0, '当前选区无法安全应用此操作。');
  };
  const currentBlockMenu = blockMenu && ready && blockMenu.version.documentKey === editing?.documentKey &&
    blockMenu.version.revision === editing?.revision ? blockMenu : undefined;
  const openBlockMenu = (target: EventTarget, position?: { x: number; y: number }) => {
    if (!editing?.isCurrent() || !ready || !(target instanceof Element)) return false;
    const anchor = target.closest<HTMLElement | MathMLElement>('[data-preview-table], [data-preview-equation]');
    if (!anchor || !article.current?.contains(anchor)) return false;
    const tableOffset = anchor.getAttribute('data-preview-table');
    const equationOffset = anchor.getAttribute('data-preview-equation');
    const table = tableOffset === null ? undefined : edits?.tables.get(Number(tableOffset));
    const equation = equationOffset === null ? undefined : edits?.equations.get(Number(equationOffset));
    const span = table?.span ?? equation?.span;
    if (!span) return false;
    const bounds = anchor.getBoundingClientRect();
    const focusTarget = target.closest<HTMLElement | MathMLElement>('[tabindex]');
    setSelectionMenu(undefined);
    setBlockMenu({
      version: { documentKey: editing.documentKey, revision: editing.revision },
      returnFocus: focusTarget && anchor.contains(focusTarget) ? focusTarget : anchor,
      span, x: position?.x ?? bounds.left, y: position?.y ?? bounds.bottom,
      table: table?.editable, sourceLabel: table ? '编辑表格源码' : '编辑公式源码',
    });
    return true;
  };
  const startCell = (cell: EditablePreviewCell, initialCaret?: number) => {
    if (!editing?.isCurrent() || !ready) return;
    setFeedback(undefined);
    setActiveCell({ cell, initialCaret, source, documentKey: editing.documentKey, revision: editing.revision,
      accepted: { source, revision: editing.revision, cell },
      reading: { extensions, highlightCode } });
  };
  const startPressedCell = () => {
    const press = cellPress.current;
    if (!ready || !press?.released) return;
    cellPress.current = null;
    const cell = tableCells?.get(press.rowStart)?.[press.column];
    if (press.documentKey === editing?.documentKey && press.source === source && cell?.text === press.text) {
      startCell(cell, press.caret);
    }
  };
  useLayoutEffect(startPressedCell);
  const startText = (offset: number, initialCaret?: number) => {
    if (!editing?.isCurrent() || !ready) return;
    const leaf = edits?.leaves.get(offset);
    setFeedback(undefined);
    setActiveText({ offset, initialCaret, source, documentKey: editing.documentKey, revision: editing.revision,
      accepted: { source, revision: editing.revision, text: leaf?.text ?? edits?.text.get(offset) ?? '', leaf },
      reading: { extensions, highlightCode } });
  };
  const draft = emptyParagraph?.source === activeSource && emptyParagraph?.documentKey === editing?.documentKey
    ? emptyParagraph : undefined;
  const blankOffset = draft?.offset ?? (projection.snapshot.body.length === 0 ? 0 : undefined);
  const previewTree = useMemo(() => addPreviewAnchors(
    buildPreviewLayout(projection.renderTree, projection.snapshot.body, editable && !draft?.container ? blankOffset : undefined),
    projection.snapshot.bomOffset, edits, editable ? draft : undefined,
  ), [blankOffset, draft, editable, edits, projection]);
  useLayoutEffect(() => {
    const target = splitTarget.current;
    if (!target || !ready || !editing) return;
    if (target.documentKey === editing.documentKey && target.source === source) startText(target.offset, 0);
    splitTarget.current = null;
  });
  useLayoutEffect(() => {
    const target = rangeCaret.current;
    if (!target || !ready || !editing) return;
    if (target.documentKey !== editing.documentKey) {
      rangeCaret.current = undefined;
      return;
    }
    if (target.source !== source) return;
    rangeCaret.current = undefined;
    const { blockStart, offset } = target.caret;
    if (edits?.text.has(blockStart) || blockStart === blankOffset) {
      startText(blockStart, offset);
    } else {
      article.current?.querySelector<HTMLElement>(`[data-preview-anchor="${blockStart + projection.snapshot.bomOffset}"]`)?.focus({ preventScroll: true });
    }
  });
  const startPressedText = () => {
    const press = textPress.current;
    if (!ready || !press?.released) return;
    textPress.current = null;
    if (press.documentKey === editing?.documentKey && press.source === source &&
      (edits?.leaves.get(press.offset)?.text ?? edits?.text.get(press.offset) ??
        (press.offset === blankOffset ? '' : undefined)) === press.text) {
      startText(press.offset, press.caret);
    }
  };
  useLayoutEffect(startPressedText);
  const controls: PreviewEditControls | null = editing?.writable ? {
    documentKey: editing.documentKey, revision: editing.revision, ready, activeText,
    focusBlock: offset => { restoreFocus.current = offset; },
    startText,
    finishText: offset => {
      if (activeText?.offset !== offset) return;
      if (!activeText.accepted.leaf && activeText.accepted.text === '' && (draft?.offset === offset || edits?.paragraphs.has(offset))) {
        setEmptyParagraph({ offset, source: activeText.accepted.source, documentKey: activeText.documentKey, container: draft?.container });
      }
      setActiveText(null);
    },
    commitText: (offset, next, inline, live) => {
      if (activeText?.offset !== offset) return false;
      const { accepted, documentKey } = activeText;
      if (accepted.leaf) {
        const result = buildPreviewLeafPatch(parseMarkdownSnapshot(accepted.source, { math }), accepted.leaf, next, math);
        const updated = result && applyPatch({ ...result.patch, typing: live }, { documentKey, revision: accepted.revision }, accepted.source);
        if (!updated || !result) return false;
        activeText.accepted = { ...updated, text: next, leaf: result.leaf };
        return true;
      }
      const empty = accepted.text === '' && (blankOffset === offset || edits?.paragraphs.has(offset));
      const patch = buildPreviewTextPatch(accepted.source, offset, accepted.text, next, math, empty, inline);
      const updated = patch && applyPatch({ ...patch, typing: live }, { documentKey, revision: accepted.revision }, accepted.source);
      if (!updated) return false;
      activeText.accepted = { ...updated, text: next };
      return true;
    },
    splitText: (offset, next, selection, inline) => {
      if (activeText?.offset !== offset) return false;
      const { accepted, documentKey } = activeText;
      const empty = accepted.text === '' && (blankOffset === offset || edits?.paragraphs.has(offset));
      const patch = buildPreviewParagraphSplitPatch(accepted.source, offset, accepted.text, next, selection, math, empty, inline);
      const updated = patch && applyPatch(patch, { documentKey, revision: accepted.revision }, accepted.source);
      if (!updated) return false;
      const target = { documentKey, source: updated.source, offset: patch.nextBlock, container: patch.container };
      splitTarget.current = target;
      setEmptyParagraph(patch.empty ? target : undefined);
      setDraft(false);
      setFeedback(undefined);
      setActiveText(null);
      return true;
    },
    setDraft, setActivity, report,
    apply,
  } : null;
  const cellControls: PreviewCellControls | null = editing?.writable ? {
    documentKey: editing.documentKey,
    active: activeCell,
    ready,
    start: startCell,
    finish: id => setActiveCell(previous => previous?.cell.id === id ? undefined : previous),
    commit: (cell, text, inline, live) => {
      if (activeCell?.cell.id !== cell.id) return false;
      const { accepted, documentKey } = activeCell;
      const patch = buildPreviewCellPatch(accepted.source, accepted.cell, text, math, inline);
      const updated = patch && applyPatch({ ...patch, typing: live }, { documentKey, revision: accepted.revision }, accepted.source);
      if (!updated) return false;
      const nextCell = collectPreviewTableCells(parseMarkdownSnapshot(updated.source, { math }))
        .get(cell.rowStart)?.[cell.column];
      if (nextCell) activeCell.accepted = { ...updated, cell: nextCell };
      return Boolean(nextCell);
    },
    report, setActivity, setDraft,
  } : null;

  const components = useMemo<Components>(() => {
    const fragmentId = (fragment: string) => `${previewId}-${fragment}`;
    const mappedId = (id?: string) => typeof id === 'string' && projection.fragments.has(id) ? fragmentId(id) : undefined;
    const renderHeading = (Tag: HeadingTag, { node, children, ...props }: HeadingProps) => {
      const offset = node?.position?.start.offset;
      const fragment = offset === undefined ? undefined : projection.headingIds.get(offset);
      const id = fragment ? fragmentId(fragment) : mappedId(props.id);
      return <PreviewText {...props} as={Tag} offset={offset}
        text={exactPreviewText(node, offset === undefined ? undefined : edits?.text.get(offset))}
        id={id} tabIndex={id ? -1 : undefined}>{children}</PreviewText>;
    };
    const equationMenuTarget = (offset: number | undefined, display?: boolean) => {
      const equation = offset === undefined ? undefined : edits?.equations.get(offset);
      if (!equation || (display !== undefined && equation.display !== display)) return undefined;
      return { 'data-preview-equation': offset, tabIndex: 0, 'aria-keyshortcuts': 'Shift+F10' };
    };

    return {
      h1: props => renderHeading('h1', props),
      h2: props => renderHeading('h2', props),
      h3: props => renderHeading('h3', props),
      h4: props => renderHeading('h4', props),
      h5: props => renderHeading('h5', props),
      h6: props => renderHeading('h6', props),
      p: ({ node, children, ...props }) => {
        const blank = node?.properties.dataEmptyDraft;
        if (typeof blank === 'number') return <PreviewText as="p" offset={blank} text=""
          splittable={!draft?.container} className="reader-empty-block" />;
        const offset = node?.position?.start.offset;
        return <PreviewText {...props} as="p" offset={offset}
          splittable={offset !== undefined && edits?.paragraphs.has(offset)}
          text={exactPreviewText(node, offset === undefined ? undefined : edits?.text.get(offset))}>{children}</PreviewText>;
      },
      a: ({ href, id, children, className, title, 'aria-label': label, 'aria-describedby': describedBy }) => {
        const fragment = resolvePreviewFragment(href, projection.fragments);
        if (!fragment && canOpenLink && openablePreviewLink(href)) {
          return <a href="#" className={className} title={title ?? href} aria-label={label} onClick={event => {
            event.preventDefault();
            openLink.current?.(href);
          }} onAuxClick={event => event.preventDefault()}>{children}</a>;
        }
        if (!fragment) return <span className="preview-link-muted">{children}</span>;
        const anchor = fragmentId(fragment);
        const referenceId = mappedId(id);
        return <a href={`#${encodeURIComponent(anchor)}`} id={referenceId} className={className} title={title}
          aria-label={label} aria-describedby={mappedId(describedBy)} onClick={event => {
          event.preventDefault();
          const target = event.currentTarget.ownerDocument.getElementById(anchor);
          if (!target || !article.current?.contains(target)) return;
          expandPreviewAncestors(target);
          target.focus({ preventScroll: true });
          target.scrollIntoView({ block: 'start' });
        }}>{children}</a>;
      },
      img: ({ src, alt, title }) => <PreviewImage reference={typeof src === 'string' ? src : undefined} alt={alt} title={title} resolveImage={resolveImage} />,
      span: ({ node, children, ...props }) => {
        const offset = node?.properties.dataEditableLeaf;
        const leaf = typeof offset === 'number' ? edits?.leaves.get(offset) : undefined;
        return leaf ? <PreviewInlineEditor leaf={leaf}>{children}</PreviewInlineEditor> : <span {...props}>{children}</span>;
      },
      li: ({ node, children, id, ...props }) => {
        const offset = node?.position?.start.offset;
        const task = offset === undefined ? undefined : edits?.tasks.get(offset);
        const fragment = mappedId(id);
        return <li {...props} id={fragment} tabIndex={fragment ? -1 : undefined}>
          <TaskSpanContext.Provider value={task}>{children}</TaskSpanContext.Provider>
        </li>;
      },
      input: ({ type, checked }) => type === 'checkbox' ? <PreviewTask checked={checked} /> : null,
      table: ({ node, children, ...props }) => {
        const offset = node?.position?.start.offset;
        const hasActions = offset !== undefined && edits?.tables.has(offset);
        return <div className="table-scroll" role="region" aria-label="表格，可水平滚动" tabIndex={0}
          data-preview-table={hasActions ? offset : undefined} aria-keyshortcuts={hasActions ? 'Shift+F10' : undefined}>
          <table {...props}>{children}</table>
        </div>;
      },
      tr: ({ node, children, ...props }) => {
        const offset = node?.position?.start.offset;
        const cells = offset === undefined ? undefined : tableCells?.get(offset);
        let column = 0;
        return <tr {...props}>{cells ? Children.map(children, child => isValidElement(child)
          ? <TableCellContext.Provider value={cells[column++]}>{child}</TableCellContext.Provider> : child) : children}</tr>;
      },
      th: ({ node, children, ...props }) => <th {...props}><PreviewCell>{children}</PreviewCell></th>,
      td: ({ node, children, ...props }) => <td {...props}><PreviewCell>{children}</PreviewCell></td>,
      pre: ({ node, children, ...props }) => {
        const offset = node?.position?.start.offset;
        const block = offset === undefined ? undefined : markdownCode.get(offset);
        const codeProps = { ...props, tabIndex: 0, 'aria-label': '代码块，可水平滚动' };
        if (!block) return <pre {...codeProps} {...equationMenuTarget(offset, true)}>{children}</pre>;
        const diagram = offset === undefined ? undefined : diagrams.get(offset);
        return <PreviewCodeBlock {...codeProps} language={block.language} code={block.value} diagram={diagram}>
          {children}
        </PreviewCodeBlock>;
      },
      code: ({ node, children, ...props }) => {
        const offset = node?.position?.start.offset;
        return <code {...props} {...equationMenuTarget(offset, false)}>{children}</code>;
      },
      math: ({ node, children, ...props }: ExtraProps & { children?: ReactNode }) => {
        const formula = createElement('math', { ...props, ...equationMenuTarget(node?.position?.start.offset) }, children);
        return node?.properties.display === 'block' ? <div className="math-scroll">{formula}</div> : formula;
      },
    };
  }, [diagrams, draft?.container, edits, markdownCode, canOpenLink, previewId, projection, resolveImage, tableCells]);

  return <>
    <style>{READING_EXTENSION_CSS}</style>
    <article className="markdown-body" aria-label="Markdown 阅读预览" ref={article}
      onContextMenu={event => {
        const position = { x: event.clientX, y: event.clientY };
        if (!event.defaultPrevented && (openSelectionMenu(event.target, position) || openBlockMenu(event.target, position))) {
          event.preventDefault();
        }
      }}
      onKeyDown={event => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        const contextKey = event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');
        if (contextKey && (openSelectionMenu(event.target) || openBlockMenu(event.target))) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        const selected = readPreviewSelection(article.current, projection.snapshot.bomOffset);
        if (!selected || !canEditSelection()) return;
        const mac = /Macintosh|Mac OS X/u.test(navigator.userAgent);
        const shortcut = shortcutForKey(event, mac);
        const command = shortcut && PREVIEW_FORMAT_COMMANDS.find(id => commandShortcut(EDITOR_COMMANDS[id], editing?.shortcuts ?? {}, mac) === shortcut);
        if (command) {
          event.preventDefault();
          formatFromSelection(command, selectionTarget(selected));
        }
      }}
      onPointerDownCapture={event => {
        cellPress.current = null;
        textPress.current = null;
        rangePress.current = undefined;
        if (activeText && event.isPrimary && event.button === 0 && event.target instanceof HTMLElement) {
          const element = event.target.closest<HTMLElement>('[data-reader-editable="true"]');
          const range = event.currentTarget.ownerDocument.caretRangeFromPoint?.(event.clientX, event.clientY);
          const anchor = range && previewSelectionPoint(event.currentTarget, range.startContainer, range.startOffset, projection.snapshot.bomOffset);
          if (element && anchor) rangePress.current = { pointerId: event.pointerId, element, anchor, x: event.clientX, y: event.clientY };
        }
        if (event.isPrimary && event.button === 0 && activeEdit && event.target instanceof Element) {
          const target = event.target.closest<HTMLElement>('[data-preview-cell]');
          const editor = target?.querySelector<HTMLElement>('.preview-cell-editor');
          if (target && editor && event.currentTarget.contains(target) && editor.dataset.readerEditable !== 'true') {
            const [rowStart, column] = target.dataset.previewCell!.split(':').map(Number);
            const cell = tableCells?.get(rowStart)?.[column];
            if (cell) {
              const range = editor.ownerDocument.caretRangeFromPoint?.(event.clientX, event.clientY);
              const caret = range ? readerCaretOffset(editor, range.startContainer, range.startOffset) : undefined;
              cellPress.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY,
                documentKey: activeEdit.documentKey, text: cell.text, column, caret: caret ?? cell.text.length,
                rowStart: rowStart + offsetShift(rowStart), source: activeEdit.accepted.source, released: false };
            }
          }
        }
        if (!event.isPrimary || event.button !== 0 || !activeEdit || !(event.target instanceof Element)) return;
        const block = event.target.closest<HTMLElement>('[data-source-block-start]:not([data-reader-editable]):not(.preview-cell-editor)');
        if (!block || !event.currentTarget.contains(block)) return;
        const offset = Number(block.dataset.sourceBlockStart);
        const text = edits?.leaves.get(offset)?.text ?? edits?.text.get(offset) ?? (offset === blankOffset ? '' : undefined);
        const range = block.ownerDocument.caretRangeFromPoint?.(event.clientX, event.clientY);
        if (text === undefined) return;
        const caret = range ? readerCaretOffset(block, range.startContainer, range.startOffset) : undefined;
        textPress.current = { documentKey: activeEdit.documentKey, source: activeEdit.accepted.source,
          offset: offset + offsetShift(offset), text, caret: caret ?? text.length, pointerId: event.pointerId, x: event.clientX, y: event.clientY, released: false };
      }}
      onPointerUpCapture={event => {
        const rangeStart = rangePress.current;
        if (rangeStart?.pointerId === event.pointerId) {
          rangePress.current = undefined;
          if (activeText && canEditSelection() && Math.hypot(event.clientX - rangeStart.x, event.clientY - rangeStart.y) > 4) {
            const range = event.currentTarget.ownerDocument.caretRangeFromPoint?.(event.clientX, event.clientY);
            const focus = range && !rangeStart.element.contains(range.startContainer) &&
              previewSelectionPoint(event.currentTarget, range.startContainer, range.startOffset, projection.snapshot.bomOffset);
            if (focus) {
              rangeDrag.current = { documentKey: activeText.documentKey, source: activeText.accepted.source,
                anchor: { ...rangeStart.anchor, blockStart: rangeStart.anchor.blockStart + offsetShift(rangeStart.anchor.blockStart) },
                focus: { ...focus, blockStart: focus.blockStart + offsetShift(focus.blockStart) } };
              event.currentTarget.parentElement?.focus({ preventScroll: true });
            }
          }
        }
        const pressedCell = cellPress.current;
        if (pressedCell?.pointerId === event.pointerId) {
          if (Math.hypot(event.clientX - pressedCell.x, event.clientY - pressedCell.y) > 4) cellPress.current = null;
          else {
            pressedCell.released = true;
            startPressedCell();
          }
        }
        const press = textPress.current;
        if (press?.pointerId !== event.pointerId) return;
        if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4) {
          textPress.current = null;
          return;
        }
        press.released = true;
        startPressedText();
      }}
      onPointerCancel={event => {
        if (rangePress.current?.pointerId === event.pointerId) rangePress.current = undefined;
        if (cellPress.current?.pointerId === event.pointerId) cellPress.current = null;
        if (textPress.current?.pointerId === event.pointerId) textPress.current = null;
      }}>
      {feedback && <div className="preview-edit-feedback" role="status" data-preview-chrome>
        <p>{feedback.reason}</p>
        {feedback.draft !== undefined && <textarea readOnly aria-label="未应用的正文" value={feedback.draft} />}
        <button type="button" onClick={() => setFeedback(undefined)}>关闭提示</button>
      </div>}
      {projection.unsupportedExtensions.length > 0 && <p className="preview-note" role="note" data-preview-chrome>
        以下扩展以文本显示：{projection.unsupportedExtensions.map(extension => extensionLabels[extension]).join('、')}
      </p>}
      {frontmatter && <details className="preview-frontmatter">
        <summary data-preview-chrome>文档元数据（YAML）</summary>
        <pre tabIndex={0} aria-label="YAML 元数据"><code>{frontmatter.value}</code></pre>
      </details>}
      <PreviewEditContext.Provider value={controls}>
        <PreviewCellContext.Provider value={cellControls}>
          <ReaderMarkdown tree={previewTree} components={components} />
        </PreviewCellContext.Provider>
      </PreviewEditContext.Provider>
    </article>
    {selectionMenu && targetCurrent(selectionMenu) && <SelectionCommandMenu position={selectionMenu}
      label="预览文字操作" shortcuts={editing?.shortcuts ?? {}} onClose={closeSelectionMenu}
      isEnabled={id => commandEnabled(id, selectionMenu)} onCommand={id => void runSelectionCommand(id, selectionMenu)}
      extraActions={selectionMenu.mapped && [{ label: '定位到源码', run: () => {
        const range = selectionMenu.mapped?.inline ?? selectionMenu.mapped?.block;
        if (range) editing?.onOpenSource({ ...selectionMenu.version, from: range.start, to: range.end,
          expected: selectionMenu.source.slice(range.start, range.end) });
      } }]} />}
    {currentBlockMenu && <PreviewBlockMenu request={currentBlockMenu} onClose={closeBlockMenu}
      onOpenSource={() => {
        if (!editing?.onOpenSource({ ...currentBlockMenu.span, ...currentBlockMenu.version })) {
          setFeedback({ reason: '预览对应的源文档已变化，请等待刷新后重试。' });
        }
      }}
      onOpenTable={table => {
        if (!editing?.isCurrent()) return;
        setFeedback(undefined);
        setActiveTable({ table, version: currentBlockMenu.version });
      }} />}
    {activeTable && <PreviewTableEditor table={activeTable.table} onApply={patch => apply(patch, activeTable.version)}
      onClose={() => setActiveTable(undefined)} onDraftChange={setDraft}
      onCompositionChange={active => setActivity('composing', active)} />}
    {linkTarget && <PreviewLinkDialog onClose={() => setLinkTarget(undefined)}
      onApply={destination => formatSelection('format.link', linkTarget, destination)} />}
  </>;
});
