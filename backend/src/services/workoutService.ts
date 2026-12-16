import { isUniqueViolation, query, queryOne, type Db } from '../db.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { toKstTime } from '../lib/time.js';
import type { Measure } from './defaults.js';

/**
 * 운동 기록
 *  - 카테고리 > 종목 > 세션(종목 1회 수행) > 세트
 *  - 종목의 measure 가 세트에 적는 값을 정한다: weight_reps(무게×횟수) / reps(횟수) / duration(초)
 *  - 세션이 생긴 날은 하루 단위 운동 여부(daily_logs.exercised)를 자동으로 켜고, 마지막 세션이 사라지면 끈다.
 */

export const MAX_SETS = 50;
export const MAX_WORKOUT_CATEGORIES = 30;
export const MAX_EXERCISES_PER_CATEGORY = 60;

export interface WorkoutCategoryRow {
  id: number;
  name: string;
  sort_order: number;
  deleted_at: Date | null;
}

export interface ExerciseRow {
  id: number;
  category_id: number;
  name: string;
  measure: Measure;
  deleted_at: Date | null;
}

export interface SetInput {
  weight_kg?: number | null;
  reps?: number | null;
  duration_sec?: number | null;
}

export interface SetRow {
  session_id: number;
  set_no: number;
  weight_kg: number | null;
  reps: number | null;
  duration_sec: number | null;
}

export interface SessionRow {
  id: number;
  exercise_id: number;
  performed_at: Date;
  local_date: string;
  memo: string | null;
  /** 직접 적은 소모 칼로리 (시간으로 적는 종목만, 없으면 null → 공식으로 계산) */
  kcal_input: number | null;
  exercise_name: string;
  measure: Measure;
  exercise_deleted: boolean;
  category_id: number;
  category_name: string;
}

const round2 = (v: number) => Math.round(v * 100) / 100;

// -----------------------------------------------------------------------------
// 카테고리 / 종목
// -----------------------------------------------------------------------------
export async function listCategoryTree(db: Db, userId: string) {
  const categories = await query<WorkoutCategoryRow>(
    db,
    `SELECT id, name, sort_order, deleted_at FROM workout_categories
      WHERE user_id = $1 AND deleted_at IS NULL ORDER BY sort_order, id`,
    [userId],
  );
  const exercises = await query<ExerciseRow>(
    db,
    `SELECT id, category_id, name, measure, deleted_at FROM exercises
      WHERE user_id = $1 AND deleted_at IS NULL ORDER BY id`,
    [userId],
  );
  // 종목마다 마지막으로 한 날과 기록 횟수: 종목을 추가할 때 "예전에 했던 운동"을 먼저 보여 주는 데 쓴다
  const usage = await query<{ exercise_id: number; last_date: string; sessions: number }>(
    db,
    `SELECT exercise_id, max(local_date) AS last_date, count(*)::int AS sessions
       FROM workout_sessions WHERE user_id = $1 GROUP BY exercise_id`,
    [userId],
  );
  const usageOf = new Map(usage.map((u) => [u.exercise_id, u]));
  return categories.map((c) => ({
    id: c.id,
    name: c.name,
    sort_order: c.sort_order,
    exercises: exercises
      .filter((e) => e.category_id === c.id)
      .map((e) => ({
        ...serializeExercise(e),
        last_date: usageOf.get(e.id)?.last_date ?? null,
        session_count: usageOf.get(e.id)?.sessions ?? 0,
      })),
  }));
}

export function serializeExercise(e: ExerciseRow) {
  return { id: e.id, category_id: e.category_id, name: e.name, measure: e.measure };
}

async function findOwnCategory(db: Db, userId: string, id: number, forUpdate = false): Promise<WorkoutCategoryRow | null> {
  return queryOne<WorkoutCategoryRow>(
    db,
    `SELECT id, name, sort_order, deleted_at FROM workout_categories
      WHERE id = $1 AND user_id = $2 ${forUpdate ? 'FOR UPDATE' : ''}`,
    [id, userId],
  );
}

