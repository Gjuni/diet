import { pool, query, queryOne, withTransaction } from '../db.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { ageOn, clock, kstDateTime, toKstDate, todayKst } from '../lib/time.js';
import type { Sex } from '../lib/nutrition.js';
import { workoutCoach, type WorkoutIntensity } from './coach.js';
import { getLatestWeight, getProfile } from './profileService.js';
import { loadSessionsForDate } from './workoutService.js';

/**
 * 운동 타이머와 그날의 운동 정리
 *
 *  운동 시작 → (종목마다 무게·횟수 기록) → 운동 종료 → 정리
 *   - 운동 시간, 세트 수, 총 볼륨(Σ 무게 × 횟수)은 기록에서 그대로 계산한다.
 *   - 소모 칼로리도 공식으로만 계산한다 (workoutKcal). AI 는 숫자를 정하지 않고, 정리 카드의 한마디만 쓴다.
 *   - 타이머를 쓰지 않은 날에도 같은 공식으로 계산한다 → 기록을 저장하면 바로 값이 나온다.
 */

/** 끄는 것을 잊은 타이머가 하루치 소모 칼로리를 부풀리지 않게, 한 번의 운동 시간은 여기까지만 센다 */
export const MAX_TIMER_SEC = 6 * 60 * 60;
/** 이보다 길게 잰 운동은 종료를 잊었을 가능성이 크다 → 화면이 운동 시간을 고치겠느냐고 묻는다 */
export const LONG_TIMER_SEC = 3 * 60 * 60;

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

/**
 * 운동 종료: 타이머를 닫고 그날의 운동을 정리한다.
 * timer_sec 은 방금 끝낸 타이머가 잰 시간 그대로다 (종료를 잊었는지 화면이 판단하는 데 쓴다).
 */
export async function stopTimer(userId: string): Promise<{ date: string; summary: WorkoutSummary; timer_sec: number; long: boolean }> {
  const row = await queryOne<TimerRow>(
    pool,
    `UPDATE workout_timers SET ended_at = $2 WHERE user_id = $1 AND ended_at IS NULL
     RETURNING id, local_date, started_at, ended_at`,
    [userId, clock.now()],
  );
  if (!row) throw notFound('진행 중인 운동이 없어요.');
  const timerSec = Math.max(0, Math.round((row.ended_at!.getTime() - row.started_at.getTime()) / 1000));
  return { date: row.local_date, summary: await summarizeDay(userId, row.local_date), timer_sec: timerSec, long: timerSec >= LONG_TIMER_SEC };
}

/**
 * 그날의 운동 시간을 직접 정한다: 종료를 잊어 너무 길게 재졌거나, 시작을 누르지 않고 운동한 날.
 * 그날 끝난 타이머들을 이 길이의 기록 하나로 바꾸고(시작 시각은 원래 것을 지킨다), 운동 정리를 다시 만든다.
 * 지금 돌고 있는 타이머는 건드리지 않는다.
 */
export async function setDayDuration(userId: string, date: string, minutes: number): Promise<WorkoutSummary> {
  await withTransaction(async (db) => {
    const first = await queryOne<{ started_at: Date }>(
      db,
      `SELECT started_at FROM workout_timers WHERE user_id = $1 AND local_date = $2 AND ended_at IS NOT NULL ORDER BY started_at LIMIT 1`,
      [userId, date],
    );
    await query(db, `DELETE FROM workout_timers WHERE user_id = $1 AND local_date = $2 AND ended_at IS NOT NULL`, [userId, date]);
    const startedAt = first?.started_at ?? kstDateTime(date, '12:00');
    await query(db, `INSERT INTO workout_timers (user_id, local_date, started_at, ended_at) VALUES ($1, $2, $3, $4)`, [
      userId,
      date,
      startedAt,
      new Date(startedAt.getTime() + minutes * 60_000),
    ]);
  });
  return summarizeDay(userId, date);
}

