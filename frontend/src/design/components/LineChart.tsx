import { gutterFor, labelEvery, niceTicks, useIndexSelection, useWidth, tickWidth } from './chartUtils';

export interface LineSeries {
  name: string;
  /** CSS 색 (예: 'var(--color-income)') */
  color: string;
  /** labels 와 같은 길이. 기록이 없는 칸은 null (앞뒤 기록을 직선으로 잇는다) */
  values: Array<number | null>;
  /** 보조 계열(이동평균 등): 가는 선, 점 없음 */
  quiet?: boolean;
}

/**
 * 꺾은선 차트 (SVG 직접 구현).
 *  - 세로축은 하나. 단위가 다른 값은 한 차트에 올리지 않는다.
 *  - 점 사이는 직선으로만 잇는다 (곡선 보간은 없는 값을 만들어 낸다).
 *  - 격자·축은 가는 실선, 기준선(목표)만 점선.
 *  - 첫 계열의 마지막 값에만 직접 라벨을 붙이고, 나머지는 툴팁·표가 맡는다.
 */
export function LineChart({
  labels,
  tickLabels = labels,
  series,
  format,
  tickFormat = format,
  refLine,
  includeZero = false,
  height = 184,
  ariaLabel,
}: {
  /** 칸마다의 이름 (툴팁·표에 쓰는 긴 이름) */
  labels: string[];
  /** 가로축에 적는 짧은 이름. 없으면 labels */
  tickLabels?: string[];
  series: LineSeries[];
  format: (v: number) => string;
  tickFormat?: (v: number) => string;
  /**
   * 기준선(목표 등). extendDomain=false 면 세로축 범위를 넓히지 않는다:
   * 목표가 지금 값에서 멀 때 선이 납작해지는 것을 막고, 범위 밖이면 그리지 않는다.
   */
  refLine?: { value: number; label: string; extendDomain?: boolean } | null;
  includeZero?: boolean;
  height?: number;
  ariaLabel: string;
}) {
  const { ref, width } = useWidth<HTMLDivElement>();
  const n = labels.length;

  const all = series.flatMap((s) => s.values).filter((v): v is number => v !== null);
  if (refLine && refLine.extendDomain !== false) all.push(refLine.value);
  if (includeZero) all.push(0);
  const lo = all.length ? Math.min(...all) : 0;
  const hi = all.length ? Math.max(...all) : 1;
  const pad = (hi - lo) * 0.08;
  const scale = niceTicks(includeZero && lo >= 0 ? 0 : lo - pad, hi + pad);

  // 세로축 눈금은 그림 왼쪽의 자기 자리에 둔다 (선·점과 겹치지 않게)
  const M = { top: 22, right: 14, bottom: 22, left: gutterFor(scale.ticks.map(tickFormat)) };
  const plotW = Math.max(10, width - M.left - M.right);
  const plotH = height - M.top - M.bottom;
  const xOf = (i: number) => M.left + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const yOf = (v: number) => M.top + plotH - ((v - scale.min) / (scale.max - scale.min)) * plotH;

  const sel = useIndexSelection(n, xOf);
  const every = labelEvery(n, plotW);
  const hasData = series.some((s) => s.values.some((v) => v !== null));

  const first = series[0];
  let endIndex = -1;
  if (first) for (let i = first.values.length - 1; i >= 0; i--) if (first.values[i] !== null) { endIndex = i; break; }

  return (
    <div
      ref={ref}
      className="chart__plot"
      role="img"
      aria-label={ariaLabel}
      tabIndex={hasData ? 0 : -1}
      {...(hasData ? sel.handlers : {})}
    >
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
        {scale.ticks.map((t) => (
          <g key={t}>
            <line x1={M.left} x2={width - M.right} y1={yOf(t)} y2={yOf(t)} stroke={t === 0 ? 'var(--chart-axis)' : 'var(--chart-grid)'} strokeWidth={1} />
            <text className="chart__tick" x={M.left - 6} y={yOf(t) + 4} textAnchor="end">
              {tickFormat(t)}
            </text>
          </g>
        ))}
        {refLine && refLine.value >= scale.min && refLine.value <= scale.max && (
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
        {tickLabels.map((l, i) =>
          i % every === 0 || i === n - 1 ? (
            // 마지막 라벨(오른쪽 끝에 맞춘다)과 겹치는 앞 라벨은 건너뛴다
            i !== n - 1 && xOf(n - 1) - xOf(i) < tickWidth(tickLabels[n - 1]!) + tickWidth(l) / 2 + 8 ? null : (
              <text
                key={i}
                className="chart__tick"
                x={xOf(i)}
                y={height - 6}
                textAnchor={i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}
              >
                {l}
              </text>
            )
          ) : null,
        )}
        {series.map((s) => {
          const pts = s.values.map((v, i) => (v === null ? null : ([xOf(i), yOf(v)] as const))).filter((p) => p !== null);
          if (pts.length === 0) return null;
          const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p![0].toFixed(1)} ${p![1].toFixed(1)}`).join(' ');
          return (
            <g key={s.name}>
              <path d={d} fill="none" stroke={s.color} strokeWidth={s.quiet ? 1.5 : 2} strokeLinejoin="round" strokeLinecap="round" opacity={s.quiet ? 0.7 : 1} />
              {!s.quiet && pts.length <= 45 &&
                pts.map((p, i) => <circle key={i} cx={p![0]} cy={p![1]} r={pts.length <= 14 ? 3.5 : 2.5} fill={s.color} stroke="var(--color-surface)" strokeWidth={1.5} />)}
            </g>
          );
        })}
        {first && endIndex >= 0 && sel.index === null && (
          <g>
            <circle cx={xOf(endIndex)} cy={yOf(first.values[endIndex]!)} r={4.5} fill={first.color} stroke="var(--color-surface)" strokeWidth={2} />
            <text className="chart__label" x={Math.min(xOf(endIndex), width - M.right)} y={Math.max(12, yOf(first.values[endIndex]!) - 10)} textAnchor="end">
              {format(first.values[endIndex]!)}
            </text>
          </g>
        )}
        {sel.index !== null && (
          <g>
            <line x1={xOf(sel.index)} x2={xOf(sel.index)} y1={M.top} y2={M.top + plotH} stroke="var(--chart-axis)" strokeWidth={1} />
            {series.map((s) => {
              const v = s.values[sel.index!];
              return v === null || v === undefined ? null : (
                <circle key={s.name} cx={xOf(sel.index!)} cy={yOf(v)} r={5} fill={s.color} stroke="var(--color-surface)" strokeWidth={2} />
              );
            })}
          </g>
        )}
        {!hasData && (
          <text className="chart__tick" x={width / 2} y={M.top + plotH / 2} textAnchor="middle">
            이 기간에는 기록이 없어요
          </text>
        )}
      </svg>
      {sel.index !== null && (
        <div className="chart__tip" style={{ left: `clamp(0px, ${xOf(sel.index) - 70}px, calc(100% - 140px))` }}>
          <div>{labels[sel.index]}</div>
          <dl>
            {series.map((s) => {
              const v = s.values[sel.index!];
              return (
                <div key={s.name} style={{ display: 'contents' }}>
                  <dt>{s.name}</dt>
                  <dd>{v === null || v === undefined ? '기록 없음' : format(v)}</dd>
                </div>
              );
            })}
          </dl>
        </div>
      )}
    </div>
  );
}
