import { pool, query, queryOne } from '../db.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { ageOn, clock, toKstDate, todayKst } from '../lib/time.js';
import { workoutCoach, type WorkoutIntensity } from './coach.js';
import { getLatestWeight, getProfile } from './profileService.js';
import { loadSessionsForDate } from './workoutService.js';

/**
 * 운동 타이머와 그날의 운동 정리
 *
 *  운동 시작 → (종목마다 무게·횟수 기록) → 운동 종료 → 정리
 *   - 운동 시간, 세트 수, 총 볼륨(Σ 무게 × 횟수)은 기록에서 그대로 계산한다. AI 를 쓰지 않는다.
 *   - 소모 칼로리는 추정치다. 공식(MET × 체중 × 시간) 값을 먼저 구하고, 코치(AI)가 운동 내용을 보고
 *     그 값의 0.6~1.6배 안에서 조정한다. 코치를 쓸 수 없으면 공식 값을 그대로 쓴다.
 */

/** 끄는 것을 잊은 타이머가 하루치 소모 칼로리를 부풀리지 않게, 한 번의 운동 시간은 여기까지만 센다 */
export const MAX_TIMER_SEC = 6 * 60 * 60;

interface TimerRow {
  id: number;
  local_date: string;
  started_at: Date;
  ended_at: Date | null;
}

export interface ActiveTimer {
  started_at: Date;
  local_date: string;
}

export async function getActiveTimer(userId: string): Promise<ActiveTimer | null> {
  const row = await queryOne<TimerRow>(
    pool,
    `SELECT id, local_date, started_at, ended_at FROM workout_timers WHERE user_id = $1 AND ended_at IS NULL`,
    [userId],
  );
  return row ? { started_at: row.started_at, local_date: row.local_date } : null;
}

export async function startTimer(userId: string): Promise<ActiveTimer> {
  const now = clock.now();
  try {
    const row = await queryOne<TimerRow>(
      pool,
      `INSERT INTO workout_timers (user_id, local_date, started_at) VALUES ($1, $2, $3)
       RETURNING id, local_date, started_at, ended_at`,
      [userId, toKstDate(now), now],
    );
    return { started_at: row!.started_at, local_date: row!.local_date };
  } catch (err) {
    // 진행 중인 타이머는 사용자당 하나 (부분 UNIQUE 인덱스)
    if ((err as { code?: string })?.code === '23505') throw conflict('이미 운동 중이에요. 먼저 운동을 종료해 주세요.', 'TIMER_ACTIVE');
    throw err;
  }
}

/** 잘못 누른 시작을 없던 일로 한다 */
export async function cancelTimer(userId: string): Promise<boolean> {
  const rows = await query(pool, `DELETE FROM workout_timers WHERE user_id = $1 AND ended_at IS NULL RETURNING id`, [userId]);
  return rows.length > 0;
}

/** 운동 종료: 타이머를 닫고 그날의 운동을 정리한다 */
export async function stopTimer(userId: string): Promise<{ date: string; summary: WorkoutSummary }> {
  const row = await queryOne<TimerRow>(
    pool,
    `UPDATE workout_timers SET ended_at = $2 WHERE user_id = $1 AND ended_at IS NULL
     RETURNING id, local_date, started_at, ended_at`,
    [userId, clock.now()],
  );
  if (!row) throw notFound('진행 중인 운동이 없어요.');
  return { date: row.local_date, summary: await summarizeDay(userId, row.local_date) };
}

// -----------------------------------------------------------------------------
// 소모 칼로리: 공식
// -----------------------------------------------------------------------------
export interface KcalRuleInput {
  weightKg: number;
  durationSec: number;
  /** 무게·횟수로 적는 세트 수 */
  strengthSets: number;
  /** 시간으로 적는 종목(유산소)의 합계 시간 */
  cardioSec: number;
}

export interface KcalRule {
  kcal: number;
  /** 근력 운동 시간에 쓴 MET */
  met: number;
  sets_per_hour: number;
}

const CARDIO_MET = 7;

/**
 * kcal = MET × 체중(kg) × 시간(h).
 *  - 유산소로 기록한 시간은 MET 7.
 *  - 나머지(근력 운동) 시간은 시간당 세트 수로 강도를 본다: 24세트 이상 6.0 / 14세트 이상 5.0 / 그 밖 3.5.
 */
export function ruleKcal(input: KcalRuleInput): KcalRule {
  const duration = Math.max(0, Math.min(input.durationSec, 24 * 3600));
  const cardio = Math.min(Math.max(0, input.cardioSec), duration);
  const strengthHours = (duration - cardio) / 3600;
  const setsPerHour = strengthHours > 0 ? input.strengthSets / strengthHours : 0;
  const met = setsPerHour >= 24 ? 6 : setsPerHour >= 14 ? 5 : 3.5;
  const kcal = input.weightKg * ((cardio / 3600) * CARDIO_MET + strengthHours * met);
  return { kcal: Math.round(kcal), met, sets_per_hour: Math.round(setsPerHour * 10) / 10 };
}

