import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { previewRenderedLayout } from '../core/export/raster-export.ts';
import {
  exportFilename, exportHtmlPage, prepareExportContent, saveExportArtifact,
  type DocumentSnapshot, type ExportContent, type ExportFormat, type ExportOptions,
} from '../core/export/index.ts';
import './export-dialog.css';

const FORMATS: readonly ExportFormat[] = ['html', 'pdf', 'png', 'jpg'];
const FORMAT_DESCRIPTIONS: Record<ExportFormat, string> = {
  html: '可在浏览器离线打开的网页。',
  pdf: '适合分享和打印的分页文档。',
  png: '保留细节的无损图片。',
  jpg: '体积较小的压缩图片。',
};
type RenderedLayout = Awaited<ReturnType<typeof previewRenderedLayout>>;

interface ExportDialogProps {
  readonly snapshot: DocumentSnapshot;
  readonly formats?: readonly ExportFormat[];
  readonly onClose: () => void;
  readonly onSaved: (result: string) => void;
}

export function ExportDialog({ snapshot, formats = FORMATS, onClose, onSaved }: ExportDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const formatHintId = useId();
  const previewTitleId = useId();
  const [selectedFormat, setFormat] = useState<ExportFormat>(formats[0] ?? 'html');
  const format = formats.includes(selectedFormat) ? selectedFormat : formats[0];
  const imageFormat = format === 'png' || format === 'jpg';
  const showTitle = format === 'html' || format === 'pdf';
  const [title, setTitle] = useState('');
  const [background, setBackground] = useState('#ffffff');
  const [scale, setScale] = useState(2);
  const [paper, setPaper] = useState<NonNullable<ExportOptions['paper']>>('a4');
  const [orientation, setOrientation] = useState<NonNullable<ExportOptions['orientation']>>('portrait');
  const [marginMm, setMarginMm] = useState(12);
  const [splitImages, setSplitImages] = useState(false);
  const [preparation, setPreparation] = useState<{ snapshot: DocumentSnapshot; content: ExportContent } | null>(null);
  const prepared = preparation?.snapshot === snapshot ? preparation.content : null;
  const [busy, setBusy] = useState(false);
  const job = useRef<AbortController | null>(null);
  const [saving, setSaving] = useState(false);
  const [progress, setProgress] = useState<{ completed: number; total: number }>();
  const [error, setError] = useState('');
  const [previewError, setPreviewError] = useState('');
  const filename = format && exportFilename(snapshot.name, format) + (imageFormat && splitImages ? '.zip' : '');
  const hasContent = Boolean(prepared?.body.trim());
  const options = useMemo(() => ({ title, background, scale, paper, orientation, marginMm, splitImages }),
    [title, background, scale, paper, orientation, marginMm, splitImages]);
  const [rendered, setRendered] = useState<{
    format: Exclude<ExportFormat, 'html'>; content: ExportContent; options: typeof options; layout: RenderedLayout;
  }>();
  const layout = rendered && rendered.format === format && rendered.content === prepared && rendered.options === options
    ? rendered.layout : undefined;
  const [requestedPage, setRequestedPage] = useState(0);
  const currentPage = layout ? Math.min(requestedPage, layout.pages.length - 1) : 0;
  const [pageImage, setPageImage] = useState<{ layout: RenderedLayout; index: number; url: string }>();
  const paged = format === 'pdf' || (imageFormat && splitImages);
  const pageLabel = format === 'pdf' ? '页' : '段';

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    return () => {
      job.current?.abort();
      dialog.close();
    };
  }, []);

  useEffect(() => {
    let active = true;
    setError('');
    void prepareExportContent(snapshot).then(
      content => { if (active) setPreparation({ snapshot, content }); },
      failure => { if (active) setError(failure instanceof Error ? failure.message : '无法准备导出内容。'); },
    );
    return () => { active = false; };
  }, [snapshot]);

  const preview = useMemo(() =>
    format === 'html' && prepared && hasContent ? exportHtmlPage(prepared, { title, background }, true) : '',
  [format, prepared, hasContent, title, background]);

  useEffect(() => {
    setPreviewError('');
    if (!format || format === 'html' || !prepared || !hasContent || busy) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void import('../core/export/raster-export.ts')
        .then(module => module.previewRenderedLayout(format, prepared, options, controller.signal))
        .then(result => {
          if (!controller.signal.aborted) setRendered({ format, content: prepared, options, layout: result });
        }, failure => {
          if (!controller.signal.aborted) setPreviewError(failure instanceof Error ? failure.message : '无法准备导出预览。');
        });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [format, prepared, hasContent, options, busy]);

  useEffect(() => {
    if (!layout) return;
    setPreviewError('');
    const controller = new AbortController();
    let url: string | undefined;
    void import('../core/export/raster-export.ts')
      .then(module => module.previewRenderedPage(layout, currentPage, controller.signal))
      .then(blob => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setPageImage({ layout, index: currentPage, url });
      }, failure => {
        if (!controller.signal.aborted) setPreviewError(failure instanceof Error ? failure.message : '无法显示导出预览。');
      });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [layout, currentPage]);

  function close() {
    ref.current?.close();
    onClose();
  }

  function cancel() {
    if (saving) return;
    if (job.current) job.current.abort();
    else close();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!prepared || job.current || !format) return;
    const controller = new AbortController();
    job.current = controller;
    setBusy(true);
    setProgress(undefined);
    setError('');
    try {
      const artifact = format === 'html'
        ? (await import('../core/export/save-html-export.ts')).exportPreparedHtml(snapshot, prepared, options)
        : await (await import('../core/export/raster-export.ts')).exportRendered(format, snapshot, options, prepared, {
          signal: controller.signal, onPage: (completed, total) => setProgress({ completed, total }),
        });
      controller.signal.throwIfAborted();
      setSaving(true);
      const result = await saveExportArtifact(artifact);
      if (result) {
        onSaved(result);
        close();
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(failure instanceof Error ? failure.message : typeof failure === 'string' ? failure : '无法导出文件。');
      }
    } finally {
      job.current = null;
      setSaving(false);
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} className="export-dialog" aria-labelledby={headingId}
      onCancel={event => { event.preventDefault(); cancel(); }}>
      <form className="export-form" onSubmit={save}>
        <header className="export-header">
          <h2 id={headingId}>导出文档</h2>
          <button type="button" className="export-close" aria-label="关闭导出" disabled={busy} onClick={close}>×</button>
        </header>
        <div className="export-workspace">
          <div className="export-options">
            <fieldset className="export-format" disabled={busy} aria-describedby={formatHintId}>
              <legend>导出格式</legend>
              {format && <div className="export-format-choices">
                {formats.map(item => <label key={item}>
                  <input name="format" type="radio" value={item} checked={item === format} onChange={() => {
                    setFormat(item);
                    setRequestedPage(0);
                  }} />
                  <span>{item.toUpperCase()}</span>
                </label>)}
              </div>}
              <p id={formatHintId}>{format ? FORMAT_DESCRIPTIONS[format] : '请在「设置 → 插件」启用导出组件。'}</p>
            </fieldset>
            {format && <fieldset className="export-fields" disabled={busy} aria-label="导出设置">
              {showTitle && <label className="export-field export-field-wide">文档标题
                <input value={title} placeholder={prepared?.title} maxLength={200} onChange={event => setTitle(event.target.value)} />
              </label>}
              <label className="export-field">背景颜色
                <span className="export-color">
                  <input type="color" value={background} onChange={event => setBackground(event.target.value)} />
                  <span aria-hidden="true">{background.toUpperCase()}</span>
                </span>
              </label>
              {format !== 'html' && <label className="export-field">清晰度
                <select value={scale} onChange={event => setScale(Number(event.target.value))}>
                  <option value={1}>标准 · 1×</option>
                  <option value={2}>高清 · 2×</option>
                </select>
              </label>}
              {format === 'pdf' && <>
                <label className="export-field">纸张
                  <select value={paper} onChange={event => setPaper(event.target.value as typeof paper)}>
                    <option value="a4">A4</option>
                    <option value="letter">Letter</option>
                  </select>
                </label>
                <label className="export-field">方向
                  <select value={orientation} onChange={event => setOrientation(event.target.value as typeof orientation)}>
                    <option value="portrait">纵向</option>
                    <option value="landscape">横向</option>
                  </select>
                </label>
                <label className="export-field">页边距（mm）
                  <input type="number" value={marginMm} min={5} max={35} required onChange={event => setMarginMm(Number(event.target.value))} />
                </label>
              </>}
              {imageFormat && <label className="export-checkbox export-field-wide">
                <input type="checkbox" checked={splitImages} onChange={event => {
                  setSplitImages(event.target.checked);
                  setRequestedPage(0);
                }} />
                分段图片（ZIP）
              </label>}
            </fieldset>}
          </div>
          <section className="export-preview" aria-labelledby={previewTitleId}>
            <div className="export-preview-heading">
              <h3 id={previewTitleId}>{format === 'pdf' ? '分页预览' : imageFormat ? (splitImages ? '分段预览' : '图片预览') : '内容预览'}</h3>
              {paged && layout && <div className="export-pages">
                <button type="button" disabled={busy || currentPage === 0} onClick={() => setRequestedPage(currentPage - 1)}>上一{pageLabel}</button>
                <span role="status">{currentPage + 1} / {layout.pages.length}</span>
                <button type="button" disabled={busy || currentPage + 1 === layout.pages.length} onClick={() => setRequestedPage(currentPage + 1)}>下一{pageLabel}</button>
              </div>}
            </div>
            <div className={format === 'pdf' || imageFormat ? 'export-paper export-paper-paged' : 'export-paper'}>
              {layout && pageImage?.layout === layout && pageImage.index === currentPage
                ? <div className="export-page" style={layout.kind === 'pdf' ? { aspectRatio: `${layout.widthMm} / ${layout.heightMm}`,
                  padding: `${layout.margin / layout.widthMm * 100}%`, background: layout.background } : undefined}>
                  <img src={pageImage.url} alt={paged ? `第 ${currentPage + 1} ${pageLabel}排版` : '图片排版'} />
                </div>
                : preview ? <iframe className="export-frame" title="导出内容预览" sandbox="" srcDoc={preview} /> :
                <div className="export-preview-placeholder">
                  {previewError ? <p role="alert">{previewError}</p> :
                    prepared && !hasContent ? <p>当前文档没有可预览的内容</p> :
                      error ? <p>预览不可用</p> : <p role="status">正在准备预览…</p>}
                </div>}
            </div>
          </section>
        </div>
        {error && <p role="alert" className="export-error">{error}</p>}
        <footer className="export-footer">
          <span className="export-filename" title={filename || undefined}>{filename}</span>
          <div className="export-actions">
            <button type="button" className="export-cancel" disabled={saving} onClick={cancel}>{busy ? '取消导出' : '取消'}</button>
            <button type="submit" className="export-submit" disabled={busy || !prepared || !format}>
              {saving ? '正在保存…' : busy ? progress ? `已生成 ${progress.completed} / ${progress.total}` : '正在排版…' :
                format ? '导出 ' + format.toUpperCase() : '导出'}
            </button>
          </div>
        </footer>
      </form>
    </dialog>
  );
}
