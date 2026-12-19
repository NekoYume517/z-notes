import { showToast } from '../../components/toast';
import { useEffect, useRef, useState } from 'react';
import { usePrompt } from '../../components/usePrompt';
import type { TagEntryDto } from '../../ipc/bindings';
import { pathsWithChildren, selectionLabel, toggleCollapsed, toggleSelection, visibleTagEntries } from './tagTree';
import { tagsApi, type TagFilterMode } from './tagsApi';
import './TagsPanel.css';

interface Props {
  dbPath: string;
  noteId?: number;
  onfilter: (ids: number[], active: boolean) => void;
}

export default function TagsPanel({ dbPath, noteId, onfilter }: Props) {
  const { askPrompt, askConfirm, dialog } = usePrompt();
  const [entries, setEntries] = useState<TagEntryDto[]>([]);
  const [collapsed, fold] = useState(new Set<string>());
  const [selected, select] = useState<string[]>([]);
  const [mode, setMode] = useState<TagFilterMode>('all');
  const [count, setCount] = useState<number>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const request = useRef(0);
  const branches = pathsWithChildren(entries);

  useEffect(() => {
    let active = true;
    void tagsApi.listTags(dbPath).then(list => { if (active) setEntries(list); })
      .catch(reason => { if (active) setError(String(reason)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; request.current++; };
  }, [dbPath]);

  async function filter(paths: string[], filterMode: TagFilterMode = mode) {
    const id = ++request.current;
    select(paths);
    setCount(undefined);
    try {
      const ids = paths.length ? await tagsApi.crossFilterTags(dbPath, paths, null, filterMode) : [];
      if (id !== request.current) return;
      if (paths.length) setCount(ids.length);
      onfilter(ids, paths.length > 0);
    } catch (reason) { if (id === request.current) showToast(String(reason), 'error'); }
  }

  function changeMode(next: TagFilterMode) {
    if (next === mode) return;
    setMode(next);
    if (selected.length) void filter(selected, next);
  }

  async function action(kind: 'new' | 'rename' | 'delete' | 'assign', path = '') {
    setError('');
    try {
      const inside = (value: string) => value === path || value.startsWith(path + '/');
      if (kind === 'new') {
        const name = (await askPrompt({ title: '新建标签', label: '标签路径', hint: '层级用 / 分隔，如 work/projects', confirmLabel: '下一步' }))?.trim();
        if (!name) return;
        const color = await askPrompt({ title: '设置标签颜色', label: '颜色', confirmLabel: '应用',
          swatches: ['#222222','#555555','#888888','#aaaaaa','#cccccc','#eeeeee'] });
        setEntries(await tagsApi.createTag(dbPath, name, color || null));
      } else if (kind === 'rename') {
        const name = (await askPrompt({ title: '重命名标签', label: '新的标签路径', initialValue: path, confirmLabel: '重命名' }))?.trim();
        if (!name || name === path) return;
        setEntries(await tagsApi.renameTag(dbPath, path, name));
        if (selected.some(inside)) await filter(selected.map(item => inside(item) ? name + item.slice(path.length) : item));
      } else if (kind === 'delete') {
        if (!await askConfirm('删除标签「' + path + '」及其子标签？', '删除')) return;
        setEntries(await tagsApi.deleteTag(dbPath, path));
        if (selected.length) await filter(selected.filter(item => !inside(item)));
      } else if (noteId != null) {
        await tagsApi.assignTag(dbPath, noteId, path);
        setEntries(await tagsApi.listTags(dbPath));
        if (selected.length) await filter(selected);
      }
    } catch (reason) { showToast(String(reason), 'error'); }
  }

  return <section className="tags-panel">
    <header><button onClick={() => action('new')}>新建标签</button>
      {!!selected.length && <button onClick={() => filter([])}>清除筛选</button>}</header>
    <p>{selectionLabel(selected)} {count != null && count + ' 条笔记'}</p>
    {selected.length >= 2 && <div className="tags-match-mode" role="group" aria-label="多标签匹配方式">
      <button type="button" className={mode === 'all' ? 'active' : ''} aria-pressed={mode === 'all'} onClick={() => changeMode('all')}>同时满足</button>
      <button type="button" className={mode === 'any' ? 'active' : ''} aria-pressed={mode === 'any'} onClick={() => changeMode('any')}>任一满足</button>
    </div>}
    {error && <p role="alert">{error}</p>}
    {loading ? <p>正在加载标签…</p> : !entries.length ? <p>暂无标签</p> :
      <ul>{visibleTagEntries(entries, collapsed).map(({ path, name, color, count, depth }) =>
        <li className="row" key={path} style={{ paddingLeft: Math.min(depth * 12, 60) }}>
          <div>
            {branches.has(path) && <button aria-expanded={!collapsed.has(path)} aria-label={collapsed.has(path) ? '展开' : '折叠'}
              onClick={() => fold(toggleCollapsed(collapsed, path))}>{collapsed.has(path) ? '▸' : '▾'}</button>}
            <label title={path}>
              <input type="checkbox" checked={selected.includes(path)} onChange={() => filter(toggleSelection(selected, path))}
                aria-label={'按 ' + path + ' 筛选'} />
              <i style={{ background: color || 'var(--text-dim)' }} />{name}
            </label>
            <small>{count}</small>
          </div>
          <div>
            {noteId != null && <button onClick={() => action('assign', path)}>标记</button>}
            <button onClick={() => action('rename', path)}>改名</button>
            <button className="danger" onClick={() => action('delete', path)}>删除</button>
          </div>
        </li>)}</ul>}
    {dialog}
  </section>;
}
