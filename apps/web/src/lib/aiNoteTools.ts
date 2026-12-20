/**
 * Browser-side implementation of the sandbox `notes.*` API.
 *
 * Desktop runs these tools in Rust against SQLite; the browser bridge maps the
 * same tool names onto the existing server RPC commands so sandboxed
 * JavaScript can search/read/create/update/replace notes in the browser too.
 */

const VAULT = 'z-notes-web';
const READ_LIMIT = 60_000;

export interface WebNoteToolDeps {
  call(command: string, args?: Record<string, unknown>): Promise<unknown>;
  markMutation(): void;
  notifySaved(): void;
}

export interface WebNoteToolResult {
  ok: boolean;
  content: string;
  summary: string;
  mutated: boolean;
  note_id: number | null;
  created_note_id: number | null;
  note_ids: number[];
}

function okResult(
  payload: Record<string, unknown>,
  summary: string,
  mutated = false,
  noteId: number | null = null,
  noteIds: number[] = [],
): WebNoteToolResult {
  return {
    ok: true,
    content: JSON.stringify({ ok: true, ...payload }),
    summary,
    mutated,
    note_id: noteId,
    created_note_id: null,
    note_ids: noteIds,
  };
}

function failResult(error: string, extra: Record<string, unknown> = {}): WebNoteToolResult {
  return {
    ok: false,
    content: JSON.stringify({ ok: false, error, ...extra }),
    summary: `操作失败：${error}`,
    mutated: false,
    note_id: null,
    created_note_id: null,
    note_ids: [],
  };
}

function markdownFromBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks) || blocks.length === 0) return '';
  const contents = blocks
    .map((block) => (block && typeof block === 'object' ? (block as Record<string, unknown>).content : ''))
    .filter((content): content is string => typeof content === 'string');
  if (contents.length === 1) return contents[0];
  return contents.filter((content) => content.trim()).join('\n\n');
}

