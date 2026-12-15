import type { Element, Root } from 'hast';
import type { collectPreviewEdits } from '../core/preview-edit.ts';

export function expandPreviewAncestors(target: HTMLElement) {
  for (let parent = target.parentElement; parent; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement && !parent.open) parent.open = true;
  }
}

export interface EmptyPreviewDraft {
  readonly offset: number;
  readonly container?: { readonly tagName: 'li' | 'blockquote'; readonly start: number };
}

function emptyParagraph(offset: number): Element {
  return { type: 'element', tagName: 'p', properties: { dataEmptyDraft: offset }, children: [] };
}

const anchorTags = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'hr', 'pre', 'li', 'blockquote', 'tr', 'table', 'td', 'th']);
const nestedBlockTags = new Set(['ol', 'ul', 'blockquote', 'pre', 'table', 'hr', 'p']);

function editingChildren(node: Element, position: NonNullable<Element['position']>): Element['children'] {
  const start = position.start.offset;
  if (node.children.some(child => child.type === 'element' && child.tagName === 'p' &&
      child.position?.start.offset === start)) {
    return node.children.flatMap(child => {
      if (child.type !== 'element' || child.tagName !== 'p' || child.position?.start.offset !== start) return [child];
      const [checkbox, ...rest] = child.children;
      if (checkbox?.type !== 'element' || checkbox.tagName !== 'input') return [child];
      return [checkbox, { ...child, properties: { ...child.properties, className: ['preview-task-paragraph'] },
        children: removeListPadding(rest, false) }];
    });
  }
  const [first] = node.children;
  const checkbox = first?.type === 'element' && first.tagName === 'input' ? first : undefined;
  const inlineStart = checkbox ? 1 : 0;
  const end = node.children.findIndex(child => child.type === 'element' && nestedBlockTags.has(child.tagName));
  const inlineEnd = end < 0 ? node.children.length : end;
  const inline = removeListPadding(node.children.slice(inlineStart, inlineEnd), true);
  const paragraph: Element = { type: 'element', tagName: 'p', position,
    properties: { className: ['preview-tight-item', ...(checkbox ? ['preview-task-paragraph'] : [])] }, children: inline };
  return [...(checkbox ? [checkbox] : []), paragraph, ...node.children.slice(inlineEnd)];
}

function removeListPadding(children: Element['children'], trimEnd: boolean): Element['children'] {
  return children.map((child, index) => {
    if (child.type !== 'text' || child.position) return child;
    const start = index === 0 ? child.value.replace(/^ /u, '') : child.value;
    return { ...child, value: trimEnd && index === children.length - 1 ? start.replace(/\n$/u, '') : start };
  });
}

/** Add source positions to rendered blocks and editors after sanitization. */
export function addPreviewAnchors(tree: Root, bomOffset: number, edits?: ReturnType<typeof collectPreviewEdits>,
  draft?: EmptyPreviewDraft): Root {
  function visit<T extends Root | Element>(parent: T): T {
    const children = (parent.children as Root['children']).flatMap<Root['children'][number]>((child, index) => {
      if (child.type === 'text') {
        const previous = parent.children[index - 1];
        const breakEnd = previous?.type === 'element' && previous.tagName === 'br' &&
          previous.position && previous.position.start.line !== previous.position.end.line ? previous.position.end.offset : undefined;
        const generatedBreakText = !child.position && breakEnd !== undefined && child.value.startsWith('\n');
        const value = generatedBreakText ? child.value.slice(1) : child.value;
        if (generatedBreakText && !value) return [];
        const generatedListText = !child.position && index === 0 && parent.type === 'element' &&
          Array.isArray(parent.properties.className) &&
          parent.properties.className.some(name => name === 'preview-tight-item' || name === 'preview-task-paragraph');
        const start = child.position?.start.offset ?? (generatedBreakText ? breakEnd
          : generatedListText ? parent.position?.start.offset : undefined);
        const leaf = start === undefined ? undefined : edits?.leaves.get(start);
        const text = generatedBreakText ? { ...child, value } : child;
        if (leaf && (leaf.end === child.position?.end.offset || generatedListText || generatedBreakText) && leaf.text === value) {
          return [{ type: 'element', tagName: 'span', properties: { dataEditableLeaf: leaf.offset },
            children: [text] } satisfies Element];
        }
        return [text];
      }
      if (child.type !== 'element') return [child];
      const start = child.position?.start.offset;
      const position = child.tagName === 'li' && start !== undefined ? edits?.listParagraphs.get(start) : undefined;
      const mapped = visit(position ? { ...child, children: editingChildren(child, position) } : child);
      if (draft?.container?.tagName === child.tagName && draft.container.start === start) {
        if (child.tagName === 'li') mapped.children = [emptyParagraph(draft.offset)];
        else {
          const index = mapped.children.findIndex(node => (node.position?.start.offset ?? -1) >= draft.offset);
          mapped.children.splice(index < 0 ? mapped.children.length : index, 0, emptyParagraph(draft.offset));
        }
      }
      if (start !== undefined && anchorTags.has(child.tagName)) {
        mapped.properties = { ...mapped.properties, dataPreviewAnchor: start + bomOffset };
      }
      return [mapped];
    });
    return { ...parent, children };
  }
  return visit(tree);
}

function blankGapLines(body: string, from: number, to: number): number {
  const gap = body.slice(from, to);
  return /^[\t \r\n]*$/u.test(gap) ? gap.match(/\r\n|[\r\n]/gu)?.length ?? 0 : 0;
}

/** Supplement Markdown block spacing with extra blank lines from the editor. */
export function buildPreviewLayout(tree: Root, body: string, blankOffset?: number): Root {
  const children = [...tree.children];
  if (blankOffset !== undefined) {
    const index = children.findIndex(child => (child.position?.start.offset ?? -1) >= blankOffset);
    children.splice(index < 0 ? children.length : index, 0, emptyParagraph(blankOffset));
  }

  const result: Root['children'] = [];
  let previousEnd: number | undefined;
  for (const child of children) {
    const draft = child.type === 'element' && child.properties.dataEmptyDraft;
    const start = typeof draft === 'number' ? draft : child.position?.start.offset;
    const end = typeof draft === 'number' ? draft : child.position?.end.offset;
    if (start !== undefined && end !== undefined) {
      // The standard block margin already represents one separating blank
      // line. The editable empty paragraph itself represents its source line.
      const lines = blankGapLines(body, previousEnd ?? 0, start) - (previousEnd === undefined ? 0 : 2);
      if (lines > 0) {
        result.push({
          type: 'element', tagName: 'div', children: [],
          properties: { ariaHidden: 'true', className: ['preview-blank-lines'], style: `--preview-blank-lines: ${lines}` },
        });
      }
      previousEnd = end;
    }
    result.push(child);
  }
  return result.length === tree.children.length ? tree : { ...tree, children: result };
}
