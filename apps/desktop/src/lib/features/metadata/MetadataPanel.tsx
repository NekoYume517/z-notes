import { showToast } from '../../components/toast';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { AttributeDto, NoteAttributeValueDto } from '../../ipc/bindings';
import { tagsApi as defaultTagsApi, type TagsApi } from '../tags/tagsApi';
import { metadataApi as defaultMetadataApi, type MetadataApi } from './metadataApi';
import {
  ATTRIBUTE_TYPES,
  ATTRIBUTE_TYPE_LABELS,
  attributeInputPlaceholder,
  attributeTypeLabel,
  attributeValueError,
  buildFrontmatterPreview,
  draftForValue,
  formatLocalDateTime,
  fromLocalDateTimeInput,
  parseAttributeOptions,
  parseMultiselect,
  parseOptionInput,
  toLocalDateTimeInput,
  usesOptions,
  type AttributeType,
} from './metadataModel';
import './MetadataPanel.css';

/**
 * System-owned attributes the tag subsystem keeps in sync (they duplicate the
 * dedicated 标签 section and would emit a second, conflicting `tags:` key in
 * the frontmatter preview). They are never shown or edited as custom
 * properties.
 */
const SYSTEM_ATTRIBUTES = new Set(['tags', 'inline_tags']);

function isUserAttribute(entry: NoteAttributeValueDto): boolean {
  return !SYSTEM_ATTRIBUTES.has(entry.attribute.name);
}

export interface MetadataPanelProps {
  dbPath: string;
  noteId: number;
  title: string;
  createdAt: string;
  updatedAt: string;
  api?: MetadataApi;
  tags?: TagsApi;
  /** Commit a new note title; `false` (or a rejection) surfaces an inline error. */
  onRenameTitle?: (title: string) => Promise<boolean | void> | boolean | void;
  /** Commit a new creation timestamp (UTC ISO); `false` keeps the inline error. */
  onSetCreatedAt?: (iso: string) => Promise<boolean | void> | boolean | void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Note metadata panel: title, tags, timestamps, custom properties and the
 * YAML Front Matter preview an export writes. */
export default function MetadataPanel({
  dbPath,
  noteId,
  title,
  createdAt,
  updatedAt,
  api = defaultMetadataApi,
  tags: tagsClient = defaultTagsApi,
  onRenameTitle,
  onSetCreatedAt,
}: MetadataPanelProps) {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [entries, setEntries] = useState<NoteAttributeValueDto[]>([]);
  const [activeIds, setActiveIds] = useState<number[]>([]);
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [attrErrors, setAttrErrors] = useState<Record<number, string>>({});

  const [titleDraft, setTitleDraft] = useState(title);
  const [titleError, setTitleError] = useState('');
  const cancelTitleRef = useRef(false);

  const [createdDraft, setCreatedDraft] = useState(() => toLocalDateTimeInput(createdAt));
  const [createdError, setCreatedError] = useState('');
  const cancelCreatedRef = useRef(false);

  const [tags, setTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState('');
  const [tagError, setTagError] = useState('');

  const [addSelection, setAddSelection] = useState('');
  const [showNewAttr, setShowNewAttr] = useState(false);
  const [newName, setNewName] = useState('');
  const [newType, setNewType] = useState<AttributeType>('text');
  const [newOptions, setNewOptions] = useState('');
  const [newAttrError, setNewAttrError] = useState('');
  const [creating, setCreating] = useState(false);

  // Load attribute definitions + values for the open note.
  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError('');
    setAttrErrors({});
    setAddSelection('');
    void Promise.all([api.listAttributes(dbPath), api.noteAttributes(dbPath, noteId)])
      .then(([, noteAttributes]) => {
        if (!active) return;
        const userAttributes = noteAttributes.filter(isUserAttribute);
        setEntries(userAttributes);
        setActiveIds(
          userAttributes
            .filter((entry) => entry.value != null)
            .map((entry) => entry.attribute.id),
        );
        const nextDrafts: Record<number, string> = {};
        for (const entry of userAttributes) {
          nextDrafts[entry.attribute.id] = draftForValue(
            entry.attribute.attr_type,
            entry.value,
          );
        }
        setDrafts(nextDrafts);
      })
      .catch((error: unknown) => {
        if (active) setLoadError(errorMessage(error));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, dbPath, noteId]);

  // Load the note's tags.
  useEffect(() => {
    let active = true;
    setTagError('');
    setTagInput('');
    setTags([]);
    void tagsClient
      .listNoteTags(dbPath, noteId)
      .then((list) => {
        if (active) setTags(list);
      })
      .catch((error: unknown) => {
        if (active) setTagError(errorMessage(error));
      });
    return () => {
      active = false;
    };
  }, [tagsClient, dbPath, noteId]);

  // Keep local drafts in sync when the note's stored metadata changes.
  useEffect(() => {
    setTitleDraft(title);
    setTitleError('');
  }, [title, noteId]);

  useEffect(() => {
    setCreatedDraft(toLocalDateTimeInput(createdAt));
    setCreatedError('');
  }, [createdAt, noteId]);

  async function commitTitle(): Promise<void> {
    if (cancelTitleRef.current) {
      cancelTitleRef.current = false;
      return;
    }
    const next = titleDraft.trim() || '未命名';
    setTitleDraft(next);
    if (next === title) {
      setTitleError('');
      return;
    }
    try {
      const result = onRenameTitle ? await onRenameTitle(next) : true;
      setTitleError(result === false ? '标题保存失败' : '');
    } catch (error) {
      setTitleError(errorMessage(error));
    }
  }

  function handleTitleKeydown(event: ReactKeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.currentTarget.blur();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancelTitleRef.current = true;
      setTitleDraft(title);
      setTitleError('');
      event.currentTarget.blur();
    }
  }

  async function commitCreated(): Promise<void> {
    if (cancelCreatedRef.current) {
      cancelCreatedRef.current = false;
      return;
    }
    const iso = fromLocalDateTimeInput(createdDraft);
    if (!iso) {
      setCreatedError('请输入有效的日期时间');
      return;
    }
    if (iso === createdAt) {
      setCreatedError('');
      return;
    }
    try {
      const result = onSetCreatedAt ? await onSetCreatedAt(iso) : true;
      setCreatedError(result === false ? '创建时间保存失败' : '');
    } catch (error) {
      setCreatedError(errorMessage(error));
    }
  }

  function handleCreatedKeydown(event: ReactKeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.currentTarget.blur();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancelCreatedRef.current = true;
      setCreatedDraft(toLocalDateTimeInput(createdAt));
      setCreatedError('');
      event.currentTarget.blur();
    }
  }

