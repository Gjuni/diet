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
 *   - 타이머를 쓰지 않은 날에도 소모 칼로리는 보여 준다: 세트 수로 운동 시간을 어림해 공식으로 계산한다(burnOf).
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
//   kcal = MET × 체중(kg) × 시간(h). MET 값은 2011 Compendium of Physical Activities (Ainsworth 외) 의 값이다.
//   운동하는 동안 쓴 전체 열량(쉬고 있어도 쓰는 1 MET 포함)이며, 운동 기구나 다른 앱이 보여 주는 값과 같은 기준이다.
// -----------------------------------------------------------------------------
/** 시간으로 적은 종목 하나 (유산소, 버티기 등) */
export interface TimedBout {
  sec: number;
  met: number;
}

export interface KcalRuleInput {
  weightKg: number;
  durationSec: number;
  /** 무게·횟수로 적는 세트 수 */
  strengthSets: number;
  /** 시간으로 적는 종목들: 적힌 시간과 그 종목의 MET (durationMet) */
  cardio: TimedBout[];
}

export interface KcalRule {
  kcal: number;
  /** 근력 운동 시간에 쓴 MET */
  met: number;
  sets_per_hour: number;
  /** 시간으로 적은 종목의 합계 시간(초)과, 그 시간에 쓴 평균 MET (없으면 null) */
  cardio_sec: number;
  cardio_met: number | null;
}

/**
 * 시간으로 적는 종목의 MET. 종목 이름에 들어 있는 낱말로 고른다 (위에서부터 먼저 맞는 것).
 * 괄호 안은 Compendium 의 코드. 쉬는 시간이 섞이는 종목은 낮은 쪽 값을 쓴다 — 소모 칼로리는 많게 잡는 쪽이 더 해롭다.
 */
const DURATION_METS: ReadonlyArray<readonly [RegExp, number]> = [
  [/스트레칭|폼롤러|마사지/, 2.3], // 02101 stretching, mild
  [/요가/, 2.5], // 02150 yoga, Hatha
  [/필라테스/, 3.0], // 02105 pilates, general
  [/플랭크|버티기|매달리기|행잉|월싯|코어|복근/, 2.8], // 02024 calisthenics (sit-ups, crunches), light effort
  [/스피닝|스핀/, 8.5], // 02019 bicycling, stationary, spin bike class
  [/사이클|자전거|바이크/, 7.0], // 02010 bicycling, stationary, general
  [/일립티컬|엘립티컬|크로스\s?트레이너/, 5.0], // 02048 elliptical trainer, moderate effort
  [/로잉|조정/, 4.8], // 02071 rowing, stationary, general, moderate effort
  [/스텝밀|스테퍼|천국의\s?계단|계단/, 9.0], // 02065 stair-treadmill ergometer, general
  [/줄넘기/, 8.8], // 15552 rope jumping, slow pace
  [/버피|점핑\s?잭|타바타|hiit|인터벌|크로스핏/i, 8.0], // 02020 calisthenics, vigorous effort
  [/빠르게\s?걷|빨리\s?걷|파워\s?워킹|속보|경보/, 4.3], // 17200 walking, 3.5 mph, brisk
  [/걷기|워킹|산책|걸음/, 3.5], // 17190 walking, 2.8~3.2 mph, moderate pace
  [/등산|하이킹|트레킹/, 6.0], // 17080 hiking, cross country
  [/조깅|트레드밀|러닝\s?머신|런닝\s?머신/, 7.0], // 12020 jogging, general
  [/러닝|런닝|달리기|뛰기/, 8.3], // 12030 running, 5 mph
  [/수영/, 5.8], // 18240 swimming laps, freestyle, light or moderate effort
  [/에어로빅|줌바|댄스/, 7.3], // 03015 aerobic, general
  [/축구|풋살/, 7.0], // 15610 soccer, casual, general
  [/농구/, 6.5], // 15055 basketball, general
  [/테니스/, 7.3], // 15675 tennis, general
  [/배드민턴/, 5.5], // 15030 badminton, social singles and doubles
  [/탁구/, 4.0], // 15660 table tennis
  [/골프/, 4.8], // 15255 golf, general
  [/복싱|샌드백/, 5.5], // 15110 boxing, punching bag
];
/** 이름으로 알 수 없는 종목: 02060 health club exercise, general */
export const DEFAULT_DURATION_MET = 5.5;

export function durationMet(exerciseName: string): number {
  return DURATION_METS.find(([re]) => re.test(exerciseName))?.[1] ?? DEFAULT_DURATION_MET;
}

/**
 * 근력 운동의 MET. 쉬는 시간이 얼마나 짧은지를 시간당 세트 수로 본다.
 *   3.5 = 02054 여러 종목을 8~15회씩 하는 일반적인 근력 운동 — 세트 하나(쉬는 시간 포함)에 2분 30초 넘게 (시간당 24세트 미만)
 *   5.0 = 02052 큰 근육을 쓰는 근력 운동 — 쉬는 시간이 짧을 때 (시간당 24~35세트)
 *   6.0 = 02050 보디빌딩·파워리프팅, 고강도 — 거의 쉬지 않을 때 (시간당 36세트 이상)
 */