export async function findOwnExercise(db: Db, userId: string, id: number, forUpdate = false): Promise<ExerciseRow | null> {
  return queryOne<ExerciseRow>(
    db,
    `SELECT id, category_id, name, measure, deleted_at FROM exercises
      WHERE id = $1 AND user_id = $2 ${forUpdate ? 'FOR UPDATE' : ''}`,
    [id, userId],
  );
}

export async function createCategory(db: Db, userId: string, name: string) {
  const stat = await queryOne<{ n: number; max_order: number | null }>(
    db,
    `SELECT count(*) AS n, max(sort_order) AS max_order FROM workout_categories WHERE user_id = $1 AND deleted_at IS NULL`,
    [userId],
  );
  if ((stat?.n ?? 0) >= MAX_WORKOUT_CATEGORIES) {
    throw conflict(`운동 카테고리는 ${MAX_WORKOUT_CATEGORIES}개까지 만들 수 있습니다.`, 'CATEGORY_LIMIT');
  }
  try {
    const row = await queryOne<WorkoutCategoryRow>(
      db,
      `INSERT INTO workout_categories (user_id, name, sort_order) VALUES ($1, $2, $3)
       RETURNING id, name, sort_order, deleted_at`,
      [userId, name, (stat?.max_order ?? -1) + 1],
    );
    return { id: row!.id, name: row!.name, sort_order: row!.sort_order, exercises: [] };
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('같은 이름의 카테고리가 이미 있습니다.', 'CATEGORY_EXISTS');
    throw err;
  }
}

export async function updateCategory(db: Db, userId: string, id: number, patch: { name: string }) {
  const current = await findOwnCategory(db, userId, id, true);
  if (!current || current.deleted_at) throw notFound('카테고리를 찾을 수 없습니다.');
  try {
    const row = await queryOne<WorkoutCategoryRow>(
      db,
      `UPDATE workout_categories SET name = $2 WHERE id = $1 RETURNING id, name, sort_order, deleted_at`,
      [id, patch.name],
    );
    return { id: row!.id, name: row!.name, sort_order: row!.sort_order };
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('같은 이름의 카테고리가 이미 있습니다.', 'CATEGORY_EXISTS');
    throw err;
  }
}

/** soft delete: 카테고리와 그 아래 종목을 함께 숨긴다. 지난 세션은 그대로 남는다. */
export async function deleteCategory(db: Db, userId: string, id: number, now: Date): Promise<void> {
  const rows = await query(
    db,
    `UPDATE workout_categories SET deleted_at = $3 WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL RETURNING id`,
    [id, userId, now],
  );
  if (rows.length === 0) throw notFound('카테고리를 찾을 수 없습니다.');
  await query(db, `UPDATE exercises SET deleted_at = $3 WHERE category_id = $1 AND user_id = $2 AND deleted_at IS NULL`, [
    id,
    userId,
    now,
  ]);
}

export async function createExercise(db: Db, userId: string, input: { categoryId: number; name: string; measure: Measure }) {
  const category = await findOwnCategory(db, userId, input.categoryId, true);
  if (!category || category.deleted_at) {
    throw badRequest('카테고리를 찾을 수 없습니다.', 'INVALID_CATEGORY', { field: 'category_id' });
  }
  const stat = await queryOne<{ n: number }>(
    db,
    `SELECT count(*) AS n FROM exercises WHERE category_id = $1 AND deleted_at IS NULL`,
    [input.categoryId],
  );
  if ((stat?.n ?? 0) >= MAX_EXERCISES_PER_CATEGORY) {
    throw conflict(`한 카테고리에 종목은 ${MAX_EXERCISES_PER_CATEGORY}개까지 만들 수 있습니다.`, 'EXERCISE_LIMIT');
  }
  try {
    const row = await queryOne<ExerciseRow>(
      db,
      `INSERT INTO exercises (user_id, category_id, name, measure) VALUES ($1, $2, $3, $4)
       RETURNING id, category_id, name, measure, deleted_at`,
      [userId, input.categoryId, input.name, input.measure],
    );
    return serializeExercise(row!);
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('이 카테고리에 같은 이름의 종목이 이미 있습니다.', 'EXERCISE_EXISTS');
    throw err;
  }
}

