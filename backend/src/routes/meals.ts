import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../config.js';
import { pool, query, queryOne, withTransaction } from '../db.js';
import { badRequest, notFound } from '../lib/errors.js';
import { detectImageMime } from '../lib/image.js';
import { CATEGORIES, MAX_GRAMS, MAX_KCAL_PER_100, MAX_PER_SERVING_G, MAX_PER_SERVING_KCAL, MAX_SERVINGS } from '../lib/nutrition.js';
import { clock, mealSlotForInstant, toKstDate, todayKst } from '../lib/time.js';
import { assertNotFuture, isoInstant, parse, parseUuidParam, uuid } from '../lib/validate.js';
import { getAuth, requireAuth } from '../middleware/auth.js';
import { analyzeLimiter, foodLookupLimiter } from '../middleware/rateLimits.js';
import { getAnalysisJobs } from '../services/analysisJobs.js';
import { getMealCoach } from '../services/coach.js';
import { PIECE_UNITS, type AnalysisImage } from '../services/foodAnalysis.js';
import { lookupFoodByName, lookupRuntime } from '../services/foodLookup.js';
import { findPastFood } from '../services/foodMemory.js';
import {
  AMOUNT_COLUMN_NAMES,
  ITEM_COLUMNS,
  amountValues,
  findMealAtSameMinute,
  findOwnItem,
  findOwnMeal,
  insertItems,
  loadMeal,
  mergeMeals,
  prepareAmount,
  serializeItem,
  type MealItemRow,
} from '../services/mealService.js';

export const mealsRouter = Router();
export const mealItemsRouter = Router();
mealsRouter.use(requireAuth);
mealItemsRouter.use(requireAuth);

const SLOTS = ['breakfast', 'lunch', 'dinner', 'snack'] as const;
/** 더 기다리지 않아도 되는 상태: 끝났거나, 앱이 확대한 사진을 올릴 차례 */
const SETTLED_JOB_STATUS = new Set(['succeeded', 'failed', 'canceled', 'expired', 'needs_closeup']);

// -----------------------------------------------------------------------------
// 업로드: 메모리 저장소만 사용 (디스크/스토리지에 쓰지 않음), 장당 2MB, 사진 2장까지
//   images = 앨범에서 고른 사진(1~2장), image = 촬영한 사진 1장 (이전 앱과의 호환)
// -----------------------------------------------------------------------------
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxUploadBytes, files: config.maxUploadImages, fields: 2, parts: config.maxUploadImages + 2 },
});
const uploadImages = upload.fields([
  { name: 'images', maxCount: config.maxUploadImages },
  { name: 'image', maxCount: 1 },
]);
const uploadCloseup = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxUploadBytes, files: 1, fields: 2, parts: 3 },
}).single('image');

type Uploaded = { buffer: Buffer };
/** 올라온 파일을 모두 매직 바이트로 확인한다 (하나라도 이미지가 아니면 거절) */
function toImages(files: Uploaded[]): AnalysisImage[] {
  return files.map((f) => {
    const mimeType = detectImageMime(f.buffer);
    if (!mimeType) throw badRequest('JPEG, PNG, WEBP, HEIC 이미지만 분석할 수 있습니다.', 'UNSUPPORTED_IMAGE');
    return { data: f.buffer, mimeType };
  });
}

const per100Schema = z.object(
  {
    carbs: z.number({ message: '탄수화물(100g당)은 숫자여야 합니다.' }).min(0, { message: '음수는 입력할 수 없습니다.' }).max(100),
    protein: z.number({ message: '단백질(100g당)은 숫자여야 합니다.' }).min(0, { message: '음수는 입력할 수 없습니다.' }).max(100),
    fat: z.number({ message: '지방(100g당)은 숫자여야 합니다.' }).min(0, { message: '음수는 입력할 수 없습니다.' }).max(100),
    // 100g당 열량을 따로 아는 경우(영양성분표의 표기 열량, 술). 없으면 탄·단·지로 계산한다
    kcal: z.number({ message: '열량(100g당)은 숫자여야 합니다.' }).min(0, { message: '음수는 입력할 수 없습니다.' }).max(MAX_KCAL_PER_100).nullable().optional(),
  },
  { message: '100g당 영양값을 입력해 주세요.' },
);

