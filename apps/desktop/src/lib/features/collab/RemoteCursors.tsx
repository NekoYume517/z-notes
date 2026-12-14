import type { CSSProperties } from 'react';
import './RemoteCursors.css';
import type { Presence } from './collabModel';
import { presenceSummary } from './collabModel';

interface Point {
  left: number;
  top: number;
}

interface Props {
  presence: readonly Presence[];
  /** Resolve a collaborator to viewport/container coordinates, or `null`. */
  positions?: (presence: Presence) => Point | null;
}
export default function RemoteCursors({ presence, positions }: Props) {
  const participants = presence.map((item) => ({ item, point: positions?.(item) }));
  const rail = participants.filter((p) => !p.point);
  return (
    <div className="remote-cursors" aria-live="polite">
      {participants.map(
        ({ item, point }) =>
          point && (
            <span
              className="cursor"
              key={item.clientId}
              data-client-id={item.clientId}
              style={{ left: point.left, top: point.top, '--cursor-color': item.color } as CSSProperties}
            >
              <span className="caret" aria-hidden="true" />
              <span className="name">{item.displayName || '用户 ' + item.clientId}</span>
            </span>
          ),
      )}
      <div className="presence-rail" role="status">
        <span className="summary">{presenceSummary(presence)}</span>
        {!!rail.length && (
          <ul className="rail-list">
            {rail.map(({ item }) => (
              <li
                className="rail-item"
                key={item.clientId}
                style={{ '--cursor-color': item.color } as CSSProperties}
              >
                <span className="dot" aria-hidden="true" />
                <span className="rail-name">{item.displayName || '用户 ' + item.clientId}</span>
                {item.section && <span className="rail-section">{item.section}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