// -----------------------------------------------------------------------------
// 소모 칼로리: 공식 (AI 를 쓰지 않는다. 같은 기록이면 언제나 같은 값이다)
//  근거와 검산은 docs/DECISIONS.md 19장.
//
//  값은 "순 소모" = 운동으로 더 쓴 열량이다. 가만히 있어도 쓰는 열량(안정 시 대사)은 뺀다
//  → 하루 목표 칼로리(안정 시 대사가 이미 들어 있다)와 겹쳐 세지 않는다.
//
//  1) 근력 운동 (무게 × 횟수, 또는 횟수만 적는 종목)
//     Lytle 외 2019 (Med Sci Sports Exerc 51(7):1532–1537) 의 예측식.
//     성인 52명(남 27, 여 25, 20~58세)이 7종목 × (준비 1세트 + 본 2~3세트 × 8~12회, 1RM 의 60~70%)를
//     2분마다 한 세트씩 하는 동안 산소 섭취량을 계속 재서 만든 식이다 (R² 0.773, 추정 표준오차 28.5 kcal,
//     같은 연구실의 2020년 교차 검증에서 계수가 유지됐다. 실측 평균은 순 133.6 kcal — 남 167.7, 여 91.5).
//
//       운동 한 번의 순 kcal = 0.874 × 키(cm) − 0.596 × 나이 − 1.016 × 체지방량(kg) + 1.638 × 제지방량(kg) − 110.742
//                              + 2.461 × 총 볼륨(kg) ÷ 1000                    (총 볼륨 = Σ 무게 × 횟수)
//
//     첫 줄(몸에 따른 값)은 그 연구의 운동 한 번 = 21~28세트(가운데 24.5세트)에 대한 값이다.
//     → 24.5 로 나눠 "세트당 기본 소모"로 쓰고, 볼륨 항은 기록한 무게 × 횟수 그대로 넣는다:
//
//       순 kcal = Σ 세트 (세트당 기본 소모 × 종목 계수) + 2.461 × 총 볼륨(kg) ÷ 1000
//
//     - 체지방량·제지방량은 재지 않으므로 Deurenberg 외 1991 (Br J Nutr 65:105–114) 의 식으로 어림한다:
//         체지방률(%) = 1.20 × BMI + 0.23 × 나이 − 10.8 × (남 1, 여 0) − 5.4
//     - 종목 계수: 스쿼트·데드리프트는 1.6, 나머지는 1.
//         2024 Adult Compendium of Physical Activities 가 이 둘을 따로 적는다 (02052: 5.0 MET, 일반 근력 운동 02054: 3.5 MET).
//         안정 시 대사 1 MET 을 뺀 순 소모의 비 (5.0 − 1) ÷ (3.5 − 1) = 1.6.
//
//  2) 시간으로 적는 종목 (유산소, 버티기)
//       순 kcal = (MET − 1) × 체중(kg) × 시간(h).   MET 은 Compendium of Physical Activities 의 값 (DURATION_METS).
//
//  한계: 산소 섭취량으로 잰 연구에 바탕을 두므로 아주 무거운 세트의 무산소 에너지는 덜 잡힌다.
//        연구와 다른 운동(아주 무겁게, 아주 많이)일수록 오차가 커진다. 추정치로만 쓴다.
// -----------------------------------------------------------------------------
/** 시간으로 적은 종목 하나 (유산소, 버티기 등) */
export interface TimedBout {
  sec: number;
  met: number;
  /** 직접 적은 소모 칼로리 (기계·워치에 찍힌 값). 있으면 이 종목은 공식 대신 이 값으로 센다 */
  kcal?: number | null;
}

/** 공식에 넣는 몸의 값. 프로필이 없으면 성별·나이·키는 null */
export interface BodyInput {
  weightKg: number;
  sex: Sex | null;
  age: number | null;
  heightCm: number | null;
}

