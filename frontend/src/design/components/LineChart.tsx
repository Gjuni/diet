import { gutterFor, labelEvery, niceTicks, useIndexSelection, useWidth, tickWidth } from './chartUtils';

/** 가로축에 이름을 적는 칸. strong 은 눈에 띄게 적는다 (예: 오늘) */
export interface LineTick {
  index: number;
  strong?: boolean;
}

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
 *    라벨은 선과 겹치지 않는 자리에 둔다: 점의 오른쪽 · 위 · 아래의 후보 자리마다 그려진 선이 글자 상자를 지나가는지 세어,
 *    지나가지 않는 첫 자리를 고른다 ('beside' 는 오른쪽부터, 'auto' 는 위·아래부터 본다).
 *    글자 둘레에는 면 색의 테두리가 있어 선이 스쳐도 읽힌다.
 *  - 가로축: 칸은 모두 같은 간격이다. 눈금 이름은 그 칸의 한가운데 아래에 적고 짧은 눈금선을 긋는다 → 점과 날짜가 위아래로 맞는다.
 *    이름끼리 겹치면 덜 중요한 것을 건너뛴다 (strong → 마지막 칸 → 나머지 순으로 자리를 잡는다).
 *  - 값이 없는 칸(기록하지 않은 날)은 선이 건너가고, 눌러서 볼 때도 값이 있는 칸만 고른다.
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
  ticks,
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
  /** 가로축에 이름을 적을 칸. 없으면 폭에 맞춰 일정한 간격으로 고른다 */
  ticks?: LineTick[];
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
  const endWidth = Math.ceil(tickWidth(endText) * 1.05) + 2;

  // 세로축 눈금은 그림 왼쪽의 자기 자리에 둔다 (선·점과 겹치지 않게).
  // 오른쪽 여백: 마지막 칸의 이름을 칸 한가운데에 적어도 잘리지 않을 만큼
  const lastTickHalf = Math.ceil(tickWidth(tickLabels[n - 1] ?? '') / 2);
  const M = { top: 22, right: Math.max(14, lastTickHalf + 2), bottom: 24, left: Math.max(gutterFor(scale.ticks.map(tickFormat)), Math.ceil(tickWidth(tickLabels[0] ?? '') / 2) + 2) };
  const plotW = Math.max(10, width - M.left - M.right);
  const plotH = height - M.top - M.bottom;
  const xOf = (i: number) => M.left + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const yOf = (v: number) => M.top + plotH - ((v - scale.min) / (scale.max - scale.min)) * plotH;

  // 눌러서 볼 수 있는 칸: 값이 하나라도 있는 칸만 (기록하지 않은 날에는 멈추지 않는다)
  const dataIndexes = Array.from({ length: n }, (_, i) => i).filter((i) => series.some((s) => s.values[i] !== null && s.values[i] !== undefined));
  const pick = useIndexSelection(dataIndexes.length, (k) => xOf(dataIndexes[k]!));
  const sel = { index: pick.index === null ? null : (dataIndexes[pick.index] ?? null), handlers: pick.handlers };
  const hasData = dataIndexes.length > 0;

  // 가로축 눈금: 이름은 칸의 한가운데에 적는다. 겹치는 이름은 덜 중요한 쪽을 뺀다
  const every = labelEvery(n, plotW);
  const wanted: LineTick[] = ticks ?? Array.from({ length: n }, (_, i) => i).filter((i) => i % every === 0 || i === n - 1).map((i) => ({ index: i }));
  const rank = (t: LineTick) => (t.strong ? 0 : t.index === n - 1 ? 1 : 2);
  const placed: Array<LineTick & { x: number; half: number }> = [];
  for (const t of [...wanted].sort((a, b) => rank(a) - rank(b) || b.index - a.index)) {
    if (t.index < 0 || t.index >= n) continue;
    const x = xOf(t.index);
    const half = tickWidth(tickLabels[t.index] ?? '') / 2;
    if (placed.every((p) => Math.abs(p.x - x) >= p.half + half + 6)) placed.push({ ...t, x, half });
  }

  // 계열마다 그려질 점들 (값이 없는 칸은 건너뛴다)
  const lines = series.map((s) => s.values.map((v, i) => (v === null || v === undefined ? null : ([xOf(i), yOf(v)] as const))).filter((p) => p !== null));

  // 마지막 값 라벨의 자리: 후보마다 선이 글자 상자를 지나가는 정도를 세어, 가장 덜 겹치는 첫 자리를 고른다
  const endX = endValue === null ? 0 : xOf(endIndex);
  const endY = endValue === null ? 0 : yOf(endValue);
  type Spot = { x: number; y: number; anchor: 'start' | 'end' | 'middle' };
  const boxOf = (p: Spot) => {
    const left = p.anchor === 'start' ? p.x : p.anchor === 'end' ? p.x - endWidth : p.x - endWidth / 2;
    return { left, right: left + endWidth, top: p.y - 11, bottom: p.y + 3 };
  };
  const crossings = (p: Spot) => {
    const b = boxOf(p);
    let hits = 0;
    for (const pts of lines) {
      for (let i = 1; i < pts.length; i++) {
        const [x0, y0] = pts[i - 1]!;
        const [x1, y1] = pts[i]!;
        const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 2));
        for (let k = 0; k <= steps; k++) {
          const x = x0 + ((x1 - x0) * k) / steps;
          const y = y0 + ((y1 - y0) * k) / steps;
          if (x >= b.left - 2 && x <= b.right + 2 && y >= b.top - 2 && y <= b.bottom + 2) hits++;
        }
      }
    }
    return hits;
  };
  const fromAbove = prevValue !== null && endValue !== null && prevValue > endValue; // 선이 왼쪽 위에서 내려와 닿는다
  const right: Spot = { x: endX + 10, y: endY + 4, anchor: 'start' };
  const above: Spot = { x: Math.min(endX, width - M.right), y: endY - 10, anchor: 'end' };
  const under: Spot = { x: Math.min(endX, width - M.right), y: endY + 18, anchor: 'end' };
  const aboveMid: Spot = { x: Math.min(endX, width - endWidth / 2 - 2), y: endY - 10, anchor: 'middle' };
  const underMid: Spot = { x: Math.min(endX, width - endWidth / 2 - 2), y: endY + 18, anchor: 'middle' };
  const sides = fromAbove ? [under, above, underMid, aboveMid] : [above, under, aboveMid, underMid];
  const spots = (endLabel === 'beside' ? [right, ...sides] : [...sides, right]).filter((p) => {
    const b = boxOf(p);
    return b.left >= 0 && b.right <= width - 1 && b.top >= 1 && b.bottom <= M.top + plotH + 2;
  });
  let labelAt: Spot = spots[0] ?? above;
  let fewest = Infinity;
  for (const p of spots) {
    const n2 = crossings(p);
    if (n2 < fewest) {
      fewest = n2;
      labelAt = p;
    }
    if (n2 === 0) break;
  }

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
        {placed.map((t) => (
          <g key={t.index}>
            <line x1={t.x} x2={t.x} y1={M.top + plotH} y2={M.top + plotH + 4} stroke="var(--chart-axis)" strokeWidth={1} />
            <text className={t.strong ? 'chart__tick chart__tick--strong' : 'chart__tick'} x={t.x} y={height - 5} textAnchor="middle">
              {tickLabels[t.index]}
            </text>
          </g>
        ))}
        {series.map((s, si) => {
          const pts = lines[si]!;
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
