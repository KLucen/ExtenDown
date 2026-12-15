import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import type { SourceOutlineSection } from '../core/source-outline';
import './document-outline.css';

type Placement = 'before' | 'after';

interface OutlineItem {
  readonly heading: SourceOutlineSection;
  readonly identity: string;
  readonly index: number;
  readonly parent?: OutlineItem;
  readonly children: OutlineItem[];
  readonly previous?: OutlineItem;
  next?: OutlineItem;
  end: number;
}

interface DropTarget {
  readonly item: OutlineItem;
  readonly placement: Placement;
}

interface DragSession {
  readonly pointerId: number;
  readonly item: OutlineItem;
  readonly sections: readonly SourceOutlineSection[];
  readonly origin: { x: number; y: number };
  x: number;
  y: number;
  started: boolean;
}

function buildOutline(sections: readonly SourceOutlineSection[]) {
  const roots: OutlineItem[] = [];
  const byKey = new Map<string, OutlineItem>();
  const occurrences = new Map<string, number>();
  const ancestors: OutlineItem[] = [];
  sections.forEach((heading, index) => {
    while (ancestors.length > 0 && ancestors.length >= heading.depth) ancestors.pop()!.end = index;
    const parent = ancestors.at(-1);
    const siblings = parent?.children ?? roots;
    const basename = `${parent?.identity ?? ''}/${JSON.stringify([heading.headingDepth, heading.title])}`;
    const occurrence = (occurrences.get(basename) ?? 0) + 1;
    occurrences.set(basename, occurrence);
    const previous = siblings.at(-1);
    const item: OutlineItem = { heading, identity: `${basename}:${occurrence}`, index, parent, children: [], previous,
      end: sections.length };
    if (previous) previous.next = item;
    byKey.set(heading.key, item);
    siblings.push(item);
    ancestors.push(item);
  });
  return { roots, byKey };
}

function canDrop(from: OutlineItem, to: OutlineItem, placement: Placement) {
  if (from === to || from.parent !== to.parent) return false;
  return placement === 'before' ? to.previous !== from : to.next !== from;
}

