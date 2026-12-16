import { EditorView } from '@codemirror/view';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { SourceOutlineSection } from '../core/source-outline';
import { expandPreviewAncestors } from '../renderer/preview-layout';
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

const jumpMargin = 16;

// WebView2 rounds scrollHeight and clientHeight independently, while scrollTop
// can be fractional. The reported gap at the bottom can exceed one CSS pixel.
function atScrollEnd(position: number, max: number): boolean {
  return position > 0 && max > 0 && max - position <= 2;
}

function headingAtReadingPosition(container: HTMLElement, headings: readonly HTMLElement[]): number {
  const max = container.scrollHeight - container.clientHeight;
  if (atScrollEnd(container.scrollTop, max)) return Number(headings.at(-1)?.dataset.previewAnchor ?? -1);

  const inset = Math.max(jumpMargin, parseFloat(getComputedStyle(container).paddingTop));
  const line = container.getBoundingClientRect().top + container.clientTop + inset + 1;
  let low = 0;
  let high = headings.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (headings[middle].getBoundingClientRect().top <= line) low = middle + 1;
    else high = middle;
  }
  // The introduction before the first heading has no outline entry.
  return low ? Number(headings[low - 1].dataset.previewAnchor) : -1;
}

export function usePreviewNavigation(reading: RefObject<HTMLDivElement | null>, documentKey: number, revision: number,
  enabled: boolean, sections: readonly SourceOutlineSection[]) {
  const [readingOffset, setReadingOffset] = useState<number>();
  // Several headings at the end can share the same clamped scroll position.
  // Keep an explicit choice until the reader actually moves away from it.
  const pinned = useRef<{ container: HTMLElement; top: number; target?: HTMLElement } | null>(null);
  const pending = useRef<{ observer: MutationObserver; top: number } | null>(null);
  const cancelJump = useCallback(() => {
    pending.current?.observer.disconnect();
    pending.current = null;
  }, []);
  useLayoutEffect(() => {
    setReadingOffset(undefined);
  }, [documentKey]);
  useLayoutEffect(() => {
    pinned.current = null;
  }, [documentKey, enabled]);
  useLayoutEffect(() => () => {
    cancelJump();
    if (pinned.current?.target) pinned.current = null;
  }, [documentKey, revision, enabled, cancelJump]);

  useLayoutEffect(() => {
    const container = reading.current;
    // When temporarily switching to source, keep the last reading position
    // until an actual selection or edit hands navigation back to the cursor.
    if (!enabled || !container) return;
    if (!sections.length) {
      setReadingOffset(undefined);
      return;
    }
    const offsets = new Set(sections.map(section => section.sourceOffset));
    let headings: HTMLElement[] | undefined;
    let frame = 0;
    const measure = () => {
      frame = 0;
      // A partial preview cannot tell us which distant heading was selected.
      // Only a new scroll should supersede the jump while that heading loads.
      if (pending.current) {
        if (Math.abs(container.scrollTop - pending.current.top) < 1) return;
        cancelJump();
      }
      const pin = pinned.current;
      if (pin?.container === container && Math.abs(container.scrollTop - pin.top) < 1 &&
          (!pin.target || (pin.target.isConnected && !pin.target.closest('details:not([open])')))) {
        setReadingOffset(pin.target ? Number(pin.target.dataset.previewAnchor) : undefined);
        return;
      }
      pinned.current = null;
      headings ??= Array.from(container.querySelectorAll<HTMLElement>(':is(h1,h2,h3,h4,h5,h6)[data-preview-anchor]'))
        .filter(element => offsets.has(Number(element.dataset.previewAnchor)) && !element.closest('details:not([open])'));
      setReadingOffset(headingAtReadingPosition(container, headings));
    };
    function schedule() {
      if (!frame) frame = requestAnimationFrame(measure);
    }
    const mutations = new MutationObserver(() => {
      headings = undefined;
      schedule();
    });
    mutations.observe(container, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-preview-anchor', 'open'] });
    const resize = new ResizeObserver(schedule);
    resize.observe(container);
    const article = container.querySelector('article');
    if (article) resize.observe(article);
    container.addEventListener('scroll', schedule, { passive: true });
    measure();
    return () => {
      cancelAnimationFrame(frame);
      container.removeEventListener('scroll', schedule);
      mutations.disconnect();
      resize.disconnect();
    };
  }, [reading, documentKey, enabled, sections, cancelJump]);

  function followCursor() {
    cancelJump();
    const container = reading.current;
    pinned.current = container && { container, top: container.scrollTop };
    setReadingOffset(undefined);
  }

  const previewJump = useCallback((offset: number, focus = true) => {
    cancelJump();
    const container = reading.current;
    if (!container) return;
    const reveal = () => {
      const target = container.querySelector<HTMLElement>(`[data-preview-anchor="${offset}"]`);
      if (!target) return false;
      expandPreviewAncestors(target);
      container.scrollTop = previewTop(container, target) - jumpMargin;
      pinned.current = { container, top: container.scrollTop, target };
      setReadingOffset(offset);
      if (focus) target.focus({ preventScroll: true });
      return true;
    };
    if (reveal()) return;
    // Switching to source before the next chunk paints must use this offset.
    pinned.current = null;
    setReadingOffset(offset);
    const top = container.scrollTop;
    const observer = new MutationObserver(() => {
      // The mutation may arrive before the scroll event's animation frame.
      if (Math.abs(container.scrollTop - top) >= 1 || reveal()) cancelJump();
    });
    observer.observe(container, { childList: true, subtree: true });
    pending.current = { observer, top };
  }, [reading, cancelJump]);
  return { readingOffset, previewJump, followCursor };
}

export function useSplitScroll(sourcePane: RefObject<HTMLElement | null>, reading: RefObject<HTMLDivElement | null>,
  documentKey: number, enabled: boolean) {
  const synchronized = useRef(new WeakMap<HTMLElement, number>());
  const pending = useRef<{ origin: HTMLElement; destination: HTMLElement } | undefined>(undefined);
  const markSourceScroll = useCallback((editor: EditorView) => {
    const source = editor.scrollDOM;
    synchronized.current.set(source, source.scrollTop);
    // CodeMirror replaces estimated line heights when it renders a distant
    // viewport. Its resulting scroll correction belongs to this same jump.
    editor.requestMeasure({
      key: synchronized,
      read: () => undefined,
      write: () => queueMicrotask(() => synchronized.current.set(source, source.scrollTop)),
    });
  }, []);
  useEffect(() => {
    const sourceEditor = sourcePane.current && EditorView.findFromDOM(sourcePane.current);
    if (!enabled || !sourceEditor || !reading.current) return;
    const editor = sourceEditor;
    const source = editor.scrollDOM;
    const target = reading.current;
    let anchors: { offset: number; element: HTMLElement }[] | null = null;
    const observer = new MutationObserver(() => { anchors = null; });
    observer.observe(target, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-preview-anchor', 'open'] });
    let frame = 0;
    function sync(origin: HTMLElement, destination: HTMLElement) {
      const expected = synchronized.current.get(origin);
      if (expected !== undefined && Math.abs(origin.scrollTop - expected) < 2) return;
      synchronized.current.delete(origin);
      pending.current = { origin, destination };
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (!pending.current) return;
        const { origin, destination } = pending.current;
        pending.current = undefined;
        const originMax = origin.scrollHeight - origin.clientHeight;
        const destinationMax = destination.scrollHeight - destination.clientHeight;
        if (originMax <= 0 || destinationMax <= 0) return;
        if (!anchors) {
          anchors = [];
          for (const element of target.querySelectorAll<HTMLElement>('[data-preview-anchor]')) {
            if (element.closest('details:not([open])')) continue;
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
        const top = position < 1 ? 0 : atScrollEnd(position, originMax) ? destinationMax : Math.min(destinationMax, Math.max(0, mapped));
        if (Math.abs(destination.scrollTop - top) < 2) return;
        destination.scrollTop = top;
        if (destination === source) markSourceScroll(editor);
        else synchronized.current.set(destination, destination.scrollTop);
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
      pending.current = undefined;
      synchronized.current.delete(source);
      synchronized.current.delete(target);
      observer.disconnect();
    };
  }, [sourcePane, reading, documentKey, enabled, markSourceScroll]);

  // Explicit outline jumps address both panes by source position. Mapping
  // either scroll back by interpolation can hide the target beside tall math.
  return useCallback((offset: number) => {
    const editor = sourcePane.current && EditorView.findFromDOM(sourcePane.current);
    const target = reading.current;
    if (!editor) return;
    pending.current = undefined;
    editor.dispatch({ effects: EditorView.scrollIntoView(offset, { y: 'start', yMargin: jumpMargin }) });
    markSourceScroll(editor);
    if (target) synchronized.current.set(target, target.scrollTop);
  }, [sourcePane, reading, markSourceScroll]);
}
