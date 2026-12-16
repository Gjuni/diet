import { isUniqueViolation, query, queryOne, type Db } from '../db.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { addDays, addMonths, monthRange, toKstTime, weekStartOf, type StatRange } from '../lib/time.js';
import { nextCategoryColor, type MoneyKind } from './defaults.js';

/**
 * 가계부(money 스키마)
 *  - 금액은 원 단위 정수. 합계는 SQL 에서 bigint 로 더한다 (부동소수점 없음).
 *  - 카테고리 삭제는 soft delete: 지난 기록에 이름·색이 그대로 보인다.
 *  - 본인 데이터가 아니면 "없는 것"으로 취급한다 (존재 여부도 숨김).
 */

export const MAX_AMOUNT = 100_000_000_000;
export const MAX_CATEGORIES_PER_KIND = 50;

export interface CategoryRow {
  id: number;
  kind: MoneyKind;
  name: string;
  color: string | null;
  sort_order: number;
  deleted_at: Date | null;
  /** "고정 지출" 카테고리 (사용자마다 하나, 지울 수 없다) */
  is_fixed: boolean;
}

export interface RecordRow {
  id: number;
  kind: MoneyKind;
  category_id: number;
  amount: number;
  memo: string | null;
  occurred_at: Date;
  local_date: string;
  category_name: string;
  category_color: string | null;
  category_deleted: boolean;
  /** 이 기록을 만든 고정 지출 항목 (직접 적은 기록은 null) */
  fixed_id: number | null;
}

const CATEGORY_COLUMNS = `id, kind, name, color, sort_order, deleted_at, is_fixed`;

const RECORD_SELECT = `
  SELECT r.id, r.kind, r.category_id, r.amount, r.memo, r.occurred_at, r.local_date, r.fixed_id,
         c.name AS category_name, c.color AS category_color, (c.deleted_at IS NOT NULL) AS category_deleted
    FROM money.records r
    JOIN money.categories c ON c.id = r.category_id`;

export function serializeCategory(c: CategoryRow) {
  return { id: c.id, kind: c.kind, name: c.name, color: c.color, sort_order: c.sort_order, is_fixed: c.is_fixed };
}

export function serializeRecord(r: RecordRow) {
  return {
    id: r.id,
    kind: r.kind,
    amount: r.amount,
    memo: r.memo,
    occurred_at: r.occurred_at.toISOString(),
    time_kst: toKstTime(r.occurred_at).slice(0, 5),
    local_date: r.local_date,
    fixed_id: r.fixed_id,
    category: { id: r.category_id, name: r.category_name, color: r.category_color, deleted: r.category_deleted },
  };
}

export interface Totals {
  income: number;
  expense: number;
  balance: number;
}

const totalsOf = (income: number, expense: number): Totals => ({ income, expense, balance: income - expense });

// -----------------------------------------------------------------------------
// 카테고리
// -----------------------------------------------------------------------------
export async function listCategories(db: Db, userId: string): Promise<CategoryRow[]> {
  return query<CategoryRow>(
    db,
    `SELECT ${CATEGORY_COLUMNS} FROM money.categories
      WHERE user_id = $1 AND deleted_at IS NULL
      ORDER BY kind, sort_order, id`,
    [userId],
  );
}

/**
 * 카테고리 순서 바꾸기: ids 를 앞에서부터 놓는다. 카테고리가 많으면 앞의 것만 지출·수입을 적는 화면에 바로 보인다.
 * ids 에 없는 카테고리(그 사이 다른 기기에서 만든 것)는 원래 순서대로 그 뒤에 남는다.
 */
export async function reorderCategories(db: Db, userId: string, kind: MoneyKind, ids: number[]): Promise<void> {
  const rows = await query<{ id: number }>(
    db,
    `SELECT id FROM money.categories WHERE user_id = $1 AND kind = $2 AND deleted_at IS NULL ORDER BY sort_order, id FOR UPDATE`,
    [userId, kind],
  );
  const own = rows.map((r) => r.id);
  const first = [...new Set(ids)];
  if (first.some((id) => !own.includes(id))) throw notFound('카테고리를 찾을 수 없습니다.');
  const order = [...first, ...own.filter((id) => !first.includes(id))];
  await query(
    db,
    `UPDATE money.categories c SET sort_order = o.pos
       FROM unnest($2::bigint[], $3::int[]) AS o(id, pos)
      WHERE c.id = o.id AND c.user_id = $1`,
    [userId, order, order.map((_, i) => i)],
  );
}

