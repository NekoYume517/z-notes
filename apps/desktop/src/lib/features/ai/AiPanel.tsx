import { memo, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import Glyph from '../../design/Glyph';
import type { IconName } from '../../design/icon/icons';
import type { PreferencesDto_Serialize } from '../../ipc/bindings';
import { aiApi, describeAiError, type AiApi, type AiEventPayload } from './aiApi';
import {
  applyAiEvent,
  chatHistoryFor,
  formatTurnUsage,
  newAiId,
  withUserTurn,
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
import AiMarkdown from './AiMarkdown';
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
  run_javascript: 'codeblock',
};

function previewArguments(args: unknown): string {
  if (args == null) return '';
  try {
    const text = typeof args === 'string' ? args : JSON.stringify(args);
    const chars = Array.from(text);
    return chars.length > 80 ? `${chars.slice(0, 80).join('')}…` : text;
  } catch {
    return '';
  }
}

const AiToolCard = memo(function AiToolCard({ tool }: { tool: AiToolPart }) {
  const statusText = tool.status === 'running' ? '执行中…' : tool.status === 'done' ? '完成' : '失败';
  return (
    <div
      className={`ai-tool-card ${tool.status}`}
      data-testid="ai-tool-card"
      data-tool={tool.name}
      data-status={tool.status}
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
        </div>
        {tool.summary && <p className="ai-tool-summary">{tool.summary}</p>}
        {tool.status === 'running' && tool.arguments != null && (
          <code className="ai-tool-args">{previewArguments(tool.arguments)}</code>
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
}: {
  part: AiPart;
  streaming: boolean;
}) {
  if (part.kind === 'text') {
    if (!part.text) return null;
    return <AiMarkdown text={part.text} streaming={streaming} />;
  }
  return <AiToolCard tool={part as AiToolPart} />;
});

const AssistantMessageView = memo(function AssistantMessageView({ message }: { message: AiMessage }) {
  const streaming = message.status === 'streaming';
  const empty = message.parts.length === 0 && !message.reasoning;
  return (
    <div
      className={`ai-message assistant ${message.status ?? 'done'}`}
      data-testid="ai-assistant-message"
      data-status={message.status ?? 'done'}
    >
      <div className="ai-message-head">
        <span className="ai-avatar" aria-hidden="true">
          <Glyph name="ai" size={13} />
        </span>
        <span className="ai-message-role">AI 助手</span>
      </div>
      <div className="ai-message-body">
        {message.reasoning && (
          <details className="ai-reasoning" open={streaming}>
            <summary>思考过程</summary>
            <p className="ai-reasoning-text">{message.reasoning}</p>
          </details>
        )}
        {message.parts.map((part, index) => (
          <AiPartView key={part.kind === 'tool' ? `${part.callId}-${index}` : index} part={part} streaming={streaming} />
        ))}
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

const UserMessageView = memo(function UserMessageView({ content }: { content: string }) {
  return (
    <div className="ai-message user" data-testid="ai-user-message">
      <p className="ai-user-bubble">{content}</p>
    </div>
  );
});

/**
 * Right-hand AI assistant column: conversation list, streaming Markdown
 * messages, tool call cards and an auto-growing composer. Rendered lazily by
 * the shell and kept mounted so conversations survive closing/reopening.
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
  const [sending, setSending] = useState(false);
  const [showList, setShowList] = useState(false);
  const [prefs, setPrefs] = useState<PreferencesDto_Serialize | null>(null);
  const [unavailable, setUnavailable] = useState('');
  const [atBottom, setAtBottom] = useState(true);
  const cancelRef = useRef<{ cancel: () => Promise<void> } | null>(null);
  const messagesRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const notesMutatedRef = useRef(onNotesMutated);
  notesMutatedRef.current = onNotesMutated;

  // Scroll-follow state: auto-follow pauses while the user reads history and
  // resumes at the bottom, on send, on conversation switch and on reopen.
  const followRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const scrollIntentRef = useRef<'smooth' | 'auto' | null>('smooth');

  const activeConversation: AiConversation =
    convState.conversations.find((item) => item.id === convState.activeId) ?? convState.conversations[0];
  const lastConversationIdRef = useRef(activeConversation.id);
  const wasOpenRef = useRef(open);

  function commit(next: AiConversationState): void {
    convStateRef.current = next;
    setConvState(next);
  }

  function performScroll(intent: 'smooth' | 'auto'): void {
    const element = messagesRef.current;
    if (!element) return;
    const behavior = prefersReducedMotion() ? 'auto' : intent;
    scrollMessagesToBottom(element, behavior);
    lastScrollTopRef.current = element.scrollTop;
  }

  function handleMessagesScroll(): void {
    const element = messagesRef.current;
    if (!element) return;
    const top = element.scrollTop;
    if (isNearBottom(element)) {
      followRef.current = true;
      setAtBottom(true);
    } else if (top < lastScrollTopRef.current - 1) {
      // Only an upward scroll pauses following: programmatic smooth scrolls
      // always move downward, so they never trip this branch.
      followRef.current = false;
      setAtBottom(false);
    }
    lastScrollTopRef.current = top;
  }

  function handleMessagesWheel(event: { deltaY: number }): void {
    if (event.deltaY < 0) {
      followRef.current = false;
      setAtBottom(false);
    }
  }

  function jumpToBottom(): void {
    followRef.current = true;
    setAtBottom(true);
    scrollIntentRef.current = 'smooth';
    performScroll('smooth');
  }

  // Debounced persistence: streaming updates arrive per token, so writing
  // localStorage on every delta would be wasteful. Unmount flushes the latest.
  useEffect(() => {
    const timer = setTimeout(() => saveConversations(convStateRef.current, storage), 250);
    return () => clearTimeout(timer);
  }, [convState, storage]);
  useEffect(
    () => () => {
      saveConversations(convStateRef.current, storage);
    },
    [storage],
  );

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

  // Switching conversations (or creating/deleting one) pins to the bottom.
  useEffect(() => {
    if (lastConversationIdRef.current === activeConversation.id) return;
    lastConversationIdRef.current = activeConversation.id;
    followRef.current = true;
    setAtBottom(true);
    scrollIntentRef.current = 'smooth';
    // A shorter conversation clamps scrollTop downward; never mistake that
    // for the user scrolling up.
    lastScrollTopRef.current = 0;
  }, [activeConversation.id]);

  // Follow new content while pinned; smooth for discrete changes (messages,
  // tool cards, completion, conversation switch) and instant for token deltas
  // so streaming never fights an in-progress smooth scroll.
  useEffect(() => {
    if (!followRef.current) {
      scrollIntentRef.current = null;
      return;
    }
    const intent = scrollIntentRef.current ?? 'auto';
    scrollIntentRef.current = null;
    performScroll(intent);
  }, [convState]);

  // Reopening the column scrolls to the newest message.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      followRef.current = true;
      setAtBottom(true);
      scrollIntentRef.current = 'smooth';
      performScroll('smooth');
    }
    wasOpenRef.current = open;
  }, [open]);

  // Auto-grow the composer between 52px and 160px.
  useEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = 'auto';
    const next = Math.min(160, Math.max(52, element.scrollHeight || 52));
    element.style.height = `${next}px`;
  }, [input]);

  async function send(textOverride?: string): Promise<void> {
    const content = (textOverride ?? input).trim();
    if (!content || sending) return;
    const current = convStateRef.current;
    const base =
      current.conversations.find((item) => item.id === current.activeId) ?? current.conversations[0];
    const history = chatHistoryFor(base.messages);
    const { conversation: nextConversation, assistantId } = withUserTurn(base, content);
    followRef.current = true;
    setAtBottom(true);
    scrollIntentRef.current = 'smooth';
    commit(replaceConversation(current, nextConversation));
    setInput('');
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
      messages: [...history, { role: 'user' as const, content }],
      note_context: activeNote
        ? { note_id: activeNote.id, title: activeNote.title, markdown }
        : null,
    };

    const onEvent = (event: AiEventPayload) => {
      if (event.request_id && event.request_id !== requestId) return;
      const latest = convStateRef.current;
      const target = latest.conversations.find((item) => item.id === conversationId);
      if (target) {
        scrollIntentRef.current =
          event.kind === 'text_delta' || event.kind === 'reasoning_delta' ? 'auto' : 'smooth';
        const result = applyAiEvent(target, assistantId, event);
        commit(replaceConversation(latest, result.conversation));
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
        setSending(false);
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
    const handle = cancelRef.current;
    if (handle) void handle.cancel();
  }

  function newConversation(): void {
    if (sending) return;
    followRef.current = true;
    setAtBottom(true);
    scrollIntentRef.current = 'smooth';
    lastScrollTopRef.current = 0;
    commit(addConversation(convStateRef.current));
    setShowList(false);
  }

  function selectConversation(id: string): void {
    if (sending) return;
    followRef.current = true;
    setAtBottom(true);
    scrollIntentRef.current = 'smooth';
    lastScrollTopRef.current = 0;
    commit({ ...convStateRef.current, activeId: id });
    setShowList(false);
  }

  function deleteConversation(id: string): void {
    if (sending) return;
    followRef.current = true;
    setAtBottom(true);
    scrollIntentRef.current = 'smooth';
    lastScrollTopRef.current = 0;
    commit(removeConversation(convStateRef.current, id));
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key !== 'Enter' || event.shiftKey) return;
    if (event.nativeEvent.isComposing) return;
    event.preventDefault();
    void send();
  }

  const needsKey = !!prefs && prefs.ai.provider !== 'custom' && !prefs.ai.api_key_set;

  return (
    <section className="ai-panel" aria-label="AI 助手">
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
              {activeConversation.messages.length === 0 ? (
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
                activeConversation.messages.map((message) =>
                  message.role === 'user' ? (
                    <UserMessageView key={message.id} content={message.content ?? ''} />
                  ) : (
                    <AssistantMessageView key={message.id} message={message} />
                  ),
                )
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
              <textarea
                ref={textareaRef}
                aria-label="向 AI 助手提问"
                rows={1}
                value={input}
                placeholder="输入问题，Enter 发送，Shift+Enter 换行"
                onChange={(event) => setInput(event.target.value)}
                onKeyDown={handleKeyDown}
              />
              <div className="ai-composer-row">
                <span className="ai-composer-model" data-testid="ai-model-chip">
                  {prefs
                    ? `${prefs.ai.model || '未选择模型'}${prefs.ai.supports_images ? ' · 支持图片' : ''}`
                    : ''}
                </span>
                <div className="ai-composer-buttons">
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
                      disabled={!input.trim() || needsKey}
                      title={needsKey ? '请先在设置中配置 API Key' : '发送'}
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
    </section>
  );
}
