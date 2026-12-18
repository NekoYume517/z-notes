import { ICONS, type IconDefinition, type IconName } from './icon/icons';

export default function Glyph({ name, size = 18 }: { name: IconName; size?: number }) {
  const definition: IconDefinition = ICONS[name];
  const texts = definition.texts ?? [];
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round"
      aria-hidden="true" style={{ flex: 'none', verticalAlign: 'middle' }}>
      {definition.paths.map(path => <path key={path} d={path} />)}
      {texts.map((run, index) => (
        <text key={`${run.text}-${index}`} x={run.x} y={run.y} fontSize={run.fontSize}
          fontFamily={run.fontFamily ?? 'Arial, sans-serif'} fontWeight={run.fontWeight ?? 400}>
          {run.text}
        </text>
      ))}
    </svg>
  );
}