export async function updateExercise(
  db: Db,
  userId: string,
  id: number,
  patch: { name?: string; category_id?: number; measure?: Measure },
) {
  const current = await findOwnExercise(db, userId, id, true);
  if (!current || current.deleted_at) throw notFound('종목을 찾을 수 없습니다.');
  if (patch.category_id !== undefined && patch.category_id !== current.category_id) {
    const category = await findOwnCategory(db, userId, patch.category_id);
    if (!category || category.deleted_at) {
      throw badRequest('카테고리를 찾을 수 없습니다.', 'INVALID_CATEGORY', { field: 'category_id' });
    }
  }
  if (patch.measure !== undefined && patch.measure !== current.measure) {
    // 이미 기록한 세트의 의미가 바뀌므로, 기록이 있는 종목은 측정 방식을 바꿀 수 없다.
    const used = await queryOne(db, `SELECT 1 FROM workout_sessions WHERE exercise_id = $1 LIMIT 1`, [id]);
    if (used) throw conflict('기록이 있는 종목은 측정 방식을 바꿀 수 없습니다. 새 종목을 만들어 주세요.', 'MEASURE_LOCKED');
  }
  try {
    const row = await queryOne<ExerciseRow>(
      db,
      `UPDATE exercises SET name = $2, category_id = $3, measure = $4 WHERE id = $1
       RETURNING id, category_id, name, measure, deleted_at`,
      [id, patch.name ?? current.name, patch.category_id ?? current.category_id, patch.measure ?? current.measure],
    );
    return serializeExercise(row!);
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('이 카테고리에 같은 이름의 종목이 이미 있습니다.', 'EXERCISE_EXISTS');
    throw err;
  }
}

export async function deleteExercise(db: Db, userId: string, id: number, now: Date): Promise<void> {
  const rows = await query(
    db,
    `UPDATE exercises SET deleted_at = $3 WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL RETURNING id`,
    [id, userId, now],
  );
  if (rows.length === 0) throw notFound('종목을 찾을 수 없습니다.');
}

// -----------------------------------------------------------------------------
// 세트 검증
// -----------------------------------------------------------------------------
export interface NormalizedSet {
  weight_kg: number | null;
  reps: number | null;
  duration_sec: number | null;
}

const invalidSets = (message: string) => badRequest(message, 'INVALID_SETS', { field: 'sets' });

/** 종목의 측정 방식에 맞는 값만 남기고 범위를 확인한다. */
export function normalizeSets(measure: Measure, sets: SetInput[]): NormalizedSet[] {
  if (sets.length === 0) throw invalidSets('세트를 1개 이상 입력해 주세요.');
  if (sets.length > MAX_SETS) throw invalidSets(`세트는 ${MAX_SETS}개까지 입력할 수 있습니다.`);
  return sets.map((s, i) => {
    const n = i + 1;
    const reps = s.reps ?? null;
    const weight = s.weight_kg ?? null;
    const duration = s.duration_sec ?? null;
    if (measure === 'duration') {
      if (duration === null || !Number.isInteger(duration) || duration < 1 || duration > 86_400) {
        throw invalidSets(`${n}세트: 시간은 1초 이상 24시간 이하로 입력해 주세요.`);
      }
      return { weight_kg: null, reps: null, duration_sec: duration };
    }
    if (reps === null || !Number.isInteger(reps) || reps < 1 || reps > 1000) {
      throw invalidSets(`${n}세트: 횟수는 1 이상 1000 이하의 정수로 입력해 주세요.`);
    }
    if (measure === 'reps') return { weight_kg: null, reps, duration_sec: null };
    if (weight === null || !Number.isFinite(weight) || weight <= 0 || weight > 1000) {
      throw invalidSets(`${n}세트: 무게는 0보다 크고 1000kg 이하로 입력해 주세요.`);
    }
    return { weight_kg: round2(weight), reps, duration_sec: null };
  });
}

