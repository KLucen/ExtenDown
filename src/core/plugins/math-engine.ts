import type { Element, ElementContent } from 'hast';
import { fromHtml } from 'hast-util-from-html';
import katex from 'katex';

const MATH_TAGS = new Set([
  'math', 'semantics', 'annotation', 'mrow', 'mi', 'mn', 'mo', 'mtext', 'mspace', 'ms', 'mfrac', 'msqrt',
  'mroot', 'msub', 'msup', 'msubsup', 'munder', 'mover', 'munderover', 'mtable', 'mtr', 'mtd', 'mstyle',
  'mpadded', 'mphantom', 'menclose', 'mmultiscripts', 'mprescripts', 'none',
]);
const MATH_PROPERTIES = new Set([
  'display', 'encoding', 'xmlns', 'accent', 'accentunder', 'columnalign', 'columnlines', 'columnspacing',
  'displaystyle', 'fence', 'height', 'depth', 'linethickness', 'lspace', 'mathcolor', 'mathsize', 'mathvariant',
  'maxsize', 'minsize', 'movablelimits', 'notation', 'rowalign', 'rowlines', 'rowspacing', 'rspace',
  'scriptlevel', 'separator', 'stretchy', 'symmetric', 'voffset', 'width',
]);
function mathNode(node: ElementContent): ElementContent | undefined {
  if (node.type === 'text') return { type: 'text', value: node.value };
  if (node.type !== 'element' || !MATH_TAGS.has(node.tagName)) return undefined;
  const properties = Object.fromEntries(Object.entries(node.properties).filter(([name, value]) => {
    if (!MATH_PROPERTIES.has(name.toLowerCase()) || typeof value !== 'string') return false;
    if (name === 'xmlns') return value === 'http://www.w3.org/1998/Math/MathML';
    if (name === 'encoding') return value === 'application/x-tex';
    return /^[\w.,%#+ -]+$/u.test(value);
  }));
  return {
    type: 'element', tagName: node.tagName, properties,
    children: node.children.flatMap(child => mathNode(child) ?? []),
  };
}

const LABELED_ARROWS = new Set(['→', '←', '⇒', '⇐', '↔', '↦', '⟶', '⟵', '⟹', '⟸']);

function isMatrix(node: ElementContent | undefined): boolean {
  return node?.type === 'element' &&
    (node.tagName === 'mtable' || node.children.some(child => isMatrix(child)));
}

function isLabeledArrow(node: ElementContent): node is Element {
  if (node.type !== 'element' || node.tagName !== 'mover') return false;
  const [arrow, label] = node.children;
  return arrow?.type === 'element' && arrow.tagName === 'mo' &&
    LABELED_ARROWS.has(arrow.children.map(child => child.type === 'text' ? child.value : '').join('')) &&
    label?.type === 'element' && label.tagName === 'mpadded';
}

function spaceLabeledMatrixArrows(node: Element): Element {
  const children = node.children.map(child =>
    child.type === 'element' ? spaceLabeledMatrixArrows(child) : child);
  if (node.tagName !== 'mrow') return { ...node, children };

  const spaced: ElementContent[] = [];
  for (let index = 0; index < children.length; index++) {
    const child = children[index];
    if (!isLabeledArrow(child)) {
      spaced.push(child);
      continue;
    }
    if (isMatrix(children[index - 1])) {
      spaced.push({ type: 'element', tagName: 'mspace', properties: { width: '1em' }, children: [] });
    }
    spaced.push(child);
    if (isMatrix(children[index + 1])) {
      spaced.push({ type: 'element', tagName: 'mspace', properties: { width: '1em' }, children: [] });
    }
  }
  return { ...node, children: spaced };
}

export function renderMath(source: string, displayMode: boolean): Element | undefined {
  try {
    const markup = katex.renderToString(source, {
      output: 'mathml', displayMode, throwOnError: true, trust: false, strict: 'ignore',
    });
    // KaTeX wraps its MathML in a span. Only transfer the independently
    // allowlisted MathML subtree. Source HTML never goes through this step.
    const wrapper = fromHtml(markup, { fragment: true }).children[0];
    const math = wrapper?.type === 'element' && wrapper.children.find(
      (child): child is Element => child.type === 'element' && child.tagName === 'math',
    );
    const safe = math ? mathNode(math) : undefined;
    return safe?.type === 'element' ? spaceLabeledMatrixArrows(safe) : undefined;
  } catch {
    return undefined;
  }
}
