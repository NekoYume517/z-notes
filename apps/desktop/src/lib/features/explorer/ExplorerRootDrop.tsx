import type { DragEvent } from 'react';

interface Props {
  active: boolean;
  hidden: boolean;
  dropRef: (el: HTMLDivElement | null) => void;
  onDragOver: (event: DragEvent) => void;
  onDragLeave: (event: DragEvent) => void;
  onDrop: (event: DragEvent) => void;
}

/** Blank tail below the last tree row; drops there append at the root end. */
export default function ExplorerRootDrop({
  active,
  hidden,
  dropRef,
  onDragOver,
  onDragLeave,
  onDrop,
}: Props) {
  return (
    <div
      className={'root-drop' + (active ? ' active' : '')}
      hidden={hidden}
      ref={dropRef}
      role="presentation"
      onDragOver={(e) => {
        onDragOver(e);
      }}
      onDragLeave={(e) => {
        onDragLeave(e);
      }}
      onDrop={(e) => {
        onDrop(e);
      }}
    >
      拖到这里移到顶层末尾
    </div>
  );
}
