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
    return safe?.type === 'element' ? safe : undefined;
  } catch {
    return undefined;
  }
}
