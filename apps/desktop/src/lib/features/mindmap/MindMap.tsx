import { showToast } from '../../components/toast';
import { useEffect, useRef, useState } from 'react';
import { detectNoteMode, fromNote } from './fromNote';
import { toNote } from './toNote';
import { buildThemeConfig } from './theme';
import type { MindMapInstance } from './types';
import './MindMap.css';

interface Props {
  markdown: string;
  readonly?: boolean;
  onchange?: (text: string) => void;
}

function theme() {
  const style = getComputedStyle(document.documentElement);
  const read = (name: string, fallback: string) => style.getPropertyValue('--' + name).trim() || fallback;
  return buildThemeConfig({
    background: read('bg','#fafafa'), surface: read('bg-card','#fff'),
    text: read('text','#171717'), textMuted: read('text-muted','#555'),
    accent: read('accent','#191919'), accentContrast: read('on-accent','#fff'),
    border: read('border','#ddd'), line: read('border-strong','#aaa'),
  });
}

export default function MindMap({ markdown, readonly = false, onchange }: Props) {
  const canvas = useRef<HTMLDivElement>(null);
  const instance = useRef<MindMapInstance | null>(null);
  const current = useRef(markdown);
  const emit = useRef(onchange);
  const last = useRef('');
  const [status, setStatus] = useState('loading');
  const [error, setError] = useState('');
  emit.current = onchange;

  useEffect(() => {
    let disposed = false;
    async function boot() {
      const [core, ...plugins] = await Promise.all([
        import('simple-mind-map'), import('simple-mind-map/src/plugins/Export.js'),
        import('simple-mind-map/src/plugins/Drag.js'), import('simple-mind-map/src/plugins/KeyboardNavigation.js'),
        import('simple-mind-map/src/plugins/Select.js'),
      ]);
      if (disposed || !canvas.current) return;
      const MapView = core.default;
      for (const plugin of plugins) MapView.usePlugin(plugin.default);
      const name = 'znotes-' + (document.documentElement.dataset.theme || 'light');
      MapView.defineTheme(name, theme());
      const map: MindMapInstance = new MapView({
        el: canvas.current, data: fromNote(current.current), theme: name, layout: 'mindMap', readonly: readonly,
      });
      instance.current = map;
      const serialize = () => toNote(map.getData(false), { style: detectNoteMode(current.current) });
      last.current = serialize();
      map.on('data_change', () => {
        if (disposed || readonly) return;
        const text = serialize();
        if (text === last.current) return;
        last.current = current.current = text;
        emit.current?.(text);
      });
      setStatus('ready');
    }
    void boot().catch(reason => {
      if (!disposed) { setError(String(reason)); setStatus('error'); }
    });
    return () => {
      disposed = true;
      instance.current?.destroy();
      instance.current = null;
    };
  }, [readonly]);

  useEffect(() => {
    if (markdown === current.current) return;
    current.current = markdown;
    if (!instance.current) return;
    const tree = fromNote(markdown);
    last.current = toNote(tree, { style: detectNoteMode(markdown) });
    instance.current.setData(tree);
  }, [markdown]);

  return <section className="mindmap" data-status={status}>
    <header><span>{status === 'loading' ? '正在加载思维导图…' : '思维导图'}</span>
      {(['png','svg'] as const).map(type => <button key={type} disabled={status !== 'ready'}
        onClick={() => void instance.current?.export(type, true, 'mindmap.' + type).catch(reason => showToast(String(reason), 'error'))}>
        导出 {type.toUpperCase()}
      </button>)}
    </header>
    {error && <p role="alert">{status === 'error' && '思维导图加载失败，原笔记内容不受影响。'}{error}</p>}
    <div className="mindmap-canvas" ref={canvas} />
  </section>;
}