// -----------------------------------------------------------------------------
// 세션
// -----------------------------------------------------------------------------
const SESSION_SELECT = `
  SELECT s.id, s.exercise_id, s.performed_at, s.local_date, s.memo, s.kcal_input,
         e.name AS exercise_name, e.measure, (e.deleted_at IS NOT NULL) AS exercise_deleted,
         c.id AS category_id, c.name AS category_name
    FROM workout_sessions s
    JOIN exercises e ON e.id = s.exercise_id
    JOIN workout_categories c ON c.id = e.category_id`;

async function setsFor(db: Db, sessionIds: number[]): Promise<SetRow[]> {
  if (sessionIds.length === 0) return [];
  return query<SetRow>(
    db,
    `SELECT session_id, set_no, weight_kg, reps, duration_sec FROM workout_sets
      WHERE session_id = ANY($1::bigint[]) ORDER BY session_id, set_no`,
    [sessionIds],
  );
}

export function sessionVolume(sets: Array<Pick<SetRow, 'weight_kg' | 'reps'>>): number {
  // 0.01kg 단위 정수로 더해 부동소수점 오차를 없앤다.
  const cents = sets.reduce((a, s) => a + (s.weight_kg !== null && s.reps !== null ? Math.round(s.weight_kg * 100) * s.reps : 0), 0);
  return cents / 100;
}

export function serializeSession(s: SessionRow, sets: SetRow[]) {
  return {
    id: s.id,
    performed_at: s.performed_at.toISOString(),
    time_kst: toKstTime(s.performed_at).slice(0, 5),
    local_date: s.local_date,
    memo: s.memo,
    kcal_input: s.kcal_input,
    exercise: {
      id: s.exercise_id,
      name: s.exercise_name,
      measure: s.measure,
      deleted: s.exercise_deleted,
      category_id: s.category_id,
      category_name: s.category_name,
    },
    sets: sets.map((x) => ({ set_no: x.set_no, weight_kg: x.weight_kg, reps: x.reps, duration_sec: x.duration_sec })),
    volume_kg: sessionVolume(sets),
  };
}

export async function findOwnSession(db: Db, userId: string, id: number, forUpdate = false): Promise<SessionRow | null> {
  return queryOne<SessionRow>(db, `${SESSION_SELECT} WHERE s.id = $1 AND s.user_id = $2 ${forUpdate ? 'FOR UPDATE OF s' : ''}`, [
    id,
    userId,
  ]);
}

export async function loadSession(db: Db, userId: string, id: number) {
  const row = await findOwnSession(db, userId, id);
  if (!row) return null;
  return serializeSession(row, await setsFor(db, [id]));
}

export async function loadSessionsForDate(db: Db, userId: string, date: string) {
  const rows = await query<SessionRow>(
    db,
    `${SESSION_SELECT} WHERE s.user_id = $1 AND s.local_date = $2 ORDER BY s.performed_at, s.id`,
    [userId, date],
  );
  const sets = await setsFor(
    db,
    rows.map((r) => r.id),
  );
  const sessions = rows.map((r) =>
    serializeSession(
      r,
      sets.filter((x) => x.session_id === r.id),
    ),
  );
  return {
    sessions,
    totals: {
      sessions: sessions.length,
      sets: sessions.reduce((a, s) => a + s.sets.length, 0),
      volume_kg: round2(sessions.reduce((a, s) => a + s.volume_kg, 0)),
    },
  };
}

/** 종목마다 그날 "전"에 든 가장 무거운 세트 */
export interface PreviousBest {
  weight_kg: number | null;
  reps: number;
  date: string;
}

/**
 * 종목별 이전 최대: 그날보다 앞선 기록 가운데 가장 무거운 세트. 같은 무게면 횟수가 많은 것, 그것도 같으면 최근 것.
 * 횟수만 적는 종목(턱걸이)은 가장 많이 한 횟수다. 시간으로 적는 종목은 없다. { 종목 id: 세트 }
 */
