import type { MarkdownExtensionContribution, PluginModule } from './contracts.ts';

export const rawHtmlMarkdownExtension: MarkdownExtensionContribution = {
  id: 'org.extendown.markdown.raw-html',
  syntax: 'raw-html',
  label: 'HTML 内容渲染',
  rawHtml: true,
  detect: source => /<\/?[a-z][^>]*>/iu.test(source),
};

export const builtinRawHtmlModule: PluginModule = {
  manifest: {
    schemaVersion: 1,
    id: rawHtmlMarkdownExtension.id,
    name: rawHtmlMarkdownExtension.label,
    version: '1.0.0',
    hostApi: '^1.0.0',
    kind: 'markdown',
    entry: 'builtin/raw-html',
    contributes: [rawHtmlMarkdownExtension.id],
    permissions: [],
    dependencies: {},
  },
  activate(registry) {
    registry.register('markdown', rawHtmlMarkdownExtension);
  },
};
