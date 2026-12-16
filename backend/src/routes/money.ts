import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../config.js';
import { pool, query, withTransaction } from '../db.js';
import { badRequest, notFound } from '../lib/errors.js';
import { detectImageMime } from '../lib/image.js';
import { clock, statRangeWindow, toKstDate, todayKst } from '../lib/time.js';
import { assertNotFuture, isoInstant, numericId, parse, parseIdParam, parseMonthQuery, parseRangeQuery, parseUuidParam, uuid } from '../lib/validate.js';
import { getAuth, requireAuth } from '../middleware/auth.js';
import { moneyScanLimiter } from '../middleware/rateLimits.js';
import { createFixed, deleteFixed, ensureFixedCategory, fixedSchedule, forgetSynced, listFixed, serializeFixed, syncFixedExpenses, updateFixed } from '../services/fixedExpenses.js';
import {
  assertUsableCategory,
  createCategory,
  deleteCategory,
  findOwnRecord,
  insertRecord,
  listCategories,
  listRecords,
  MAX_AMOUNT,
  MAX_CATEGORIES_PER_KIND,
  moneyStats,
  monthCalendar,
  reorderCategories,
  serializeCategory,
  serializeRecord,
  updateCategory,
  updateRecord,
} from '../services/moneyService.js';

import { getMoneyScans, onlyOnce, type ScanStatus } from '../services/moneyScans.js';

export const moneyRouter = Router();
moneyRouter.use(requireAuth);

const kind = z.enum(['income', 'expense'], { message: '수입/지출 구분을 선택해 주세요.' });
const categoryName = z
  .string({ message: '카테고리 이름을 입력해 주세요.' })
  .trim()
  .min(1, { message: '카테고리 이름을 입력해 주세요.' })
  .max(20, { message: '카테고리 이름은 20자 이하여야 합니다.' });
const color = z.string().regex(/^#[0-9A-Fa-f]{6}$/, { message: '색상 형식이 올바르지 않습니다 (#RRGGBB).' });
const amount = z
  .number({ message: '금액은 숫자여야 합니다.' })
  .int({ message: '금액은 원 단위 정수여야 합니다.' })
  .positive({ message: '금액은 0보다 커야 합니다.' })
  .max(MAX_AMOUNT, { message: '금액이 너무 큽니다.' });
const memo = z.string().trim().max(100, { message: '메모는 100자 이하여야 합니다.' }).nullable().optional();

const createCategorySchema = z.object({ kind, name: categoryName, color: color.nullable().optional() });
const orderSchema = z.object({ kind, ids: z.array(numericId).min(1).max(MAX_CATEGORIES_PER_KIND) });
const patchCategorySchema = z
  .object({
    name: categoryName.optional(),
    color: color.nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: '변경할 내용이 없습니다.' });

const fixedName = z
  .string({ message: '이름을 입력해 주세요.' })
  .trim()
  .min(1, { message: '이름을 입력해 주세요.' })
  .max(20, { message: '이름은 20자 이하여야 합니다.' });
const fixedDay = z
  .number({ message: '날짜는 숫자여야 합니다.' })
  .int({ message: '날짜는 1~31 사이로 골라 주세요.' })
  .min(1, { message: '날짜는 1~31 사이로 골라 주세요.' })
  .max(31, { message: '날짜는 1~31 사이로 골라 주세요.' });
const createFixedSchema = z.object({ name: fixedName, amount, day: fixedDay });
const patchFixedSchema = z
  .object({ name: fixedName.optional(), amount: amount.optional(), day: fixedDay.optional() })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: '변경할 내용이 없습니다.' });

const createRecordSchema = z.object({ kind, category_id: numericId, amount, memo, occurred_at: isoInstant });
const patchRecordSchema = z
  .object({
    kind: kind.optional(),
    category_id: numericId.optional(),
    amount: amount.optional(),
    memo,
    occurred_at: isoInstant.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: '변경할 내용이 없습니다.' });

// -----------------------------------------------------------------------------
// 카테고리
// -----------------------------------------------------------------------------

/** GET /api/money/categories — 수입·지출 카테고리 (삭제한 것은 제외). "고정 지출" 카테고리는 없으면 만들어 함께 준다 */
moneyRouter.get('/categories', async (req, res) => {
  const { userId } = getAuth(req);
  await ensureFixedCategory(pool, userId);
  res.json({ categories: (await listCategories(pool, userId)).map(serializeCategory) });
});

