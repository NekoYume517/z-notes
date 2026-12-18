import { useLayoutEffect, useRef } from 'react';
import './ImportPickerDialog.css';

/** The two native pickers an import can start: a folder, or one/more .md files. */
export type ImportPickKind = 'folder' | 'files';

interface Props {
  /** Destination folder title shown in the copy (`默认` / a folder name). */
  destination: string;
  onpick: (kind: ImportPickKind) => void;
  oncancel: () => void;
}

/**
 * Small in-app chooser shown before opening a native dialog for import.
 *
 * The OS dialog cannot mix "pick a folder" and "pick files" in one window, so
 * this asks which one to open; the actual file / folder selection is always
 * the system picker.
 */
export default function ImportPickerDialog({ destination, onpick, oncancel }: Props) {
  const modal = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const el = modal.current!;
    if (typeof el.showModal === 'function') el.showModal();
    return () => {
      if (typeof el.close === 'function') el.close();
    };
  }, []);

  return (
    <dialog
      className="import-picker-dialog"
      aria-labelledby="import-picker-title"
      ref={modal}
      onCancel={(event) => {
        event.preventDefault();
        oncancel();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) oncancel();
      }}
    >
      <div className="import-picker-body">
        <header>
          <h2 id="import-picker-title">导入到「{destination}」</h2>
          <button type="button" aria-label="关闭" onClick={oncancel}>
            ×
          </button>
        </header>
        <p className="import-picker-hint">
          选择要从哪里导入：一个文件夹（Markdown 目录或 Docmost 导出包），或一个、多个 Markdown 笔记文件。
        </p>
        <div className="import-picker-options">
          <button type="button" className="import-picker-option" data-kind="folder" onClick={() => onpick('folder')}>
            <strong>选择文件夹…</strong>
            <span>导入文件夹里的全部 Markdown 笔记；Docmost 导出包（文件夹或 .zip）也行</span>
          </button>
          <button type="button" className="import-picker-option" data-kind="files" onClick={() => onpick('files')}>
            <strong>选择文件…</strong>
            <span>导入一个或多个 .md 文件，直接放进目标文件夹</span>
          </button>
        </div>
        <footer>
          <button type="button" onClick={oncancel}>
            取消
          </button>
        </footer>
      </div>
    </dialog>
  );
}
