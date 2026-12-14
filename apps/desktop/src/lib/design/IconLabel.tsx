import { ICONS, type IconName } from './icon/icons';
import './IconLabel.css';

interface Props {
  icon: IconName;
  label: string;
  compact: boolean;
  active?: boolean;
  onClick: () => void;
}

export default function IconLabel({ icon, label, compact, active, onClick }: Props) {
  const paths = ICONS[icon].paths;
  return <button type="button" className={['icon-label', compact && 'icon-label--compact',
    active && 'icon-label--active'].filter(Boolean).join(' ')}
    aria-label={label} aria-current={active ? 'page' : undefined}
    data-active={active ? 'true' : 'false'} onClick={onClick}>
    <svg className="icon-label__icon" viewBox="0 0 24 24" width="20" height="20" strokeWidth="1.75"
      strokeLinecap="round" strokeLinejoin="round" stroke="currentColor" fill="none" aria-hidden="true">
      {paths.map(d => <path key={d} d={d} />)}
    </svg>
    <span className="icon-label__text" role={compact ? 'tooltip' : undefined}
      aria-hidden={compact ? 'true' : undefined}>{label}</span>
  </button>;
}
