import { addDays } from '../../lib/date';

/** 가로축에 이름을 적는 자리 (index = 날짜의 순번). strong 은 오늘 */
export interface AxisTick {
  index: number;
  strong?: boolean;
}

export interface WeightAxis {
  /** from 부터 오늘까지 하루씩, 그 뒤에 아직 오지 않은 날(오른쪽 여백) 몇 개 */
  dates: string[];
  todayIndex: number;
  ticks: AxisTick[];
}

const dayNumber = (date: string) => Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000);

/**
 * 체중 차트의 가로축: 기록이 있는 날만 늘어놓지 않고 달력의 하루하루를 같은 간격으로 놓는다.
 *  - 날짜 사이의 거리가 실제 날짜 차이와 같고, 점은 자기 날짜 바로 위에 찍힌다.
 *  - 눈금 이름은 오늘에서 거꾸로 일정한 간격(1일 · 7일 · 14일 …)으로 적는다 → 오늘이 늘 적힌다.
 *  - 오늘 오른쪽에 빈 날을 조금 둔다(1주는 내일 하루, 더 긴 기간은 기간의 16%). 마지막 체중을 점 옆에 적을 자리다.
 *    하루 간격으로 적는 짧은 기간에는 그 빈 날(내일)에도 이름을 적는다.
 */
export function weightAxis(from: string, to: string): WeightAxis {
  const span = Math.max(1, dayNumber(to) - dayNumber(from) + 1);
  const pad = span <= 8 ? 1 : Math.ceil(span * 0.16);
  const dates = Array.from({ length: span + pad }, (_, i) => addDays(from, i));
  const todayIndex = span - 1;
  const step = span <= 8 ? 1 : span <= 35 ? 7 : span <= 100 ? 14 : span <= 190 ? 30 : Math.ceil(span / 6);
  const ticks: AxisTick[] = [];
  for (let i = todayIndex; i >= 0; i -= step) ticks.unshift(i === todayIndex ? { index: i, strong: true } : { index: i });
  if (step === 1) for (let i = todayIndex + 1; i < dates.length; i++) ticks.push({ index: i });
  return { dates, todayIndex, ticks };
}

/** 날짜별 값을 가로축의 칸에 맞춰 놓는다 (기록이 없는 날은 null) */
export function onAxis<T extends { date: string }>(dates: string[], points: T[], pick: (p: T) => number): Array<number | null> {
  const byDate = new Map(points.map((p) => [p.date, pick(p)]));
  return dates.map((d) => byDate.get(d) ?? null);
}