export async function findOwnCategory(db: Db, userId: string, id: number, forUpdate = false): Promise<CategoryRow | null> {
  return queryOne<CategoryRow>(
    db,
    `SELECT ${CATEGORY_COLUMNS} FROM money.categories WHERE id = $1 AND user_id = $2 ${forUpdate ? 'FOR UPDATE' : ''}`,
    [id, userId],
  );
}

export async function createCategory(
  db: Db,
  userId: string,
  input: { kind: MoneyKind; name: string; color?: string | null },
): Promise<CategoryRow> {
  const existing = await query<{ color: string | null; sort_order: number }>(
    db,
    `SELECT color, sort_order FROM money.categories WHERE user_id = $1 AND kind = $2 AND deleted_at IS NULL`,
    [userId, input.kind],
  );
  if (existing.length >= MAX_CATEGORIES_PER_KIND) {
    throw conflict(`카테고리는 ${MAX_CATEGORIES_PER_KIND}개까지 만들 수 있습니다.`, 'CATEGORY_LIMIT');
  }
  const color = input.color ?? nextCategoryColor(existing.map((c) => c.color));
  const sortOrder = existing.reduce((max, c) => Math.max(max, c.sort_order), -1) + 1;
  try {
    const row = await queryOne<CategoryRow>(
      db,
      `INSERT INTO money.categories (user_id, kind, name, color, sort_order)
       VALUES ($1, $2, $3, $4, $5) RETURNING ${CATEGORY_COLUMNS}`,
      [userId, input.kind, input.name, color.toUpperCase(), sortOrder],
    );
    return row!;
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('같은 이름의 카테고리가 이미 있습니다.', 'CATEGORY_EXISTS');
    throw err;
  }
}

export async function updateCategory(
  db: Db,
  userId: string,
  id: number,
  patch: { name?: string; color?: string | null },
): Promise<CategoryRow> {
  const current = await findOwnCategory(db, userId, id, true);
  if (!current || current.deleted_at) throw notFound('카테고리를 찾을 수 없습니다.');
  try {
    const row = await queryOne<CategoryRow>(
      db,
      `UPDATE money.categories SET name = $2, color = $3 WHERE id = $1 RETURNING ${CATEGORY_COLUMNS}`,
      [id, patch.name ?? current.name, patch.color === undefined ? current.color : (patch.color?.toUpperCase() ?? null)],
    );
    return row!;
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('같은 이름의 카테고리가 이미 있습니다.', 'CATEGORY_EXISTS');
    throw err;
  }
}

/** soft delete. 이 카테고리로 쓴 기록은 그대로 남는다. "고정 지출" 카테고리는 지울 수 없다. */
export async function deleteCategory(db: Db, userId: string, id: number, now: Date): Promise<void> {
  const current = await findOwnCategory(db, userId, id);
  if (current?.is_fixed && !current.deleted_at) throw conflict('고정 지출 카테고리는 지울 수 없습니다.', 'CATEGORY_PROTECTED');
  const rows = await query(
    db,
    `UPDATE money.categories SET deleted_at = $3 WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL RETURNING id`,
    [id, userId, now],
  );
  if (rows.length === 0) throw notFound('카테고리를 찾을 수 없습니다.');
}

/**
 * 기록에 쓸 카테고리 검증: 본인 것이고, kind 가 기록과 같아야 한다.
 * currentId 는 수정 전부터 쓰던 카테고리다. 삭제된 카테고리와 "고정 지출" 카테고리는 그대로 두는 경우만 허용한다
 * ("고정 지출" 카테고리의 기록은 고정 지출 항목에서만 생긴다. 직접 골라 넣을 수 없다).
 */
