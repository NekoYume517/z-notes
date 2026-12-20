import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent,
} from 'react';
import Glyph from '../../design/Glyph';
import type { IconName } from '../../design/icon/icons';
import type { PreferencesDto_Serialize } from '../../ipc/bindings';
import { aiApi, describeAiError, type AiApi, type AiEventPayload } from './aiApi';
import {
  applyAiEvent,
  chatHistoryFor,
  formatTurnUsage,
  MAX_HISTORY_IMAGES,
  newAiId,
  withUserTurn,
  type AiCompactionMeta,
  type AiConversation,
  type AiMessage,
  type AiPart,
  type AiToolPart,
} from './aiChatModel';
import {
  addConversation,
  loadConversations,
  removeConversation,
  replaceConversation,
  saveConversations,
  type AiConversationState,
  type ConversationStorage,
} from './aiConversations';
import { isNearBottom, prefersReducedMotion, scrollMessagesToBottom } from './aiScroll';
import {
  AI_IMAGE_ACCEPT,
  AI_MAX_IMAGES,
  clipboardImageFiles,
  droppedFiles,
  droppedImageFiles,
  prepareImageFile,
  type AiImage,
} from './aiImages';
import { contextUsageFor, type AiContextUsage } from './aiContextUsage';
import {
  AI_AUTO_COMPACT_RATIO,
  AI_COMPACTION_MAX_CHARS,
  applyCompaction,
  buildCompactionTranscript,
  compactionFailureNotice,
  planCompaction,
  shouldAutoCompact,
} from './aiCompaction';
import {
  AI_FALLBACK_VIEWPORT_HEIGHT,
  AI_MESSAGE_GAP,
  AI_PART_GAP,
  AI_PART_OVERSCAN,
  AI_WINDOW_OVERSCAN,
  computeVirtualWindow,
  estimateMessageHeight,
  estimatePartHeight,
  partKeyFor,
  shouldVirtualizeMessages,
  shouldVirtualizeParts,
  type VirtualWindow,
} from './aiVirtual';
import AiMarkdown, { AiRenderActiveContext } from './AiMarkdown';
import './AiPanel.css';

export interface AiPanelProps {
  api?: AiApi;
  /** Note currently open in the editor (id + title), or null. */
  activeNote?: { id: number; title: string } | null;
  /** Provider for the editor's current Markdown (unsaved edits included). */
  getNoteMarkdown?: () => string | null;
  onClose?: () => void;
  onOpenSettings?: () => void;
  /** Called when an AI tool mutated/created notes, so the shell can refresh. */
  onNotesMutated?: (noteIds: number[]) => void | Promise<void>;
  /** Incremented when synced preferences changed; reloads the config chip. */
  revision?: number;
  /** Injectable conversation storage (tests). */
  storage?: ConversationStorage | null;
  /** Whether the AI column is currently visible (opening scrolls to bottom). */
  open?: boolean;
}

const SUGGESTIONS = ['总结当前笔记', '检索笔记库中的相关内容', '帮我新建一篇笔记'];

const TOOL_ICONS: Record<string, IconName> = {
  list_folders: 'folder',
  list_notes: 'file',
  search_notes: 'search',
  search_note: 'search',
  get_note_outline: 'tree',
  read_note: 'file',
  create_note: 'file-add',
  update_note: 'replace',
  edit_note: 'replace',
  replace_in_note: 'replace',
  view_note_image: 'image',
  run_javascript: 'codeblock',
};

/** rAF coalescing helper that also works in jsdom (no rAF). */
function scheduleFrame(callback: () => void): () => void {
  if (typeof requestAnimationFrame === 'function') {
    const id = requestAnimationFrame(() => callback());
    return () => cancelAnimationFrame(id);
  }
  const id = setTimeout(callback, 16);
  return () => clearTimeout(id);
}

/** Preview arguments without serialising megabytes of tool input. */
function previewArguments(args: unknown): string {
  if (args == null) return '';
  try {
    let text: string;
    if (typeof args === 'string') {
      text = args;
    } else if (typeof args === 'object' && !Array.isArray(args)) {
      const capped: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
        if (typeof value === 'string' && value.length > 160) {
          capped[key] = `${value.slice(0, 160)}…`;
        } else {
          capped[key] = value;
        }
      }
      text = JSON.stringify(capped);
    } else {
      text = JSON.stringify(args);
    }
    if (typeof text !== 'string') return '';
    // Only decode the first slice so huge inputs stay O(1).
    const chars = Array.from(text.slice(0, 320));
    return chars.length > 80 ? `${chars.slice(0, 80).join('')}…` : chars.join('');
  } catch {
    return '';
  }
}

/** Pretty-printed tool arguments for the expandable details panel (capped). */
function detailArguments(args: unknown): string {
  if (args == null) return '';
  try {
    const text = JSON.stringify(args, null, 2);
    if (typeof text !== 'string') return '';
    return text.length > 1600 ? `${text.slice(0, 1600)}…` : text;
  } catch {
    return '';
  }
}

