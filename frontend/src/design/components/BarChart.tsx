import { gutterFor, labelEvery, niceTicks, useIndexSelection, useWidth } from './chartUtils';

export interface BarSeries {
  name: string;
  color: string;
}

export interface BarGroup {
  /** 가로축 라벨 (짧게) */
  label: string;
  /** 툴팁·표에 쓰는 긴 라벨 */
  title?: string;
  /** series 와 같은 순서. 0 이상 */
  values: number[];
  /** 아직 오지 않은 칸 등: 흐리게 */
  muted?: boolean;
}

/** 위쪽(값 끝)만 4px 둥글고 바닥은 각진 막대 */
function barPath(x: number, y: number, w: number, h: number): string {
  if (h <= 0) return '';
  const r = Math.min(4, w / 2, h);
  return `M${x} ${y + h}V${y + r}Q${x} ${y} ${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + r}V${y + h}Z`;
}

/**
 * 막대 차트 (SVG 직접 구현).
 *  - 막대는 24px 를 넘지 않는다. 남는 폭은 여백으로 둔다.
 *  - 한 계열의 막대는 모두 같은 색이다 (값이 크다고 색을 바꾸지 않는다).
 *  - 계열이 하나이고 칸이 7개 이하면 막대 끝에 값을 적는다. 그보다 많으면 툴팁·표가 맡는다.
 */
export function BarChart({
  groups,
  series,
  format,
  tickFormat = format,
  refLine,
  height = 184,
  ariaLabel,
}: {
  groups: BarGroup[];
  series: BarSeries[];
  format: (v: number) => string;
  tickFormat?: (v: number) => string;
  /** 목표선 */
  refLine?: { value: number; label: string } | null;
  /** 그림의 높이 (px) */
  height?: number;
  ariaLabel: string;
}) {
  const { ref, width } = useWidth<HTMLDivElement>();
  const maxVal = Math.max(0, ...groups.flatMap((g) => g.values), refLine?.value ?? 0);
  const scale = niceTicks(0, maxVal || 1);
  const M = { top: 22, right: 6, bottom: 22, left: gutterFor(scale.ticks.map(tickFormat)) };
  const plotW = Math.max(10, width - M.left - M.right);
  const plotH = height - M.top - M.bottom;
  const n = groups.length;
  const slot = n > 0 ? plotW / n : plotW;
  const gap = 2;
  const s = Math.max(1, series.length);
  const barW = Math.max(2, Math.min(24, (slot - 6 - gap * (s - 1)) / s));
  const groupW = barW * s + gap * (s - 1);
  const xCenter = (i: number) => M.left + slot * i + slot / 2;

  const yOf = (v: number) => M.top + plotH - (v / scale.max) * plotH;

  const sel = useIndexSelection(n, xCenter);
  const every = labelEvery(n, plotW, 40);
  const labelTips = s === 1 && n <= 7;
  const hasData = groups.some((g) => g.values.some((v) => v > 0));

  return (
    <div ref={ref} className="chart__plot" role="img" aria-label={ariaLabel} tabIndex={hasData ? 0 : -1} {...(hasData ? sel.handlers : {})}>
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
        {scale.ticks.map((t) => (
          <g key={t}>
            <line x1={M.left} x2={width - M.right} y1={yOf(t)} y2={yOf(t)} stroke={t === 0 ? 'var(--chart-axis)' : 'var(--chart-grid)'} strokeWidth={1} />
            <text className="chart__tick" x={M.left - 6} y={yOf(t) + 4} textAnchor="end">
              {tickFormat(t)}
            </text>
          </g>
        ))}
        {sel.index !== null && (
          <rect x={xCenter(sel.index) - slot / 2} y={M.top} width={slot} height={plotH} fill="var(--color-sunken)" />
        )}
        {groups.map((g, i) => {
          const x0 = xCenter(i) - groupW / 2;
          return (
            <g key={i} opacity={g.muted ? 0.35 : 1}>
              {g.values.map((v, j) => (
                <path key={j} d={barPath(x0 + j * (barW + gap), yOf(v), barW, M.top + plotH - yOf(v))} fill={series[j]?.color} />
              ))}
              {labelTips && g.values[0]! > 0 && sel.index === null && (
                <text className="chart__label" x={xCenter(i)} y={yOf(g.values[0]!) - 5} textAnchor="middle" style={{ fontSize: 11 }}>
                  {format(g.values[0]!)}
                </text>
              )}
              {(i % every === 0 || n <= 7) && (
                <text className="chart__tick" x={xCenter(i)} y={height - 6} textAnchor="middle">
                  {g.label}
                </text>
              )}
            </g>
          );
        })}
        {refLine && (
          <g>
            <line
              x1={M.left}
              x2={width - M.right}
              y1={yOf(refLine.value)}
              y2={yOf(refLine.value)}
              stroke="var(--color-text-sub)"
              strokeWidth={1.5}
              strokeDasharray="4 3"
            />
            <text className="chart__tick" x={width - M.right} y={yOf(refLine.value) - 4} textAnchor="end">
              {refLine.label}
            </text>
          </g>
        )}
        {!hasData && (
          <text className="chart__tick" x={width / 2} y={M.top + plotH / 2} textAnchor="middle">
            이 기간에는 기록이 없어요
          </text>
        )}
      </svg>
      {sel.index !== null && groups[sel.index] && (
        <div className="chart__tip" style={{ left: `clamp(0px, ${xCenter(sel.index) - 70}px, calc(100% - 140px))` }}>
          <div>{groups[sel.index]!.title ?? groups[sel.index]!.label}</div>
          <dl>
            {series.map((sr, j) => (
              <div key={sr.name} style={{ display: 'contents' }}>
                <dt>{sr.name}</dt>
                <dd>{format(groups[sel.index!]!.values[j] ?? 0)}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </div>
  );
}