moneyRouter.post('/categories', async (req, res) => {
  const { userId } = getAuth(req);
  const body = parse(createCategorySchema, req.body);
  const category = await withTransaction((db) => createCategory(db, userId, body));
  res.status(201).json({ category: serializeCategory(category) });
});

/** PUT /api/money/categories/order — 순서 바꾸기 (ids: 앞에서부터) */
moneyRouter.put('/categories/order', async (req, res) => {
  const { userId } = getAuth(req);
  const body = parse(orderSchema, req.body);
  await withTransaction((db) => reorderCategories(db, userId, body.kind, body.ids));
  res.json({ categories: (await listCategories(pool, userId)).map(serializeCategory) });
});

moneyRouter.patch('/categories/:id', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseIdParam(req.params.id);
  const body = parse(patchCategorySchema, req.body);
  const category = await withTransaction((db) => updateCategory(db, userId, id, body));
  res.json({ category: serializeCategory(category) });
});

/** DELETE /api/money/categories/:id — soft delete (지난 기록은 그대로 남는다) */
moneyRouter.delete('/categories/:id', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseIdParam(req.params.id);
  await deleteCategory(pool, userId, id, clock.now());
  res.json({ deleted: true });
});

// -----------------------------------------------------------------------------
// 고정 지출: 매달 정해진 날에 정해진 금액. 그날이 되면 지출 기록이 자동으로 생긴다 (services/fixedExpenses.ts)
// -----------------------------------------------------------------------------

/** GET /api/money/fixed — 등록한 고정 지출 (날짜 순) */
moneyRouter.get('/fixed', async (req, res) => {
  const { userId } = getAuth(req);
  res.json({ items: (await listFixed(pool, userId)).map(serializeFixed) });
});

/** POST /api/money/fixed — 등록 (지출명 · 금액 · 매달 며칠). 이번 달의 그날이 오늘이거나 이미 지났으면 바로 지출로 기록된다 */
moneyRouter.post('/fixed', async (req, res) => {
  const { userId } = getAuth(req);
  const body = parse(createFixedSchema, req.body);
  const today = todayKst(clock.now());
  const item = await createFixed(pool, userId, body, today);
  await syncFixedExpenses(pool, userId, today);
  res.status(201).json({ item: serializeFixed(item) });
});

/** PATCH /api/money/fixed/:id — 이름·금액·날짜 수정. 이미 만들어진 지출 기록은 바뀌지 않는다 */
moneyRouter.patch('/fixed/:id', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseIdParam(req.params.id);
  const body = parse(patchFixedSchema, req.body);
  const item = await updateFixed(pool, userId, id, body);
  await syncFixedExpenses(pool, userId, todayKst(clock.now()));
  res.json({ item: serializeFixed(item) });
});

/** DELETE /api/money/fixed/:id — 앞으로 만들지 않는다. 이미 만들어진 지출 기록은 남는다 */
moneyRouter.delete('/fixed/:id', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseIdParam(req.params.id);
  await deleteFixed(pool, userId, id);
  res.json({ deleted: true });
});

// -----------------------------------------------------------------------------
// 기록
// -----------------------------------------------------------------------------

/** GET /api/money/records?month=YYYY-MM&q=검색어 — q 만 보내면 전체 기간에서 검색 */
moneyRouter.get('/records', async (req, res) => {
  const { userId } = getAuth(req);
  const today = todayKst(clock.now());
  const rawQ = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (rawQ.length > 50) throw badRequest('검색어는 50자 이하여야 합니다.');
  const q = rawQ || null;
  const month = q && req.query.month === undefined ? null : parseMonthQuery(req.query.month, today.slice(0, 7));
  await syncFixedExpenses(pool, userId, today);
  const result = await listRecords(pool, userId, { month, q });
  res.json({
    month,
    q,
    today,
    records: result.records.map(serializeRecord),
    totals: result.totals,
    count: result.count,
    truncated: result.truncated,
  });
});

moneyRouter.post('/records', async (req, res) => {
  const { userId } = getAuth(req);
  const body = parse(createRecordSchema, req.body);
  const localDate = toKstDate(body.occurred_at); // KST 날짜는 서버가 계산
  assertNotFuture(localDate);
  const record = await withTransaction(async (db) => {
    await assertUsableCategory(db, userId, body.category_id, body.kind);
    return insertRecord(db, userId, {
      kind: body.kind,
      categoryId: body.category_id,
      amount: body.amount,
      memo: body.memo || null,
      occurredAt: body.occurred_at,
      localDate,
    });
  });
  res.status(201).json({ record: serializeRecord(record) });
});

