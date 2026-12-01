import type { Root } from 'hast';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize from 'rehype-sanitize';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';
import { readingSanitizeSchema, rehypeReadingHtmlPolicy, remarkReadingDangerousHtmlPolicy } from './markdown-reading.ts';
import type { MarkdownSnapshot } from './markdown-snapshot.ts';

// Same order as the reading pipeline: reject containers before HTML5 parsing,
// then enforce the element and attribute policies. Never split the source.
function createProcessor(allowRawHtml: boolean) {
  return unified()
    .use(remarkReadingDangerousHtmlPolicy, { allowRawHtml })
    .use(remarkRehype, {
      allowDangerousHtml: true,
      clobberPrefix: 'extendown:note-',
      footnoteLabel: '脚注',
      footnoteLabelProperties: { className: [] },
      footnoteBackLabel: (reference, occurrence) => '返回脚注 ' + (reference + 1) + ' 的引用 ' + occurrence,
    })
    .use(rehypeRaw)
    .use(rehypeReadingHtmlPolicy, { allowRawHtml })
    .use(rehypeSanitize, readingSanitizeSchema);
}

const processors = [createProcessor(false), createProcessor(true)];

/** A disposable, cloneable display projection; never a persisted content model. */
export function readingRenderFromSnapshot(snapshot: MarkdownSnapshot, allowRawHtml = false): Root {
  // The HTML policy mutates MDAST. Other source/anchor consumers own a read-only snapshot.
  return processors[Number(allowRawHtml)].runSync(structuredClone(snapshot.root), snapshot.body) as Root;
}
