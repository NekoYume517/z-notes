import IconLabel from '../../design/IconLabel';

interface Props {
  compact: boolean;
  viewMode: string;
  folder: number | null;
  resume?: string;
  searchOpen: boolean;
  enterPanel: (page: 'home' | 'trash' | 'graph') => void;
  browseAll: () => void;
  backToNote: () => void;
  openSearch: () => void;
  enterSettings: () => void;
}

export default function WorkspaceNav({ compact, viewMode, folder, resume, searchOpen, enterPanel,
  browseAll, backToNote, openSearch, enterSettings }: Props) {
  return <>
    <IconLabel icon="home" label="首页" compact={compact} active={viewMode === 'home'} onClick={() => enterPanel('home')} />
    <IconLabel icon="file" label="全部笔记" compact={compact} active={viewMode === 'library' && folder === null} onClick={browseAll} />
    {resume && <IconLabel icon="chevron-left" label={'继续编辑 · ' + resume} compact={compact} onClick={backToNote} />}
    <IconLabel icon="trash" label="回收站" compact={compact} active={viewMode === 'trash'} onClick={() => enterPanel('trash')} />
    <IconLabel icon="graph" label="关系图" compact={compact} active={viewMode === 'graph'} onClick={() => enterPanel('graph')} />
    <IconLabel icon="search" label="搜索" compact={compact} active={searchOpen} onClick={openSearch} />
    <IconLabel icon="settings" label="设置" compact={compact} active={viewMode === 'settings'} onClick={enterSettings} />
  </>;
}