/** Lytle 외 2019 의 계수 */
export const LYTLE = { height: 0.874, age: -0.596, fatMass: -1.016, leanMass: 1.638, intercept: -110.742, per1000kg: 2.461 } as const;
/** 그 연구의 운동 한 번: 7종목 × (준비 1세트 + 본 2~3세트) = 21~28세트 → 가운데 값 */
export const STUDY_SETS = 24.5;
/** 연구 참가자의 나이 범위. 범위 밖의 나이는 가까운 끝 값으로 계산한다 */
const STUDY_AGE = { min: 20, max: 58 } as const;
/** 프로필(성별·나이·키)이 없을 때: 연구의 실측 평균(순 133.6 kcal, 평균 체중 85.5kg)을 체중 1kg·세트당 값으로 바꾼 것 */
export const MEAN_KCAL_PER_KG_SET = 133.6 / 85.5 / STUDY_SETS;
/** 스쿼트·데드리프트의 종목 계수: Compendium 02052(5.0 MET) ÷ 02054(3.5 MET) 를 순 소모로 = (5 − 1) ÷ (3.5 − 1) */
export const BIG_LIFT_FACTOR = (5.0 - 1) / (3.5 - 1);
const BIG_LIFT = /스쿼트|데드\s?리프트|squat|dead\s?lift/i;

export const isBigLift = (exerciseName: string) => BIG_LIFT.test(exerciseName);

const clampTo = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** 체지방률(%) — Deurenberg 외 1991. 성인용 식이다 */
export function bodyFatPercent(b: { weightKg: number; heightCm: number; age: number; sex: Sex }): number {
  const bmi = b.weightKg / (b.heightCm / 100) ** 2;
  return clampTo(1.2 * bmi + 0.23 * b.age - 10.8 * (b.sex === 'male' ? 1 : 0) - 5.4, 3, 60);
}

/**
 * 근력 운동 한 세트의 기본 소모(순 kcal): Lytle 식의 몸에 따른 값을 연구의 세트 수로 나눈 것.
 * fromProfile=false 면 프로필이 없어 연구 평균으로 어림한 값이다 (이때는 평균에 볼륨이 이미 들어 있으므로 볼륨 항을 더하지 않는다).
 */
export function strengthBasePerSet(b: BodyInput): { perSet: number; fromProfile: boolean } {
  if (b.sex === null || b.age === null || b.heightCm === null) return { perSet: b.weightKg * MEAN_KCAL_PER_KG_SET, fromProfile: false };
  const age = clampTo(b.age, STUDY_AGE.min, STUDY_AGE.max);
  const fat = (b.weightKg * bodyFatPercent({ weightKg: b.weightKg, heightCm: b.heightCm, age: b.age, sex: b.sex })) / 100;
  const lean = b.weightKg - fat;
  const bout = LYTLE.height * b.heightCm + LYTLE.age * age + LYTLE.fatMass * fat + LYTLE.leanMass * lean + LYTLE.intercept;
  // 안전장치(논문에 있는 값이 아니다): 식은 몸이 작고 나이가 많을수록 값이 빠르게 0 에 가까워진다.
  // 연구 대상과 많이 다른 몸에서 터무니없이 작은 값이 나오지 않게, 연구 평균(체중 비례)의 절반 아래로는 내리지 않는다.
  return { perSet: Math.max(bout / STUDY_SETS, (b.weightKg * MEAN_KCAL_PER_KG_SET) / 2), fromProfile: true };
}

export interface KcalInput {
  body: BodyInput;
  /** 무게·횟수(또는 횟수만)로 적은 세트 수. bigSets 는 그 가운데 스쿼트·데드리프트 세트 수 */
  strengthSets: number;
  bigSets: number;
  /** 총 볼륨 = Σ 무게 × 횟수 (kg) */
  volumeKg: number;
  /** 시간으로 적은 종목들: 적힌 시간과 그 종목의 MET (durationMet) */
  cardio: TimedBout[];
}