moneyRouter.patch('/records/:id', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseIdParam(req.params.id);
  const body = parse(patchRecordSchema, req.body);
  const result = await withTransaction(async (db) => {
    const current = await findOwnRecord(db, userId, id, true);
    if (!current) throw notFound('기록을 찾을 수 없습니다.');
    assertNotFuture(current.local_date);
    const occurredAt = body.occurred_at ?? current.occurred_at;
    const localDate = toKstDate(occurredAt);
    assertNotFuture(localDate);
    const nextKind = body.kind ?? current.kind;
    const categoryId = body.category_id ?? current.category_id;
    // 종류나 카테고리가 바뀌면 둘이 서로 맞는지 다시 확인한다 (수입 ↔ 지출만 바꾸고 카테고리를 그대로 두는 경우 포함)
    await assertUsableCategory(db, userId, categoryId, nextKind, current.category_id);
    const record = await updateRecord(db, userId, id, {
      kind: nextKind,
      categoryId,
      amount: body.amount ?? current.amount,
      memo: body.memo === undefined ? current.memo : body.memo || null,
      occurredAt,
      localDate,
    });
    return { record, movedFrom: current.local_date !== localDate ? current.local_date : null };
  });
  res.json({ record: serializeRecord(result.record), moved_from: result.movedFrom });
});

/**
 * DELETE /api/money/records/:id — 기록 삭제.
 * ?fixed=1: 고정 지출에서 나온 기록이면 그 고정 지출도 함께 지운다 (앞으로 기록하지 않는다. 지난 달의 기록은 남는다).
 */
moneyRouter.delete('/records/:id', async (req, res) => {
  const { userId } = getAuth(req);
  const id = parseIdParam(req.params.id);
  const alsoFixed = req.query.fixed === '1';
  const fixedDeleted = await withTransaction(async (db) => {
    const current = await findOwnRecord(db, userId, id, true);
    if (!current) throw notFound('기록을 찾을 수 없습니다.');
    assertNotFuture(current.local_date);
    await query(db, `DELETE FROM money.records WHERE id = $1 AND user_id = $2`, [id, userId]);
    if (!alsoFixed || current.fixed_id === null) return false;
    await deleteFixed(db, userId, current.fixed_id);
    return true;
  });
  res.json({ deleted: true, fixed_deleted: fixedDeleted });
});

// -----------------------------------------------------------------------------
// 사진에서 가져오기: 영수증 · 통장/카드 내역 · 고정 지출 메모 (services/moneyScans.ts)
//   사진은 메모리에만 있다 (디스크·DB 에 쓰지 않는다). 읽은 것은 초안이고, 사용자가 확인한 뒤 /batch 로 저장한다.
// -----------------------------------------------------------------------------
const uploadPhoto = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadBytes, files: 1, fields: 2, parts: 3 } }).single('image');
const waitMs = (v: unknown) => Math.min(25, Math.max(0, Number(v) || 0)) * 1000;

/** POST /api/money/scans?wait=초&fixed=1&blur=폭 — 사진 1장 읽기 시작. fixed=1 은 고정 지출 칸에서 올린 사진, blur 는 앱이 잰 번짐의 폭(사진 높이 = 1000), row=1 은 금액을 읽지 못한 한 줄만 잘라 다시 보낸 사진 */
moneyRouter.post('/scans', moneyScanLimiter, uploadPhoto, async (req, res) => {
  const { userId } = getAuth(req);
  const file = req.file;
  try {
    if (!file) throw badRequest('사진을 첨부해 주세요.', 'IMAGE_REQUIRED');
    const mimeType = detectImageMime(file.buffer);
    if (!mimeType) throw badRequest('JPEG, PNG, WEBP, HEIC 사진만 읽을 수 있습니다.', 'UNSUPPORTED_IMAGE');
    const scans = getMoneyScans();
    const blur = Number(req.query.blur);
    const scan = await scans.submit(userId, { data: file.buffer, mimeType }, { fixedHint: req.query.fixed === '1', blur: Number.isFinite(blur) && blur > 0 ? blur : null, oneRow: req.query.row === '1' });
    res.status(202).json({ scan: await scans.wait(userId, scan.id, 'reading', waitMs(req.query.wait)) });
  } finally {
    file?.buffer.fill(0);
    req.file = undefined;
  }
});

