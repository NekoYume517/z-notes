import { useEffect, useRef, useState } from 'react';
import type { SourceEditorHandle } from './codemirror';
import type { SourceIssue } from './convert';
import { loadSourceEditor } from './lazy';
import './SourceEditor.css';

interface Props {
  value: string;
  ariaLabel?: string;
  readonly?: boolean;
  issues?: readonly SourceIssue[];
  oninput?: (value: string) => void;
}

export default function SourceEditor({ value, ariaLabel = 'Markdown 源码', readonly = false, issues = [], oninput }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<SourceEditorHandle | undefined>(undefined);
  const props = useRef({ value, readonly, oninput, ariaLabel });
  props.current = { value, readonly, oninput, ariaLabel };
  const [failed, fail] = useState(false);

  useEffect(() => {
    let disposed = false;
    void loadSourceEditor().then(runtime => {
      if (disposed || !host.current) return;
      editor.current = runtime.createSourceEditor(host.current, {
        doc: props.current.value, readOnly: props.current.readonly, ariaLabel: props.current.ariaLabel,
        onChange: next => props.current.oninput?.(next),
      });
      editor.current.focus();
    }).catch(() => { if (!disposed) fail(true); });
    return () => {
      disposed = true;
      editor.current?.destroy();
      editor.current = undefined;
    };
  }, []);
  useEffect(() => editor.current?.setDoc(value), [value]);
  useEffect(() => editor.current?.setReadOnly(readonly), [readonly]);

  return <section className="source-editor" aria-label={ariaLabel}>
    <div className="source-host" ref={host} />
    {failed && <p role="alert">源码编辑器加载失败，请重新打开源码模式。</p>}
    {!!issues.length && <p role="status">{issues.some(issue => issue.kind === 'lossy_roundtrip') ?
      '部分结构无法逐字转换，已保留原始文本。未修改时切回富文本不会改写原文。' :
      '以下内容将以文本形式保留：' + [...new Set(issues.map(issue => issue.name))].join('、')}</p>}
  </section>;
}