/** 화면에 보여 줄 그날의 소모 칼로리와, 그 값이 어떻게 나왔는지 */
export interface Burn {
  kcal: number;
  /** 근력 운동: 세트 × 세트당 기본 소모(+ 스쿼트·데드리프트 가산) + 볼륨에 따른 소모 */
  strength: {
    sets: number;
    big_sets: number;
    base_per_set: number;
    base_kcal: number;
    volume_kg: number;
    volume_kcal: number;
    /** false = 프로필이 없어 연구 평균으로 어림했다 */
    from_profile: boolean;
  } | null;
  /** 시간으로 적은 종목: 합계 시간과 소모. entered_kcal 은 그 가운데 사용자가 직접 적은 값의 합 (공식으로 계산하지 않은 몫) */
  cardio: { sec: number; kcal: number; entered_kcal: number } | null;
}

/** 그날 기록의 순 소모 칼로리. 부분 값을 먼저 정수로 만들고 더한다 → 화면의 내역이 합계와 정확히 맞는다 */
export function workoutKcal(input: KcalInput): Burn {
  const sets = Math.max(0, input.strengthSets);
  const big = clampTo(input.bigSets, 0, sets);
  const base = strengthBasePerSet(input.body);
  const baseKcal = Math.round(base.perSet * (sets - big + big * BIG_LIFT_FACTOR));
  const volumeKg = Math.max(0, input.volumeKg);
  const volumeKcal = base.fromProfile ? Math.round((LYTLE.per1000kg * volumeKg) / 1000) : 0;

  const cardioSec = input.cardio.reduce((a, c) => a + Math.max(0, c.sec), 0);
  const entered = input.cardio.filter((c) => c.kcal !== null && c.kcal !== undefined);
  const enteredKcal = Math.round(entered.reduce((a, c) => a + Math.max(0, c.kcal!), 0));
  const formulaKcal = Math.round(
    input.cardio
      .filter((c) => c.kcal === null || c.kcal === undefined)
      .reduce((a, c) => a + (Math.max(0, c.met - 1) * input.body.weightKg * Math.max(0, c.sec)) / 3600, 0),
  );
  const cardioKcal = enteredKcal + formulaKcal;

  return {
    kcal: baseKcal + volumeKcal + cardioKcal,
    strength: sets > 0 ? { sets, big_sets: big, base_per_set: Math.round(base.perSet * 10) / 10, base_kcal: baseKcal, volume_kg: volumeKg, volume_kcal: volumeKcal, from_profile: base.fromProfile } : null,
    cardio: cardioSec > 0 ? { sec: cardioSec, kcal: cardioKcal, entered_kcal: enteredKcal } : null,
  };
}

/**
 * 시간으로 적는 종목의 MET. 종목 이름에 들어 있는 낱말로 고른다 (위에서부터 먼저 맞는 것).
 * 괄호 안은 2011 Compendium of Physical Activities (Ainsworth 외) 의 코드. 쉬는 시간이 섞이는 종목은 낮은 쪽 값을 쓴다 — 소모 칼로리는 많게 잡는 쪽이 더 해롭다.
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

type DaySessions = Awaited<ReturnType<typeof loadSessionsForDate>>['sessions'];

const strengthOf = (sessions: DaySessions) => sessions.filter((s) => s.exercise.measure !== 'duration');
/** 시간으로 적은 종목들: 종목마다 합계 시간과 그 종목의 MET */
const cardioOf = (sessions: DaySessions): TimedBout[] =>
  sessions
    .filter((s) => s.exercise.measure === 'duration')
    .map((s) => ({ sec: s.sets.reduce((b, x) => b + (x.duration_sec ?? 0), 0), met: durationMet(s.exercise.name), kcal: s.kcal_input }));

/** 공식에 넣을 몸의 값: 체중은 가장 최근에 잰 값, 나이는 운동한 날 기준 */
async function bodyOf(userId: string, date: string): Promise<BodyInput> {
  const profile = await getProfile(pool, userId);
  const weightKg = (await getLatestWeight(pool, userId, todayKst(clock.now()))) ?? profile?.start_weight_kg ?? 65;
  return { weightKg, sex: profile?.sex ?? null, age: profile ? ageOn(profile.birth_date, date) : null, heightCm: profile?.height_cm ?? null };
}