export function DocumentOutline({ open, sections, activeKey, reorderEnabled, onNavigate, onReorder }: {
  readonly open: boolean;
  readonly sections: readonly SourceOutlineSection[];
  readonly activeKey?: string;
  readonly reorderEnabled: boolean;
  readonly onNavigate: (heading: SourceOutlineSection) => void;
  readonly onReorder: (fromKey: string, toKey: string, placement: Placement) => boolean;
}) {
  const { roots, byKey } = useMemo(() => buildOutline(sections), [sections]);
  const [collapsed, setCollapsed] = useState(() => new Set<string>());
  const [dragging, setDragging] = useState<OutlineItem>();
  const [target, setTarget] = useState<DropTarget>();
  const drag = useRef<DragSession | undefined>(undefined);
  const keyboardFocus = useRef<{ sections: readonly SourceOutlineSection[]; index: number } | undefined>(undefined);
  const aside = useRef<HTMLElement>(null);
  const scrollArea = useRef<HTMLElement>(null);
  const scrollFrame = useRef(0);

  const clearDrag = useCallback(() => {
    drag.current = undefined;
    cancelAnimationFrame(scrollFrame.current);
    scrollFrame.current = 0;
    setDragging(undefined);
    setTarget(undefined);
  }, []);

  useLayoutEffect(() => {
    if (drag.current && (!open || !reorderEnabled || drag.current.sections !== sections)) clearDrag();
  }, [open, reorderEnabled, sections, clearDrag]);

  useLayoutEffect(() => {
    const focus = keyboardFocus.current;
    if (!focus || focus.sections === sections) return;
    keyboardFocus.current = undefined;
    const key = sections[focus.index]?.key;
    if (key !== undefined) {
      aside.current?.querySelector<HTMLButtonElement>(`[data-outline-key="${CSS.escape(key)}"]`)?.focus();
    }
  }, [sections]);

  let current = activeKey === undefined ? undefined : byKey.get(activeKey);
  for (let parent = current?.parent; parent; parent = parent.parent) {
    if (collapsed.has(parent.identity)) current = parent;
  }
  const visibleKey = current?.heading.key;
  useLayoutEffect(() => {
    const area = scrollArea.current;
    if (!area || !open || visibleKey === undefined) return;
    const row = area.querySelector<HTMLElement>(`[data-outline-row="${CSS.escape(visibleKey)}"]`);
    if (!row) return;
    const reveal = () => {
      if (drag.current) return;
      const bounds = area.getBoundingClientRect();
      const item = row.getBoundingClientRect();
      if (item.top < bounds.top) area.scrollTop += item.top - bounds.top - 6;
      else if (item.bottom > bounds.bottom) area.scrollTop += item.bottom - bounds.bottom + 6;
    };
    reveal();
    const resize = new ResizeObserver(reveal);
    resize.observe(area);
    return () => resize.disconnect();
  }, [open, visibleKey, collapsed, sections]);
  const canReorder = reorderEnabled && [...byKey.values()].some(item => item.next);

  useEffect(() => {
    if (!dragging) return;
    function cancel(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      clearDrag();
    }
    window.addEventListener('keydown', cancel, true);
    return () => window.removeEventListener('keydown', cancel, true);
  }, [dragging, clearDrag]);

  useEffect(() => () => cancelAnimationFrame(scrollFrame.current), []);

  function toggle(item: OutlineItem) {
    setCollapsed(previous => {
      const next = new Set(previous);
      if (!next.delete(item.identity)) next.add(item.identity);
      return next;
    });
  }

  function startDrag(event: PointerEvent<HTMLSpanElement>, item: OutlineItem) {
    if (!canReorder || !event.isPrimary || event.button !== 0 || drag.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const { clientX: x, clientY: y, pointerId } = event;
    drag.current = { pointerId, item, sections, origin: { x, y }, x, y, started: false };
  }

  function findDropTarget(from: DragSession) {
    if (!reorderEnabled || !from.started || from.sections !== sections) return;
    const row = document.elementFromPoint(from.x, from.y)?.closest<HTMLElement>('[data-outline-row]');
    if (!row || !aside.current?.contains(row)) return;
    const hovered = byKey.get(row.dataset.outlineRow ?? '');
    let item = hovered;
    while (item && item.parent !== from.item.parent) item = item.parent;
    if (!item) return;
    const bounds = row.getBoundingClientRect();
    const placement = item === hovered && from.y < bounds.top + bounds.height / 2 ? 'before' : 'after';
    if (canDrop(from.item, item, placement)) return { item, placement } as const;
  }

  function markDropTarget(from: DragSession) {
    const next = findDropTarget(from);
    setTarget(previous => previous?.item === next?.item && previous?.placement === next?.placement ? previous : next);
  }

  function scrollDuringDrag() {
    scrollFrame.current = 0;
    const from = drag.current;
    const scroll = scrollArea.current;
    if (!from || !scroll || from.sections !== sections) return;
    const { top, bottom, left, right } = scroll.getBoundingClientRect();
    if (from.x < left || from.x > right || from.y < top || from.y > bottom) return;
    const threshold = 24;
    const offset = Math.max(0, from.y - bottom + threshold) - Math.max(0, top + threshold - from.y);
    if (!offset) return;
    const before = scroll.scrollTop;
    scroll.scrollTop += Math.sign(offset) * Math.ceil(Math.abs(offset) / 3);
    if (scroll.scrollTop === before) return;
    markDropTarget(from);
    scrollFrame.current = requestAnimationFrame(scrollDuringDrag);
  }

  function moveDrag(event: PointerEvent<HTMLSpanElement>) {
    const from = drag.current;
    if (from?.pointerId !== event.pointerId) return;
    from.x = event.clientX;
    from.y = event.clientY;
    if (!from.started) {
      if (Math.hypot(from.x - from.origin.x, from.y - from.origin.y) < 5) return;
      from.started = true;
      setDragging(from.item);
    }
    markDropTarget(from);
    if (!scrollFrame.current) scrollFrame.current = requestAnimationFrame(scrollDuringDrag);
  }

  function drop(event: PointerEvent<HTMLSpanElement>) {
    const from = drag.current;
    if (from?.pointerId !== event.pointerId) return;
    from.x = event.clientX;
    from.y = event.clientY;
    const to = findDropTarget(from);
    clearDrag();
    if (to) onReorder(from.item.heading.key, to.item.heading.key, to.placement);
  }

  function cancelDrag(event: PointerEvent<HTMLSpanElement>) {
    if (drag.current?.pointerId === event.pointerId) clearDrag();
  }

  function moveWithKeyboard(event: KeyboardEvent<HTMLButtonElement>, item: OutlineItem) {
    if (!reorderEnabled || !event.altKey || event.shiftKey || event.ctrlKey || event.metaKey ||
      event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    event.stopPropagation();
    const sibling = event.key === 'ArrowUp' ? item.previous : item.next;
    if (!sibling) return;
    const placement = event.key === 'ArrowUp' ? 'before' : 'after';
    const index = placement === 'before' ? sibling.index : sibling.end - (item.end - item.index);
    keyboardFocus.current = { sections, index };
    if (!onReorder(item.heading.key, sibling.heading.key, placement)) keyboardFocus.current = undefined;
  }

  function render(items: readonly OutlineItem[], parent?: OutlineItem) {
    return <ul className={parent ? 'outline-branch' : 'outline-roots'} id={parent ? `outline-branch-${parent.heading.key}` : undefined}
      hidden={parent && collapsed.has(parent.identity)}>
      {items.map(item => {
        const { heading } = item;
        const title = heading.title.trim() || '未命名标题';
        const expandable = item.children.length > 0;
        const expanded = expandable && !collapsed.has(item.identity);
        const movable = canReorder && Boolean(item.previous || item.next);
        return <li key={item.identity} className="outline-item" data-moving={dragging === item || undefined}
          data-drop={target?.item === item ? target.placement : undefined}>
          <div className="outline-row" data-outline-row={heading.key} data-active={item === current || undefined}
            data-root={!parent || undefined}>
            {expandable ? <button type="button" className="outline-disclosure" aria-expanded={expanded}
              aria-label={`${expanded ? '收起' : '展开'}${title}的子章节`}
              aria-controls={`outline-branch-${heading.key}`} onClick={() => toggle(item)} />
              : <span className="outline-leaf" aria-hidden="true" />}
            <button type="button" className="outline-link" data-outline-key={heading.key}
              aria-current={item === current ? 'location' : undefined}
              aria-keyshortcuts={movable ? 'Alt+ArrowUp Alt+ArrowDown' : undefined} title={title}
              onClick={() => onNavigate(heading)} onKeyDown={event => moveWithKeyboard(event, item)}>{title}</button>
            {movable && <span className="outline-grip" aria-hidden="true" title="拖动调整同级章节顺序"
              onPointerDown={event => startDrag(event, item)} onPointerMove={moveDrag} onPointerUp={drop}
              onPointerCancel={cancelDrag} onLostPointerCapture={cancelDrag} />}
          </div>
          {expandable && render(item.children, item)}
        </li>;
      })}
    </ul>;
  }

  return <aside ref={aside} id="document-outline" className="document-outline" aria-labelledby="outline-title" hidden={!open}
    data-reordering={dragging && byKey.get(dragging.heading.key) === dragging || undefined}>
    <h2 id="outline-title" className="outline-title">文档目录</h2>
    <nav className="outline-scroll" aria-labelledby="outline-title" ref={scrollArea}>
      {open && (roots.length ? render(roots) : <p className="outline-empty">文档暂无标题</p>)}
    </nav>
    {canReorder && <p className="outline-help" title="聚焦标题后，按 Alt + ↑ 或 Alt + ↓ 移动章节">拖动手柄调整同级章节顺序</p>}
  </aside>;
}