/** GET /api/money/scans/:id?wait=초&seen=상태 — 상태가 seen 에서 바뀔 때까지 기다렸다가 알려 준다 */
moneyRouter.get('/scans/:id', async (req, res) => {
  const { userId } = getAuth(req);
  const seen = (['reading', 'checking'] as ScanStatus[]).find((s) => s === req.query.seen) ?? 'reading';
  res.json({ scan: await getMoneyScans().wait(userId, parseUuidParam(req.params.id), seen, waitMs(req.query.wait)) });
});

/** DELETE /api/money/scans/:id — 그만 읽거나 다 썼다 (읽은 내용을 바로 버린다) */
moneyRouter.delete('/scans/:id', (req, res) => {
  const { userId } = getAuth(req);
  getMoneyScans().discard(userId, parseUuidParam(req.params.id));
  res.json({ deleted: true });
});

const batchSchema = z.object({
  /** 앱이 만든 번호. 같은 번호로 다시 보내면 두 번 저장하지 않는다 */
  batch_id: uuid,
  records: z.array(createRecordSchema).max(200).default([]),
  fixed: z.array(createFixedSchema).max(30).default([]),
});

/** POST /api/money/batch — 여러 건을 한 번에 저장한다. 하나라도 잘못되면 아무것도 저장하지 않는다 */
moneyRouter.post('/batch', async (req, res) => {
  const { userId } = getAuth(req);
  const body = parse(batchSchema, req.body);
  if (body.records.length + body.fixed.length === 0) throw badRequest('저장할 내역이 없습니다.');
  const result = await onlyOnce(userId, body.batch_id, async () => {
    const today = todayKst(clock.now());
    await withTransaction(async (db) => {
      const checked = new Set<string>();
      for (const r of body.records) {
        const localDate = toKstDate(r.occurred_at);
        assertNotFuture(localDate);
        const key = `${r.kind}:${r.category_id}`;
        if (!checked.has(key)) await assertUsableCategory(db, userId, r.category_id, r.kind);
        checked.add(key);
        await insertRecord(db, userId, { kind: r.kind, categoryId: r.category_id, amount: r.amount, memo: r.memo || null, occurredAt: r.occurred_at, localDate });
      }
      for (const f of body.fixed) await createFixed(db, userId, f, today);
    });
    if (body.fixed.length > 0) {
      forgetSynced(userId);
      // 이미 저장됐다 → 여기서 실패해도 저장이 실패한 것으로 답하지 않는다 (가계부를 다음에 읽을 때 채워진다)
      await syncFixedExpenses(pool, userId, today).catch((err: Error) => console.error('[money] 고정 지출 채우기 실패:', err.message));
    }
    return { records: body.records.length, fixed: body.fixed.length };
  });
  res.status(201).json(result);
});

// -----------------------------------------------------------------------------
// 달력 / 통계
// -----------------------------------------------------------------------------

/**
 * GET /api/money/calendar?month=YYYY-MM — 일별 수입·지출 합계, 전월 대비, 그 달의 고정 지출 일정(fixed).
 * 날짜가 된 고정 지출은 먼저 지출 기록으로 만든 뒤 합계를 낸다 → 그날부터 합계에 들어간다.
 * fixed: 그 달에 고정 지출이 있는 날과 이름 (달력의 점). 아직 오지 않은 날의 금액은 합계에 없다.
 */
moneyRouter.get('/calendar', async (req, res) => {
  const { userId } = getAuth(req);
  const today = todayKst(clock.now());
  const month = parseMonthQuery(req.query.month, today.slice(0, 7));
  await syncFixedExpenses(pool, userId, today);
  const [calendar, fixed] = await Promise.all([monthCalendar(pool, userId, month, today), fixedSchedule(pool, userId, month, today)]);
  res.json({ ...calendar, fixed });
});

/** GET /api/money/stats?range=1w|1m|3m|1y — 기간 합계, 잔액 추이, 카테고리별 비중 */
moneyRouter.get('/stats', async (req, res) => {
  const { userId } = getAuth(req);
  const range = parseRangeQuery(req.query.range);
  const today = todayKst(clock.now());
  const { from, to } = statRangeWindow(range, today);
  await syncFixedExpenses(pool, userId, today);
  res.json(await moneyStats(pool, userId, range, from, to));
});
