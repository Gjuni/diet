import { clock } from '../lib/time.js';

/** 코치가 끼니에 남기는 피드백의 모양 (coach.ts 가 만들고, mealService.ts 가 끼니와 함께 내보낸다) */
export const MEAL_FLAGS = ['carbs_high', 'protein_low', 'fat_high', 'fiber_low', 'fiber_high', 'kcal_high'] as const;
export type MealFlag = (typeof MEAL_FLAGS)[number];

export interface MealCoachView {
  status: 'pending' | 'done' | 'failed';
  /** adjust = 다음 끼니에 조절할 점이 있음 (note 를 보여 준다), ok = 없음 */
  level: 'ok' | 'adjust' | null;
  note: string | null;
  flags: MealFlag[];
}

export interface CoachColumns {
  coach_status: 'pending' | 'done' | 'failed' | null;
  coach_level: 'ok' | 'adjust' | null;
  coach_note: string | null;
  coach_flags: unknown;
  coach_at: Date | null;
}

export const COACH_COLUMNS = 'coach_status, coach_level, coach_note, coach_flags, coach_at';

/** "만드는 중"이 이보다 오래되면 (서버가 도중에 재시작된 경우 등) 없는 것으로 본다 */
const PENDING_STALE_MS = 2 * 60_000;

export function mealCoachView(r: CoachColumns, now: Date = clock.now()): MealCoachView | null {
  if (!r.coach_status) return null;
  if (r.coach_status === 'pending' && (!r.coach_at || now.getTime() - r.coach_at.getTime() > PENDING_STALE_MS)) return null;
  const flags = Array.isArray(r.coach_flags) ? r.coach_flags.filter((f): f is MealFlag => (MEAL_FLAGS as readonly unknown[]).includes(f)) : [];
  return { status: r.coach_status, level: r.coach_level, note: r.coach_note, flags };
}
