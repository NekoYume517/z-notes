/**
 * Dependency-free SVG charts for the admin dashboard (line/area, grouped and
 * stacked bars). Everything scales with a fixed viewBox; colours come from CSS
 * classes / tokens so light and dark themes stay readable.
 */

import { useId, useState, type MouseEvent } from 'react';
import { formatCompactNumber } from './format';

export interface ChartSeries {
  name: string;
  /** CSS custom property or colour value applied via inline style. */
  color: string;
  values: number[];
  /** When true the values are stacked on top of earlier series (bars). */
  stacked?: boolean;
}

const VIEW_W = 640;
const PAD_LEFT = 48;
const PAD_RIGHT = 14;
const PAD_TOP = 14;
const PAD_BOTTOM = 26;

function niceMax(max: number): number {
  if (!Number.isFinite(max) || max <= 0) return 4;
  const exponent = Math.floor(Math.log10(max));
  const base = 10 ** exponent;
  const fraction = max / base;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return nice * base;
}

function buildTicks(max: number, count = 4): number[] {
  const ticks: number[] = [];
  for (let index = 0; index <= count; index += 1) {
    ticks.push((max / count) * index);
  }
  return ticks;
}

function axisLabel(value: number): string {
  if (value === 0) return '0';
  return formatCompactNumber(value);
}

/** Catmull-Rom → cubic Bézier smooth path through points. */
export function smoothPath(points: Array<{ x: number; y: number }>): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0].x} ${points[0].y}`;
  let path = `M ${points[0].x} ${points[0].y}`;
  for (let index = 0; index < points.length - 1; index += 1) {
    const p0 = points[index - 1] ?? points[index];
    const p1 = points[index];
    const p2 = points[index + 1];
    const p3 = points[index + 2] ?? p2;
    const tension = 1 / 6;
    const c1x = p1.x + (p2.x - p0.x) * tension;
    const c1y = p1.y + (p2.y - p0.y) * tension;
    const c2x = p2.x - (p3.x - p1.x) * tension;
    const c2y = p2.y - (p3.y - p1.y) * tension;
    path += ` C ${c1x.toFixed(2)} ${c1y.toFixed(2)}, ${c2x.toFixed(2)} ${c2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  return path;
}

function pickLabelIndices(count: number, maxLabels = 7): Set<number> {
  const chosen = new Set<number>();
  if (count <= 0) return chosen;
  if (count <= maxLabels) {
    for (let index = 0; index < count; index += 1) chosen.add(index);
    return chosen;
  }
  const step = (count - 1) / (maxLabels - 1);
  for (let index = 0; index < maxLabels; index += 1) {
    chosen.add(Math.round(index * step));
  }
  return chosen;
}

