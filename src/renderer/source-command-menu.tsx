import { useEffect, useLayoutEffect, useRef } from 'react';
import {
  EDITOR_COMMANDS, EDITOR_FORMATTING_ACTIONS, shortcutLabel, type EditorCommandId, type EditorFormattingActionId,
  type EditorSelection, type ShortcutOverrides,
} from '../core/editor-commands.ts';

interface Point { readonly x: number; readonly y: number }
export interface SourceMenuPosition extends Point {
  readonly block?: { readonly name: '代码块' | '表格'; readonly selection: EditorSelection };
}

const groups = [
  ['剪贴板', ['edit.cut', 'edit.copy', 'edit.paste']],
  ['格式', ['format.bold', 'format.italic', 'format.underline', 'format.strike', 'format.highlight', 'format.inline-code', 'format.link']],
  ['段落', ['paragraph.heading', 'paragraph.quote', 'paragraph.bullet', 'paragraph.task']],
  ['插入', ['insert.code', 'insert.table', 'insert.math', 'insert.mermaid']],
] as const;

interface MenuAction {
  readonly label: string;
  readonly run: () => void;
}

export function SelectionCommandMenu({ position, label, shortcuts, isEnabled, onCommand, onClose, extraActions = [] }: {
  readonly position: Point;
  readonly label: string;
  readonly shortcuts: ShortcutOverrides;
  readonly isEnabled: (id: EditorCommandId) => boolean;
  readonly onCommand: (id: EditorCommandId) => void;
  readonly onClose: (restoreFocus: boolean) => void;
  readonly extraActions?: readonly MenuAction[];
}) {
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    const { width, height } = element.getBoundingClientRect();
    element.style.left = `${Math.max(6, Math.min(position.x, window.innerWidth - width - 6))}px`;
    element.style.top = `${Math.max(6, Math.min(position.y, window.innerHeight - height - 6))}px`;
    (element.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? element).focus({ preventScroll: true });
  }, [position]);
  useEffect(() => {
    function outside(event: Event) {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) onClose(false);
    }
    function resize() { onClose(false); }
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('resize', resize);
    window.addEventListener('scroll', outside, true);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('resize', resize);
      window.removeEventListener('scroll', outside, true);
    };
  }, [onClose]);

  const mac = /Macintosh|Mac OS X/u.test(navigator.userAgent);
  return <div ref={menu} className="source-command-menu" role="menu" aria-label={label} tabIndex={-1}
    onContextMenu={event => event.preventDefault()} onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape' || event.key === 'Tab') {
        event.preventDefault(); event.stopPropagation(); onClose(true); return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const buttons = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
      if (!buttons.length) return;
      event.preventDefault();
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next].focus();
    }}>
    {extraActions.length > 0 && <div role="group" aria-label="文档操作">
      {extraActions.map(action => <button type="button" role="menuitem" tabIndex={-1} key={action.label}
        onClick={() => { onClose(true); action.run(); }}>{action.label}</button>)}
    </div>}
    {groups.map(([label, ids]) => <div role="group" key={label} aria-label={label}>
      <small aria-hidden="true">{label}</small>
      {ids.map(id => <button type="button" role="menuitem" key={id} tabIndex={-1}
        disabled={!isEnabled(id)} onClick={() => { onClose(true); onCommand(id); }}>
        {EDITOR_COMMANDS[id].label}<kbd>{shortcutLabel(EDITOR_COMMANDS[id], shortcuts, mac)}</kbd>
      </button>)}
    </div>)}
  </div>;
}

export function SourceCommandMenu({ position, selection, readOnly, shortcuts, onCommand, onBlock, onClose }: {
  readonly position: SourceMenuPosition;
  readonly selection: EditorSelection;
  readonly readOnly: boolean;
  readonly shortcuts: ShortcutOverrides;
  readonly onCommand: (id: EditorCommandId) => void;
  readonly onBlock: (selection: EditorSelection, copy: boolean) => void;
  readonly onClose: (restoreFocus: boolean) => void;
}) {
  const { block } = position;
  const empty = selection.start === selection.end;
  return <SelectionCommandMenu position={position} label="源码编辑操作" shortcuts={shortcuts}
    isEnabled={id => id === 'edit.copy' ? !empty : !readOnly && (id !== 'edit.cut' || !empty)}
    onCommand={onCommand} onClose={onClose} extraActions={block && [
      { label: `选择${block.name}`, run: () => onBlock(block.selection, false) },
      { label: `复制${block.name}源码`, run: () => onBlock(block.selection, true) },
    ]} />;
}

export function FormattingToolbar({ formattingToolbar, disabled, preserveSelection, onCommand }: {
  readonly onCommand: (id: EditorFormattingActionId) => void;
  readonly formattingToolbar: readonly EditorFormattingActionId[];
  readonly disabled: boolean;
  readonly preserveSelection: boolean;
}) {
  return <div className="formatting-toolbar" role="toolbar" aria-label="正文格式工具栏"
    onPointerDown={event => { if (preserveSelection) event.preventDefault(); }}>
    {formattingToolbar.map(id => {
      const action = EDITOR_FORMATTING_ACTIONS[id];
      return <button type="button" key={id} aria-label={action.label} title={action.label}
        disabled={disabled} onClick={() => onCommand(id)}>{action.glyph}</button>;
    })}
  </div>;
}
