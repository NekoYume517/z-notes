/**
 * Top-bar AI assistant toggle. Subscribes to the AI panel store directly so
 * clicking it does not re-render AppShell / the editor tree.
 */
import { memo } from 'react';
import Glyph from '../../design/Glyph';
import { useStore } from '../../stores/externalStore';
import type { AiPanelStore } from './aiPanelStore';

export const AiToggleButton = memo(function AiToggleButton({ store }: { store: AiPanelStore }) {
  useStore(store);
  return (
    <button
      className="tool"
      title={store.open ? '收起 AI 助手' : '打开 AI 助手'}
      aria-label="AI 助手"
      aria-pressed={store.open}
      onClick={() => store.toggle()}
    >
      <Glyph name="ai" />
    </button>
  );
});

export default AiToggleButton;
