/**
 * Pure metadata helpers for the note properties panel.
 *
 * Keeps the attribute type labels, option parsing, value formatting and local
 * validation (mirroring the backend's `validate_attribute_value` rules) plus
 * the YAML Front Matter preview builder free of React/DOM so they can be unit
 * tested directly. The backend remains the source of truth; local validation
 * only gives an immediate Chinese hint before a round trip.
 */

export type AttributeType =
  | 'text'
  | 'number'
  | 'date'
  | 'select'
  | 'multiselect'
  | 'checkbox'
  | 'url'
  | 'relation';

export const ATTRIBUTE_TYPES: readonly AttributeType[] = [
  'text',
  'number',
  'date',
  'select',
  'multiselect',
  'checkbox',
  'url',
  'relation',
];

export const ATTRIBUTE_TYPE_LABELS: Record<AttributeType, string> = {
  text: '文本',
  number: '数字',
  date: '日期',
  select: '单选',
  multiselect: '多选',
  checkbox: '复选框',
  url: '链接',
  relation: '关联',
};

/** Chinese label for an attribute type; unknown values pass through. */
export function attributeTypeLabel(type: string): string {
  return ATTRIBUTE_TYPE_LABELS[type as AttributeType] ?? type;
}

/** Whether the type uses an option list (`select` / `multiselect`). */
export function usesOptions(type: string): boolean {
  return type === 'select' || type === 'multiselect';
}

/** Parse the stored JSON array of options, falling back to an empty list. */
export function parseAttributeOptions(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

/** Parse a `multiselect` value (a JSON string array). */
export function parseMultiselect(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

/** Turn the comma/newline separated options input into a clean list. */
export function parseOptionInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\n,，]/)) {
    const value = part.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** Initial draft text for an attribute's control from its stored value. */
export function draftForValue(attrType: string, value: string | null | undefined): string {
  if (value == null) {
    if (attrType === 'checkbox') return 'false';
    if (attrType === 'multiselect') return '[]';
    return '';
  }
  if (attrType === 'date') return value.slice(0, 10);
  return value;
}

/** Human-readable display of a stored value (used in the frontmatter preview). */
export function formatAttributeValue(attrType: string, value: string | null | undefined): string {
  if (value == null || value === '') return '—';
  if (attrType === 'checkbox') return value === 'true' || value === '1' ? '是' : '否';
  if (attrType === 'multiselect') {
    const items = parseMultiselect(value);
    return items.length > 0 ? items.join('、') : '—';
  }
  return value;
}

/** Placeholder text for each attribute input type. */
export function attributeInputPlaceholder(attrType: string): string {
  switch (attrType) {
    case 'number':
      return '输入数字';
    case 'date':
      return '';
    case 'url':
      return 'https://…';
    case 'relation':
      return '目标节点 ID';
    default:
      return '输入值';
  }
}

/**
 * Local validation mirroring the backend rules. Returns a Chinese message for
 * an invalid value, or `null` when it looks acceptable (blank clears the value).
 */
export function attributeValueError(attrType: string, value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  switch (attrType) {
    case 'number':
      return Number.isFinite(Number(trimmed)) ? null : '请输入有效的数字';
    case 'date':
      return /^\d{4}-\d{2}-\d{2}(?:[T ].*)?$/.test(trimmed) ? null : '日期格式应为 YYYY-MM-DD';
    case 'checkbox':
      return /^(?:true|false|1|0)$/.test(trimmed) ? null : '复选框只能是 true 或 false';
    case 'url':
      return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? null : '请输入带协议的链接（如 https://…）';
    case 'relation':
      return /^-?\d+$/.test(trimmed) ? null : '关联值应为节点 ID（整数）';
    default:
      return null;
  }
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function parseDate(value: string): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Local `YYYY-MM-DD HH:mm` label for an ISO timestamp. */
export function formatLocalDateTime(value: string): string {
  const date = parseDate(value);
  if (!date) return value || '—';
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

/** Value for `<input type="datetime-local">` in local time (or empty). */
export function toLocalDateTimeInput(value: string): string {
  const date = parseDate(value);
  if (!date) return '';
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

/** Convert a `datetime-local` input value back into a UTC ISO string. */
export function fromLocalDateTimeInput(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

/** Quote a YAML scalar only when plain spelling would be ambiguous. */
export function yamlScalar(value: string): string {
  const text = value.replace(/\r\n?/g, '\n');
  const safe =
    text.length > 0 &&
    text === text.trim() &&
    /^[^\s:#"'\-[\]{}&*!|>%@`,?]/.test(text) &&
    !/["'\n\r\t#]/.test(text) &&
    !/(?::\s|:$)/.test(text) &&
    !/^(?:true|false|null|~|-?\d+(?:\.\d+)?)$/i.test(text);
  if (safe) return text;
  return `"${text
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')}"`;
}

export interface FrontmatterAttribute {
  name: string;
  value: string | null;
}

export interface FrontmatterInput {
  title: string;
  createdAt: string;
  updatedAt: string;
  tags: readonly string[];
  attributes: readonly FrontmatterAttribute[];
}

/**
 * Preview of the YAML Front Matter that an export writes for the open note.
 *
 * Mirrors the export layout (`---` fences, one `key: value` per line) while
 * also surfacing the note-level fields the panel can edit (title, tags, created
 * and updated timestamps) and every set custom attribute.
 */
export function buildFrontmatterPreview(input: FrontmatterInput): string {
  const lines: string[] = ['---'];
  lines.push(`title: ${yamlScalar(input.title || '未命名')}`);
  lines.push(`created_at: ${yamlScalar(input.createdAt)}`);
  lines.push(`updated_at: ${yamlScalar(input.updatedAt)}`);
  lines.push(
    input.tags.length > 0
      ? `tags: [${input.tags.map(yamlScalar).join(', ')}]`
      : 'tags: []',
  );
  for (const attribute of input.attributes) {
    if (attribute.value == null || attribute.value.trim() === '') continue;
    lines.push(`${yamlScalar(attribute.name)}: ${yamlScalar(attribute.value)}`);
  }
  lines.push('---');
  return `${lines.join('\n')}\n`;
}
