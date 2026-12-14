import { Router } from 'express';
import { z } from 'zod';
import { pool, query, withTransaction } from '../db.js';
import { addFromCatalog, catalogView } from '../services/workoutCatalog.js';
import { notFound } from '../lib/errors.js';
import { clock, kstDateTime, statRangeWindow, toKstDate, toKstTime, todayKst } from '../lib/time.js';
import {
  assertNotFuture,
  dateString,
  numericId,
  parse,
  parseDateParam,
  parseIdParam,
  parseRangeQuery,
  timeString,
} from '../lib/validate.js';
import { getAuth, requireAuth } from '../middleware/auth.js';
import { coachLimiter } from '../middleware/rateLimits.js';
import { burnOf, cancelTimer, getActiveTimer, getSummary, kcalPerMinuteFor, MAX_TIMER_SEC, setDayDuration, startTimer, stopTimer, summarizeDay } from '../services/workoutSummary.js';
import {
  createCategory,
  createExercise,
  createSession,
  deleteCategory,
  deleteExercise,
  findOwnSession,
  listCategoryTree,
  loadSessionsForDate,
  MAX_SETS,
  unmarkExercisedIfEmpty,
  updateCategory,
  updateExercise,
  updateSession,
  workoutStats,
} from '../services/workoutService.js';

export const workoutsRouter = Router();
workoutsRouter.use(requireAuth);

const timerView = (t: { started_at: Date; local_date: string } | null) => (t ? { started_at: t.started_at.toISOString(), local_date: t.local_date } : null);

const categoryName = z
  .string({ message: '카테고리 이름을 입력해 주세요.' })
  .trim()
  .min(1, { message: '카테고리 이름을 입력해 주세요.' })
  .max(20, { message: '카테고리 이름은 20자 이하여야 합니다.' });
const exerciseName = z
  .string({ message: '종목 이름을 입력해 주세요.' })
  .trim()
  .min(1, { message: '종목 이름을 입력해 주세요.' })
  .max(30, { message: '종목 이름은 30자 이하여야 합니다.' });
const measure = z.enum(['weight_reps', 'reps', 'duration'], { message: '측정 방식을 선택해 주세요.' });
const sortOrder = z.number().int().min(0).max(10_000);
const memo = z.string().trim().max(200, { message: '메모는 200자 이하여야 합니다.' }).nullable().optional();

// 값의 범위는 종목의 측정 방식에 따라 서비스(normalizeSets)가 검증한다.
const setSchema = z.object({
  weight_kg: z.number({ message: '무게는 숫자여야 합니다.' }).nullable().optional(),
  reps: z.number({ message: '횟수는 숫자여야 합니다.' }).nullable().optional(),
  duration_sec: z.number({ message: '시간은 숫자여야 합니다.' }).nullable().optional(),
});
const setsSchema = z
  .array(setSchema, { message: '세트를 1개 이상 입력해 주세요.' })
  .min(1, { message: '세트를 1개 이상 입력해 주세요.' })
  .max(MAX_SETS, { message: `세트는 ${MAX_SETS}개까지 입력할 수 있습니다.` });

const createCategorySchema = z.object({ name: categoryName });
const patchCategorySchema = z
  .object({ name: categoryName.optional(), sort_order: sortOrder.optional() })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: '변경할 내용이 없습니다.' });

const createExerciseSchema = z.object({ category_id: numericId, name: exerciseName, measure: measure.optional() });
const patchExerciseSchema = z
  .object({ name: exerciseName.optional(), category_id: numericId.optional(), measure: measure.optional() })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: '변경할 내용이 없습니다.' });

/** 직접 적은 소모 칼로리 (시간으로 적는 종목만 쓴다). null 이면 지운다 */
const kcalInput = z
  .number({ message: '칼로리는 숫자여야 합니다.' })
  .int({ message: '칼로리는 정수로 적어 주세요.' })
  .min(1, { message: '칼로리는 1 이상으로 적어 주세요.' })
  .max(5000, { message: '칼로리는 5000 이하로 적어 주세요.' })
  .nullable()
  .optional();

const createSessionSchema = z.object({
  exercise_id: numericId,
  date: dateString,
  /** KST 'HH:mm'. 없으면 오늘은 현재 시각, 지난 날짜는 12:00 */
  time: timeString.optional(),
  memo,
  sets: setsSchema,
  kcal: kcalInput,
});
const patchSessionSchema = z
  .object({ date: dateString.optional(), time: timeString.optional(), memo, sets: setsSchema.optional(), kcal: kcalInput })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: '변경할 내용이 없습니다.' });

// -----------------------------------------------------------------------------
// 카테고리 / 종목
// -----------------------------------------------------------------------------

/**
 * GET /api/workouts/categories — 카테고리와 종목 트리.
 * 시간으로 적는 종목에는 kcal_per_min(1분의 순 소모, 내 체중 기준)이 붙는다 → 화면이 "30분 → 약 N kcal" 을 미리 보여 준다.
 */