const gramsSchema = z
  .number({ message: 'g 은 숫자여야 합니다.' })
  .gt(0, { message: 'g 은 0보다 커야 합니다.' })
  .max(MAX_GRAMS, { message: `g 은 ${MAX_GRAMS} 이하여야 합니다.` })
  .nullable();

/** 제공량 1개의 값 (g 이 적혀 있지 않은 영양성분: "1회 제공량", "1개") */
const perServingSchema = z.object(
  {
    carbs: z.number({ message: '탄수화물은 숫자여야 합니다.' }).min(0, { message: '음수는 입력할 수 없습니다.' }).max(MAX_PER_SERVING_G),
    protein: z.number({ message: '단백질은 숫자여야 합니다.' }).min(0, { message: '음수는 입력할 수 없습니다.' }).max(MAX_PER_SERVING_G),
    fat: z.number({ message: '지방은 숫자여야 합니다.' }).min(0, { message: '음수는 입력할 수 없습니다.' }).max(MAX_PER_SERVING_G),
    kcal: z.number({ message: '열량은 숫자여야 합니다.' }).min(0, { message: '음수는 입력할 수 없습니다.' }).max(MAX_PER_SERVING_KCAL).nullable().optional(),
  },
  { message: '제공량 1개의 영양값을 입력해 주세요.' },
);
const servingsSchema = z
  .number({ message: '먹은 개수는 숫자여야 합니다.' })
  .gt(0, { message: '먹은 개수는 0보다 커야 합니다.' })
  .max(MAX_SERVINGS, { message: `먹은 개수는 ${MAX_SERVINGS} 이하여야 합니다.` });
/** 표에서 읽은 말이라 길이만 받고, 제어문자는 저장할 때 걸러 낸다 */
const servingNameSchema = z.string().trim().max(12, { message: '제공량 이름은 12자 이하여야 합니다.' });

/** 먹은 양: g 단위(grams + per_100g) 또는 제공량 단위(servings + per_serving) */
const amountShape = {
  amount_unit: z.enum(['g', 'serving']).optional(),
  grams: gramsSchema.optional(),
  per_100g: per100Schema.optional(),
  servings: servingsSchema.nullable().optional(),
  serving_name: servingNameSchema.nullable().optional(),
  per_serving: perServingSchema.nullable().optional(),
};

const itemSchema = z.object({
  name: z
    .string({ message: '음식 이름을 입력해 주세요.' })
    .trim()
    .min(1, { message: '음식 이름을 입력해 주세요.' })
    .max(40, { message: '음식 이름은 40자 이하여야 합니다.' }),
  category: z.enum(CATEGORIES, { message: '카테고리를 선택해 주세요.' }),
  ...amountShape,
  grams_source: z.enum(['ai', 'user']).nullable().optional(),
  grams_confidence: z.enum(['high', 'medium', 'low']).nullable().optional(),
  note: z.string().trim().max(200).nullable().optional(),
  /** 이 항목이 분석 결과의 몇 번째였는지. AI 원본은 서버가 작업 결과에서 직접 붙인다 (클라이언트가 보낸 원본은 받지 않는다) */
  analysis_index: z.number().int().min(0).max(9).nullable().optional(),
});

const createMealSchema = z.object({
  eaten_at: isoInstant,
  meal_slot: z.enum(SLOTS, { message: '끼니 구분이 올바르지 않습니다.' }).optional(),
  source: z.enum(['ai', 'manual'], { message: 'source 는 ai 또는 manual 입니다.' }),
  /** AI 분석 결과로 저장할 때 해당 분석 작업 ID (선택) */
  analysis_job_id: uuid.optional(),
  items: z
    .array(itemSchema)
    .min(1, { message: '음식을 1개 이상 입력해 주세요.' })
    .max(20, { message: '한 끼에 음식은 20개까지 입력할 수 있습니다.' }),
});