export async function assertUsableCategory(
  db: Db,
  userId: string,
  categoryId: number,
  kind: MoneyKind,
  currentId?: number,
): Promise<void> {
  const c = await findOwnCategory(db, userId, categoryId);
  if (!c || (c.deleted_at && c.id !== currentId)) {
    throw badRequest('카테고리를 찾을 수 없습니다.', 'INVALID_CATEGORY', { field: 'category_id' });
  }
  if (c.is_fixed && c.id !== currentId) {
    throw badRequest('고정 지출은 "고정 지출"에서 지출명·날짜·금액을 적어 등록해 주세요.', 'FIXED_CATEGORY', { field: 'category_id' });
  }
  if (c.kind !== kind) {
    throw badRequest(
      c.kind === 'income' ? '수입 카테고리는 지출에 쓸 수 없습니다.' : '지출 카테고리는 수입에 쓸 수 없습니다.',
      'CATEGORY_KIND_MISMATCH',
      { field: 'category_id' },
    );
  }
}

// -----------------------------------------------------------------------------
// 기록
// -----------------------------------------------------------------------------
export async function findOwnRecord(db: Db, userId: string, id: number, forUpdate = false): Promise<RecordRow | null> {
  return queryOne<RecordRow>(db, `${RECORD_SELECT} WHERE r.id = $1 AND r.user_id = $2 ${forUpdate ? 'FOR UPDATE OF r' : ''}`, [
    id,
    userId,
  ]);
}