  async function addTag(): Promise<void> {
    const tag = tagInput.trim();
    if (!tag) return;
    setTagError('');
    try {
      const list = await tagsClient.assignTag(dbPath, noteId, tag);
      setTags(list);
      setTagInput('');
    } catch (error) {
      showToast(errorMessage(error), 'error');
    }
  }

  async function removeTag(tag: string): Promise<void> {
    setTagError('');
    try {
      setTags(await tagsClient.unassignTag(dbPath, noteId, tag));
    } catch (error) {
      showToast(errorMessage(error), 'error');
    }
  }

  function draftOf(entry: NoteAttributeValueDto): string {
    return drafts[entry.attribute.id] ?? draftForValue(entry.attribute.attr_type, entry.value);
  }

  function changeDraft(id: number, value: string): void {
    setDrafts((prev) => ({ ...prev, [id]: value }));
    setAttrErrors((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }

  function setAttrError(id: number, message: string): void {
    setAttrErrors((prev) => ({ ...prev, [id]: message }));
  }

  function clearAttrError(id: number): void {
    setAttrErrors((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }

  /** Validate and persist one attribute value for the open note. */
  async function saveValue(entry: NoteAttributeValueDto, raw: string): Promise<void> {
    const attribute = entry.attribute;
    const type = attribute.attr_type;
    let payload: string | null;
    if (type === 'checkbox') {
      payload = raw === 'true' || raw === '1' ? 'true' : 'false';
    } else if (type === 'multiselect') {
      const items = parseMultiselect(raw);
      const allowed = parseAttributeOptions(attribute.options);
      const invalid = items.find((item) => !allowed.includes(item));
      if (invalid) {
        setAttrError(attribute.id, `选项「${invalid}」不在允许范围内`);
        return;
      }
      payload = JSON.stringify(items);
    } else if (type === 'text') {
      payload = raw.trim() === '' ? null : raw;
    } else {
      const local = attributeValueError(type, raw);
      if (local) {
        setAttrError(attribute.id, local);
        return;
      }
      payload = raw.trim() === '' ? null : raw.trim();
      if (type === 'select' && payload !== null) {
        const allowed = parseAttributeOptions(attribute.options);
        if (!allowed.includes(payload)) {
          setAttrError(attribute.id, '请选择有效的选项');
          return;
        }
      }
    }
    try {
      await api.setAttributeValue(dbPath, noteId, attribute.id, payload);
      setEntries((prev) =>
        prev.map((item) =>
          item.attribute.id === attribute.id ? { ...item, value: payload } : item,
        ),
      );
      clearAttrError(attribute.id);
      if (payload === null) {
        setActiveIds((prev) => prev.filter((id) => id !== attribute.id));
        setDrafts((prev) => ({
          ...prev,
          [attribute.id]: draftForValue(type, null),
        }));
      } else {
        setDrafts((prev) => ({
          ...prev,
          [attribute.id]: draftForValue(type, payload),
        }));
      }
    } catch (error) {
      setAttrError(attribute.id, errorMessage(error));
    }
  }

  async function clearValue(entry: NoteAttributeValueDto): Promise<void> {
    const attribute = entry.attribute;
    try {
      await api.setAttributeValue(dbPath, noteId, attribute.id, null);
      setEntries((prev) =>
        prev.map((item) =>
          item.attribute.id === attribute.id ? { ...item, value: null } : item,
        ),
      );
      setActiveIds((prev) => prev.filter((id) => id !== attribute.id));
      setDrafts((prev) => ({
        ...prev,
        [attribute.id]: draftForValue(attribute.attr_type, null),
      }));
      clearAttrError(attribute.id);
    } catch (error) {
      setAttrError(attribute.id, errorMessage(error));
    }
  }

  function addExistingAttribute(): void {
    const id = Number(addSelection);
    if (!Number.isFinite(id) || id <= 0) return;
    const entry = entries.find((item) => item.attribute.id === id);
    if (!entry) return;
    setActiveIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
    setDrafts((prev) => ({
      ...prev,
      [id]: prev[id] ?? draftForValue(entry.attribute.attr_type, null),
    }));
    setAddSelection('');
  }

  async function createNewAttribute(): Promise<void> {
    const name = newName.trim();
    if (!name) {
      setNewAttrError('请输入属性名称');
      return;
    }
    const options = usesOptions(newType) ? parseOptionInput(newOptions) : [];
    if (usesOptions(newType) && options.length === 0) {
      setNewAttrError('请至少填写一个选项');
      return;
    }
    setCreating(true);
    setNewAttrError('');
    try {
      const definition: AttributeDto = await api.createAttribute(
        dbPath,
        name,
        newType,
        options,
      );
      const entry: NoteAttributeValueDto = { attribute: definition, value: null };
      setEntries((prev) =>
        [...prev, entry].sort((a, b) => a.attribute.name.localeCompare(b.attribute.name)),
      );
      setActiveIds((prev) => (prev.includes(definition.id) ? prev : [...prev, definition.id]));
      setDrafts((prev) => ({
        ...prev,
        [definition.id]: draftForValue(definition.attr_type, null),
      }));
      setNewName('');
      setNewOptions('');
      setNewType('text');
      setShowNewAttr(false);
    } catch (error) {
      setNewAttrError(errorMessage(error));
    } finally {
      setCreating(false);
    }
  }

  const activeSet = useMemo(() => new Set(activeIds), [activeIds]);
  const activeEntries = useMemo(
    () => entries.filter((entry) => activeSet.has(entry.attribute.id)),
    [entries, activeSet],
  );
  const unassigned = useMemo(
    () => entries.filter((entry) => !activeSet.has(entry.attribute.id)),
    [entries, activeSet],
  );
  const frontmatter = useMemo(
    () =>
      buildFrontmatterPreview({
        title: titleDraft.trim() || title || '未命名',
        createdAt,
        updatedAt,
        tags,
        attributes: activeEntries.map((entry) => ({
          name: entry.attribute.name,
          value: entry.value ?? null,
        })),
      }),
    [titleDraft, title, createdAt, updatedAt, tags, activeEntries],
  );

  function handleTextChange(entry: NoteAttributeValueDto, event: ChangeEvent<HTMLInputElement>): void {
    changeDraft(entry.attribute.id, event.target.value);
  }

  function commitOnEnter(event: ReactKeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.currentTarget.blur();
    }
  }

  function renderControl(entry: NoteAttributeValueDto) {
    const attribute = entry.attribute;
    const type = attribute.attr_type;
    const draft = draftOf(entry);
    const options = parseAttributeOptions(attribute.options);
    if (type === 'checkbox') {
      return (
        <label className="metadata-checkbox">
          <input
            type="checkbox"
            aria-label={`${attribute.name} 值`}
            checked={draft === 'true' || draft === '1'}
            onChange={(event) => {
              const next = event.target.checked ? 'true' : 'false';
              changeDraft(attribute.id, next);
              void saveValue(entry, next);
            }}
          />
          <span>{draft === 'true' || draft === '1' ? '已勾选' : '未勾选'}</span>
        </label>
      );
    }
    if (type === 'select') {
      return (
        <select
          className="metadata-control"
          aria-label={`${attribute.name} 值`}
          value={draft}
          onChange={(event) => {
            const next = event.target.value;
            changeDraft(attribute.id, next);
            void saveValue(entry, next);
          }}
        >
          <option value="">未设置</option>
          {options.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      );
    }
    if (type === 'multiselect') {
      const selected = parseMultiselect(draft);
      if (options.length === 0) {
        return <p className="metadata-empty">此属性没有可选项</p>;
      }
      return (
        <div className="metadata-multiselect" role="group" aria-label={`${attribute.name} 值`}>
          {options.map((option) => (
            <label key={option} className="metadata-checkbox">
              <input
                type="checkbox"
                aria-label={option}
                checked={selected.includes(option)}
                onChange={(event) => {
                  const next = event.target.checked
                    ? [...selected, option]
                    : selected.filter((item) => item !== option);
                  const serialized = JSON.stringify(next);
                  changeDraft(attribute.id, serialized);
                  void saveValue(entry, serialized);
                }}
              />
              <span>{option}</span>
            </label>
          ))}
        </div>
      );
    }
    const inputType =
      type === 'number' || type === 'relation' ? 'number' : type === 'date' ? 'date' : type === 'url' ? 'url' : 'text';
    return (
      <input
        className="metadata-control"
        type={inputType}
        step={type === 'relation' ? 1 : type === 'number' ? 'any' : undefined}
        aria-label={`${attribute.name} 值`}
        placeholder={attributeInputPlaceholder(type)}
        value={draft}
        onChange={(event) => handleTextChange(entry, event)}
        onBlur={() => void saveValue(entry, draftOf(entry))}
        onKeyDown={commitOnEnter}
      />
    );
  }

  function renderAttributeRow(entry: NoteAttributeValueDto) {
    const attribute = entry.attribute;
    const error = attrErrors[attribute.id];
    return (
      <li className="metadata-attr" key={attribute.id} data-attribute-id={attribute.id}>
        <div className="metadata-attr-head">
          <span className="metadata-attr-name">{attribute.name}</span>
          <span className="metadata-attr-type">{attributeTypeLabel(attribute.attr_type)}</span>
          <button
            type="button"
            className="metadata-clear"
            aria-label={`清除 ${attribute.name}`}
            title="清除该属性值"
            onClick={() => void clearValue(entry)}
          >
            清除
          </button>
        </div>
        {renderControl(entry)}
        {error && (
          <p className="metadata-error" role="alert">
            {error}
          </p>
        )}
      </li>
    );
  }

  return (
    <section className="metadata-panel" aria-label="笔记属性">
      {loadError && (
        <p className="metadata-error" role="alert">
          {loadError}
        </p>
      )}
      {loading && entries.length === 0 && !loadError && (
        <p className="metadata-empty" role="status">
          正在加载属性…
        </p>
      )}
      {!loading && !loadError && (
        <>
          <section className="metadata-section" aria-label="标题">
            <h3 className="metadata-section-title">标题</h3>
            <input
              className="metadata-control metadata-title-input"
              aria-label="笔记标题"
              value={titleDraft}
              spellCheck={false}
              onChange={(event) => {
                cancelTitleRef.current = false;
                setTitleDraft(event.target.value);
                if (titleError) setTitleError('');
              }}
              onFocus={() => {
                cancelTitleRef.current = false;
              }}
              onBlur={() => void commitTitle()}
              onKeyDown={handleTitleKeydown}
            />
            {titleError && (
              <p className="metadata-error" role="alert">
                {titleError}
              </p>
            )}
          </section>

          <section className="metadata-section" aria-label="标签">
            <h3 className="metadata-section-title">标签</h3>
            <div className="metadata-chips">
              {tags.length === 0 ? (
                <span className="metadata-empty">暂无标签</span>
              ) : (
                tags.map((tag) => (
                  <span className="metadata-chip" key={tag}>
                    <span className="metadata-chip-label">{tag}</span>
                    <button
                      type="button"
                      className="metadata-chip-remove"
                      aria-label={`移除标签 ${tag}`}
                      title="移除标签"
                      onClick={() => void removeTag(tag)}
                    >
                      ×
                    </button>
                  </span>
                ))
              )}
            </div>
            <div className="metadata-inline">
              <input
                className="metadata-control"
                aria-label="添加标签"
                placeholder="输入标签后回车"
                value={tagInput}
                onChange={(event) => setTagInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void addTag();
                  }
                }}
              />
              <button
                type="button"
                className="metadata-button"
                disabled={!tagInput.trim()}
                onClick={() => void addTag()}
              >
                添加
              </button>
            </div>
            {tagError && (
              <p className="metadata-error" role="alert">
                {tagError}
              </p>
            )}
          </section>

          <section className="metadata-section" aria-label="时间">
            <h3 className="metadata-section-title">时间</h3>
            <label className="metadata-field">
              <span>创建时间</span>
              <input
                className="metadata-control"
                type="datetime-local"
                aria-label="创建时间"
                value={createdDraft}
                onChange={(event) => {
                  cancelCreatedRef.current = false;
                  setCreatedDraft(event.target.value);
                  if (createdError) setCreatedError('');
                }}
                onFocus={() => {
                  cancelCreatedRef.current = false;
                }}
                onBlur={() => void commitCreated()}
                onKeyDown={handleCreatedKeydown}
              />
            </label>
            {createdError && (
              <p className="metadata-error" role="alert">
                {createdError}
              </p>
            )}
            <p className="metadata-readonly">
              更新时间：<time dateTime={updatedAt}>{formatLocalDateTime(updatedAt)}</time>
            </p>
          </section>

          <section className="metadata-section" aria-label="自定义属性">
            <h3 className="metadata-section-title">自定义属性</h3>
            {activeEntries.length === 0 ? (
              <p className="metadata-empty">暂无自定义属性</p>
            ) : (
              <ul className="metadata-attrs">{activeEntries.map(renderAttributeRow)}</ul>
            )}
            {unassigned.length > 0 && (
              <div className="metadata-inline metadata-add-row">
                <select
                  className="metadata-control"
                  aria-label="选择要添加的属性"
                  value={addSelection}
                  onChange={(event) => setAddSelection(event.target.value)}
                >
                  <option value="">选择已有属性…</option>
                  {unassigned.map((entry) => (
                    <option key={entry.attribute.id} value={String(entry.attribute.id)}>
                      {entry.attribute.name}（{attributeTypeLabel(entry.attribute.attr_type)}）
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="metadata-button"
                  disabled={!addSelection}
                  onClick={addExistingAttribute}
                >
                  添加属性
                </button>
              </div>
            )}
            {!showNewAttr ? (
              <button
                type="button"
                className="metadata-button metadata-secondary"
                onClick={() => setShowNewAttr(true)}
              >
                新建属性
              </button>
            ) : (
              <div className="metadata-new-attr">
                <input
                  className="metadata-control"
                  aria-label="属性名称"
                  placeholder="属性名称"
                  value={newName}
                  onChange={(event) => setNewName(event.target.value)}
                />
                <select
                  className="metadata-control"
                  aria-label="属性类型"
                  value={newType}
                  onChange={(event) => setNewType(event.target.value as AttributeType)}
                >
                  {ATTRIBUTE_TYPES.map((type) => (
                    <option key={type} value={type}>
                      {ATTRIBUTE_TYPE_LABELS[type]}
                    </option>
                  ))}
                </select>
                {usesOptions(newType) && (
                  <input
                    className="metadata-control"
                    aria-label="可选项"
                    placeholder="选项用逗号或换行分隔"
                    value={newOptions}
                    onChange={(event) => setNewOptions(event.target.value)}
                  />
                )}
                <div className="metadata-inline">
                  <button
                    type="button"
                    className="metadata-button"
                    disabled={creating}
                    onClick={() => void createNewAttribute()}
                  >
                    {creating ? '正在创建…' : '创建属性'}
                  </button>
                  <button
                    type="button"
                    className="metadata-button metadata-secondary"
                    onClick={() => {
                      setShowNewAttr(false);
                      setNewAttrError('');
                    }}
                  >
                    取消
                  </button>
                </div>
                {newAttrError && (
                  <p className="metadata-error" role="alert">
                    {newAttrError}
                  </p>
                )}
              </div>
            )}
          </section>

          <details className="metadata-frontmatter">
            <summary>YAML Front Matter 预览</summary>
            <pre aria-label="YAML Front Matter 预览">{frontmatter}</pre>
          </details>
        </>
      )}
    </section>
  );
}