function treeEntries(tree: unknown): Array<Record<string, any>> {
  return Array.isArray(tree)
    ? tree
        .map((entry) => (entry && typeof entry === 'object' ? ((entry as any).node ?? entry) : null))
        .filter((node): node is Record<string, any> => !!node && typeof node === 'object')
    : [];
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function numArg(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function targetArgs(args: Record<string, unknown>): { note_id?: number; uid?: string } {
  const id = numArg(args.note_id);
  if (id !== null) return { note_id: id };
  if (typeof args.uid === 'string' && args.uid.trim()) return { uid: args.uid.trim() };
  return {};
}

async function resolveNoteId(
  args: Record<string, unknown>,
  deps: WebNoteToolDeps,
): Promise<{ id: number | null; error?: string }> {
  const target = targetArgs(args);
  if (target.note_id !== undefined) return { id: target.note_id };
  if (!target.uid) return { id: null, error: '缺少 note_id 或 uid' };
  const tree = await deps.call('list_tree', { dbPath: VAULT });
  const match = treeEntries(tree).find(
    (node) => node.uid === target.uid && node.node_type === 'note' && !node.deleted,
  );
  return match ? { id: Number(match.id) } : { id: null, error: `未找到 uid 为 ${target.uid} 的笔记` };
}

async function readMarkdown(
  noteId: number,
  deps: WebNoteToolDeps,
): Promise<{ note: any; markdown: string } | null> {
  const note = await deps.call('get_note', { dbPath: VAULT, id: noteId });
  if (!note || typeof note !== 'object') return null;
  return { note, markdown: markdownFromBlocks((note as any).blocks) };
}

/* ---- replacement helpers (mirrors core `replace_in_note` basics) ---- */

interface ReplacementOutcome {
  ok: boolean;
  newMarkdown?: string;
  replaced?: number;
  occurrences?: number;
  scope?: string;
  before?: string;
  after?: string;
  error?: string;
  extra?: Record<string, unknown>;
}

function snippetAround(text: string, start: number, end: number, radius = 40): string {
  return (
    (start > radius ? '…' : '') +
    text.slice(Math.max(0, start - radius), end + radius).replace(/\n/g, '\\n') +
    (end + radius < text.length ? '…' : '')
  );
}

function lineCol(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset);
  const lines = before.split('\n');
  return { line: lines.length, column: lines[lines.length - 1].length + 1 };
}

function paragraphRanges(markdown: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let blockStart: number | null = null;
  let fence: string | null = null;
  let offset = 0;
  for (const line of markdown.split(/(?<=\n)/)) {
    const lineStart = offset;
    offset += line.length;
    const trimmed = line.replace(/[\r\n]+$/, '').trim();
    const isFence = trimmed.startsWith('```') || trimmed.startsWith('~~~');
    if (fence) {
      if (blockStart === null) blockStart = lineStart;
      if (isFence && trimmed.startsWith(fence)) fence = null;
    } else if (isFence) {
      fence = trimmed.slice(0, 3);
      if (blockStart === null) blockStart = lineStart;
    } else if (!trimmed) {
      if (blockStart !== null) {
        let end = lineStart;
        while (end > blockStart && /\s/.test(markdown[end - 1])) end -= 1;
        if (end > blockStart) ranges.push([blockStart, end]);
        blockStart = null;
      }
    } else if (blockStart === null) {
      blockStart = lineStart;
    }
  }
  if (blockStart !== null) {
    let end = markdown.length;
    while (end > blockStart && /\s/.test(markdown[end - 1])) end -= 1;
    if (end > blockStart) ranges.push([blockStart, end]);
  }
  return ranges;
}

function headingRange(markdown: string, wanted: string): { start: number; end: number; text: string } | { error: string; candidates: string[] } {
  const needle = wanted.trim().replace(/^#+/, '').trim();
  const headings: Array<{ start: number; level: number; text: string }> = [];
  let fence: string | null = null;
  let offset = 0;
  for (const line of markdown.split(/(?<=\n)/)) {
    const lineStart = offset;
    offset += line.length;
    const trimmed = line.replace(/[\r\n]+$/, '').trim();
    const isFence = trimmed.startsWith('```') || trimmed.startsWith('~~~');
    if (fence) {
      if (isFence && trimmed.startsWith(fence)) fence = null;
      continue;
    }
    if (isFence) {
      fence = trimmed.slice(0, 3);
      continue;
    }
    const hashes = trimmed.match(/^#+/)?.[0].length ?? 0;
    if (hashes < 1 || hashes > 6) continue;
    const rest = trimmed.slice(hashes);
    if (rest && !/^[\s]/.test(rest)) continue;
    headings.push({ start: lineStart, level: hashes, text: rest.trim().replace(/#+$/, '').trim() });
  }
  const found = headings.find((h) => h.text === needle) ?? headings.find((h) => h.text.toLowerCase() === needle.toLowerCase());
  if (!found) {
    return { error: `未找到标题「${needle}」`, candidates: headings.slice(0, 20).map((h) => h.text) };
  }
  const index = headings.indexOf(found);
  const next = headings.slice(index + 1).find((h) => h.level <= found.level);
  return { start: found.start, end: next ? next.start : markdown.length, text: found.text };
}

export function replaceMarkdownText(
  markdown: string,
  oldText: string,
  newText: string,
  options: { occurrence?: number; all?: boolean; heading?: string; paragraph?: number } = {},
): ReplacementOutcome {
  if (!oldText) return { ok: false, error: 'old_text 不能为空' };
  if (oldText === newText) return { ok: false, error: 'old_text 与 new_text 相同，无需替换' };
  if (options.all && options.occurrence !== undefined) {
    return { ok: false, error: 'all 与 occurrence 不能同时使用' };
  }
  if (options.occurrence !== undefined && (!Number.isInteger(options.occurrence) || options.occurrence < 1)) {
    return { ok: false, error: 'occurrence 必须是从 1 开始的整数' };
  }
  if (options.heading && options.paragraph !== undefined) {
    return { ok: false, error: 'heading 与 paragraph 只能指定一个' };
  }
  let scopeStart = 0;
  let scopeEnd = markdown.length;
  let scope = '整篇笔记';
  if (options.heading) {
    const found = headingRange(markdown, options.heading);
    if ('error' in found) {
      return { ok: false, error: found.error, extra: { heading_candidates: found.candidates } };
    }
    scopeStart = found.start;
    scopeEnd = found.end;
    scope = `标题「${found.text}」`;
  } else if (options.paragraph !== undefined) {
    const ranges = paragraphRanges(markdown);
    if (!Number.isInteger(options.paragraph) || options.paragraph < 1 || options.paragraph > ranges.length) {
      return {
        ok: false,
        error: `段落编号 ${options.paragraph} 超出范围（共 ${ranges.length} 段）`,
        extra: { paragraph_count: ranges.length },
      };
    }
    [scopeStart, scopeEnd] = ranges[options.paragraph - 1];
    scope = `第 ${options.paragraph} 段`;
  }
  const part = markdown.slice(scopeStart, scopeEnd);
  const offsets: number[] = [];
  let from = 0;
  while (from <= part.length) {
    const found = part.indexOf(oldText, from);
    if (found === -1) break;
    offsets.push(found);
    from = found + oldText.length;
  }
  if (offsets.length === 0) {
    return { ok: false, error: `在${scope}中未找到要替换的文本`, extra: { occurrences: 0, scope } };
  }
  const candidates = {
    occurrences: offsets.length,
    scope,
    matches: offsets.slice(0, 10).map((offset, index) => {
      const absolute = scopeStart + offset;
      const position = lineCol(markdown, absolute);
      return {
        occurrence: index + 1,
        line: position.line,
        column: position.column,
        snippet: snippetAround(markdown, absolute, absolute + oldText.length),
      };
    }),
    matches_truncated: offsets.length > 10,
  };
  let selected: number[];
  if (options.all) selected = offsets;
  else if (options.occurrence !== undefined) {
    if (options.occurrence > offsets.length) {
      return {
        ok: false,
        error: `在${scope}中共找到 ${offsets.length} 处匹配，occurrence=${options.occurrence} 超出范围`,
        extra: candidates,
      };
    }
    selected = [offsets[options.occurrence - 1]];
  } else if (offsets.length === 1) selected = [offsets[0]];
  else {
    return {
      ok: false,
      error: `在${scope}中共找到 ${offsets.length} 处匹配，请用 occurrence（第几处）或 all=true 指定，或用 heading / paragraph 缩小范围`,
      extra: candidates,
    };
  }
  const before = snippetAround(markdown, scopeStart + selected[0], scopeStart + selected[0] + oldText.length);
  let rebuilt = markdown.slice(0, scopeStart);
  let last = 0;
  for (const offset of selected) {
    rebuilt += part.slice(last, offset) + newText;
    last = offset + oldText.length;
  }
  rebuilt += part.slice(last) + markdown.slice(scopeEnd);
  const newOffset = scopeStart + selected[0];
  const after = snippetAround(rebuilt, newOffset, newOffset + newText.length);
  return {
    ok: true,
    newMarkdown: rebuilt,
    replaced: selected.length,
    occurrences: offsets.length,
    scope,
    before,
    after,
  };
}

/* ---- tool dispatch ---- */

export async function runWebNoteTool(
  name: string,
  args: Record<string, unknown>,
  deps: WebNoteToolDeps,
): Promise<WebNoteToolResult> {
  try {
    if (name === 'list_folders') {
      const tree = await deps.call('list_tree', { dbPath: VAULT });
      const folders = treeEntries(tree)
        .filter((node) => node.node_type === 'folder' && !node.deleted)
        .map((node) => ({ id: Number(node.id), title: str(node.title), path: str(node.title) }));
      return okResult({ folders }, `查看文件夹（${folders.length} 个）`);
    }
    if (name === 'list_notes') {
      const limit = Math.min(50, Math.max(1, numArg(args.limit) ?? 20));
      const folderId = numArg(args.folder_id);
      const page = (await deps.call('list_notes', {
        dbPath: VAULT,
        page: { sort: 'updated', desc: true, limit: folderId === null ? limit : 50, cursor: null },
      })) as any;
      const notes = (Array.isArray(page?.notes) ? page.notes : [])
        .filter((note: any) => folderId === null || Number(note.parent_id) === folderId)
        .slice(0, limit)
        .map((note: any) => ({
          id: Number(note.id),
          title: str(note.title),
          folder_id: note.parent_id ?? null,
          updated_at: str(note.updated_at),
        }));
      return okResult({ notes }, `查看笔记列表（${notes.length} 篇）`);
    }
    if (name === 'search_notes') {
      const query = str(args.query).trim();
      if (!query) return failResult('搜索关键词不能为空');
      const limit = Math.min(20, Math.max(1, numArg(args.limit) ?? 8));
      const page = (await deps.call('search', {
        dbPath: VAULT,
        query,
        limit,
        cursor: null,
        sort: null,
        fields: null,
      })) as any;
      const hits = (Array.isArray(page?.items) ? page.items : []).map((hit: any) => ({
        id: Number(hit.node_id),
        title: str(hit.title),
        matched: str(hit.matched),
        snippet: str(hit.targets?.[0]?.snippet ?? hit.snippet),
      }));
      return okResult({ query, hits }, `检索「${query}」：${hits.length} 条结果`);
    }
    if (name === 'read_note') {
      const resolved = await resolveNoteId(args, deps);
      if (resolved.id === null) return failResult(resolved.error ?? '未找到笔记');
      const loaded = await readMarkdown(resolved.id, deps);
      if (!loaded) return failResult('未找到笔记');
      const totalChars = loaded.markdown.length;
      const truncated = totalChars > READ_LIMIT;
      const body = truncated ? loaded.markdown.slice(0, READ_LIMIT) : loaded.markdown;
      const payload: Record<string, unknown> = {
        id: resolved.id,
        title: str(loaded.note?.node?.title),
        folder_id: loaded.note?.node?.parent_id ?? null,
        updated_at: str(loaded.note?.node?.updated_at),
        markdown: body,
        truncated,
        total_chars: totalChars,
        shown_chars: truncated ? READ_LIMIT : totalChars,
      };
      if (truncated) {
        payload.hint =
          '正文已截断，未显示后面的内容。修改长笔记的局部内容请使用 replace_in_note，不要用 update_note 的 replace 整篇覆盖。';
      }
      return okResult(payload, `读取笔记《${str(loaded.note?.node?.title) || '未命名'}》`, false, resolved.id);
    }
    if (name === 'replace_in_note') {
      const resolved = await resolveNoteId(args, deps);
      if (resolved.id === null) return failResult(resolved.error ?? '未找到笔记');
      const loaded = await readMarkdown(resolved.id, deps);
      if (!loaded) return failResult('未找到笔记');
      const outcome = replaceMarkdownText(loaded.markdown, str(args.old_text), str(args.new_text), {
        occurrence: numArg(args.occurrence) ?? undefined,
        all: args.all === true,
        heading: str(args.heading) || undefined,
        paragraph: numArg(args.paragraph) ?? undefined,
      });
      if (!outcome.ok || outcome.newMarkdown === undefined) {
        return failResult(outcome.error ?? '替换失败', outcome.extra);
      }
      const written = (await deps.call('write_note', {
        dbPath: VAULT,
        noteId: resolved.id,
        content: outcome.newMarkdown,
        expectedMtime: str(loaded.note?.node?.updated_at) || null,
      })) as any;
      deps.markMutation();
      deps.notifySaved();
      const title = str(loaded.note?.node?.title) || '未命名';
      return okResult(
        {
          id: resolved.id,
          title,
          replaced: outcome.replaced,
          occurrences: outcome.occurrences,
          scope: outcome.scope,
          before: outcome.before,
          after: outcome.after,
          updated_at: str(written?.mtime ?? loaded.note?.node?.updated_at),
        },
        `替换笔记《${title}》（${outcome.replaced} 处）`,
        true,
        resolved.id,
        [resolved.id],
      );
    }
    if (name === 'update_note') {
      const resolved = await resolveNoteId(args, deps);
      if (resolved.id === null) return failResult(resolved.error ?? '未找到笔记');
      const loaded = await readMarkdown(resolved.id, deps);
      if (!loaded) return failResult('未找到笔记');
      const content = str(args.content);
      const mode = str(args.mode).toLowerCase() === 'append' ? 'append' : 'replace';
      const nextMarkdown =
        mode === 'append'
          ? loaded.markdown.trim()
            ? `${loaded.markdown.replace(/\s+$/, '')}\n\n${content}`
            : content
          : content;
      const written = (await deps.call('write_note', {
        dbPath: VAULT,
        noteId: resolved.id,
        content: nextMarkdown,
        expectedMtime: str(loaded.note?.node?.updated_at) || null,
      })) as any;
      let title = str(loaded.note?.node?.title) || '未命名';
      const newTitle = str(args.title).trim();
      if (newTitle && newTitle !== title) {
        await deps.call('rename_node', { dbPath: VAULT, id: resolved.id, title: newTitle });
        title = newTitle;
      }
      deps.markMutation();
      deps.notifySaved();
      return okResult(
        {
          id: resolved.id,
          title,
          mode,
          updated_at: str(written?.mtime ?? loaded.note?.node?.updated_at),
          chars: nextMarkdown.length,
        },
        `修改笔记《${title}》（${mode === 'append' ? '追加' : '替换'}正文）`,
        true,
        resolved.id,
        [resolved.id],
      );
    }
    if (name === 'create_note') {
      const title = str(args.title).trim();
      if (!title) return failResult('笔记标题不能为空');
      let folderId = numArg(args.folder_id);
      if (folderId === null) {
        const tree = await deps.call('list_tree', { dbPath: VAULT });
        const fallback = treeEntries(tree).find(
          (node) => node.node_type === 'folder' && node.parent_id === null && node.title === '默认',
        );
        folderId = fallback ? Number(fallback.id) : null;
      }
      const created = (await deps.call('create_note', {
        dbPath: VAULT,
        parentId: folderId,
        title,
        content: str(args.content),
        noteType: null,
      })) as any;
      deps.markMutation();
      deps.notifySaved();
      const id = Number(created?.node?.id ?? created?.id);
      return okResult(
        { id, title: str(created?.node?.title ?? title), folder_id: created?.node?.parent_id ?? folderId },
        `创建笔记《${title}》`,
        true,
        id,
        [id],
      );
    }
    return failResult(`未知工具：${name}`);
  } catch (error) {
    const message =
      error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : String(error);
    return failResult(message);
  }
}