// -----------------------------------------------------------------------------
// 그날의 운동 정리
// -----------------------------------------------------------------------------
export interface WorkoutSummary {
  date: string;
  duration_sec: number;
  total_sets: number;
  volume_kg: number;
  kcal: number;
  intensity: WorkoutIntensity | null;
  note: string | null;
  /** ai = 코치가 운동 내용을 보고 정한 칼로리, rule = 공식으로 계산한 칼로리 */
  source: 'ai' | 'rule';
  updated_at: Date;
}

interface SummaryRow {
  local_date: string;
  duration_sec: number;
  total_sets: number;
  volume_kg: number;
  kcal: number;
  intensity: WorkoutIntensity | null;
  note: string | null;
  source: 'ai' | 'rule';
  updated_at: Date;
}

const SUMMARY_COLUMNS = 'local_date, duration_sec, total_sets, volume_kg, kcal, intensity, note, source, updated_at';

const serialize = (r: SummaryRow): WorkoutSummary => ({
  date: r.local_date,
  duration_sec: r.duration_sec,
  total_sets: r.total_sets,
  volume_kg: r.volume_kg,
  kcal: r.kcal,
  intensity: r.intensity,
  note: r.note,
  source: r.source,
  updated_at: r.updated_at,
});

export async function getSummary(userId: string, date: string): Promise<WorkoutSummary | null> {
  const row = await queryOne<SummaryRow>(pool, `SELECT ${SUMMARY_COLUMNS} FROM workout_summaries WHERE user_id = $1 AND local_date = $2`, [userId, date]);
  return row ? serialize(row) : null;
}

/** 그날 잰 운동 시간의 합 (끝난 타이머만, 한 번에 MAX_TIMER_SEC 까지) */
async function durationOf(userId: string, date: string): Promise<number> {
  const timers = await query<TimerRow>(
    pool,
    `SELECT id, local_date, started_at, ended_at FROM workout_timers WHERE user_id = $1 AND local_date = $2 AND ended_at IS NOT NULL`,
    [userId, date],
  );
  return timers.reduce((a, t) => a + Math.min(MAX_TIMER_SEC, Math.max(0, Math.round((t.ended_at!.getTime() - t.started_at.getTime()) / 1000))), 0);
}

/**
 * 그날의 운동을 정리해 저장한다 (다시 부르면 그때의 기록으로 덮어쓴다).
 * 잰 운동 시간이 없으면 400 — 소모 칼로리는 시간이 있어야 추정할 수 있다.
 */
export async function summarizeDay(userId: string, date: string): Promise<WorkoutSummary> {
  const durationSec = await durationOf(userId, date);
  if (durationSec <= 0) throw badRequest('이날 잰 운동 시간이 없어요. 운동 시작을 누르고 운동한 날만 정리할 수 있어요.', 'NO_WORKOUT_TIME');

  const profile = await getProfile(pool, userId);
  const today = todayKst(clock.now());
  const weightKg = (await getLatestWeight(pool, userId, today)) ?? profile?.start_weight_kg ?? 65;
  const { sessions, totals } = await loadSessionsForDate(pool, userId, date);

  const strengthSets = sessions.filter((s) => s.exercise.measure !== 'duration').reduce((a, s) => a + s.sets.length, 0);
  const cardioSec = sessions.filter((s) => s.exercise.measure === 'duration').reduce((a, s) => a + s.sets.reduce((b, x) => b + (x.duration_sec ?? 0), 0), 0);
  const rule = ruleKcal({ weightKg, durationSec, strengthSets, cardioSec });

  const ai = await workoutCoach(
    userId,
    {
      profile: {
        sex: profile?.sex ?? null,
        age: profile ? ageOn(profile.birth_date, today) : null,
        weight_kg: weightKg,
        goal_type: profile?.goal_type ?? null,
      },
      duration_min: Math.round(durationSec / 60),
      exercises: sessions.map((s) => ({
        name: s.exercise.name,
        category: s.exercise.category_name,
        measure: s.exercise.measure,
        sets: s.sets.map((x) => ({ weight_kg: x.weight_kg, reps: x.reps, duration_sec: x.duration_sec })),
        volume_kg: s.volume_kg,
      })),
      totals: { sets: totals.sets, volume_kg: totals.volume_kg },
      rule,
    },
    rule.kcal,
  );

  const row = await queryOne<SummaryRow>(
    pool,
    `INSERT INTO workout_summaries (user_id, local_date, duration_sec, total_sets, volume_kg, kcal, kcal_rule, intensity, note, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (user_id, local_date) DO UPDATE SET
       duration_sec = EXCLUDED.duration_sec, total_sets = EXCLUDED.total_sets, volume_kg = EXCLUDED.volume_kg,
       kcal = EXCLUDED.kcal, kcal_rule = EXCLUDED.kcal_rule, intensity = EXCLUDED.intensity, note = EXCLUDED.note, source = EXCLUDED.source
     RETURNING ${SUMMARY_COLUMNS}`,
    [userId, date, durationSec, totals.sets, totals.volume_kg, ai?.kcal ?? rule.kcal, rule.kcal, ai?.intensity ?? null, ai?.note ?? null, ai ? 'ai' : 'rule'],
  );
  return serialize(row!);
}
