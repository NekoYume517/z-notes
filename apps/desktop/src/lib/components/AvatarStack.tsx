interface Person { id: number | string; name: string; color?: string; textColor?: string }

export default function AvatarStack({ people, max = 3, size = 26 }: { people: Person[]; max?: number; size?: number }) {
  const visible = people.slice(0, max);
  const extra = people.length - visible.length;
  const style = { display: 'grid', placeItems: 'center', width: size, height: size, marginLeft: -6,
    borderRadius: '50%', fontSize: 12, border: '2px solid var(--bg-card)', background: 'var(--bg-selected)' };
  return <span role="group" aria-label="在线协作者" title={people.map(p => p.name).join('、')} style={{ display: 'flex', paddingLeft: 6 }}>
    {visible.map(person => <span key={person.id} role="img" aria-label={person.name} title={person.name}
      style={{ ...style, color: person.textColor || 'var(--text)' }}>
      {(Array.from(person.name.trim())[0] ?? '?').toUpperCase()}
    </span>)}
    {extra > 0 && <span style={style} aria-label={'还有 ' + extra + ' 人'}>+{extra}</span>}
  </span>;
}
