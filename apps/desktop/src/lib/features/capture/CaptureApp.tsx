import { ToastMessage } from '../../components/toast';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { listen } from '@tauri-apps/api/event';
import { commands } from '../../ipc/bindings';
import { beginSave, canSubmit, classifyKey, initialCaptureState, saveFailed, saveSucceeded, setText } from './captureInput';
import './CaptureApp.css';

export default function CaptureApp() {
  const [capture, setCapture] = useState(initialCaptureState);
  const input = useRef<HTMLTextAreaElement>(null);
  const generation = useRef(0);

  useEffect(() => {
    let frame: number;
    function reset() {
      generation.current++;
      setCapture(initialCaptureState());
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => input.current?.focus());
    }
    reset();
    const subscription = listen('capture-shown', reset);
    return () => {
      generation.current++;
      cancelAnimationFrame(frame);
      void subscription.then(unlisten => unlisten());
    };
  }, []);

  useEffect(() => {
    if (capture.status !== 'saved') return;
    const timer = setTimeout(() => void commands.hideCapture(), 650);
    return () => clearTimeout(timer);
  }, [capture.status]);

  async function submit() {
    if (capture.status === 'saved' || !canSubmit(capture)) return;
    const request = ++generation.current;
    setCapture(beginSave(capture));
    try {
      const result = await commands.captureNote(capture.text, '');
      if (generation.current !== request) return;
      setCapture(result.status === 'ok' ? saveSucceeded(capture) : saveFailed(capture, result.error.message));
    } catch (error) {
      if (generation.current === request) {
        setCapture(saveFailed(capture, error instanceof Error ? error.message : String(error)));
      }
    }
  }

  function handleKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    const intent = classifyKey(event.nativeEvent);
    if (intent === 'cancel') {
      event.preventDefault();
      generation.current++;
      void commands.hideCapture();
    } else if (intent === 'save') {
      event.preventDefault();
      void submit();
    }
  }

  return (
    <main className="capture" data-status={capture.status}>
      <label htmlFor="capture-input">快速捕获</label>
      <textarea id="capture-input" ref={input} placeholder="记下一点什么…"
        value={capture.text} spellCheck={false}
        readOnly={capture.status === 'saving' || capture.status === 'saved'}
        onChange={event => setCapture(setText(capture, event.currentTarget.value))}
        onKeyDown={handleKey} />
      <footer>Enter 保存 · Shift+Enter 换行 · Esc 取消</footer>
      <ToastMessage key={generation.current} scoped message={capture.error} tone="error" />
      <ToastMessage scoped message={capture.status === 'saved' ? '已保存' : null} tone="success" />
      <ToastMessage busy message={capture.status === 'saving' ? '保存中…' : null} />
    </main>
  );
}