const patchMealSchema = z
  .object({
    eaten_at: isoInstant.optional(),
    meal_slot: z.enum(SLOTS, { message: '끼니 구분이 올바르지 않습니다.' }).optional(),
  })
  .refine((v) => v.eaten_at !== undefined || v.meal_slot !== undefined, { message: '변경할 내용이 없습니다.' });

const patchItemSchema = z
  .object({
    name: itemSchema.shape.name.optional(),
    category: itemSchema.shape.category.optional(),
    ...amountShape,
    note: z.string().trim().max(200).nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: '변경할 내용이 없습니다.' });

// -----------------------------------------------------------------------------
// POST /api/meals/analyze — 사진 분석 작업 접수 (202)
//   이미지는 작업별 키로 암호화해 서버에 임시 저장 → 분석이 끝나면 즉시 파기, 결과만 남는다.
//   식사로 저장하지는 않는다 (사용자가 확인/수정 후 POST /api/meals).
//   ?wait=초 (최대 25): 그 시간 안에 분석이 끝나면 결과를 이 응답에 바로 담는다 → 상태 조회 왕복 1번을 줄인다.
// -----------------------------------------------------------------------------
mealsRouter.post('/analyze', analyzeLimiter, uploadImages, async (req, res) => {
  const { userId } = getAuth(req);
  const uploaded = (req.files ?? {}) as Record<string, Uploaded[]>;
  const files = [...(uploaded.images ?? []), ...(uploaded.image ?? [])];
  try {
    if (files.length === 0) throw badRequest('분석할 사진을 첨부해 주세요.', 'IMAGE_REQUIRED');
    if (files.length > config.maxUploadImages) throw badRequest(`사진은 ${config.maxUploadImages}장까지 올릴 수 있어요.`, 'TOO_MANY_IMAGES');
    const jobs = getAnalysisJobs();
    let job = await jobs.submit(userId, toImages(files));
    const wait = Math.min(25, Math.max(0, Number(req.query.wait) || 0));
    if (wait > 0 && !SETTLED_JOB_STATUS.has(job.status)) {
      job = await jobs.waitFor(userId, job.id, wait * 1000);
    }
    res.status(SETTLED_JOB_STATUS.has(job.status) ? 200 : 202).json({ job });
  } finally {
    // 업로드 원본 버퍼는 암호화 저장 직후 메모리에서 지운다
    for (const f of files) f.buffer.fill(0);
    req.files = undefined;
  }
});

/**
 * POST /api/meals/analyze/:jobId/closeup — 표 영역을 확대한 사진 1장 (작업이 needs_closeup 일 때, 작업당 한 번)
 *   앱이 자기가 가진 원본에서 서버가 알려 준 영역만 잘라 올린다. 사용자는 아무것도 하지 않는다.
 *   사진 없이 부르면 다시 읽지 않고 그때까지의 값으로 끝낸다. 하루 한도는 더 쓰지 않는다.
 */
mealsRouter.post('/analyze/:jobId/closeup', analyzeLimiter, uploadCloseup, async (req, res) => {
  const { userId } = getAuth(req);
  const file = req.file;
  try {
    const id = parseUuidParam(req.params.jobId);
    const image = file ? toImages([file])[0]! : null;
    res.json({ job: await getAnalysisJobs().closeup(userId, id, image) });
  } finally {
    file?.buffer.fill(0);
    req.file = undefined;
  }
});

/** GET /api/meals/analyze/:jobId?wait=초 — 분석 상태/결과 (long-poll, 최대 25초 대기) */
mealsRouter.get('/analyze/:jobId', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseUuidParam(req.params.jobId);
  const wait = Math.min(25, Math.max(0, Number(req.query.wait) || 0));
  res.json({ job: await getAnalysisJobs().waitFor(userId, id, wait * 1000) });
});

/** POST /api/meals/analyze/:jobId/skip — 사진 전용 모델을 더 기다리지 않고 준비된 예비 답으로 끝낸다 (작업의 skippable 이 true 일 때) */
mealsRouter.post('/analyze/:jobId/skip', async (req, res) => {
  const { userId } = getAuth(req);
  res.json({ job: await getAnalysisJobs().skipWait(userId, parseUuidParam(req.params.jobId)) });
});