const AiToolCard = memo(function AiToolCard({
  tool,
  partKey,
}: {
  tool: AiToolPart;
  partKey?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const statusText = tool.status === 'running' ? '执行中…' : tool.status === 'done' ? '完成' : '失败';
  const detailArgs = expanded ? detailArguments(tool.arguments) : '';
  return (
    <div
      className={`ai-tool-card ${tool.status}`}
      data-testid="ai-tool-card"
      data-tool={tool.name}
      data-status={tool.status}
      data-part-key={partKey}
      data-expanded={expanded ? 'true' : undefined}
    >
      <span className="ai-tool-icon" aria-hidden="true">
        <Glyph name={TOOL_ICONS[tool.name] ?? 'callout'} size={15} />
      </span>
      <div className="ai-tool-main">
        <div className="ai-tool-head">
          <span className="ai-tool-label">{tool.label}</span>
          <span className={`ai-tool-state ${tool.status}`}>
            {tool.status === 'running' ? (
              <span className="ai-tool-spinner" aria-hidden="true" />
            ) : (
              <Glyph name={tool.status === 'done' ? 'check' : 'close'} size={12} />
            )}
            {statusText}
          </span>
          <button
            type="button"
            className="ai-tool-toggle"
            aria-expanded={expanded}
            aria-label={expanded ? '收起工具详情' : '展开工具详情'}
            title={expanded ? '收起参数与结果' : '展开参数与结果'}
            onClick={() => setExpanded((value) => !value)}
          >
            <Glyph name={expanded ? 'chevron-up' : 'chevron-down'} size={12} />
          </button>
        </div>
        {tool.summary && <p className="ai-tool-summary">{tool.summary}</p>}
        {tool.status === 'running' && tool.arguments != null && (
          <code className="ai-tool-args">{previewArguments(tool.arguments)}</code>
        )}
        {expanded && (
          <div className="ai-tool-details" data-testid="ai-tool-details">
            <div className="ai-tool-detail-row">
              <span className="ai-tool-detail-label">参数</span>
              {detailArgs ? (
                <pre className="ai-tool-detail-value">{detailArgs}</pre>
              ) : (
                <span className="ai-tool-detail-value empty">（无参数）</span>
              )}
            </div>
            <div className="ai-tool-detail-row">
              <span className="ai-tool-detail-label">结果</span>
              <p className="ai-tool-detail-value">
                {tool.summary
                  || (tool.status === 'running' ? '执行中…' : tool.status === 'done' ? '已完成' : '执行失败')}
              </p>
            </div>
          </div>
        )}
        {tool.mutated && tool.status === 'done' && (
          <span className="ai-tool-badge">
            <Glyph name="check" size={11} />
            已修改笔记
          </span>
        )}
      </div>
    </div>
  );
});

const AiPartView = memo(function AiPartView({
  part,
  streaming,
  partKey,
}: {
  part: AiPart;
  streaming: boolean;
  partKey: string;
}) {
  if (part.kind === 'text') {
    if (!part.text) return null;
    return <AiMarkdown text={part.text} streaming={streaming} partKey={partKey} />;
  }
  return <AiToolCard tool={part as AiToolPart} partKey={partKey} />;
});

/** Visible band of the scroll viewport relative to one tall assistant message. */
const AssistantMessageView = memo(function AssistantMessageView({
  message,
  bandTop,
  bandBottom,
  bandPinned,
}: {
  message: AiMessage;
  /** Viewport band relative to the message top (only for long part lists). */
  bandTop?: number;
  bandBottom?: number;
  bandPinned?: boolean;
}) {
  const streaming = message.status === 'streaming';
  const empty = message.parts.length === 0 && !message.reasoning;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const partHeightsRef = useRef(new Map<string, number>());
  const parts = message.parts;
  const virtualizeParts = shouldVirtualizeParts(parts.length);

  const partWindow: VirtualWindow = useMemo(() => {
    if (!virtualizeParts || bandTop === undefined || bandBottom === undefined) {
      return { start: 0, end: parts.length, topHeight: 0, bottomHeight: 0 };
    }
    return computeVirtualWindow({
      items: parts,
      heightOf: (part, index) =>
        partHeightsRef.current.get(partKeyFor(part, index)) ?? estimatePartHeight(part),
      scrollTop: bandTop,
      viewportHeight: bandBottom - bandTop,
      gap: AI_PART_GAP,
      overscan: AI_PART_OVERSCAN,
      pinnedEnd: bandPinned === true,
    });
  }, [virtualizeParts, parts, bandTop, bandBottom, bandPinned]);

  // Measure only the parts that are currently mounted; off-screen parts keep
  // their estimates (or last measured height) for the spacer math.
  const measureParts = () => {
    const body = bodyRef.current;
    if (!body) return;
    const nodes = body.querySelectorAll<HTMLElement>('[data-part-key]');
    nodes.forEach((node) => {
      const key = node.dataset.partKey;
      if (!key) return;
      const height = node.offsetHeight;
      if (height > 0) partHeightsRef.current.set(key, height);
    });
  };

  useLayoutEffect(() => {
    measureParts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [partWindow.start, partWindow.end, message.parts, message.status]);

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const body = bodyRef.current;
    if (!body) return;
    const observer = new ResizeObserver(() => measureParts());
    observer.observe(body);
    const nodes = body.querySelectorAll<HTMLElement>('[data-part-key]');
    nodes.forEach((node) => observer.observe(node));
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [message.id, partWindow.start, partWindow.end]);

  const renderedParts: Array<{ key: string; part: AiPart }> = [];
  for (let index = partWindow.start; index < partWindow.end; index += 1) {
    const part = parts[index];
    if (!part) continue;
    renderedParts.push({ key: partKeyFor(part, index), part });
  }

  return (
    <div
      className={`ai-message assistant ${message.status ?? 'done'}`}
      data-testid="ai-assistant-message"
      data-status={message.status ?? 'done'}
      data-message-id={message.id}
    >
      <div className="ai-message-head">
        <span className="ai-avatar" aria-hidden="true">
          <Glyph name="ai" size={13} />
        </span>
        <span className="ai-message-role">AI 助手</span>
      </div>
      <div className="ai-message-body" ref={bodyRef}>
        {message.reasoning && (
          <details className="ai-reasoning" open={streaming}>
            <summary>思考过程</summary>
            <p className="ai-reasoning-text">{message.reasoning}</p>
          </details>
        )}
        {partWindow.topHeight > 0 && (
          <div
            className="ai-part-spacer"
            aria-hidden="true"
            style={{ height: Math.max(0, partWindow.topHeight - AI_PART_GAP) }}
          />
        )}
        {(() => {
          const groups: Array<
            | { kind: 'single'; key: string; part: AiPart }
            | { kind: 'tools'; key: string; items: Array<{ key: string; part: AiToolPart }> }
          > = [];
          for (const entry of renderedParts) {
            if (entry.part.kind === 'tool') {
              const last = groups[groups.length - 1];
              if (last && last.kind === 'tools') {
                last.items.push({ key: entry.key, part: entry.part as AiToolPart });
              } else {
                groups.push({
                  kind: 'tools',
                  key: `tools-${entry.key}`,
                  items: [{ key: entry.key, part: entry.part as AiToolPart }],
                });
              }
            } else {
              groups.push({ kind: 'single', key: entry.key, part: entry.part });
            }
          }
          return groups.map((group) => {
            if (group.kind === 'single') {
              return <AiPartView key={group.key} part={group.part} streaming={streaming} partKey={group.key} />;
            }
            if (group.items.length === 1) {
              const only = group.items[0];
              return <AiPartView key={only.key} part={only.part} streaming={streaming} partKey={only.key} />;
            }
            return (
              <div className="ai-tool-group" key={group.key} data-testid="ai-tool-group">
                <div className="ai-tool-group-head">
                  <span>工具调用 · {group.items.length} 步</span>
                </div>
                {group.items.map(({ key, part }) => (
                  <AiPartView key={key} part={part} streaming={streaming} partKey={key} />
                ))}
              </div>
            );
          });
        })()}
        {partWindow.bottomHeight > 0 && (
          <div
            className="ai-part-spacer"
            aria-hidden="true"
            style={{ height: Math.max(0, partWindow.bottomHeight - AI_PART_GAP) }}
          />
        )}
        {streaming && empty && (
          <p className="ai-thinking" data-testid="ai-thinking">
            <span className="ai-thinking-dots" aria-hidden="true">
              <span />
              <span />
              <span />
            </span>
            思考中…
          </p>
        )}
        {message.status === 'cancelled' && <p className="ai-message-note">已停止生成。</p>}
        {message.status === 'error' && (
          <p className="ai-message-error" role="alert">
            {message.error || 'AI 请求失败'}
          </p>
        )}
        {message.usage && <div className="ai-message-usage">{formatTurnUsage(message.usage)}</div>}
      </div>
    </div>
  );
});

const UserMessageView = memo(function UserMessageView({
  id,
  content,
  images,
  onPreviewImage,
}: {
  id: string;
  content: string;
  images?: AiImage[];
  onPreviewImage?: (image: AiImage) => void;
}) {
  return (
    <div className="ai-message user" data-testid="ai-user-message" data-message-id={id}>
      {images && images.length > 0 && (
        <div className="ai-user-images" data-testid="ai-user-images">
          {images.map((image, index) => (
            <button
              key={`${index}-${image.name ?? ''}-${image.dataUrl.slice(-12)}`}
              type="button"
              className="ai-user-image"
              data-testid="ai-user-image"
              title={image.name ? `${image.name}（点击查看大图）` : '点击查看大图'}
              aria-label={image.name ? `查看图片 ${image.name}` : `查看图片 ${index + 1}`}
              onClick={() => onPreviewImage?.(image)}
            >
              <img src={image.dataUrl} alt={image.name || `图片 ${index + 1}`} loading="lazy" />
            </button>
          ))}
        </div>
      )}
      {content ? <p className="ai-user-bubble">{content}</p> : null}
    </div>
  );
});

const CompactionCard = memo(function CompactionCard({
  id,
  compaction,
}: {
  id: string;
  compaction: AiCompactionMeta;
}) {
  const [expanded, setExpanded] = useState(false);
  const fallback = compaction.fallback === true;
  const metaText = fallback
    ? `摘要生成失败，已裁剪最早的 ${compaction.compactedMessages} 条消息`
    : `${compaction.compactedMessages} 条旧消息已压缩为摘要`;
  return (
    <div
      className={`ai-message compaction-message ai-compaction-card${fallback ? ' fallback' : ''}`}
      data-testid="ai-compaction-card"
      data-message-id={id}
      data-fallback={fallback ? 'true' : undefined}
      data-compacted-messages={compaction.compactedMessages}
      data-kept-messages={compaction.keptMessages}
    >
      <button
        type="button"
        className="ai-compaction-head"
        aria-expanded={expanded}
        aria-label={expanded ? '收起上下文摘要' : '展开上下文摘要'}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="ai-compaction-icon" aria-hidden="true">
          <Glyph name="replace" size={13} />
        </span>
        <span className="ai-compaction-titles">
          <span className="ai-compaction-title">上下文已自动压缩 · 已保留最近对话</span>
          <span className="ai-compaction-meta">{metaText}</span>
        </span>
        <span className="ai-compaction-chevron" aria-hidden="true">
          <Glyph name={expanded ? 'chevron-up' : 'chevron-down'} size={13} />
        </span>
      </button>
      {expanded && (
        <div className="ai-compaction-body" data-testid="ai-compaction-summary">
          {fallback ? (
            <p className="ai-compaction-error" role="status">
              摘要生成失败，已仅裁剪最早的 {compaction.compactedMessages} 条消息以继续
              {compaction.error ? `（${compaction.error}）` : ''}。
            </p>
          ) : (
            <p className="ai-compaction-text">{compaction.summary}</p>
          )}
        </div>
      )}
    </div>
  );
});

const CONTEXT_RING_RADIUS = 7;
const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_RADIUS;

/** Small SVG ring showing context-window usage beside the composer actions. */
const ContextUsageRing = memo(function ContextUsageRing({
  usage,
  supportsImages,
}: {
  usage: AiContextUsage;
  supportsImages: boolean;
}) {
  const dash = usage.limit > 0 ? CONTEXT_RING_CIRCUMFERENCE * usage.fraction : 0;
  const tooltip = supportsImages ? `${usage.label} · 支持图片` : usage.label;
  return (
    <span
      className={`ai-context-ring ${usage.level}`}
      data-testid="ai-context-ring"
      data-level={usage.level}
      role="img"
      aria-label={usage.label}
      title={tooltip}
    >
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
        <circle
          className="ai-context-ring-track"
          cx="9"
          cy="9"
          r={CONTEXT_RING_RADIUS}
          fill="none"
          strokeWidth="2.2"
        />
        {usage.limit > 0 && (
          <circle
            className="ai-context-ring-fill"
            cx="9"
            cy="9"
            r={CONTEXT_RING_RADIUS}
            fill="none"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeDasharray={`${dash} ${CONTEXT_RING_CIRCUMFERENCE}`}
            transform="rotate(-90 9 9)"
          />
        )}
      </svg>
    </span>
  );
});

interface RenderedWindow extends VirtualWindow {
  conversationId: string;
}

function sameWindow(a: RenderedWindow | null, b: RenderedWindow | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.conversationId === b.conversationId &&
    a.start === b.start &&
    a.end === b.end &&
    a.topHeight === b.topHeight &&
    a.bottomHeight === b.bottomHeight
  );
}

