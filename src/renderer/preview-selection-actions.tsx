import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { EditorSelection } from '../core/editor-commands';
import { readerCaretOffset } from './reader-editable-block';

export interface PreviewTextSelection {
  readonly selection: EditorSelection;
  readonly text: string;
  readonly quote: string;
  readonly range: Range;
  readonly anchor: HTMLElement;
  readonly editElement?: HTMLElement;
  readonly blockStart?: number;
}

export function readPreviewSelection(article: HTMLElement | null): PreviewTextSelection | undefined {
  const browser = article?.ownerDocument.getSelection();
  if (!article || browser?.rangeCount !== 1 || browser.isCollapsed) return;
  const range = browser.getRangeAt(0);
  if (!article.contains(range.startContainer) || !article.contains(range.endContainer)) return;
  const host = (node: Node) => node instanceof Element ? node : node.parentElement;
  const startHost = host(range.startContainer);
  const anchor = startHost?.closest<HTMLElement>('p, h1, h2, h3, h4, h5, h6, td, th') ?? article;
  const editElement = startHost?.closest<HTMLElement>('[data-reader-editable="true"]') ?? undefined;
  const singleBlock = anchor !== article && anchor.contains(range.endContainer);
  const first = singleBlock ? readerCaretOffset(anchor, range.startContainer, range.startOffset) ?? 0 : 0;
  const last = singleBlock ? readerCaretOffset(anchor, range.endContainer, range.endOffset) ?? first : first;
  const direction = browser.anchorNode === range.endContainer && browser.anchorOffset === range.endOffset ? 'backward' : 'forward';
  const offset = anchor.getAttribute('data-preview-anchor');
  return { quote: browser.toString(), range, selection: { start: first, end: last, direction },
    text: anchor.textContent ?? '', anchor, editElement,
    blockStart: singleBlock && offset != null && Number(offset) >= 0 ? Number(offset) : undefined };
}

export function PreviewLinkDialog({ onApply, onClose }: {
  readonly onApply: (destination: string) => boolean;
  readonly onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const headingId = useId();
  const [destination, setDestination] = useState('');
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    input.current?.focus();
    return () => element?.close();
  }, []);

  return <dialog ref={dialog} className="preview-link-dialog" aria-labelledby={headingId}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); onClose(); }}>
    <form onSubmit={event => {
      event.preventDefault();
      if (onApply(destination.trim())) onClose();
      else setError('链接地址无效，或当前选区已变化。');
    }}>
      <h2 id={headingId}>插入链接</h2>
      <label>链接地址<input ref={input} value={destination} onChange={event => { setDestination(event.target.value); setError(''); }}
        placeholder="https://example.com" required /></label>
      {error && <p role="alert">{error}</p>}
      <div className="preview-table-actions">
        <button type="button" onClick={onClose}>取消</button>
        <button type="submit" disabled={!destination.trim()}>插入链接</button>
      </div>
    </form>
  </dialog>;
}
