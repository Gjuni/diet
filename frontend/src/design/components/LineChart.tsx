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
 *    라벨은 선과 겹치지 않는 자리에 둔다: 'beside' 는 마지막 점의 오른쪽, 'auto' 는 점의 위나 아래 가운데 선이 들어오지 않는 쪽.
 *    글자 둘레에는 면 색의 테두리가 있어 선이 지나가도 읽힌다.
 *  - trailing 을 주면 가로축 오른쪽 끝에 값이 없는 칸(예: 내일)이 하나 더 생긴다. 'beside' 라벨은 그 빈 칸에 놓인다
 *    → 격자와 가로축은 그림 폭을 끝까지 쓰고(한쪽으로 쏠려 보이지 않는다), 마지막 점 오른쪽에 글자 자리가 생긴다.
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
  endLabel = 'auto',
  trailing,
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
  /** 마지막 값의 라벨 자리. beside = 점의 오른쪽 (짧은 값에 쓴다), auto = 점의 위나 아래 */
  endLabel?: 'beside' | 'auto';
  /** 가로축 오른쪽 끝에 두는 빈 칸과 그 눈금 이름 (예: 내일 날짜). 그 칸에는 값이 없다 */
  trailing?: { label: string } | null;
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

  // 첫 계열의 마지막 값과 그 앞의 값 (라벨을 어디에 둘지 정하는 데 쓴다)
  const first = series[0];
  let endIndex = -1;
  if (first) for (let i = first.values.length - 1; i >= 0; i--) if (first.values[i] !== null) { endIndex = i; break; }
  const endValue = first && endIndex >= 0 ? first.values[endIndex]! : null;
  let prevValue: number | null = null;
  if (first) for (let i = endIndex - 1; i >= 0; i--) if (first.values[i] !== null) { prevValue = first.values[i]!; break; }
  const endText = endValue === null ? '' : format(endValue);
  // 라벨 글자(12px, 굵게)의 너비 어림: 눈금 글자(11px)보다 조금 넓다
  const endWidth = Math.ceil(tickWidth(endText) * 1.14) + 2;
  const beside = endLabel === 'beside' && endValue !== null;

  // 세로축 눈금은 그림 왼쪽의 자기 자리에 둔다 (선·점과 겹치지 않게).
  // 라벨을 점 옆에 두는데 빈 칸(trailing)이 없으면 오른쪽 여백에 그 자리를 비운다.
  const M = { top: 22, right: beside && !trailing ? Math.max(14, endWidth + 14) : 14, bottom: 22, left: gutterFor(scale.ticks.map(tickFormat)) };
  const plotW = Math.max(10, width - M.left - M.right);
  const plotH = height - M.top - M.bottom;
  // 오른쪽 끝의 빈 칸: 다른 칸과 같은 너비를 기본으로, 옆에 적는 라벨이 들어갈 만큼은 넓힌다 (그림 폭의 절반을 넘지 않게)
  const gap = trailing ? Math.min(plotW / 2, Math.max(plotW / Math.max(1, n), beside ? endWidth + 14 - M.right : 0)) : 0;
  const dataW = plotW - gap;
  const xOf = (i: number) => M.left + (n <= 1 ? dataW / 2 : (i / (n - 1)) * dataW);
  const yOf = (v: number) => M.top + plotH - ((v - scale.min) / (scale.max - scale.min)) * plotH;

  const sel = useIndexSelection(n, xOf);
  const every = labelEvery(n, dataW);
  const hasData = series.some((s) => s.values.some((v) => v !== null));

  // 마지막 값 라벨의 자리
  const endX = endValue === null ? 0 : xOf(endIndex);
  const endY = endValue === null ? 0 : yOf(endValue);
  // auto: 선이 왼쪽 위에서 내려와 닿으면(앞의 값이 더 크면) 라벨을 점 아래에, 아니면 위에 둔다. 그림 밖으로 나가면 반대쪽
  let below = prevValue !== null && endValue !== null && prevValue > endValue;
  if (below && endY + 18 > M.top + plotH) below = false;
  if (!below && endY - 10 < 12) below = endY + 18 <= M.top + plotH;
  const labelAt = beside
    ? { x: endX + 10, y: Math.min(M.top + plotH, Math.max(12, endY + 4)), anchor: 'start' as const }
    : { x: Math.min(endX, width - M.right), y: below ? endY + 18 : endY - 10, anchor: 'end' as const };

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
            <text className="chart__tick chart__tick--halo" x={width - M.right} y={yOf(refLine.value) - 4} textAnchor="end">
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
        {trailing && (
          <text className="chart__tick" x={M.left + plotW} y={height - 6} textAnchor="end">
            {trailing.label}
          </text>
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
        {first && endValue !== null && sel.index === null && (
          <g>
            <circle cx={endX} cy={endY} r={4.5} fill={first.color} stroke="var(--color-surface)" strokeWidth={2} />
            <text className="chart__label" x={labelAt.x} y={labelAt.y} textAnchor={labelAt.anchor}>
              {endText}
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
