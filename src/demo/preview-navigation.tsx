import { EditorView } from '@codemirror/view';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { VisibleSearchResults } from '../renderer/reader-search';
import { useReaderSearch } from '../renderer/use-reader-search';

function revealSearchMatch(range: Range, reading: HTMLElement) {
  for (let container = range.startContainer.parentElement; container && reading.contains(container); container = container.parentElement) {
    const style = getComputedStyle(container);
    const scrollX = (style.overflowX === 'auto' || style.overflowX === 'scroll') && container.scrollWidth > container.clientWidth;
    const scrollY = (style.overflowY === 'auto' || style.overflowY === 'scroll') && container.scrollHeight > container.clientHeight;
    if (!scrollX && !scrollY) continue;
    const match = Array.from(range.getClientRects()).find(rect => rect.width > 0 && rect.height > 0);
    if (!match) return;
    const bounds = container.getBoundingClientRect();
    const left = bounds.left + container.clientLeft;
    const top = bounds.top + container.clientTop;
    if (scrollX && (match.left < left || match.right > left + container.clientWidth)) {
      container.scrollLeft += match.left - left - Math.max(0, (container.clientWidth - match.width) / 2);
    }
    if (scrollY && (match.top < top || match.bottom > top + container.clientHeight)) {
      container.scrollTop += match.top - top - Math.max(0, (container.clientHeight - match.height) / 2);
    }
  }
}

export function ReadingSearch({ documentKey, source, query, onQueryChange, onClose }: {
  documentKey: string;
  source: string;
  query: string;
  onQueryChange: (query: string) => void;
  onClose: () => void;
}) {
  const [cursor, setCursor] = useState<{ result: VisibleSearchResults; index: number }>();
  const { result, status } = useReaderSearch(documentKey, source, true, query);
  const matches = result?.matches ?? [];
  const selected = cursor?.result === result ? cursor.index : -1;
  function jump(step: number) {
    if (!result || !matches.length) return;
    const index = selected < 0 ? step < 0 ? matches.length - 1 : 0 : (selected + step + matches.length) % matches.length;
    const { range, block } = matches[index];
    const reading = block.closest<HTMLElement>('.reading-scroll');
    if (!reading || !range.startContainer.isConnected) return;
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    revealSearchMatch(range, reading);
    setCursor({ result, index });
  }
  return <form className="search-bar" aria-label="查找预览" onSubmit={event => { event.preventDefault(); jump(1); }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
      if (event.key === 'Enter' && event.shiftKey) { event.preventDefault(); jump(-1); }
    }}>
    <input autoFocus aria-label="查找预览文字" placeholder="查找预览文字" value={query}
      onChange={event => onQueryChange(event.target.value)} />
    <button type="button" disabled={!matches.length} onClick={() => jump(-1)}>上一处</button>
    <button type="submit" disabled={!matches.length}>下一处</button>
    <span role="status">{status === 'pending' ? '查找中…' : status === 'error' ? '无法查找当前预览'
      : status === 'ready' ? matches.length ? `${Math.max(0, selected + 1)} / ${matches.length}${result?.truncated ? '+' : ''}` : '无匹配' : ''}</span>
    <button type="button" aria-label="关闭查找" onClick={onClose}>×</button>
  </form>;
}

function previewTop(container: HTMLElement, element: HTMLElement): number {
  return container.scrollTop + element.getBoundingClientRect().top - container.getBoundingClientRect().top - container.clientTop;
}

