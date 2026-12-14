import { ICONS, type IconName } from './icon/icons';

export default function Glyph({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round"
      aria-hidden="true" style={{ flex: 'none', verticalAlign: 'middle' }}>
      {ICONS[name].paths.map(path => <path key={path} d={path} />)}
    </svg>
  );
}