interface PendingDeltas {
  conversationId: string;
  assistantId: string;
  text: string;
  reasoning: string;
}

const PERSIST_DEBOUNCE_MS = 300;
/**
 * Minimum spacing between streamed-delta commits. Markdown itself repaints at
 * ~60 ms (and slower for huge replies), so committing the model more often
 * than ~30 fps only burns React/scroll work without changing pixels.
 */
const DELTA_FLUSH_MIN_MS = 32;

/**
 * Right-hand AI assistant column: conversation list, streaming Markdown
 * messages, tool call cards and an auto-growing composer. Rendered lazily by
 * the shell and kept mounted so conversations survive closing/reopening.
 *
 * Rendering is intentionally narrow:
 * - streamed deltas are coalesced to one React commit per animation frame and
 *   only the active assistant message re-renders;
 * - Markdown is parsed per completed top-level chunk (the live tail is the
 *   only part re-parsed while streaming);
 * - long conversations and long tool-card turns mount only the messages/parts
 *   near the viewport, with measured heights driving the spacer math;
 * - while the column is closed no state updates, timers or scroll loops run —
 *   streamed text accumulates in a ref and is flushed on reopen.
 */
export default function AiPanel({
  api = aiApi,
  activeNote = null,
  getNoteMarkdown,
  onClose,
  onOpenSettings,
  onNotesMutated,
  revision = 0,
  storage,
  open = true,
}: AiPanelProps) {
  const [convState, setConvState] = useState<AiConversationState>(() => loadConversations(storage));
  const convStateRef = useRef(convState);
  const [input, setInput] = useState('');
  const [pendingImages, setPendingImages] = useState<AiImage[]>([]);
  const [imageNotice, setImageNotice] = useState('');
  const [dragActive, setDragActive] = useState(false);
  const [previewImage, setPreviewImage] = useState<AiImage | null>(null);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [compacting, setCompacting] = useState(false);
  const compactingRef = useRef(false);
  const [compactionNotice, setCompactionNotice] = useState('');
  const compactionCancelRef = useRef<{ requestId: string; cancelled: boolean } | null>(null);
  const compactionBlockedRef = useRef('');
  const skipAfterTurnCompactRef = useRef(false);
  const [showList, setShowList] = useState(false);
  const [prefs, setPrefs] = useState<PreferencesDto_Serialize | null>(null);
  const prefsRef = useRef<PreferencesDto_Serialize | null>(prefs);
  prefsRef.current = prefs;
  const [unavailable, setUnavailable] = useState('');
  const [atBottom, setAtBottom] = useState(true);
  const [windowState, setWindowState] = useState<RenderedWindow | null>(null);
  const [measureVersion, setMeasureVersion] = useState(0);
  const [, setViewportVersion] = useState(0);

  const cancelRef = useRef<{ cancel: () => Promise<void> } | null>(null);
  const messagesRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingImagesRef = useRef<AiImage[]>([]);
  pendingImagesRef.current = pendingImages;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const notesMutatedRef = useRef(onNotesMutated);
  notesMutatedRef.current = onNotesMutated;
  const storageRef = useRef(storage);
  storageRef.current = storage;
  const openRef = useRef(open);
  openRef.current = open;

  // Scroll-follow state: auto-follow pauses while the user reads history and
  // resumes at the bottom, on send, on conversation switch and on reopen.
  const followRef = useRef(true);
  const atBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  // First mount jumps straight to the newest message; later reopens use the
  // smooth scroll set by the open transition below.
  const pendingScrollRef = useRef<'smooth' | 'auto' | null>(open ? 'auto' : null);

  // Streaming delta coalescing (one commit per frame; none while closed).
  const pendingRef = useRef<PendingDeltas | null>(null);
  const flushCancelRef = useRef<(() => void) | null>(null);
  const lastFlushAtRef = useRef(0);
  const dirtyRef = useRef(false);

  // Virtualization state.
  const heightsRef = useRef(new Map<string, number>());
  const renderedWindowRef = useRef<RenderedWindow | null>(null);
  const viewportRef = useRef({ scrollTop: 0, clientHeight: 0 });
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const layoutCheckCancelRef = useRef<(() => void) | null>(null);
  const autoScrollCancelRef = useRef<(() => void) | null>(null);
  const scrollEventCancelRef = useRef<(() => void) | null>(null);
  const hasLongPartsRef = useRef(false);
  const wasOpenRef = useRef(open);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const activeConversation: AiConversation =
    convState.conversations.find((item) => item.id === convState.activeId) ?? convState.conversations[0];

  /* ---------------------------------------------------------------------- */
  /* Persistence                                                             */
  /* ---------------------------------------------------------------------- */

  function cancelPersistTimer(): void {
    if (persistTimerRef.current !== null) {
      clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
  }

  function schedulePersist(): void {
    if (!openRef.current) return;
    cancelPersistTimer();
    persistTimerRef.current = setTimeout(() => {
      persistTimerRef.current = null;
      saveConversations(convStateRef.current, storageRef.current);
    }, PERSIST_DEBOUNCE_MS);
  }

  function flushPersist(): void {
    cancelPersistTimer();
    saveConversations(convStateRef.current, storageRef.current);
  }

  /* ---------------------------------------------------------------------- */
  /* Streaming event batching                                                */
  /* ---------------------------------------------------------------------- */

  function cancelScheduledFlush(): void {
    if (flushCancelRef.current) {
      flushCancelRef.current();
      flushCancelRef.current = null;
    }
  }

  function applyPendingTo(conversation: AiConversation, pending: PendingDeltas): AiConversation {
    let next = conversation;
    if (pending.reasoning) {
      next = applyAiEvent(next, pending.assistantId, {
        request_id: '',
        session_id: pending.conversationId,
        kind: 'reasoning_delta',
        text: pending.reasoning,
      }).conversation;
    }
    if (pending.text) {
      next = applyAiEvent(next, pending.assistantId, {
        request_id: '',
        session_id: pending.conversationId,
        kind: 'text_delta',
        text: pending.text,
      }).conversation;
    }
    return next;
  }

  /** Fold queued deltas into the model ref without touching React state. */
  function foldPendingIntoRef(): boolean {
    cancelScheduledFlush();
    const pending = pendingRef.current;
    pendingRef.current = null;
    if (!pending) return false;
    const latest = convStateRef.current;
    const target = latest.conversations.find((item) => item.id === pending.conversationId);
    if (!target) return false;
    const updated = applyPendingTo(target, pending);
    if (updated === target) return false;
    convStateRef.current = replaceConversation(latest, updated);
    return true;
  }

  function flushPending(): void {
    const changed = foldPendingIntoRef();
    if (!changed) return;
    lastFlushAtRef.current = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (openRef.current) {
      setConvState(convStateRef.current);
      schedulePersist();
    } else {
      dirtyRef.current = true;
    }
  }

  function scheduleFlush(): void {
    if (!openRef.current || flushCancelRef.current) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const elapsed = now - lastFlushAtRef.current;
    if (elapsed >= DELTA_FLUSH_MIN_MS) {
      flushCancelRef.current = scheduleFrame(() => {
        flushCancelRef.current = null;
        flushPending();
      });
      return;
    }
    // Wait one more frame and re-check the minimum spacing.
    flushCancelRef.current = scheduleFrame(() => {
      flushCancelRef.current = null;
      if (!openRef.current) return;
      const current = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (current - lastFlushAtRef.current >= DELTA_FLUSH_MIN_MS) flushPending();
      else scheduleFlush();
    });
  }

  function commit(next: AiConversationState): void {
    convStateRef.current = next;
    setConvState(next);
    schedulePersist();
  }

  /** Replace one conversation (matched by id) and persist; safe while closed. */
  function commitConversation(updated: AiConversation): void {
    const latest = convStateRef.current;
    const next = replaceConversation(latest, updated);
    convStateRef.current = next;
    if (openRef.current) {
      setConvState(next);
      schedulePersist();
    } else {
      dirtyRef.current = true;
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Automatic context compaction                                            */
  /* ---------------------------------------------------------------------- */

  function conversationSignature(conversation: AiConversation): string {
    const last = conversation.messages[conversation.messages.length - 1];
    return `${conversation.id}:${conversation.messages.length}:${last?.id ?? ''}:${last?.status ?? ''}`;
  }

  function cancelCompaction(): void {
    const current = compactionCancelRef.current;
    if (!current) return;
    current.cancelled = true;
    void api.cancel(current.requestId);
  }

  async function autoCompactConversation(
    conversation: AiConversation,
    reason: 'before-send' | 'after-turn',
  ): Promise<{ conversation: AiConversation; compacted: boolean; cancelled: boolean }> {
    const contextLength = prefsRef.current?.ai.context_length ?? null;
    if (!shouldAutoCompact(conversation, contextLength)) {
      return { conversation, compacted: false, cancelled: false };
    }
    if (compactingRef.current) return { conversation, compacted: false, cancelled: false };
    const signature = conversationSignature(conversation);
    if (compactionBlockedRef.current === signature) {
      if (reason === 'before-send') {
        setCompactionNotice('上下文压缩后仍超过 80%，本次不再重复压缩；建议新开对话或减少输入内容');
      }
      return { conversation, compacted: false, cancelled: false };
    }
    const plan = planCompaction(conversation.messages);
    if (!plan) {
      compactionBlockedRef.current = signature;
      setCompactionNotice('上下文已超过 80%，但没有可压缩的早期对话（至少需要两轮对话）');
      return { conversation, compacted: false, cancelled: false };
    }
    compactingRef.current = true;
    setCompacting(true);
    setCompactionNotice('');
    const requestId = newAiId('sum');
    const cancelState = { requestId, cancelled: false };
    compactionCancelRef.current = cancelState;
    try {
      const transcript = buildCompactionTranscript(plan.oldMessages);
      let summary = '';
      let failure: string | null = null;
      try {
        const result = await api.summarize({
          request_id: requestId,
          text: transcript,
          max_chars: AI_COMPACTION_MAX_CHARS,
        });
        summary = (result.summary ?? '').trim();
        if (!summary) failure = '摘要服务返回了空内容';
      } catch (error) {
        if (!cancelState.cancelled) failure = describeAiError(error);
      }
      if (cancelState.cancelled) {
        compactionBlockedRef.current = signature;
        setCompactionNotice('已取消自动压缩');
        return { conversation, compacted: false, cancelled: true };
      }
      const updated = failure === null
        ? applyCompaction(conversation, plan, summary)
        : applyCompaction(conversation, plan, '', { fallback: true, error: failure });
      commitConversation(updated);
      if (failure !== null) {
        setCompactionNotice(compactionFailureNotice(plan.oldMessages.length));
      }
      const after = contextUsageFor(updated, contextLength);
      if (after.limit > 0 && after.used >= after.limit * AI_AUTO_COMPACT_RATIO) {
        compactionBlockedRef.current = conversationSignature(updated);
        setCompactionNotice(
          failure !== null
            ? `摘要生成失败，已裁剪最早的 ${plan.oldMessages.length} 条消息，但上下文仍超过 80%；本次不再重复压缩`
            : '上下文压缩后仍超过 80%，本次不再重复压缩；建议新开对话或减少输入内容',
        );
      }
      return { conversation: updated, compacted: true, cancelled: false };
    } finally {
      if (compactionCancelRef.current === cancelState) compactionCancelRef.current = null;
      compactingRef.current = false;
      setCompacting(false);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Windowing / height cache                                                */
  /* ---------------------------------------------------------------------- */

  function currentConversationFromRef(): AiConversation | null {
    const state = convStateRef.current;
    return state.conversations.find((item) => item.id === state.activeId) ?? state.conversations[0] ?? null;
  }

  function initialWindowFor(conversation: AiConversation): RenderedWindow {
    const count = conversation.messages.length;
    if (!shouldVirtualizeMessages(count)) {
      return { conversationId: conversation.id, start: 0, end: count, topHeight: 0, bottomHeight: 0 };
    }
    const win = computeVirtualWindow({
      items: conversation.messages,
      heightOf: (message) => heightsRef.current.get(message.id) ?? estimateMessageHeight(message),
      scrollTop: 0,
      viewportHeight: viewportRef.current.clientHeight,
      gap: AI_MESSAGE_GAP,
      overscan: AI_WINDOW_OVERSCAN,
      pinnedEnd: true,
    });
    return { conversationId: conversation.id, ...win };
  }

  function measureMountedMessages(): string[] {
    const container = messagesRef.current;
    if (!container) return [];
    const nodes = container.querySelectorAll<HTMLElement>('.ai-message[data-message-id]');
    const changed: string[] = [];
    nodes.forEach((node) => {
      const id = node.dataset.messageId;
      if (!id) return;
      const height = node.offsetHeight;
      if (height > 0 && heightsRef.current.get(id) !== height) {
        heightsRef.current.set(id, height);
        changed.push(id);
      }
      resizeObserverRef.current?.observe(node);
    });
    return changed;
  }

  function maybeBumpForPartBands(changedIds: string[]): void {
    if (changedIds.length === 0) return;
    const conversation = currentConversationFromRef();
    if (!conversation) return;
    let maxLongIndex = -1;
    for (let i = 0; i < conversation.messages.length; i += 1) {
      const message = conversation.messages[i];
      if (message.role === 'assistant' && shouldVirtualizeParts(message.parts.length)) maxLongIndex = i;
    }
    if (maxLongIndex < 0) return;
    const indexById = new Map<string, number>();
    conversation.messages.forEach((message, index) => indexById.set(message.id, index));
    if (changedIds.some((id) => (indexById.get(id) ?? Number.POSITIVE_INFINITY) < maxLongIndex)) {
      setMeasureVersion((value) => value + 1);
    }
  }

  function syncWindowNow(): boolean {
    const container = messagesRef.current;
    const conversation = currentConversationFromRef();
    if (!conversation) return false;
    const count = conversation.messages.length;
    if (!shouldVirtualizeMessages(count)) {
      const all: RenderedWindow = {
        conversationId: conversation.id,
        start: 0,
        end: count,
        topHeight: 0,
        bottomHeight: 0,
      };
      if (sameWindow(renderedWindowRef.current, all)) return false;
      renderedWindowRef.current = all;
      setWindowState(all);
      return true;
    }
    const scrollTop = container ? container.scrollTop : viewportRef.current.scrollTop;
    const clientHeight = container ? container.clientHeight : viewportRef.current.clientHeight;
    viewportRef.current = { scrollTop, clientHeight };
    const next = computeVirtualWindow({
      items: conversation.messages,
      heightOf: (message) => heightsRef.current.get(message.id) ?? estimateMessageHeight(message),
      scrollTop,
      viewportHeight: clientHeight,
      gap: AI_MESSAGE_GAP,
      overscan: AI_WINDOW_OVERSCAN,
      pinnedEnd: followRef.current,
    });
    const nextFull: RenderedWindow = { conversationId: conversation.id, ...next };
    if (sameWindow(renderedWindowRef.current, nextFull)) return false;
    renderedWindowRef.current = nextFull;
    setWindowState(nextFull);
    return true;
  }

  function performAutoScrollNow(): void {
    const element = messagesRef.current;
    if (!element) return;
    const top = element.scrollHeight;
    if (Math.abs(element.scrollTop - top) > 0.5) element.scrollTop = top;
    lastScrollTopRef.current = element.scrollTop;
    viewportRef.current = { scrollTop: element.scrollTop, clientHeight: element.clientHeight };
  }

  function performSmoothScrollNow(): void {
    const element = messagesRef.current;
    if (!element) return;
    const behavior = prefersReducedMotion() ? 'auto' : 'smooth';
    scrollMessagesToBottom(element, behavior);
    lastScrollTopRef.current = element.scrollTop;
  }

  function scheduleAutoScroll(): void {
    if (!openRef.current || !followRef.current || autoScrollCancelRef.current) return;
    autoScrollCancelRef.current = scheduleFrame(() => {
      autoScrollCancelRef.current = null;
      if (!openRef.current || !followRef.current) return;
      performAutoScrollNow();
      const windowChanged = syncWindowNow();
      if (windowChanged && followRef.current && pendingScrollRef.current === null) {
        pendingScrollRef.current = 'auto';
      }
    });
  }

  function scheduleLayoutCheck(): void {
    if (!openRef.current || layoutCheckCancelRef.current) return;
    layoutCheckCancelRef.current = scheduleFrame(() => {
      layoutCheckCancelRef.current = null;
      if (!openRef.current) return;
      const changed = measureMountedMessages();
      maybeBumpForPartBands(changed);
      const windowChanged = syncWindowNow();
      if (followRef.current) {
        if (!windowChanged) performAutoScrollNow();
        else scheduleAutoScroll();
      }
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Scroll handling (rAF throttled)                                         */
  /* ---------------------------------------------------------------------- */

  function handleMessagesScroll(): void {
    if (scrollEventCancelRef.current) return;
    scrollEventCancelRef.current = scheduleFrame(() => {
      scrollEventCancelRef.current = null;
      const element = messagesRef.current;
      if (!element || !openRef.current) return;
      const top = element.scrollTop;
      if (isNearBottom(element)) {
        if (!followRef.current) followRef.current = true;
        if (!atBottomRef.current) {
          atBottomRef.current = true;
          setAtBottom(true);
        }
      } else if (top < lastScrollTopRef.current - 1) {
        // Only an upward scroll pauses following: programmatic smooth scrolls
        // always move downward, so they never trip this branch.
        followRef.current = false;
        if (atBottomRef.current) {
          atBottomRef.current = false;
          setAtBottom(false);
        }
      }
      lastScrollTopRef.current = top;
      viewportRef.current = { scrollTop: top, clientHeight: element.clientHeight };
      const windowChanged = syncWindowNow();
      if (!windowChanged && hasLongPartsRef.current && !followRef.current) {
        setViewportVersion((value) => value + 1);
      }
    });
  }

  function handleMessagesWheel(event: { deltaY: number }): void {
    if (event.deltaY < 0) {
      followRef.current = false;
      if (atBottomRef.current) {
        atBottomRef.current = false;
        setAtBottom(false);
      }
    }
  }

  function jumpToBottom(): void {
    followRef.current = true;
    atBottomRef.current = true;
    setAtBottom(true);
    pendingScrollRef.current = null;
    performSmoothScrollNow();
  }

  /* ---------------------------------------------------------------------- */
  /* Preferences                                                             */
  /* ---------------------------------------------------------------------- */

  useEffect(() => {
    let active = true;
    void api
      .getPreferences()
      .then((value) => {
        if (!active) return;
        setPrefs(value);
        setUnavailable('');
      })
      .catch((error) => {
        if (!active) return;
        const message = describeAiError(error);
        setPrefs(null);
        if (message.includes('浏览器')) setUnavailable(message);
      });
    return () => {
      active = false;
    };
  }, [api, revision]);

  /* ---------------------------------------------------------------------- */
  /* Open / close: stop loops while hidden, flush on reopen                   */
  /* ---------------------------------------------------------------------- */

  useLayoutEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      followRef.current = true;
      atBottomRef.current = true;
      setAtBottom(true);
      pendingScrollRef.current = 'smooth';
      lastScrollTopRef.current = 0;
      viewportRef.current = { scrollTop: 0, clientHeight: 0 };
      // Streamed text that arrived while hidden is folded into the model now.
      if (pendingRef.current) flushPending();
      if (dirtyRef.current || convStateRef.current !== convState) {
        dirtyRef.current = false;
        setConvState(convStateRef.current);
      }
      if (sending !== sendingRef.current) setSending(sendingRef.current);
      schedulePersist();
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      // Fold any queued deltas into the model without rendering, then stop
      // every pending frame/timer so a closed panel does no work.
      flushPending();
      pendingScrollRef.current = null;
      if (layoutCheckCancelRef.current) {
        layoutCheckCancelRef.current();
        layoutCheckCancelRef.current = null;
      }
      if (autoScrollCancelRef.current) {
        autoScrollCancelRef.current();
        autoScrollCancelRef.current = null;
      }
      if (scrollEventCancelRef.current) {
        scrollEventCancelRef.current();
        scrollEventCancelRef.current = null;
      }
      flushPersist();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useLayoutEffect(() => {
    if (!open || convState !== convStateRef.current) return;
    const changed = measureMountedMessages();
    maybeBumpForPartBands(changed);
    const windowChanged = syncWindowNow();
    if (windowChanged) {
      if (followRef.current && pendingScrollRef.current === null) pendingScrollRef.current = 'auto';
      return;
    }
    const intent = pendingScrollRef.current;
    if (!intent) return;
    if (!followRef.current) {
      pendingScrollRef.current = null;
      return;
    }
    pendingScrollRef.current = null;
    if (intent === 'smooth') performSmoothScrollNow();
    else performAutoScrollNow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [convState, windowState, measureVersion, open, activeConversation.id]);

  useEffect(() => {
    const container = messagesRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => scheduleLayoutCheck());
    resizeObserverRef.current = observer;
    observer.observe(container);
    // Observe messages that mounted before the observer existed (first mount).
    container.querySelectorAll<HTMLElement>('.ai-message[data-message-id]').forEach((node) => observer.observe(node));
    return () => {
      observer.disconnect();
      resizeObserverRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-grow the composer between 52px and 160px.
  useEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = 'auto';
    const next = Math.min(160, Math.max(52, element.scrollHeight || 52));
    element.style.height = `${next}px`;
  }, [input]);

  // Unmount: stop everything and persist the latest conversation once.
  useEffect(
    () => () => {
      foldPendingIntoRef();
      if (layoutCheckCancelRef.current) layoutCheckCancelRef.current();
      if (autoScrollCancelRef.current) autoScrollCancelRef.current();
      if (scrollEventCancelRef.current) scrollEventCancelRef.current();
      flushPersist();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    if (!previewImage) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setPreviewImage(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [previewImage]);

  /* ---------------------------------------------------------------------- */
  /* Images                                                                  */
  /* ---------------------------------------------------------------------- */

  function setPending(next: AiImage[]): void {
    pendingImagesRef.current = next;
    setPendingImages(next);
  }

  async function addImageFiles(files: File[]): Promise<void> {
    if (files.length === 0) return;
    setImageNotice('');
    const errors: string[] = [];
    for (const file of files) {
      if (pendingImagesRef.current.length >= AI_MAX_IMAGES) {
        errors.push(`最多只能添加 ${AI_MAX_IMAGES} 张图片`);
        break;
      }
      const result = await prepareImageFile(file);
      if (result.error) {
        errors.push(result.error);
        continue;
      }
      if (!result.image) continue;
      if (pendingImagesRef.current.length >= AI_MAX_IMAGES) {
        errors.push(`最多只能添加 ${AI_MAX_IMAGES} 张图片`);
        break;
      }
      setPending([...pendingImagesRef.current, result.image]);
    }
    if (errors.length > 0) setImageNotice(errors.join('；'));
  }

  function removePendingImage(index: number): void {
    setPending(pendingImagesRef.current.filter((_, i) => i !== index));
    setImageNotice('');
  }

  function handlePaste(event: ReactClipboardEvent<HTMLElement>): void {
    const files = clipboardImageFiles(event.clipboardData);
    if (files.length === 0) return; // plain text paste continues as before
    event.preventDefault();
    void addImageFiles(files);
  }

  function hasDraggedFiles(event: ReactDragEvent<HTMLElement>): boolean {
    const types = event.dataTransfer?.types;
    if (!types) return false;
    return Array.from(types).includes('Files');
  }

  function handleDragEnter(event: ReactDragEvent<HTMLElement>): void {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragActive(true);
  }

  function handleDragOver(event: ReactDragEvent<HTMLElement>): void {
    if (!hasDraggedFiles(event) && !(event.dataTransfer?.files?.length ?? 0)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    setDragActive(true);
  }

  function handleDragLeave(event: ReactDragEvent<HTMLElement>): void {
    if (!hasDraggedFiles(event) && !dragActive) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragActive(false);
  }

  function handleDrop(event: ReactDragEvent<HTMLElement>): void {
    const transfer = event.dataTransfer;
    if (!transfer) return;
    const allFiles = droppedFiles(transfer);
    const images = droppedImageFiles(transfer);
    if (images.length === 0 && allFiles.length === 0) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragActive(false);
    if (images.length > 0) {
      void addImageFiles(images);
    } else {
      setImageNotice('只能拖入 PNG、JPEG、WebP、GIF 图片');
    }
  }

  const handlePreviewImage = useCallback((image: AiImage) => setPreviewImage(image), []);

  /* ---------------------------------------------------------------------- */
  /* Actions                                                                 */
  /* ---------------------------------------------------------------------- */

  async function send(textOverride?: string): Promise<void> {
    const content = (textOverride ?? input).trim();
    const images = pendingImagesRef.current;
    if ((!content && images.length === 0) || sendingRef.current || compactingRef.current) return;
    if (images.length > 0 && prefs && !prefs.ai.supports_images) {
      setImageNotice('当前模型标记为不支持图片，请切换支持图片的模型或移除图片后再发送');
      return;
    }
    const current = convStateRef.current;
    let base =
      current.conversations.find((item) => item.id === current.activeId) ?? current.conversations[0];
    // Auto-compact before sending when the context is already ≥ 80%.
    const compactResult = await autoCompactConversation(base, 'before-send');
    if (compactResult.conversation.id === base.id) base = compactResult.conversation;
    if (compactResult.compacted) {
      const contextLength = prefsRef.current?.ai.context_length ?? null;
      if (shouldAutoCompact(base, contextLength)) skipAfterTurnCompactRef.current = true;
    }
    const history = chatHistoryFor(base.messages, Math.max(0, MAX_HISTORY_IMAGES - images.length));
    const { conversation: nextConversation, assistantId } = withUserTurn(base, content, Date.now(), images);
    followRef.current = true;
    atBottomRef.current = true;
    setAtBottom(true);
    pendingScrollRef.current = 'smooth';
    commit(replaceConversation(convStateRef.current, nextConversation));
    setInput('');
    setPending([]);
    setImageNotice('');
    sendingRef.current = true;
    setSending(true);

    const conversationId = base.id;
    const requestId = newAiId('req');
    let markdown: string | null = null;
    if (activeNote && getNoteMarkdown) {
      try {
        const value = getNoteMarkdown();
        markdown = typeof value === 'string' ? value.slice(0, 60_000) : null;
      } catch {
        markdown = null;
      }
    }
    const request = {
      request_id: requestId,
      session_id: conversationId,
      messages: [
        ...history.map((message) => ({
          role: message.role,
          content: message.content,
          images: message.images ?? [],
        })),
        { role: 'user' as const, content, images: images.map((image) => ({ data_url: image.dataUrl })) },
      ],
      note_context: activeNote
        ? { note_id: activeNote.id, title: activeNote.title, markdown }
        : null,
    };

    const onEvent = (event: AiEventPayload) => {
      if (event.request_id && event.request_id !== requestId) return;
      if (event.kind === 'text_delta' || event.kind === 'reasoning_delta') {
        const text = event.text ?? '';
        if (!text) return;
        let pending = pendingRef.current;
        if (!pending || pending.conversationId !== conversationId || pending.assistantId !== assistantId) {
          if (pending) flushPending();
          pending = { conversationId, assistantId, text: '', reasoning: '' };
          pendingRef.current = pending;
        }
        if (event.kind === 'text_delta') pending.text += text;
        else pending.reasoning += text;
        if (openRef.current) {
          pendingScrollRef.current = 'auto';
          scheduleFlush();
        }
        return;
      }

      // Non-delta events are rare and must be visible immediately: fold any
      // queued deltas into the same state update.
      cancelScheduledFlush();
      const pending = pendingRef.current;
      pendingRef.current = null;
      const latest = convStateRef.current;
      const target = latest.conversations.find((item) => item.id === conversationId);
      if (target) {
        if (openRef.current) pendingScrollRef.current = 'smooth';
        let updated =
          pending && pending.conversationId === conversationId && pending.assistantId === assistantId
            ? applyPendingTo(target, pending)
            : target;
        const result = applyAiEvent(updated, assistantId, event);
        if (result.conversation !== target) {
          convStateRef.current = replaceConversation(latest, result.conversation);
          if (openRef.current) {
            setConvState(convStateRef.current);
            schedulePersist();
          } else {
            dirtyRef.current = true;
          }
        }
        if (result.mutatedNoteIds.length > 0) {
          try {
            void notesMutatedRef.current?.(result.mutatedNoteIds);
          } catch {
            /* the shell refresh is best-effort */
          }
        }
      }
      if (event.kind === 'done' || event.kind === 'error' || event.kind === 'cancelled') {
        cancelRef.current = null;
        sendingRef.current = false;
        if (openRef.current) setSending(false);
        else dirtyRef.current = true;
        if (event.kind === 'done') {
          if (skipAfterTurnCompactRef.current) {
            skipAfterTurnCompactRef.current = false;
          } else {
            const latestConversation = convStateRef.current.conversations.find(
              (item) => item.id === conversationId,
            );
            if (latestConversation) void autoCompactConversation(latestConversation, 'after-turn');
          }
        }
      }
    };

    try {
      const handle = await api.chat(request, onEvent);
      cancelRef.current = handle;
      // If the turn already finished before the handle resolved, drop it.
      const latest = convStateRef.current;
      const target = latest.conversations.find((item) => item.id === conversationId);
      const assistant = target?.messages.find((item) => item.id === assistantId);
      if (assistant && assistant.status && assistant.status !== 'streaming') {
        cancelRef.current = null;
      }
    } catch (error) {
      onEvent({
        kind: 'error',
        request_id: requestId,
        session_id: conversationId,
        message: describeAiError(error),
      });
    }
  }

  function stop(): void {
    if (compactingRef.current) {
      cancelCompaction();
      return;
    }
    const handle = cancelRef.current;
    if (handle) void handle.cancel();
  }

  function resetViewportForSwitch(): void {
    followRef.current = true;
    atBottomRef.current = true;
    setAtBottom(true);
    pendingScrollRef.current = 'smooth';
    lastScrollTopRef.current = 0;
    viewportRef.current = { scrollTop: 0, clientHeight: viewportRef.current.clientHeight };
    heightsRef.current = new Map();
    renderedWindowRef.current = null;
    setWindowState(null);
  }

  function newConversation(): void {
    if (sendingRef.current || compactingRef.current) return;
    resetViewportForSwitch();
    commit(addConversation(convStateRef.current));
    setShowList(false);
  }

  function selectConversation(id: string): void {
    if (sendingRef.current || compactingRef.current) return;
    resetViewportForSwitch();
    commit({ ...convStateRef.current, activeId: id });
    setShowList(false);
  }

  function deleteConversation(id: string): void {
    if (sendingRef.current || compactingRef.current) return;
    resetViewportForSwitch();
    commit(removeConversation(convStateRef.current, id));
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key !== 'Enter' || event.shiftKey) return;
    if (event.nativeEvent.isComposing) return;
    event.preventDefault();
    void send();
  }

  /* ---------------------------------------------------------------------- */
  /* Render                                                                  */
  /* ---------------------------------------------------------------------- */

  const needsKey = !!prefs && prefs.ai.provider !== 'custom' && !prefs.ai.api_key_set;
  const messages = activeConversation.messages;
  const virtualizeMessages = shouldVirtualizeMessages(messages.length);
  let effectiveWindow: RenderedWindow;
  if (!virtualizeMessages) {
    effectiveWindow = {
      conversationId: activeConversation.id,
      start: 0,
      end: messages.length,
      topHeight: 0,
      bottomHeight: 0,
    };
  } else if (
    windowState &&
    windowState.conversationId === activeConversation.id &&
    windowState.end <= messages.length &&
    windowState.start <= windowState.end
  ) {
    effectiveWindow = windowState;
  } else {
    effectiveWindow = initialWindowFor(activeConversation);
  }
  renderedWindowRef.current = effectiveWindow;

  const hasLongParts = messages.some(
    (message) => message.role === 'assistant' && shouldVirtualizeParts(message.parts.length),
  );
  hasLongPartsRef.current = hasLongParts;

  const viewportTop = viewportRef.current.scrollTop;
  const viewportHeight = viewportRef.current.clientHeight || AI_FALLBACK_VIEWPORT_HEIGHT;
  const renderedMessages: Array<{
    message: AiMessage;
    bandTop?: number;
    bandBottom?: number;
    bandPinned?: boolean;
  }> = [];
  let cursorY = effectiveWindow.topHeight;
  for (let index = effectiveWindow.start; index < effectiveWindow.end; index += 1) {
    const message = messages[index];
    if (!message) continue;
    let bandTop: number | undefined;
    let bandBottom: number | undefined;
    let bandPinned: boolean | undefined;
    if (message.role === 'assistant' && shouldVirtualizeParts(message.parts.length)) {
      bandTop = viewportTop - cursorY;
      bandBottom = viewportTop + viewportHeight - cursorY;
      bandPinned = followRef.current;
    }
    renderedMessages.push({ message, bandTop, bandBottom, bandPinned });
    cursorY += (heightsRef.current.get(message.id) ?? estimateMessageHeight(message)) + AI_MESSAGE_GAP;
  }

  const visionUnsupported = !!prefs && !prefs.ai.supports_images;
  const imagesBlocked = pendingImages.length > 0 && visionUnsupported;
  const contextUsage = contextUsageFor(activeConversation, prefs?.ai.context_length ?? null);

  return (
    <AiRenderActiveContext.Provider value={open}>
    <section
      className={`ai-panel${dragActive ? ' dragging' : ''}`}
      aria-label="AI 助手"
      onPaste={handlePaste}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <header className="ai-panel-header">
        <div className="ai-panel-title">
          <span className="ai-panel-mark" aria-hidden="true">
            <Glyph name="ai" size={15} />
          </span>
          <h2>AI 助手</h2>
        </div>
        <div className="ai-panel-actions">
          <button
            type="button"
            className="ai-panel-icon-button"
            aria-label="新对话"
            title="新对话"
            disabled={sending}
            onClick={newConversation}
          >
            <Glyph name="plus" size={15} />
          </button>
          <button
            type="button"
            className="ai-panel-icon-button"
            aria-label="历史会话"
            aria-expanded={showList}
            title="历史会话"
            onClick={() => setShowList((value) => !value)}
          >
            <Glyph name="clock" size={15} />
          </button>
          {onClose && (
            <button
              type="button"
              className="ai-panel-icon-button"
              aria-label="关闭 AI 助手"
              title="关闭 AI 助手"
              onClick={onClose}
            >
              <Glyph name="close" size={15} />
            </button>
          )}
        </div>
      </header>

      {showList && (
        <div className="ai-conversation-list" role="list" aria-label="会话列表">
          {convState.conversations.map((conversation) => (
            <div
              key={conversation.id}
              role="listitem"
              className={'ai-conversation-item' + (conversation.id === activeConversation.id ? ' active' : '')}
            >
              <button
                type="button"
                className="ai-conversation-open"
                onClick={() => selectConversation(conversation.id)}
                aria-current={conversation.id === activeConversation.id ? 'true' : undefined}
              >
                {conversation.title || '新对话'}
              </button>
              <button
                type="button"
                className="ai-conversation-delete"
                aria-label={`删除会话 ${conversation.title || '新对话'}`}
                title="删除会话"
                onClick={() => deleteConversation(conversation.id)}
              >
                <Glyph name="trash" size={13} />
              </button>
            </div>
          ))}
        </div>
      )}

      {unavailable ? (
        <div className="ai-panel-unavailable" role="status" data-testid="ai-unavailable">
          <Glyph name="ai" size={24} />
          <p>{unavailable}</p>
        </div>
      ) : (
        <>
          <div className="ai-panel-context" data-testid="ai-note-context">
            {activeNote ? (
              <>
                <Glyph name="file" size={13} />
                <span>当前笔记：《{activeNote.title || '未命名'}》</span>
              </>
            ) : (
              <span>未打开笔记 · AI 仍可检索和创建笔记</span>
            )}
          </div>

          {needsKey && (
            <div className="ai-setup-banner" role="status" data-testid="ai-setup-banner">
              <span>还没有配置 AI 服务商的 API Key，配置后才能开始对话。</span>
              {onOpenSettings && (
                <button type="button" onClick={onOpenSettings}>
                  前往设置
                </button>
              )}
            </div>
          )}

          <div className="ai-messages-wrap">
            <div
              className="ai-messages"
              ref={messagesRef}
              aria-live="polite"
              data-testid="ai-messages"
              onScroll={handleMessagesScroll}
              onWheel={handleMessagesWheel}
            >
              {messages.length === 0 ? (
                <div className="ai-empty">
                  <span className="ai-empty-mark" aria-hidden="true">
                    <Glyph name="ai" size={22} />
                  </span>
                  <h3>有什么可以帮你？</h3>
                  <p>我可以读取、检索、创建和修改你的笔记。试试下面的问题，或直接输入。</p>
                  <div className="ai-suggestions">
                    {SUGGESTIONS.map((suggestion) => (
                      <button key={suggestion} type="button" onClick={() => setInput(suggestion)}>
                        {suggestion}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <>
                  {effectiveWindow.topHeight > 0 && (
                    <div
                      className="ai-message-spacer"
                      aria-hidden="true"
                      style={{ height: Math.max(0, effectiveWindow.topHeight - AI_MESSAGE_GAP) }}
                    />
                  )}
                  {renderedMessages.map(({ message, bandTop, bandBottom, bandPinned }) =>
                    message.role === 'user' ? (
                      message.compaction ? (
                        <CompactionCard key={message.id} id={message.id} compaction={message.compaction} />
                      ) : (
                        <UserMessageView
                          key={message.id}
                          id={message.id}
                          content={message.content ?? ''}
                          images={message.images}
                          onPreviewImage={handlePreviewImage}
                        />
                      )
                    ) : (
                      <AssistantMessageView
                        key={message.id}
                        message={message}
                        bandTop={bandTop}
                        bandBottom={bandBottom}
                        bandPinned={bandPinned}
                      />
                    ),
                  )}
                  {effectiveWindow.bottomHeight > 0 && (
                    <div
                      className="ai-message-spacer"
                      aria-hidden="true"
                      style={{ height: Math.max(0, effectiveWindow.bottomHeight - AI_MESSAGE_GAP) }}
                    />
                  )}
                </>
              )}
            </div>
            {!atBottom && (
              <button
                type="button"
                className="ai-jump-bottom"
                aria-label="回到底部"
                title="回到底部"
                onClick={jumpToBottom}
              >
                <Glyph name="chevron-down" size={14} />
                <span>回到底部</span>
              </button>
            )}
          </div>

          <footer className="ai-composer">
            <div className="ai-composer-box">
              {compacting && (
                <div className="ai-compaction-progress" role="status" data-testid="ai-compaction-progress">
                  <span className="ai-tool-spinner" aria-hidden="true" />
                  <span>上下文接近上限，正在自动压缩早期对话…</span>
                  <button type="button" onClick={cancelCompaction}>
                    取消压缩
                  </button>
                </div>
              )}
              {pendingImages.length > 0 && (
                <div className="ai-composer-images" data-testid="ai-pending-images">
                  {pendingImages.map((image, index) => (
                    <div
                      className="ai-pending-image"
                      data-testid="ai-pending-image"
                      key={`${index}-${image.name ?? ''}-${image.dataUrl.slice(-12)}`}
                    >
                      <img src={image.dataUrl} alt={image.name || `图片 ${index + 1}`} />
                      <button
                        type="button"
                        className="ai-pending-image-remove"
                        aria-label={`移除图片 ${index + 1}`}
                        title="移除图片"
                        onClick={() => removePendingImage(index)}
                      >
                        <Glyph name="close" size={11} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {imageNotice && (
                <p className="ai-composer-notice" role="status" data-testid="ai-image-notice">
                  {imageNotice}
                </p>
              )}
              {compactionNotice && (
                <p className="ai-composer-notice warning" role="status" data-testid="ai-compaction-notice">
                  {compactionNotice}
                </p>
              )}
              {imagesBlocked && (
                <p className="ai-composer-notice warning" role="status" data-testid="ai-vision-notice">
                  当前模型标记为不支持图片，请在 AI 设置中切换支持图片的模型，或移除图片后再发送。
                </p>
              )}
              <textarea
                ref={textareaRef}
                aria-label="向 AI 助手提问"
                rows={1}
                value={input}
                placeholder="输入问题，Enter 发送，Shift+Enter 换行（可粘贴或拖入图片）"
                onChange={(event) => setInput(event.target.value)}
                onKeyDown={handleKeyDown}
              />
              <div className="ai-composer-row">
                <ContextUsageRing
                  usage={contextUsage}
                  supportsImages={!!prefs?.ai.supports_images}
                />
                <div className="ai-composer-buttons">
                  <button
                    type="button"
                    className="ai-composer-attach"
                    aria-label="添加图片"
                    title="添加图片（也可以粘贴或拖入图片）"
                    disabled={sending || compacting}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Glyph name="image" size={15} />
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    className="ai-image-input"
                    accept={AI_IMAGE_ACCEPT}
                    multiple
                    data-testid="ai-image-input"
                    tabIndex={-1}
                    onChange={(event) => {
                      const files = event.target.files ? Array.from(event.target.files) : [];
                      event.target.value = '';
                      if (files.length > 0) void addImageFiles(files);
                    }}
                  />
                  {onOpenSettings && (
                    <button type="button" className="ai-composer-link" onClick={onOpenSettings}>
                      AI 设置
                    </button>
                  )}
                  {sending ? (
                    <button type="button" className="ai-send-button stop" onClick={stop}>
                      停止
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="ai-send-button"
                      disabled={
                        (!input.trim() && pendingImages.length === 0)
                        || needsKey
                        || imagesBlocked
                        || compacting
                      }
                      title={
                        needsKey
                          ? '请先在设置中配置 API Key'
                          : imagesBlocked
                            ? '当前模型标记为不支持图片，请切换模型或移除图片'
                            : compacting
                              ? '正在自动压缩上下文…'
                              : '发送'
                      }
                      onClick={() => void send()}
                    >
                      发送
                    </button>
                  )}
                </div>
              </div>
            </div>
            <p className="ai-composer-hint">AI 可能会出错，修改笔记前请核对结果；工具调用在本地执行。</p>
          </footer>
        </>
      )}
      {previewImage && (
        <div
          className="ai-image-lightbox"
          role="dialog"
          aria-label="查看图片"
          data-testid="ai-image-lightbox"
          onClick={() => setPreviewImage(null)}
        >
          <img
            src={previewImage.dataUrl}
            alt={previewImage.name || '图片预览'}
            onClick={(event) => event.stopPropagation()}
          />
          <button
            type="button"
            className="ai-image-lightbox-close"
            aria-label="关闭图片预览"
            title="关闭"
            onClick={() => setPreviewImage(null)}
          >
            <Glyph name="close" size={16} />
          </button>
        </div>
      )}
    </section>
    </AiRenderActiveContext.Provider>
  );
}