export function strengthMet(setsPerHour: number): number {
  return setsPerHour >= 36 ? 6 : setsPerHour >= 24 ? 5 : 3.5;
}

/** 잰 운동 시간으로 계산한다. 시간으로 적은 종목은 그 종목의 MET, 나머지 시간은 근력 운동으로 본다. */
export function ruleKcal(input: KcalRuleInput): KcalRule {
  const duration = Math.max(0, Math.min(input.durationSec, 24 * 3600));
  const recorded = input.cardio.reduce((a, c) => a + Math.max(0, c.sec), 0);
  // 시간으로 적은 기록이 잰 시간보다 길면 잰 시간에 맞춰 줄인다
  const scale = recorded > duration && recorded > 0 ? duration / recorded : 1;
  const cardioSec = recorded * scale;
  const cardioMetHours = input.cardio.reduce((a, c) => a + (Math.max(0, c.sec) * scale * c.met) / 3600, 0);
  const strengthHours = (duration - cardioSec) / 3600;
  const setsPerHour = strengthHours > 0 ? input.strengthSets / strengthHours : 0;
  const met = strengthMet(setsPerHour);
  return {
    kcal: Math.round(input.weightKg * (cardioMetHours + strengthHours * met)),
    met,
    sets_per_hour: Math.round(setsPerHour * 10) / 10,
    cardio_sec: Math.round(cardioSec),
    cardio_met: cardioSec > 0 ? Math.round((cardioMetHours / (cardioSec / 3600)) * 10) / 10 : null,
  };
}

/** 타이머를 쓰지 않은 날: 세트 하나(쉬는 시간 포함)에 걸리는 시간의 어림값. 3분 = 시간당 20세트 = 일반적인 근력 운동(MET 3.5) */
export const SECONDS_PER_SET = 180;

/**
 * 타이머 없이 기록만 한 날의 소모 칼로리 어림.
 *  운동 시간을 모르므로 세트 하나를 3분(쉬는 시간 포함)으로 보고, 그 속도에 해당하는 MET(3.5)로 계산한다.
 *  시간으로 적은 종목은 적힌 시간 그대로, 그 종목의 MET 로 계산한다.
 */
export function estimateFromSets(input: Omit<KcalRuleInput, 'durationSec'>): { kcal: number; duration_sec: number } {
  const strengthSec = Math.max(0, input.strengthSets) * SECONDS_PER_SET;
  const cardioSec = input.cardio.reduce((a, c) => a + Math.max(0, c.sec), 0);
  const cardioMetHours = input.cardio.reduce((a, c) => a + (Math.max(0, c.sec) * c.met) / 3600, 0);
  const kcal = input.weightKg * (cardioMetHours + (strengthSec / 3600) * strengthMet(3600 / SECONDS_PER_SET));
  return { kcal: Math.round(kcal), duration_sec: strengthSec + cardioSec };
}

/** 화면에 보여 줄 그날의 소모 칼로리 */
export interface Burn {
  kcal: number;
  duration_sec: number;
  /** timer = 운동 시작·종료로 잰 시간 기준(운동 정리), sets = 세트 수로 어림 */
  basis: 'timer' | 'sets';
  /** ai = 코치가 조정한 값, rule = 공식 값 */
  source: 'ai' | 'rule';
}

type DaySessions = Awaited<ReturnType<typeof loadSessionsForDate>>['sessions'];

const strengthSetsOf = (sessions: DaySessions) => sessions.filter((s) => s.exercise.measure !== 'duration').reduce((a, s) => a + s.sets.length, 0);
/** 시간으로 적은 종목들: 종목마다 합계 시간과 그 종목의 MET */
const cardioOf = (sessions: DaySessions): TimedBout[] =>
  sessions
    .filter((s) => s.exercise.measure === 'duration')
    .map((s) => ({ sec: s.sets.reduce((b, x) => b + (x.duration_sec ?? 0), 0), met: durationMet(s.exercise.name) }));

/**
 * 그날의 소모 칼로리. 운동 정리가 있으면 그 값, 없으면 기록(세트 수)으로 어림한 값. 기록이 없으면 null.
 * AI 를 쓰지 않는다 → 기록을 저장할 때마다 바로 보인다.
 */
export async function burnOf(userId: string, sessions: DaySessions, summary: WorkoutSummary | null): Promise<Burn | null> {
  if (summary) return { kcal: summary.kcal, duration_sec: summary.duration_sec, basis: 'timer', source: summary.source };
  if (sessions.length === 0) return null;
  const today = todayKst(clock.now());
  const weightKg = (await getLatestWeight(pool, userId, today)) ?? (await getProfile(pool, userId))?.start_weight_kg ?? 65;
  return { ...estimateFromSets({ weightKg, strengthSets: strengthSetsOf(sessions), cardio: cardioOf(sessions) }), basis: 'sets', source: 'rule' };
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

  const rule = ruleKcal({ weightKg, durationSec, strengthSets: strengthSetsOf(sessions), cardio: cardioOf(sessions) });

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