export async function previousBests(db: Db, userId: string, date: string): Promise<Record<string, PreviousBest>> {
  const rows = await query<{ exercise_id: number; weight_kg: number | null; reps: number; local_date: string }>(
    db,
    `SELECT DISTINCT ON (s.exercise_id) s.exercise_id, t.weight_kg, t.reps, s.local_date
       FROM workout_sessions s JOIN workout_sets t ON t.session_id = s.id
      WHERE s.user_id = $1 AND s.local_date < $2 AND t.reps IS NOT NULL
      ORDER BY s.exercise_id, t.weight_kg DESC NULLS LAST, t.reps DESC, s.local_date DESC`,
    [userId, date],
  );
  return Object.fromEntries(rows.map((r) => [String(r.exercise_id), { weight_kg: r.weight_kg, reps: r.reps, date: r.local_date }]));
}

async function insertSets(db: Db, sessionId: number, sets: NormalizedSet[]): Promise<void> {
  await query(
    db,
    `INSERT INTO workout_sets (session_id, set_no, weight_kg, reps, duration_sec)
     SELECT $1, t.set_no, t.weight_kg, t.reps, t.duration_sec
       FROM unnest($2::int[], $3::numeric[], $4::int[], $5::int[]) AS t(set_no, weight_kg, reps, duration_sec)`,
    [
      sessionId,
      sets.map((_, i) => i + 1),
      sets.map((s) => s.weight_kg),
      sets.map((s) => s.reps),
      sets.map((s) => s.duration_sec),
    ],
  );
}

/** 그날의 운동 여부를 켠다 (이미 켜져 있으면 그대로). 체중 등 다른 값은 건드리지 않는다. */
export async function markExercised(db: Db, userId: string, date: string): Promise<void> {
  await query(
    db,
    `INSERT INTO daily_logs (user_id, local_date, exercised) VALUES ($1, $2, true)
     ON CONFLICT (user_id, local_date) DO UPDATE SET exercised = true WHERE daily_logs.exercised = false`,
    [userId, date],
  );
}

/**
 * 그날 남은 운동 세션이 없으면 운동 여부를 끈다 (세션을 지우거나 다른 날로 옮긴 뒤에 부른다).
 * 화면에 운동 여부를 직접 켜고 끄는 스위치가 없으므로, 운동 여부는 운동 기록을 그대로 따라간다.
 */
export async function unmarkExercisedIfEmpty(db: Db, userId: string, date: string): Promise<void> {
  await query(
    db,
    `UPDATE daily_logs SET exercised = false
      WHERE user_id = $1 AND local_date = $2 AND exercised = true
        AND NOT EXISTS (SELECT 1 FROM workout_sessions WHERE user_id = $1 AND local_date = $2)`,
    [userId, date],
  );
}