export function LineAreaChart({
  labels,
  series,
  height = 200,
  formatValue = formatCompactNumber,
  emptyText = '暂无数据',
  fill = true,
  ariaLabel,
}: {
  labels: string[];
  series: ChartSeries[];
  height?: number;
  formatValue?: (value: number) => string;
  emptyText?: string;
  fill?: boolean;
  ariaLabel?: string;
}) {
  const gradientId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [hover, setHover] = useState<number | null>(null);
  const pointCount = labels.length;
  const hasData = pointCount > 0 && series.some(item => item.values.length > 0);
  const rawMax = Math.max(1, ...series.flatMap(item => item.values.map(value => (Number.isFinite(value) ? value : 0))));
  const max = niceMax(rawMax);
  const plotW = VIEW_W - PAD_LEFT - PAD_RIGHT;
  const plotH = height - PAD_TOP - PAD_BOTTOM;
  const xAt = (index: number): number => {
    if (pointCount <= 1) return PAD_LEFT + plotW / 2;
    return PAD_LEFT + (plotW * index) / (pointCount - 1);
  };
  const yAt = (value: number): number => PAD_TOP + plotH - (Math.max(0, value) / max) * plotH;
  const ticks = buildTicks(max);
  const labelIndices = pickLabelIndices(pointCount);

  if (!hasData) {
    return (
      <div className="admin-chart admin-chart-empty" style={{ height }} role="img" aria-label={ariaLabel ?? emptyText}>
        <span>{emptyText}</span>
      </div>
    );
  }

  function handleMove(event: MouseEvent<HTMLDivElement>): void {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = (event.clientX - rect.left) / rect.width;
    const svgX = ratio * VIEW_W;
    const clamped = Math.min(1, Math.max(0, (svgX - PAD_LEFT) / plotW));
    const index = Math.round(clamped * Math.max(0, pointCount - 1));
    setHover(Math.min(pointCount - 1, Math.max(0, index)));
  }

  const tooltipLeft =
    hover !== null ? `${(xAt(hover) / VIEW_W) * 100}%` : '0%';

  return (
    <div className="admin-chart-wrap">
      {series.length > 1 && (
        <div className="admin-chart-legend">
          {series.map(item => (
            <span key={item.name} className="admin-chart-legend-item">
              <span className="admin-chart-swatch" style={{ background: item.color }} aria-hidden="true" />
              {item.name}
            </span>
          ))}
        </div>
      )}
      <div
        className="admin-chart"
        style={{ height }}
        role="img"
        aria-label={ariaLabel ?? series.map(item => item.name).join('、')}
        onMouseMove={handleMove}
        onMouseLeave={() => setHover(null)}
      >
        <svg
          viewBox={`0 0 ${VIEW_W} ${height}`}
          preserveAspectRatio="none"
          className="admin-chart-svg"
          aria-hidden="true"
        >
          <defs>
            {series.map((item, index) => (
              <linearGradient
                key={item.name}
                id={`${gradientId}-${index}`}
                x1="0"
                y1="0"
                x2="0"
                y2="1"
              >
                <stop offset="0%" stopColor={item.color} stopOpacity="0.26" />
                <stop offset="100%" stopColor={item.color} stopOpacity="0.01" />
              </linearGradient>
            ))}
          </defs>
          {ticks.map(tick => {
            const y = yAt(tick);
            return (
              <g key={tick}>
                <line
                  x1={PAD_LEFT}
                  x2={VIEW_W - PAD_RIGHT}
                  y1={y}
                  y2={y}
                  className="admin-chart-grid"
                />
                <text x={PAD_LEFT - 8} y={y + 4} className="admin-chart-axis" textAnchor="end">
                  {axisLabel(tick)}
                </text>
              </g>
            );
          })}
          {labels.map((label, index) =>
            labelIndices.has(index) ? (
              <text
                key={`${label}-${index}`}
                x={xAt(index)}
                y={height - 7}
                className="admin-chart-axis"
                textAnchor={index === 0 ? 'start' : index === pointCount - 1 ? 'end' : 'middle'}
              >
                {label}
              </text>
            ) : null,
          )}
          {series.map((item, index) => {
            const points = item.values.map((value, valueIndex) => ({
              x: xAt(valueIndex),
              y: yAt(value),
            }));
            if (points.length === 0) return null;
            const line = smoothPath(points);
            const area = `${line} L ${points[points.length - 1].x} ${PAD_TOP + plotH} L ${points[0].x} ${PAD_TOP + plotH} Z`;
            return (
              <g key={item.name} className="admin-chart-series">
                {fill && (
                  <path d={area} fill={`url(#${gradientId}-${index})`} className="admin-chart-area" />
                )}
                <path
                  d={line}
                  fill="none"
                  stroke={item.color}
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                  className="admin-chart-line"
                />
                {pointCount <= 24 &&
                  points.map((point, pointIndex) => (
                    <circle
                      key={pointIndex}
                      cx={point.x}
                      cy={point.y}
                      r={hover === pointIndex ? 3.6 : 2.4}
                      fill={item.color}
                      className="admin-chart-dot"
                    />
                  ))}
              </g>
            );
          })}
          {hover !== null && (
            <line
              x1={xAt(hover)}
              x2={xAt(hover)}
              y1={PAD_TOP}
              y2={PAD_TOP + plotH}
              className="admin-chart-crosshair"
            />
          )}
        </svg>
        {hover !== null && labels[hover] && (
          <div className="admin-chart-tooltip" style={{ left: tooltipLeft }}>
            <div className="admin-chart-tooltip-label">{labels[hover]}</div>
            {series.map(item => (
              <div key={item.name} className="admin-chart-tooltip-row">
                <span className="admin-chart-swatch" style={{ background: item.color }} aria-hidden="true" />
                <span>{item.name}</span>
                <strong>{formatValue(item.values[hover] ?? 0)}</strong>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function BarChart({
  labels,
  series,
  height = 200,
  formatValue = formatCompactNumber,
  stacked = true,
  emptyText = '暂无数据',
  ariaLabel,
}: {
  labels: string[];
  series: ChartSeries[];
  height?: number;
  formatValue?: (value: number) => string;
  stacked?: boolean;
  emptyText?: string;
  ariaLabel?: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const pointCount = labels.length;
  const hasData = pointCount > 0 && series.some(item => item.values.some(value => value > 0));
  const rawMax = stacked
    ? Math.max(1, ...labels.map((_, index) => series.reduce((sum, item) => sum + (item.values[index] ?? 0), 0)))
    : Math.max(1, ...series.flatMap(item => item.values.map(value => (Number.isFinite(value) ? value : 0))));
  const max = niceMax(rawMax);
  const plotW = VIEW_W - PAD_LEFT - PAD_RIGHT;
  const plotH = height - PAD_TOP - PAD_BOTTOM;
  const ticks = buildTicks(max);
  const labelIndices = pickLabelIndices(pointCount);
  const groupWidth = pointCount > 0 ? plotW / pointCount : plotW;
  const barGap = Math.min(4, groupWidth * 0.16);
  const groupInner = Math.max(2, groupWidth - barGap);
  const barWidth = stacked
    ? Math.max(2, Math.min(26, groupInner * 0.62))
    : Math.max(2, (groupInner * 0.72) / Math.max(1, series.length));

  if (!hasData) {
    return (
      <div className="admin-chart admin-chart-empty" style={{ height }} role="img" aria-label={ariaLabel ?? emptyText}>
        <span>{emptyText}</span>
      </div>
    );
  }

  function handleMove(event: MouseEvent<HTMLDivElement>): void {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = (event.clientX - rect.left) / rect.width;
    const svgX = ratio * VIEW_W;
    const index = Math.floor((svgX - PAD_LEFT) / groupWidth);
    if (index >= 0 && index < pointCount) setHover(index);
    else setHover(null);
  }

  return (
    <div className="admin-chart-wrap">
      {series.length > 1 && (
        <div className="admin-chart-legend">
          {series.map(item => (
            <span key={item.name} className="admin-chart-legend-item">
              <span className="admin-chart-swatch" style={{ background: item.color }} aria-hidden="true" />
              {item.name}
            </span>
          ))}
        </div>
      )}
      <div
        className="admin-chart"
        style={{ height }}
        role="img"
        aria-label={ariaLabel ?? series.map(item => item.name).join('、')}
        onMouseMove={handleMove}
        onMouseLeave={() => setHover(null)}
      >
        <svg
          viewBox={`0 0 ${VIEW_W} ${height}`}
          preserveAspectRatio="none"
          className="admin-chart-svg"
          aria-hidden="true"
        >
          {ticks.map(tick => {
            const y = PAD_TOP + plotH - (tick / max) * plotH;
            return (
              <g key={tick}>
                <line
                  x1={PAD_LEFT}
                  x2={VIEW_W - PAD_RIGHT}
                  y1={y}
                  y2={y}
                  className="admin-chart-grid"
                />
                <text x={PAD_LEFT - 8} y={y + 4} className="admin-chart-axis" textAnchor="end">
                  {axisLabel(tick)}
                </text>
              </g>
            );
          })}
          {labels.map((label, index) => {
            const center = PAD_LEFT + groupWidth * index + groupWidth / 2;
            const baseline = PAD_TOP + plotH;
            const groupHover = hover === index;
            return (
              <g key={`${label}-${index}`} className={groupHover ? 'is-hover' : undefined}>
                {groupHover && (
                  <rect
                    x={PAD_LEFT + groupWidth * index + 1}
                    y={PAD_TOP}
                    width={Math.max(1, groupWidth - 2)}
                    height={plotH}
                    rx="4"
                    className="admin-chart-hover-band"
                  />
                )}
                {stacked
                  ? (() => {
                      let cumulative = 0;
                      return series.map(item => {
                        const value = Math.max(0, item.values[index] ?? 0);
                        const yTop = baseline - ((cumulative + value) / max) * plotH;
                        const barHeight = Math.max(0, (value / max) * plotH);
                        cumulative += value;
                        if (barHeight <= 0) return null;
                        return (
                          <rect
                            key={item.name}
                            x={center - barWidth / 2}
                            y={yTop}
                            width={barWidth}
                            height={barHeight}
                            rx={Math.min(4, barHeight)}
                            fill={item.color}
                            className="admin-chart-bar"
                          />
                        );
                      });
                    })()
                  : series.map((item, seriesIndex) => {
                      const value = Math.max(0, item.values[index] ?? 0);
                      const barHeight = (value / max) * plotH;
                      if (barHeight <= 0) return null;
                      const offset = (seriesIndex - (series.length - 1) / 2) * barWidth;
                      return (
                        <rect
                          key={item.name}
                          x={center + offset - barWidth / 2}
                          y={baseline - barHeight}
                          width={barWidth}
                          height={barHeight}
                          rx={Math.min(4, barHeight)}
                          fill={item.color}
                          className="admin-chart-bar"
                        />
                      );
                    })}
                {labelIndices.has(index) && (
                  <text
                    x={center}
                    y={height - 7}
                    className="admin-chart-axis"
                    textAnchor="middle"
                  >
                    {label}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
        {hover !== null && labels[hover] && (
          <div
            className="admin-chart-tooltip"
            style={{
              left: `${((PAD_LEFT + groupWidth * hover + groupWidth / 2) / VIEW_W) * 100}%`,
            }}
          >
            <div className="admin-chart-tooltip-label">{labels[hover]}</div>
            {series.map(item => (
              <div key={item.name} className="admin-chart-tooltip-row">
                <span className="admin-chart-swatch" style={{ background: item.color }} aria-hidden="true" />
                <span>{item.name}</span>
                <strong>{formatValue(item.values[hover] ?? 0)}</strong>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** Tiny horizontal usage meter used on the system page. */
export function Meter({
  percent,
  tone = 'accent',
  label,
}: {
  percent: number;
  tone?: 'accent' | 'success' | 'warning' | 'danger';
  label: string;
}) {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
  return (
    <div
      className={`admin-meter admin-meter-${tone}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped)}
    >
      <span className="admin-meter-fill" style={{ width: `${clamped}%` }} />
    </div>
  );
}

/** Bar sparkline for lists (no axes). */
export function Sparkbars({
  values,
  color = 'var(--color-accent)',
  height = 32,
}: {
  values: number[];
  color?: string;
  height?: number;
}) {
  if (values.length === 0) return null;
  const max = Math.max(1, ...values);
  return (
    <div className="admin-sparkbars" style={{ height }} aria-hidden="true">
      {values.map((value, index) => (
        <span
          key={index}
          style={{
            height: `${Math.max(6, (value / max) * 100)}%`,
            background: color,
          }}
        />
      ))}
    </div>
  );
}