workoutsRouter.get('/categories', async (req, res) => {
  const { userId } = getAuth(req);
  const [tree, perMin] = await Promise.all([listCategoryTree(pool, userId), kcalPerMinuteFor(userId)]);
  res.json({
    categories: tree.map((c) => ({ ...c, exercises: c.exercises.map((e) => ({ ...e, kcal_per_min: e.measure === 'duration' ? perMin(e.name) : null })) })),
  });
});

/** GET /api/workouts/catalog — 추천 종목 (부위별). 이미 내 종목인 것은 owned_id 가 있다 */
workoutsRouter.get('/catalog', async (req, res) => {
  const { userId } = getAuth(req);
  res.json({ groups: await catalogView(pool, userId, await kcalPerMinuteFor(userId)) });
});

/** POST /api/workouts/catalog/add — 추천 종목을 내 종목으로 만든다 (있으면 그대로 돌려준다) */
workoutsRouter.post('/catalog/add', async (req, res) => {
  const { userId } = getAuth(req);
  const body = parse(z.object({ name: exerciseName }), req.body);
  const exercise = await withTransaction((db) => addFromCatalog(db, userId, body.name));
  const perMin = await kcalPerMinuteFor(userId);
  res.json({ exercise: { ...exercise, kcal_per_min: exercise.measure === 'duration' ? perMin(exercise.name) : null } });
});

workoutsRouter.post('/categories', async (req, res) => {
  const { userId } = getAuth(req);
  const body = parse(createCategorySchema, req.body);
  const category = await withTransaction((db) => createCategory(db, userId, body.name));
  res.status(201).json({ category });
});

workoutsRouter.patch('/categories/:id', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseIdParam(req.params.id);
  const body = parse(patchCategorySchema, req.body);
  const category = await withTransaction((db) => updateCategory(db, userId, id, body));
  res.json({ category });
});

workoutsRouter.delete('/categories/:id', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseIdParam(req.params.id);
  await withTransaction((db) => deleteCategory(db, userId, id, clock.now()));
  res.json({ deleted: true });
});

workoutsRouter.post('/exercises', async (req, res) => {
  const { userId } = getAuth(req);
  const body = parse(createExerciseSchema, req.body);
  const exercise = await withTransaction((db) =>
    createExercise(db, userId, { categoryId: body.category_id, name: body.name, measure: body.measure ?? 'weight_reps' }),
  );
  res.status(201).json({ exercise });
});

workoutsRouter.patch('/exercises/:id', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseIdParam(req.params.id);
  const body = parse(patchExerciseSchema, req.body);
  const exercise = await withTransaction((db) => updateExercise(db, userId, id, body));
  res.json({ exercise });
});

workoutsRouter.delete('/exercises/:id', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseIdParam(req.params.id);
  await deleteExercise(pool, userId, id, clock.now());
  res.json({ deleted: true });
});

// -----------------------------------------------------------------------------
// 날짜별 세션
// -----------------------------------------------------------------------------

/**
 * GET /api/workouts/days/:date — 해당 날짜 세션과 세트, 소모 칼로리(burn), 그날의 운동 정리(있으면), 진행 중인 타이머(있으면).
 * 미래 날짜는 403
 */
workoutsRouter.get('/days/:date', async (req, res) => {
  const { userId } = getAuth(req);
  const date = parseDateParam(req.params.date, { forbidFuture: true });
  const [day, summary, timer] = await Promise.all([loadSessionsForDate(pool, userId, date), getSummary(userId, date), getActiveTimer(userId)]);
  // burn: 그날의 소모 칼로리와 계산 내역. 저장해 둔 값이 아니라 지금의 기록으로 계산한다 → 타이머를 쓰지 않아도, 기록을 고쳐도 바로 맞는다.
  const burn = await burnOf(userId, date, day.sessions);
  // 운동 정리에 적어 둔 칼로리도 같은 값으로 보여 준다 (공식이 바뀌기 전에 만든 정리와 어긋나지 않게)
  const view = summary && burn ? { ...summary, kcal: burn.kcal } : summary;
  res.json({ date, today: todayKst(clock.now()), ...day, summary: view, burn, active_timer: timerView(timer) });
});

// -----------------------------------------------------------------------------
// 운동 타이머: 시작 → 종료(그날 운동 정리)
// -----------------------------------------------------------------------------

/** POST /api/workouts/timer/start — 운동 시작. 이미 운동 중이면 409 */
workoutsRouter.post('/timer/start', async (req, res) => {
  const { userId } = getAuth(req);
  res.status(201).json({ active_timer: timerView(await startTimer(userId)) });
});

/**
 * POST /api/workouts/timer/stop — 운동 종료. 시작한 날의 운동을 정리해 돌려준다.
 *   운동 시간·세트·총 볼륨은 기록에서 계산하고, 소모 칼로리만 코치(AI)가 추정한다 (못 쓰면 공식 값).
 */