/**
 * 시간으로 적는 종목을 1분 했을 때의 순 소모(kcal)를 이름으로 알려 주는 함수 (그 사용자의 지금 체중 기준).
 * 화면이 "30분 → 약 N kcal" 을 미리 보여 줄 때 쓴다. 저장한 뒤의 값(burnOf)과 같은 식이다.
 */
export async function kcalPerMinuteFor(userId: string): Promise<(exerciseName: string) => number> {
  const body = await bodyOf(userId, todayKst(clock.now()));
  return (name) => Math.round(((Math.max(0, durationMet(name) - 1) * body.weightKg) / 60) * 100) / 100;
}

const kcalOf = (body: BodyInput, sessions: DaySessions): Burn => {
  const strength = strengthOf(sessions);
  return workoutKcal({
    body,
    strengthSets: strength.reduce((a, s) => a + s.sets.length, 0),
    bigSets: strength.filter((s) => isBigLift(s.exercise.name)).reduce((a, s) => a + s.sets.length, 0),
    volumeKg: strength.reduce((a, s) => a + s.volume_kg, 0),
    cardio: cardioOf(sessions),
  });
};

/** 그날의 소모 칼로리. 기록이 없으면 null. 저장해 둔 값이 아니라 그때의 기록으로 계산한다 → 기록을 고치면 바로 따라온다. */
export async function burnOf(userId: string, date: string, sessions: DaySessions): Promise<Burn | null> {
  if (sessions.length === 0) return null;
  return kcalOf(await bodyOf(userId, date), sessions);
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
  /** 예전 기록에만 값이 있다 (지금은 AI 가 강도를 정하지 않는다) */
  intensity: WorkoutIntensity | null;
  /** 코치의 한마디 (없으면 null) */
  note: string | null;
  /** ai = 코치의 한마디가 있다, rule = 없다. 소모 칼로리는 어느 쪽이든 공식 값이다 */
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
 * 잰 운동 시간이 없으면 400 — 운동 정리는 운동 시작·종료로 잰 날에만 만든다.
 */
export async function summarizeDay(userId: string, date: string): Promise<WorkoutSummary> {
  const durationSec = await durationOf(userId, date);
  if (durationSec <= 0) throw badRequest('이날 잰 운동 시간이 없어요. 운동 시작을 누르고 운동한 날만 정리할 수 있어요.', 'NO_WORKOUT_TIME');

  const profile = await getProfile(pool, userId);
  const body = await bodyOf(userId, date);
  const { sessions, totals } = await loadSessionsForDate(pool, userId, date);
  const burn = kcalOf(body, sessions);

  // 코치는 한마디만 쓴다. 숫자(시간·세트·볼륨·소모 칼로리)는 모두 위에서 계산한 값이다.
  const ai = await workoutCoach(userId, {
    profile: {
      sex: profile?.sex ?? null,
      age: body.age,
      weight_kg: body.weightKg,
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
  });

  const row = await queryOne<SummaryRow>(
    pool,
    `INSERT INTO workout_summaries (user_id, local_date, duration_sec, total_sets, volume_kg, kcal, kcal_rule, intensity, note, source)
     VALUES ($1, $2, $3, $4, $5, $6, $6, NULL, $7, $8)
     ON CONFLICT (user_id, local_date) DO UPDATE SET
       duration_sec = EXCLUDED.duration_sec, total_sets = EXCLUDED.total_sets, volume_kg = EXCLUDED.volume_kg,
       kcal = EXCLUDED.kcal, kcal_rule = EXCLUDED.kcal_rule, intensity = EXCLUDED.intensity, note = EXCLUDED.note, source = EXCLUDED.source
     RETURNING ${SUMMARY_COLUMNS}`,
    [userId, date, durationSec, totals.sets, totals.volume_kg, burn.kcal, ai?.note ?? null, ai ? 'ai' : 'rule'],
  );
  return serialize(row!);
}
