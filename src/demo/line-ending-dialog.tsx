import { useEffect, useRef, useState } from 'react';
import type { MarkdownLineEnding, UniformMarkdownLineEnding } from '../core/markdown-source';

const formats = [
  { value: 'lf', label: 'LF', description: '跨平台常用格式' },
  { value: 'crlf', label: 'CRLF', description: 'Windows 常用格式' },
  { value: 'cr', label: 'CR', description: '旧版 Mac 文档格式' },
] as const;

export function LineEndingDialog({ desktop, original, preferred, override, onClose, onApply }: {
  desktop: boolean;
  original: MarkdownLineEnding;
  preferred: UniformMarkdownLineEnding;
  override: UniformMarkdownLineEnding | null;
  onClose: () => void;
  onApply: (lineEnding: UniformMarkdownLineEnding | null) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [lineEnding, setLineEnding] = useState<UniformMarkdownLineEnding | null>(override);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const autoDescription = original === 'mixed' ? `使用出现最多的格式（${preferred.toUpperCase()}）。并列时取最先出现的一种。` :
    original === 'none' ? `新换行使用 ${preferred.toUpperCase()}` : `沿用原文件的 ${preferred.toUpperCase()}`;

  return <dialog className="settings-modal line-ending-dialog" aria-labelledby="line-ending-title"
    aria-describedby="line-ending-description" ref={dialog} onClose={onClose}>
    <header className="modal-head"><h2 id="line-ending-title">保存换行格式</h2></header>
    <form className="settings-section" onSubmit={event => {
      event.preventDefault();
      dialog.current?.close();
      onApply(lineEnding);
    }}>
      <p id="line-ending-description">自动模式会在{desktop ? '保存' : '下载'}已编辑的文档时统一换行。文档未修改时会保留原有换行。
        {desktop ? ' 手动选择仅在保存或另存时生效。' : ' 手动选择仅在下载副本时生效。'}</p>
      <fieldset className="line-ending-options">
        <legend>换行格式</legend>
        <label>
          <input type="radio" name="line-ending" value="auto" aria-label="自动" aria-describedby="line-ending-auto"
            checked={lineEnding === null} onChange={() => setLineEnding(null)} />
          <strong>自动</strong><small id="line-ending-auto">{autoDescription}</small>
        </label>
        {formats.map(format => <label key={format.value}>
          <input type="radio" name="line-ending" value={format.value} aria-label={format.label}
            aria-describedby={`line-ending-${format.value}`} checked={lineEnding === format.value}
            onChange={() => setLineEnding(format.value)} />
          <strong>{format.label}</strong><small id={`line-ending-${format.value}`}>{format.description}</small>
        </label>)}
      </fieldset>
      <div className="dialog-actions">
        <button className="setting-action" type="button" onClick={() => dialog.current?.close()}>取消</button>
        <button className="setting-action" type="submit">应用</button>
      </div>
    </form>
  </dialog>;
}