/** DELETE /api/meals/analyze/:jobId — 분석 취소 (임시 이미지 즉시 파기) */
mealsRouter.delete('/analyze/:jobId', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseUuidParam(req.params.jobId);
  res.json({ job: await getAnalysisJobs().cancel(userId, id) });
});

// -----------------------------------------------------------------------------
// POST /api/meals/lookup — 이름으로 영양값 찾기 (음식 이름을 고쳐 적었을 때, 직접 입력할 때)
//   전에 기록한 음식이면 그때의 값, 받아 둔 식약처 자료(음식, 프랜차이즈 메뉴)에 있으면 그 값, 없으면 식약처 API 의 제품이나 AI 가 어림한 값.
//   음식이 아닌 이름이면 item: null. 아무것도 저장하지 않는다.
// -----------------------------------------------------------------------------
const lookupSchema = z.object({
  name: z.string().trim().min(2).max(40),
  unit: z.enum(PIECE_UNITS).nullable().optional(),
  count: z.number().positive().max(MAX_SERVINGS).nullable().optional(),
  grams: z.number().positive().max(MAX_GRAMS).nullable().optional(),
});
/** 사용자마다 오늘 받아 둔 자료 밖(AI 의 어림, 식약처 API)에서 찾은 횟수 (서버를 다시 켜면 처음부터 센다) */
const remoteLookups = { day: '', counts: new Map<string, number>() };

mealsRouter.post('/lookup', foodLookupLimiter, async (req, res) => {
  const { userId } = getAuth(req);
  const input = parse(lookupSchema, req.body);
  const day = todayKst(clock.now());
  if (remoteLookups.day !== day) {
    remoteLookups.day = day;
    remoteLookups.counts.clear();
  }
  const used = remoteLookups.counts.get(userId) ?? 0;
  const run: { attempts: number; tokensIn: number | null; tokensOut: number | null; remote?: boolean } = { attempts: 0, tokensIn: null, tokensOut: null };
  const found = await lookupFoodByName(input, { ...lookupRuntime(), remote: used < config.foodLookupDailyLimit, past: (asked) => findPastFood(pool, userId, asked) }, run);
  if (run.remote) remoteLookups.counts.set(userId, used + 1);
  if (!found) return void res.json({ item: null });
  const { ai_raw: _raw, verify: _verify, compared: _compared, ...item } = found;
  res.json({ item });
});

