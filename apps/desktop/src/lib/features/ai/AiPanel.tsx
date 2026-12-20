import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import Glyph from '../../design/Glyph';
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
}

const SUGGESTIONS = ['总结当前笔记', '检索笔记库中的相关内容', '帮我新建一篇笔记'];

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

function renderPart(part: AiPart, index: number) {
  if (part.kind === 'text') {
    return (
      <p key={index} className="ai-message-text">
        {part.text}
      </p>
    );
  }
  const tool = part as AiToolPart;
  const statusText = tool.status === 'running' ? '执行中…' : tool.status === 'done' ? '完成' : '失败';
  return (
    <div key={`${tool.callId}-${index}`} className={`ai-tool-card ${tool.status}`} data-testid="ai-tool-card" data-tool={tool.name}>
      <div className="ai-tool-head">
        <span className="ai-tool-dot" aria-hidden="true" />
        <span className="ai-tool-label">{tool.label}</span>
        <span className="ai-tool-status">{statusText}</span>
      </div>
      {tool.summary && <p className="ai-tool-summary">{tool.summary}</p>}
      {tool.status === 'running' && tool.arguments != null && (
        <code className="ai-tool-args">{previewArguments(tool.arguments)}</code>
      )}
      {tool.mutated && tool.status === 'done' && <span className="ai-tool-badge">已修改笔记</span>}
    </div>
  );
}

function AssistantMessageView({ message }: { message: AiMessage }) {
  const empty = message.parts.length === 0 && !message.reasoning;
  return (
    <div className={`ai-message assistant ${message.status ?? 'done'}`} data-testid="ai-assistant-message">
      <div className="ai-message-role">AI 助手</div>
      {message.reasoning && (
        <details className="ai-reasoning" open={message.status === 'streaming'}>
          <summary>思考过程</summary>
          <p>{message.reasoning}</p>
        </details>
      )}
      {message.parts.map(renderPart)}
      {message.status === 'streaming' && empty && (
        <p className="ai-thinking" data-testid="ai-thinking">思考中…</p>
      )}
      {message.status === 'cancelled' && <p className="ai-message-note">已停止生成。</p>}
      {message.status === 'error' && (
        <p className="ai-message-error" role="alert">{message.error || 'AI 请求失败'}</p>
      )}
      {message.usage && (
        <div className="ai-message-usage">{formatTurnUsage(message.usage)}</div>
      )}
    </div>
  );
}

/**
 * Right-hand AI assistant column: conversation list, streaming messages, tool
 * call cards and a composer. Rendered lazily by the shell and kept mounted so
 * conversations survive closing/reopening the column.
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
}: AiPanelProps) {
  const [convState, setConvState] = useState<AiConversationState>(() => loadConversations(storage));
  const convStateRef = useRef(convState);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [showList, setShowList] = useState(false);
  const [prefs, setPrefs] = useState<PreferencesDto_Serialize | null>(null);
  const [unavailable, setUnavailable] = useState('');
  const cancelRef = useRef<{ cancel: () => Promise<void> } | null>(null);
  const messagesRef = useRef<HTMLDivElement | null>(null);
  const notesMutatedRef = useRef(onNotesMutated);
  notesMutatedRef.current = onNotesMutated;

  const activeConversation: AiConversation =
    convState.conversations.find((item) => item.id === convState.activeId) ?? convState.conversations[0];

  function commit(next: AiConversationState): void {
    convStateRef.current = next;
    setConvState(next);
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

  // Keep the newest message in view as text streams in.
  useEffect(() => {
    const element = messagesRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [convState]);

  async function send(textOverride?: string): Promise<void> {
    const content = (textOverride ?? input).trim();
    if (!content || sending) return;
    const current = convStateRef.current;
    const base =
      current.conversations.find((item) => item.id === current.activeId) ?? current.conversations[0];
    const history = chatHistoryFor(base.messages);
    const { conversation: nextConversation, assistantId } = withUserTurn(base, content);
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
    commit(addConversation(convStateRef.current));
    setShowList(false);
  }

  function selectConversation(id: string): void {
    if (sending) return;
    commit({ ...convStateRef.current, activeId: id });
    setShowList(false);
  }

  function deleteConversation(id: string): void {
    if (sending) return;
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
          <Glyph name="callout" size={16} />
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
          <Glyph name="callout" size={22} />
          <p>{unavailable}</p>
        </div>
      ) : (
        <>
          <div className="ai-panel-context" data-testid="ai-note-context">
            {activeNote ? (
              <>
                <Glyph name="file" size={13} />
                <span>
                  当前笔记：《{activeNote.title || '未命名'}》
                </span>
              </>
            ) : (
              <span>未打开笔记 · AI 仍可检索和创建笔记</span>
            )}
          </div>

          {needsKey && (
            <div className="ai-setup-banner" role="status" data-testid="ai-setup-banner">
              <span>还没有配置 AI 服务商的 API Key，配置后才能开始对话。</span>
              {onOpenSettings && (
                <button type="button" onClick={onOpenSettings}>前往设置</button>
              )}
            </div>
          )}

          <div className="ai-messages" ref={messagesRef} aria-live="polite" data-testid="ai-messages">
            {activeConversation.messages.length === 0 ? (
              <div className="ai-empty">
                <h3>有什么可以帮你？</h3>
                <p>我可以读取、检索、创建和修改你的笔记。试试下面的问题，或直接输入。</p>
                <div className="ai-suggestions">
                  {SUGGESTIONS.map((suggestion) => (
                    <button
                      key={suggestion}
                      type="button"
                      onClick={() => setInput(suggestion)}
                    >
                      {suggestion}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              activeConversation.messages.map((message) =>
                message.role === 'user' ? (
                  <div key={message.id} className="ai-message user" data-testid="ai-user-message">
                    <div className="ai-message-role">你</div>
                    <p className="ai-message-text">{message.content}</p>
                  </div>
                ) : (
                  <AssistantMessageView key={message.id} message={message} />
                ),
              )
            )}
          </div>

          <footer className="ai-composer">
            <textarea
              aria-label="向 AI 助手提问"
              rows={2}
              value={input}
              placeholder="输入问题，Enter 发送，Shift+Enter 换行"
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={handleKeyDown}
            />
            <div className="ai-composer-row">
              <span className="ai-composer-model" data-testid="ai-model-chip">
                {prefs ? `${prefs.ai.model || '未选择模型'}${prefs.ai.supports_images ? ' · 支持图片' : ''}` : ''}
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
            <p className="ai-composer-hint">AI 可能会出错，修改笔记前请核对结果；工具调用在本地执行。</p>
          </footer>
        </>
      )}
    </section>
  );
}
