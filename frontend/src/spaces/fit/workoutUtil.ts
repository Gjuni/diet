import type { Measure, WorkoutSession, WorkoutSet } from '../../api/types';
import { fmtDuration, n2 } from '../../lib/format';

export const MEASURE_LABEL: Record<Measure, string> = {
  weight_reps: '무게 × 횟수',
  reps: '횟수',
  duration: '시간',
};

/** 세트 한 줄 요약: '60kg × 10회', '15회', '30분' */
export function setText(measure: Measure, s: WorkoutSet): string {
  if (measure === 'duration') return fmtDuration(s.duration_sec ?? 0);
  if (measure === 'reps' || s.weight_kg === null) return `${s.reps ?? 0}회`;
  return `${n2(s.weight_kg)}kg × ${s.reps ?? 0}회`;
}

/** 세션 요약: '3세트, 60kg × 10회 외' */
export function sessionSummary(session: WorkoutSession): string {
  const first = session.sets[0];
  if (!first) return '세트 없음';
  const head = setText(session.exercise.measure, first);
  const same = session.sets.every((s) => setText(session.exercise.measure, s) === head);
  return `${session.sets.length}세트, ${head}${same ? '' : ' 외'}`;
}
