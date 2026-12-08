# 代码来源

MerMarkd 源版本

`3db65301bd063a35844263c7199ac7ee5a852e3c`

下列 22 项来自该 Git 提交。初次引入时已逐项比对，部分文件采用 Windows 检出的 CRLF。后续版本在此基础上继续维护。

- `src/core/editor-text.ts`
- `src/core/markdown-reading.ts`
- `src/core/markdown-snapshot.ts`
- `src/core/markdown-source.ts`
- `src/core/reader-edit.ts`
- `src/core/reader-navigation.ts`
- `src/core/reading-render.ts`
- `src/core/sections.ts`
- `src/core/selection-map.ts`
- `src/core/source-outline.ts`
- `src/core/visible-text-search.ts`
- `src/renderer/prepared-reading-plugin.ts`
- `src/renderer/reader-edit-session.ts`
- `src/renderer/reader-editable-block.tsx`
- `src/renderer/reader-markdown.tsx`
- `src/renderer/reader-search.ts`
- `src/renderer/source-surface.tsx`
- `src/renderer/use-reader-search.ts`
- `tests/core/editor-text.test.ts`
- `tests/core/markdown-source.test.ts`
- `tests/core/reader-edit.test.ts`
- `tests/renderer/reader-edit-session.test.mjs`

独立复用包新增的前端和测试文件如下。

- `src/core/preview-projection.ts`
- `src/demo/main.tsx`
- `src/demo/style.css`
- `src/renderer/markdown-preview.tsx`
- `tests/reader-preview-core.test.mjs`

Tauri 宿主、图标、配置、锁文件和文档为本复用包整理。原仓库使用 UNLICENSED 标记，各第三方依赖按其各自许可使用。