export function usePreviewJump(reading: RefObject<HTMLDivElement | null>, documentKey: number, revision: number, enabled: boolean) {
  const pending = useRef<MutationObserver | null>(null);
  useEffect(() => () => {
    pending.current?.disconnect();
    pending.current = null;
  }, [documentKey, revision, enabled]);
  return useCallback((offset: number, focus = true) => {
    pending.current?.disconnect();
    pending.current = null;
    const container = reading.current;
    if (!container) return;
    const reveal = () => {
      const target = container.querySelector<HTMLElement>(`[data-preview-anchor="${offset}"]`);
      if (!target) return false;
      container.scrollTop = previewTop(container, target) - 16;
      if (focus) target.focus({ preventScroll: true });
      return true;
    };
    if (reveal()) return;
    const observer = new MutationObserver(() => {
      if (reveal()) {
        observer.disconnect();
        if (pending.current === observer) pending.current = null;
      }
    });
    observer.observe(container, { childList: true, subtree: true });
    pending.current = observer;
  }, [reading]);
}

export function useSplitScroll(sourcePane: RefObject<HTMLElement | null>, reading: RefObject<HTMLDivElement | null>,
  documentKey: number, enabled: boolean) {
  useEffect(() => {
    const sourceEditor = sourcePane.current && EditorView.findFromDOM(sourcePane.current);
    if (!enabled || !sourceEditor || !reading.current) return;
    const editor = sourceEditor;
    const source = editor.scrollDOM;
    const target = reading.current;
    let anchors: { offset: number; element: HTMLElement }[] | null = null;
    const observer = new MutationObserver(() => { anchors = null; });
    observer.observe(target, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-preview-anchor'] });
    let frame = 0;
    let pending: { origin: HTMLElement; destination: HTMLElement } | undefined;
    const synchronized = new WeakMap<HTMLElement, number>();
    function sync(origin: HTMLElement, destination: HTMLElement) {
      const expected = synchronized.get(origin);
      synchronized.delete(origin);
      if (expected !== undefined && Math.abs(origin.scrollTop - expected) < 2) return;
      pending = { origin, destination };
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (!pending) return;
        const { origin, destination } = pending;
        pending = undefined;
        const originMax = origin.scrollHeight - origin.clientHeight;
        const destinationMax = destination.scrollHeight - destination.clientHeight;
        if (originMax <= 0 || destinationMax <= 0) return;
        if (!anchors) {
          anchors = [];
          for (const element of target.querySelectorAll<HTMLElement>('[data-preview-anchor]')) {
            const offset = Number(element.dataset.previewAnchor);
            if (offset > (anchors.at(-1)?.offset ?? -1)) anchors.push({ offset, element });
          }
        }
        const viewTop = editor.documentTop - source.getBoundingClientRect().top + source.scrollTop;
        const sourceTop = (index: number) => viewTop + editor.lineBlockAt(Math.min(anchors![index].offset, editor.state.doc.length)).top;
        const readingTop = (index: number) => previewTop(target, anchors![index].element);
        const from = origin === source ? sourceTop : readingTop;
        const to = origin === source ? readingTop : sourceTop;
        const position = origin.scrollTop;
        let low = 0;
        let high = anchors.length;
        while (low < high) {
          const middle = Math.floor((low + high) / 2);
          if (from(middle) <= position) low = middle + 1;
          else high = middle;
        }
        const start = low === 0 ? 0 : from(low - 1);
        const end = low === anchors.length ? originMax : from(low);
        const destStart = low === 0 ? 0 : to(low - 1);
        const destEnd = low === anchors.length ? destinationMax : to(low);
        const mapped = destStart + (destEnd - destStart) * (end > start ? (position - start) / (end - start) : 0);
        const top = position < 1 ? 0 : position >= originMax - 1 ? destinationMax : Math.min(destinationMax, Math.max(0, mapped));
        if (Math.abs(destination.scrollTop - top) < 2) return;
        destination.scrollTop = top;
        synchronized.set(destination, destination.scrollTop);
      });
    }
    const fromSource = () => sync(source, target);
    const fromReading = () => sync(target, source);
    source.addEventListener('scroll', fromSource, { passive: true });
    target.addEventListener('scroll', fromReading, { passive: true });
    return () => {
      source.removeEventListener('scroll', fromSource);
      target.removeEventListener('scroll', fromReading);
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [sourcePane, reading, documentKey, enabled]);
}