workoutsRouter.post('/timer/stop', coachLimiter, async (req, res) => {
  const { userId } = getAuth(req);
  res.json(await stopTimer(userId));
});

/** DELETE /api/workouts/timer — 잘못 누른 운동 시작을 취소한다 (정리하지 않는다) */
workoutsRouter.delete('/timer', async (req, res) => {
  const { userId } = getAuth(req);
  res.json({ canceled: await cancelTimer(userId) });
});

/** POST /api/workouts/days/:date/summary — 기록을 고친 뒤 그날의 운동 정리를 다시 계산한다 */
workoutsRouter.post('/days/:date/summary', coachLimiter, async (req, res) => {
  const { userId } = getAuth(req);
  const date = parseDateParam(req.params.date, { forbidFuture: true });
  res.json({ date, summary: await summarizeDay(userId, date) });
});

/**
 * PUT /api/workouts/days/:date/duration — 그날의 운동 시간을 직접 정한다 (분).
 * 운동 종료를 잊어 길게 재졌을 때, 시작을 누르지 않고 운동한 날에 쓴다. 운동 정리를 다시 만들어 돌려준다.
 */
workoutsRouter.put('/days/:date/duration', coachLimiter, async (req, res) => {
  const { userId } = getAuth(req);
  const date = parseDateParam(req.params.date, { forbidFuture: true });
  const maxMin = MAX_TIMER_SEC / 60;
  const body = parse(
    z.object({
      minutes: z
        .number({ message: '운동 시간은 숫자여야 합니다.' })
        .int({ message: '운동 시간은 분 단위 정수로 적어 주세요.' })
        .min(1, { message: '운동 시간은 1분 이상으로 적어 주세요.' })
        .max(maxMin, { message: `운동 시간은 ${maxMin / 60}시간 이하로 적어 주세요.` }),
    }),
    req.body,
  );
  res.json({ date, summary: await setDayDuration(userId, date, body.minutes) });
});

/** POST /api/workouts/sessions — 세션과 세트 생성. 그날의 운동 여부를 자동으로 켠다. */
workoutsRouter.post('/sessions', async (req, res) => {
  const { userId } = getAuth(req);
  const body = parse(createSessionSchema, req.body);
  assertNotFuture(body.date);
  const now = clock.now();
  const time = body.time ?? (body.date === todayKst(now) ? toKstTime(now).slice(0, 5) : '12:00');
  const session = await withTransaction((db) =>
    createSession(db, userId, {
      exerciseId: body.exercise_id,
      performedAt: kstDateTime(body.date, time),
      localDate: body.date,
      memo: body.memo || null,
      sets: body.sets,
      kcalInput: body.kcal ?? null,
    }),
  );
  res.status(201).json({ session });
});

/** PATCH /api/workouts/sessions/:id — 날짜·시각·메모 수정, sets 를 보내면 세트 전체 교체 */
workoutsRouter.patch('/sessions/:id', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseIdParam(req.params.id);
  const body = parse(patchSessionSchema, req.body);
  const result = await withTransaction(async (db) => {
    const current = await findOwnSession(db, userId, id, true);
    if (!current) throw notFound('운동 기록을 찾을 수 없습니다.');
    assertNotFuture(current.local_date);
    const date = body.date ?? current.local_date;
    assertNotFuture(date);
    const time = body.time ?? toKstTime(current.performed_at).slice(0, 5);
    const performedAt = body.date || body.time ? kstDateTime(date, time) : current.performed_at;
    const session = await updateSession(db, userId, current, {
      performedAt,
      localDate: toKstDate(performedAt),
      memo: body.memo === undefined ? current.memo : body.memo || null,
      sets: body.sets,
      kcalInput: body.kcal,
    });
    return { session, movedFrom: current.local_date !== session.local_date ? current.local_date : null };
  });
  res.json({ session: result.session, moved_from: result.movedFrom });
});

/**
 * DELETE /api/workouts/sessions/:id
 * 그날 남은 세션이 없으면 운동 여부(daily_logs.exercised)도 끈다.
 */
workoutsRouter.delete('/sessions/:id', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseIdParam(req.params.id);
  const current = await findOwnSession(pool, userId, id);
  if (!current) throw notFound('운동 기록을 찾을 수 없습니다.');
  assertNotFuture(current.local_date);
  await withTransaction(async (db) => {
    await query(db, `DELETE FROM workout_sessions WHERE id = $1 AND user_id = $2`, [id, userId]);
    await unmarkExercisedIfEmpty(db, userId, current.local_date);
  });
  res.json({ deleted: true });
});

/** GET /api/workouts/stats?range=1w|1m|3m|1y — 운동일 수, 총 세트, 종목별 볼륨 */
workoutsRouter.get('/stats', async (req, res) => {
  const { userId } = getAuth(req);
  const range = parseRangeQuery(req.query.range);
  const { from, to } = statRangeWindow(range, todayKst(clock.now()));
  res.json(await workoutStats(pool, userId, range, from, to));
});