// -----------------------------------------------------------------------------
// POST /api/meals — 식사 저장 (AI 확인 화면 또는 수동 입력)
//   같은 시각(분)의 식사가 이미 있으면 새 칸을 만들지 않고 그 칸에 음식을 붙인다 (merged: true).
// -----------------------------------------------------------------------------
mealsRouter.post('/', async (req, res) => {
  const { userId } = getAuth(req);
  const body = parse(createMealSchema, req.body);
  const localDate = toKstDate(body.eaten_at); // KST 날짜는 서버가 계산
  assertNotFuture(localDate);
  const slot = body.meal_slot ?? mealSlotForInstant(body.eaten_at);
  const jobs = getAnalysisJobs();
  const aiRawOf = body.analysis_job_id ? await jobs.aiRawForSave(userId, body.analysis_job_id) : null;

  const meal = await withTransaction(async (db) => {
    const m = await queryOne<{ id: string }>(
      db,
      `INSERT INTO meals (user_id, eaten_at, local_date, meal_slot, source, analysis_job_id)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [userId, body.eaten_at, localDate, slot, body.source, body.analysis_job_id ?? null],
    );
    await insertItems(
      db,
      m!.id,
      body.items.map(({ analysis_index, ...it }) => ({
        ...it,
        grams_confidence: body.source === 'ai' ? it.grams_confidence : null,
        ai_raw: aiRawOf ? aiRawOf(analysis_index) : null,
      })),
      body.source,
    );
    // 저장한 분석 결과는 더 들고 있지 않는다 (남아 있는 임시 사진도 지운다)
    if (body.analysis_job_id) await jobs.markSaved(db, userId, body.analysis_job_id);
    const same = await findMealAtSameMinute(db, userId, body.eaten_at, m!.id);
    if (same) await mergeMeals(db, m!.id, same.id);
    const row = await findOwnMeal(db, userId, same?.id ?? m!.id);
    return { ...(await loadMeal(db, row!)), merged: same !== null };
  });
  // 코치가 뒤에서 이 끼니를 살펴본다 (응답은 기다리지 않는다 → GET /api/meals/:id/coach?wait= 로 받는다)
  const coach = await getMealCoach().request(userId, meal.id);
  const { merged, ...saved } = meal;
  res.status(201).json({ meal: { ...saved, coach }, merged });
});

/** GET /api/meals/:id/coach?wait=초 — 코치의 한마디 (long-poll, 최대 25초). 만드는 중이면 끝날 때까지 기다린다 */
mealsRouter.get('/:id/coach', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseUuidParam(req.params.id);
  const wait = Math.min(25, Math.max(0, Number(req.query.wait) || 0));
  const coach = await getMealCoach().waitFor(userId, id, wait * 1000);
  if (coach === undefined) throw notFound('식사 기록을 찾을 수 없습니다.');
  res.json({ coach });
});

// -----------------------------------------------------------------------------
// PATCH /api/meals/:id — 시각 / 끼니 구분 수정
//   시각을 다른 식사와 같은 시각(분)으로 고치면 두 칸을 합친다: 이 식사의 음식을 그 칸 뒤에 붙이고 이 칸은 없앤다.
//   합쳐진 칸의 끼니 구분은 원래 그 시각에 있던 칸의 것을 따른다. 응답의 meal 은 합쳐진 칸, merged_into 는 그 id.
// -----------------------------------------------------------------------------
mealsRouter.patch('/:id', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseUuidParam(req.params.id);
  const body = parse(patchMealSchema, req.body);

  const result = await withTransaction(async (db) => {
    const meal = await findOwnMeal(db, userId, id, true);
    if (!meal) throw notFound('식사 기록을 찾을 수 없습니다.');
    assertNotFuture(meal.local_date);
    const eatenAt = body.eaten_at ?? meal.eaten_at;
    const localDate = toKstDate(eatenAt);
    assertNotFuture(localDate);
    const same = body.eaten_at ? await findMealAtSameMinute(db, userId, eatenAt, id) : null;
    if (same) {
      await mergeMeals(db, id, same.id);
      return { meal: await loadMeal(db, same), previousDate: meal.local_date, localDate, mergedInto: same.id };
    }
    // 시각만 바꾸면 끼니를 시간대에 맞게 다시 지정, 끼니를 함께 보내면 그 값을 사용
    const slot = body.meal_slot ?? (body.eaten_at ? mealSlotForInstant(eatenAt) : meal.meal_slot);
    await query(db, `UPDATE meals SET eaten_at = $2, local_date = $3, meal_slot = $4 WHERE id = $1`, [
      id,
      eatenAt,
      localDate,
      slot,
    ]);
    const updated = await findOwnMeal(db, userId, id);
    return { meal: await loadMeal(db, updated!), previousDate: meal.local_date, localDate, mergedInto: null };
  });

  // 합쳐서 음식이 늘었으면 코치가 그 칸을 다시 살펴본다
  const coach = result.mergedInto ? await getMealCoach().request(userId, result.mergedInto) : undefined;
  res.json({
    meal: coach === undefined ? result.meal : { ...result.meal, coach },
    moved_from: result.previousDate !== result.localDate ? result.previousDate : null,
    merged_into: result.mergedInto,
  });
});

// -----------------------------------------------------------------------------
// DELETE /api/meals/:id
// -----------------------------------------------------------------------------
mealsRouter.delete('/:id', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseUuidParam(req.params.id);
  const meal = await findOwnMeal(pool, userId, id);
  if (!meal) throw notFound('식사 기록을 찾을 수 없습니다.');
  assertNotFuture(meal.local_date);
  await query(pool, `DELETE FROM meals WHERE id = $1 AND user_id = $2`, [id, userId]);
  res.json({ deleted: true });
});

// -----------------------------------------------------------------------------
// PATCH /api/meal-items/:id — g 수정 시 섭취 매크로/kcal 즉시 재계산 (GENERATED 컬럼)
// -----------------------------------------------------------------------------
mealItemsRouter.patch('/:id', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseUuidParam(req.params.id);
  const body = parse(patchItemSchema, req.body);

  const item = await withTransaction(async (db) => {
    const current = await findOwnItem(db, userId, id);
    if (!current) throw notFound('음식 항목을 찾을 수 없습니다.');
    assertNotFuture(current.local_date);

    // 보내지 않은 칸은 지금 값을 쓴다. 단위를 바꾸면(g ↔ 제공량) 다른 단위의 칸은 비워진다
    const unit = body.amount_unit ?? current.amount_unit;
    const amount = prepareAmount(
      unit === 'serving'
        ? {
            amount_unit: 'serving',
            servings: body.servings ?? current.servings,
            serving_name: body.serving_name === undefined ? current.serving_name : body.serving_name,
            per_serving:
              body.per_serving ??
              (current.amount_unit === 'serving'
                ? { carbs: Number(current.carbs_per_serving), protein: Number(current.protein_per_serving), fat: Number(current.fat_per_serving), kcal: current.kcal_per_serving }
                : null),
          }
        : {
            amount_unit: 'g',
            grams: body.grams !== undefined ? body.grams : current.amount_unit === 'g' ? current.grams : null,
            // 사용자가 g 을 바꾸면 출처는 user
            grams_source: body.grams !== undefined || current.amount_unit !== 'g' ? 'user' : current.grams_source,
            per_100g:
              body.per_100g ??
              (current.amount_unit === 'g'
                ? { carbs: current.carbs_per_100g, protein: current.protein_per_100g, fat: current.fat_per_100g, kcal: current.kcal_per_100g }
                : undefined),
          },
      'user',
    );

    const head = [id, body.name ?? current.name, body.category ?? current.category, body.note === undefined ? current.note : body.note || null];
    const row = await queryOne<MealItemRow>(
      db,
      `UPDATE meal_items
          SET name = $2, category = $3, note = $4, ${AMOUNT_COLUMN_NAMES.map((c, i) => `${c} = $${i + 5}`).join(', ')}
        WHERE id = $1
        RETURNING ${ITEM_COLUMNS}`,
      [...head, ...amountValues(amount)],
    );
    return row!;
  });

  const coach = await getMealCoach().request(userId, item.meal_id); // 음식이 바뀌었으니 다시 살펴본다
  res.json({ item: serializeItem(item), meal_coach: coach });
});

// -----------------------------------------------------------------------------
// DELETE /api/meal-items/:id — 마지막 음식을 지우면 식사도 함께 삭제
// -----------------------------------------------------------------------------
mealItemsRouter.delete('/:id', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseUuidParam(req.params.id);
  const { mealDeleted, mealId } = await withTransaction(async (db) => {
    const current = await findOwnItem(db, userId, id);
    if (!current) throw notFound('음식 항목을 찾을 수 없습니다.');
    assertNotFuture(current.local_date);
    await query(db, `DELETE FROM meal_items WHERE id = $1`, [id]);
    const left = await queryOne<{ n: number }>(db, `SELECT count(*) AS n FROM meal_items WHERE meal_id = $1`, [
      current.meal_id,
    ]);
    let deleted = false;
    if ((left?.n ?? 0) === 0) {
      await query(db, `DELETE FROM meals WHERE id = $1 AND user_id = $2`, [current.meal_id, userId]);
      deleted = true;
    }
    return { mealDeleted: deleted, mealId: current.meal_id };
  });
  const coach = mealDeleted ? null : await getMealCoach().request(userId, mealId);
  res.json({ deleted: true, meal_coach: coach });
});
