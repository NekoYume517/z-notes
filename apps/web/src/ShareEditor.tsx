import { useMemo } from 'react';
import { Editor, editorDocToMarkdown, markdownToEditorDoc } from '../../desktop/src/lib/features/editor/host';

interface Props {
  initial: string;
  onChange: (value: string) => void;
}

export default function ShareEditor({ initial, onChange }: Props) {
  const doc = useMemo(() => markdownToEditorDoc(initial).doc, [initial]);
  return (
    <Editor
      key={initial}
      initialDoc={doc}
      ariaLabel="笔记正文"
      onchange={(next) => onChange(editorDocToMarkdown(next).markdown)}
    />
  );
}