export async function createSession(
  db: Db,
  userId: string,
  input: { exerciseId: number; performedAt: Date; localDate: string; memo: string | null; sets: SetInput[]; kcalInput?: number | null },
) {
  const exercise = await findOwnExercise(db, userId, input.exerciseId);
  if (!exercise || exercise.deleted_at) {
    throw badRequest('종목을 찾을 수 없습니다.', 'INVALID_EXERCISE', { field: 'exercise_id' });
  }
  const sets = normalizeSets(exercise.measure, input.sets);
  const row = await queryOne<{ id: number }>(
    db,
    `INSERT INTO workout_sessions (user_id, exercise_id, performed_at, local_date, memo, kcal_input)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    // 직접 적은 칼로리는 시간으로 적는 종목에만 둔다 (근력 운동은 세트·볼륨으로 계산한다)
    [userId, input.exerciseId, input.performedAt, input.localDate, input.memo, exercise.measure === 'duration' ? (input.kcalInput ?? null) : null],
  );
  await insertSets(db, row!.id, sets);
  await markExercised(db, userId, input.localDate);
  return (await loadSession(db, userId, row!.id))!;
}

export async function updateSession(
  db: Db,
  userId: string,
  current: SessionRow,
  /** kcalInput: undefined 면 그대로 둔다, null 이면 지운다 */
  next: { performedAt: Date; localDate: string; memo: string | null; sets?: SetInput[]; kcalInput?: number | null },
) {
  const kcalInput = current.measure !== 'duration' ? null : next.kcalInput === undefined ? current.kcal_input : next.kcalInput;
  await query(db, `UPDATE workout_sessions SET performed_at = $2, local_date = $3, memo = $4, kcal_input = $6 WHERE id = $1 AND user_id = $5`, [
    current.id,
    next.performedAt,
    next.localDate,
    next.memo,
    userId,
    kcalInput,
  ]);
  if (next.sets) {
    // 세트는 전체 교체
    const sets = normalizeSets(current.measure, next.sets);
    await query(db, `DELETE FROM workout_sets WHERE session_id = $1`, [current.id]);
    await insertSets(db, current.id, sets);
  }
  if (next.localDate !== current.local_date) {
    await markExercised(db, userId, next.localDate);
    await unmarkExercisedIfEmpty(db, userId, current.local_date);
  }
  return (await loadSession(db, userId, current.id))!;
}

// -----------------------------------------------------------------------------
// 통계
// -----------------------------------------------------------------------------
export interface WorkoutDaySum {
  date: string;
  sessions: number;
  sets: number;
  volume_kg: number;
}

/** 날짜별 세션 수 / 세트 수 / 볼륨(무게×횟수 합). 주간 칼로리 조정 입력과 통계가 함께 쓴다. */
export async function workoutDailySums(db: Db, userId: string, from: string, to: string): Promise<WorkoutDaySum[]> {
  return query<WorkoutDaySum>(
    db,
    `SELECT s.local_date AS date,
            count(DISTINCT s.id) AS sessions,
            count(ws.id) AS sets,
            coalesce(sum(ws.weight_kg * ws.reps), 0)::numeric(14,2) AS volume_kg
       FROM workout_sessions s
       LEFT JOIN workout_sets ws ON ws.session_id = s.id
      WHERE s.user_id = $1 AND s.local_date BETWEEN $2 AND $3
      GROUP BY s.local_date
      ORDER BY s.local_date`,
    [userId, from, to],
  );
}

export async function workoutStats(db: Db, userId: string, range: string, from: string, to: string) {
  const days = await workoutDailySums(db, userId, from, to);
  const byExercise = await query<{
    exercise_id: number;
    name: string;
    measure: Measure;
    category_name: string;
    sessions: number;
    sets: number;
    volume_kg: number;
    total_reps: number;
    total_duration_sec: number;
    best_weight_kg: number | null;
  }>(
    db,
    `SELECT e.id AS exercise_id, e.name, e.measure, c.name AS category_name,
            count(DISTINCT s.id) AS sessions,
            count(ws.id) AS sets,
            coalesce(sum(ws.weight_kg * ws.reps), 0)::numeric(14,2) AS volume_kg,
            coalesce(sum(ws.reps), 0)::bigint AS total_reps,
            coalesce(sum(ws.duration_sec), 0)::bigint AS total_duration_sec,
            max(ws.weight_kg) AS best_weight_kg
       FROM workout_sessions s
       JOIN exercises e ON e.id = s.exercise_id
       JOIN workout_categories c ON c.id = e.category_id
       LEFT JOIN workout_sets ws ON ws.session_id = s.id
      WHERE s.user_id = $1 AND s.local_date BETWEEN $2 AND $3
      GROUP BY e.id, e.name, e.measure, c.name
      ORDER BY count(ws.id) DESC, e.id`,
    [userId, from, to],
  );
  return {
    range,
    from,
    to,
    workout_days: days.length,
    total_sessions: days.reduce((a, d) => a + d.sessions, 0),
    total_sets: days.reduce((a, d) => a + d.sets, 0),
    total_volume_kg: round2(days.reduce((a, d) => a + d.volume_kg, 0)),
    days,
    by_exercise: byExercise,
  };
}