export async function insertRecord(
  db: Db,
  userId: string,
  input: { kind: MoneyKind; categoryId: number; amount: number; memo: string | null; occurredAt: Date; localDate: string },
): Promise<RecordRow> {
  const row = await queryOne<{ id: number }>(
    db,
    `INSERT INTO money.records (user_id, kind, category_id, amount, memo, occurred_at, local_date)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [userId, input.kind, input.categoryId, input.amount, input.memo, input.occurredAt, input.localDate],
  );
  return (await findOwnRecord(db, userId, row!.id))!;
}

export async function updateRecord(
  db: Db,
  userId: string,
  id: number,
  next: { kind: MoneyKind; categoryId: number; amount: number; memo: string | null; occurredAt: Date; localDate: string },
): Promise<RecordRow> {
  // 카테고리를 바꾸면 고정 지출에서 나온 기록이라는 표시(fixed_id)를 지운다 → 보통 지출이 된다
  await query(
    db,
    `UPDATE money.records
        SET kind = $3, amount = $5, memo = $6, occurred_at = $7, local_date = $8,
            fixed_id = CASE WHEN category_id = $4 THEN fixed_id ELSE NULL END,
            category_id = $4
      WHERE id = $1 AND user_id = $2`,
    [id, userId, next.kind, next.categoryId, next.amount, next.memo, next.occurredAt, next.localDate],
  );
  return (await findOwnRecord(db, userId, id))!;
}

/** LIKE 패턴 문자 이스케이프 (검색어는 항상 "포함" 검색) */
function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

export const RECORDS_MONTH_LIMIT = 1000;
export const RECORDS_SEARCH_LIMIT = 300;

/**
 * 내역 조회.
 *  - month 만: 그 달 전체
 *  - q 만: 전체 기간에서 메모·카테고리 이름·금액(숫자) 검색
 *  - 둘 다: 그 달 안에서 검색
 * 합계는 목록 길이 제한과 무관하게 조건 전체를 대상으로 SQL 에서 계산한다.
 */
export async function listRecords(
  db: Db,
  userId: string,
  filter: { month: string | null; q: string | null },
): Promise<{ records: RecordRow[]; totals: Totals; count: number; truncated: boolean }> {
  const where = ['r.user_id = $1'];
  const params: unknown[] = [userId];
  if (filter.month) {
    const { start, end } = monthRange(filter.month);
    params.push(start, end);
    where.push(`r.local_date BETWEEN $${params.length - 1} AND $${params.length}`);
  }
  if (filter.q) {
    params.push(likePattern(filter.q));
    const text = `(r.memo ILIKE $${params.length} ESCAPE '\\' OR c.name ILIKE $${params.length} ESCAPE '\\'`;
    const digits = filter.q.replace(/[,\s원₩]/g, '');
    if (/^\d{1,12}$/.test(digits)) {
      params.push(`%${digits}%`);
      where.push(`${text} OR r.amount::text LIKE $${params.length})`);
    } else {
      where.push(`${text})`);
    }
  }
  const limit = filter.q ? RECORDS_SEARCH_LIMIT : RECORDS_MONTH_LIMIT;
  const cond = where.join(' AND ');

  // 합계와 목록은 서로 기다리지 않고 함께 읽는다
  const [sums, records] = await Promise.all([
    queryOne<{ income: number; expense: number; count: number }>(
      db,
      `SELECT coalesce(sum(r.amount) FILTER (WHERE r.kind = 'income'), 0)::bigint  AS income,
              coalesce(sum(r.amount) FILTER (WHERE r.kind = 'expense'), 0)::bigint AS expense,
              count(*) AS count
         FROM money.records r JOIN money.categories c ON c.id = r.category_id
        WHERE ${cond}`,
      params,
    ),
    query<RecordRow>(db, `${RECORD_SELECT} WHERE ${cond} ORDER BY r.occurred_at DESC, r.id DESC LIMIT ${limit}`, params),
  ]);
  const count = sums?.count ?? 0;
  return { records, totals: totalsOf(sums?.income ?? 0, sums?.expense ?? 0), count, truncated: count > records.length };
}

// -----------------------------------------------------------------------------
// 합계 / 달력 / 통계
// -----------------------------------------------------------------------------
export interface DaySum {
  date: string;
  income: number;
  expense: number;
  count: number;
}

export async function dailySums(db: Db, userId: string, from: string, to: string): Promise<DaySum[]> {
  return query<DaySum>(
    db,
    `SELECT local_date AS date,
            coalesce(sum(amount) FILTER (WHERE kind = 'income'), 0)::bigint  AS income,
            coalesce(sum(amount) FILTER (WHERE kind = 'expense'), 0)::bigint AS expense,
            count(*) AS count
       FROM money.records
      WHERE user_id = $1 AND local_date BETWEEN $2 AND $3
      GROUP BY local_date
      ORDER BY local_date`,
    [userId, from, to],
  );
}

export async function rangeTotals(db: Db, userId: string, from: string, to: string): Promise<Totals> {
  const r = await queryOne<{ income: number; expense: number }>(
    db,
    `SELECT coalesce(sum(amount) FILTER (WHERE kind = 'income'), 0)::bigint  AS income,
            coalesce(sum(amount) FILTER (WHERE kind = 'expense'), 0)::bigint AS expense
       FROM money.records WHERE user_id = $1 AND local_date BETWEEN $2 AND $3`,
    [userId, from, to],
  );
  return totalsOf(r?.income ?? 0, r?.expense ?? 0);
}

/**
 * 월 달력: 일별 수입·지출 합계 + 전월 대비.
 *  - prev: 전월 전체 합계
 *  - prev_same_period: 조회한 달이 "이번 달"일 때만, 전월 1일 ~ 오늘과 같은 일자까지의 합계.
 *    (월 중간에 전월 전체와 비교하면 항상 덜 쓴 것처럼 보이므로 같은 기간끼리 비교한다)
 */
export async function monthCalendar(db: Db, userId: string, month: string, today: string) {
  const { start, end } = monthRange(month);
  const prevMonth = addMonths(month, -1);
  const prevRange = monthRange(prevMonth);
  const isCurrent = month === today.slice(0, 7);

  // 전월에 같은 일자가 없으면(예: 3월 31일 → 2월) 전월 말일까지
  const sameDay = `${prevMonth}-${today.slice(8)}`;
  const through = sameDay > prevRange.end ? prevRange.end : sameDay;
  // 세 합계는 서로 기다리지 않고 함께 읽는다
  const [days, prev, same] = await Promise.all([
    dailySums(db, userId, start, end),
    rangeTotals(db, userId, prevRange.start, prevRange.end),
    isCurrent ? rangeTotals(db, userId, prevRange.start, through) : null,
  ]);
  const prevSamePeriod: (Totals & { through: string }) | null = same ? { ...same, through } : null;

  const income = days.reduce((a, d) => a + d.income, 0);
  const expense = days.reduce((a, d) => a + d.expense, 0);
  return {
    month,
    today,
    days,
    totals: totalsOf(income, expense),
    prev: { month: prevMonth, ...prev },
    prev_same_period: prevSamePeriod,
  };
}

export type Bucket = 'day' | 'week' | 'month';

const BUCKET_OF: Record<StatRange, Bucket> = { '1w': 'day', '1m': 'day', '3m': 'week', '1y': 'month' };

export interface SeriesPoint {
  /** 구간 시작일 ~ 종료일 (KST, 양끝 포함) */
  start: string;
  end: string;
  income: number;
  expense: number;
  /** 기간 시작부터 이 구간까지 누적한 (수입 − 지출) */
  balance: number;
}

/** 일별 합계를 일/주(월요일 시작)/월 구간으로 묶는다. 기록이 없는 구간도 0 으로 채운다. */
export function bucketSeries(days: DaySum[], from: string, to: string, bucket: Bucket): SeriesPoint[] {
  const keyOf = (date: string) => (bucket === 'day' ? date : bucket === 'week' ? weekStartOf(date) : `${date.slice(0, 7)}-01`);
  const points = new Map<string, SeriesPoint>();
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const key = keyOf(d);
    const p = points.get(key);
    if (p) p.end = d;
    else points.set(key, { start: d, end: d, income: 0, expense: 0, balance: 0 });
  }
  for (const d of days) {
    const p = points.get(keyOf(d.date));
    if (!p) continue;
    p.income += d.income;
    p.expense += d.expense;
  }
  let running = 0;
  const out = [...points.values()];
  for (const p of out) {
    running += p.income - p.expense;
    p.balance = running;
  }
  return out;
}

export interface CategoryShare {
  category_id: number;
  name: string;
  color: string | null;
  deleted: boolean;
  amount: number;
  count: number;
  /** 같은 종류(수입/지출) 합계에서 차지하는 비중(%), 소수 첫째 자리 */
  share_pct: number;
}

async function categoryShares(db: Db, userId: string, from: string, to: string): Promise<Record<MoneyKind, CategoryShare[]>> {
  const rows = await query<{ category_id: number; kind: MoneyKind; name: string; color: string | null; deleted: boolean; amount: number; count: number }>(
    db,
    `SELECT c.id AS category_id, r.kind, c.name, c.color, (c.deleted_at IS NOT NULL) AS deleted,
            sum(r.amount)::bigint AS amount, count(*) AS count
       FROM money.records r JOIN money.categories c ON c.id = r.category_id
      WHERE r.user_id = $1 AND r.local_date BETWEEN $2 AND $3
      GROUP BY c.id, r.kind, c.name, c.color, c.deleted_at
      ORDER BY sum(r.amount) DESC, c.id`,
    [userId, from, to],
  );
  const out: Record<MoneyKind, CategoryShare[]> = { income: [], expense: [] };
  for (const kind of ['income', 'expense'] as const) {
    const list = rows.filter((r) => r.kind === kind);
    const total = list.reduce((a, r) => a + r.amount, 0);
    out[kind] = list.map((r) => ({
      category_id: r.category_id,
      name: r.name,
      color: r.color,
      deleted: r.deleted,
      amount: r.amount,
      count: r.count,
      share_pct: total > 0 ? Math.round((r.amount * 1000) / total) / 10 : 0,
    }));
  }
  return out;
}

export async function moneyStats(db: Db, userId: string, range: StatRange, from: string, to: string) {
  const [days, byCategory] = await Promise.all([dailySums(db, userId, from, to), categoryShares(db, userId, from, to)]);
  const income = days.reduce((a, d) => a + d.income, 0);
  const expense = days.reduce((a, d) => a + d.expense, 0);
  const bucket = BUCKET_OF[range];
  return {
    range,
    from,
    to,
    bucket,
    totals: totalsOf(income, expense),
    record_count: days.reduce((a, d) => a + d.count, 0),
    series: bucketSeries(days, from, to, bucket),
    by_category: byCategory,
  };
}
