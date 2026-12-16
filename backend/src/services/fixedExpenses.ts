import { query, queryOne, withTransaction, type Db } from '../db.js';
import { conflict, notFound } from '../lib/errors.js';
import { addMonths, kstDateTime, monthRange } from '../lib/time.js';
import { nextCategoryColor } from './defaults.js';

/**
 * 고정 지출: 매달 정해진 날에 정해진 금액이 빠져나가는 지출 (월세, 통신비, 구독료 …).
 *
 *  - 항목마다 지출명 · 금액 · 매달 며칠인지를 기억한다. 31일처럼 그 달에 없는 날은 그 달의 말일로 본다.
 *  - 그날이 되면 지출 기록을 자동으로 만든다 ("고정 지출" 카테고리, 메모 = 지출명, fixed_id = 그 항목).
 *    서버가 따로 돌며 만드는 것이 아니라, 가계부를 읽을 때(달력·내역·통계·홈) 밀린 것을 채운다 → 며칠 안 열어도 빠지지 않는다.
 *  - 한 항목은 한 달에 한 번만 만든다 (fixed_expense_runs). 만들어진 기록을 사용자가 지워도 다시 만들지 않는다.
 *  - 등록한 달부터 적용한다: 이번 달의 그날이 이미 지났으면 그날 날짜로 바로 기록하고, 오늘이면 오늘, 아직이면 그날이 되었을 때.
 *  - 아직 오지 않은 날은 기록이 아니라 "예정"으로 달력에 보여 준다 (합계에는 넣지 않는다).
 *  - "고정 지출" 카테고리는 사용자마다 하나이고 지울 수 없다 (money.categories.is_fixed).
 *    이 카테고리의 기록은 고정 지출 항목에서만 생긴다 (직접 고를 수 없다 — moneyService.assertUsableCategory).
 */

const FIXED_CATEGORY_NAME = '고정 지출';
const MAX_FIXED_EXPENSES = 30;
/** 오래 열지 않았을 때 한 번에 채우는 가장 먼 과거 (개월) */
const MAX_BACKFILL_MONTHS = 24;

export interface FixedExpenseRow {
  id: number;
  name: string;
  amount: number;
  day_of_month: number;
  starts_on: string;
}

const COLUMNS = `id, name, amount, day_of_month, starts_on`;

export const serializeFixed = (r: FixedExpenseRow) => ({ id: r.id, name: r.name, amount: r.amount, day: r.day_of_month });

/** 그 달의 고정 지출 날짜: 그 달에 없는 날(30일·31일 등)은 말일 */
export function dueDateIn(month: string, day: number): string {
  const { end } = monthRange(month);
  const last = Number(end.slice(8));
  return `${month}-${String(Math.min(day, last)).padStart(2, '0')}`;
}

/** "고정 지출" 카테고리. 없으면 만든다 (같은 이름의 지출 카테고리가 이미 있으면 그것을 고정 지출 카테고리로 삼는다) */
export async function ensureFixedCategory(db: Db, userId: string): Promise<number> {
  const found = await queryOne<{ id: number }>(db, `SELECT id FROM money.categories WHERE user_id = $1 AND is_fixed`, [userId]);
  if (found) return found.id;
  const sameName = await queryOne<{ id: number }>(
    db,
    `UPDATE money.categories SET is_fixed = true
      WHERE id = (SELECT id FROM money.categories WHERE user_id = $1 AND kind = 'expense' AND name = $2 AND deleted_at IS NULL LIMIT 1)
      RETURNING id`,
    [userId, FIXED_CATEGORY_NAME],
  );
  if (sameName) return sameName.id;
  const existing = await query<{ color: string | null; sort_order: number }>(
    db,
    `SELECT color, sort_order FROM money.categories WHERE user_id = $1 AND kind = 'expense' AND deleted_at IS NULL`,
    [userId],
  );
  const made = await queryOne<{ id: number }>(
    db,
    `INSERT INTO money.categories (user_id, kind, name, color, sort_order, is_fixed)
     VALUES ($1, 'expense', $2, $3, $4, true)
     ON CONFLICT DO NOTHING RETURNING id`,
    [userId, FIXED_CATEGORY_NAME, nextCategoryColor(existing.map((c) => c.color)), existing.reduce((m, c) => Math.max(m, c.sort_order), -1) + 1],
  );
  // 동시에 두 번 불려 다른 쪽이 먼저 만들었으면 그것을 읽는다
  return made?.id ?? (await queryOne<{ id: number }>(db, `SELECT id FROM money.categories WHERE user_id = $1 AND is_fixed`, [userId]))!.id;
}

export async function listFixed(db: Db, userId: string): Promise<FixedExpenseRow[]> {
  return query<FixedExpenseRow>(db, `SELECT ${COLUMNS} FROM money.fixed_expenses WHERE user_id = $1 ORDER BY day_of_month, id`, [userId]);
}

/** 등록한 달의 1일부터 적용한다 → 이번 달의 그날이 이미 지났어도 이번 달 기록이 생긴다 */
export async function createFixed(db: Db, userId: string, input: { name: string; amount: number; day: number }, today: string): Promise<FixedExpenseRow> {
  const count = await queryOne<{ n: number }>(db, `SELECT count(*)::int AS n FROM money.fixed_expenses WHERE user_id = $1`, [userId]);
  if ((count?.n ?? 0) >= MAX_FIXED_EXPENSES) throw conflict(`고정 지출은 ${MAX_FIXED_EXPENSES}개까지 등록할 수 있습니다.`, 'FIXED_LIMIT');
  const row = await queryOne<FixedExpenseRow>(
    db,
    `INSERT INTO money.fixed_expenses (user_id, name, amount, day_of_month, starts_on) VALUES ($1, $2, $3, $4, $5) RETURNING ${COLUMNS}`,
    [userId, input.name, input.amount, input.day, `${today.slice(0, 7)}-01`],
  );
  synced.delete(userId);
  return row!;
}

export async function updateFixed(db: Db, userId: string, id: number, patch: { name?: string; amount?: number; day?: number }): Promise<FixedExpenseRow> {
  const row = await queryOne<FixedExpenseRow>(
    db,
    `UPDATE money.fixed_expenses
        SET name = coalesce($3, name), amount = coalesce($4, amount), day_of_month = coalesce($5, day_of_month)
      WHERE id = $1 AND user_id = $2 RETURNING ${COLUMNS}`,
    [id, userId, patch.name ?? null, patch.amount ?? null, patch.day ?? null],
  );
  if (!row) throw notFound('고정 지출을 찾을 수 없습니다.');
  synced.delete(userId);
  return row;
}

/** 지우면 앞으로 만들지 않는다. 이미 만들어진 지출 기록은 그대로 남는다 */
export async function deleteFixed(db: Db, userId: string, id: number): Promise<void> {
  const rows = await query(db, `DELETE FROM money.fixed_expenses WHERE id = $1 AND user_id = $2 RETURNING id`, [id, userId]);
  if (rows.length === 0) throw notFound('고정 지출을 찾을 수 없습니다.');
}

/**
 * 이 서버가 그 사용자의 고정 지출을 마지막으로 채운 날(KST).
 * 날짜가 된 것은 그날 처음 읽을 때 한 번 채우면 끝이므로, 같은 날에는 다시 확인하지 않는다
 * → 가계부를 읽을 때마다 하던 조회가 없어진다. 항목을 등록·수정하면 지워서 다시 확인하게 한다.
 */
const synced = new Map<string, string>();
/** 트랜잭션 안에서 항목을 만들었으면 커밋한 뒤에 한 번 더 부른다 (그 사이 다른 요청이 "오늘은 다 채웠다"고 적었을 수 있다) */
export const forgetSynced = (userId: string): void => void synced.delete(userId);

/**
 * 날짜가 된 고정 지출을 지출 기록으로 만든다 (밀린 달 포함). 이미 만든 달은 건너뛴다.
 * 여러 번 불러도, 동시에 불러도 한 항목·한 달에 기록은 하나다 (runs 의 기본 키로 막는다).
 */
export async function syncFixedExpenses(db: Db, userId: string, today: string): Promise<void> {
  if (synced.get(userId) === today) return;
  await fillDue(db, userId, today);
  synced.set(userId, today);
}

async function fillDue(db: Db, userId: string, today: string): Promise<void> {
  const items = await listFixed(db, userId);
  if (items.length === 0) return;
  const thisMonth = today.slice(0, 7);
  const oldest = addMonths(thisMonth, -(MAX_BACKFILL_MONTHS - 1));
  const done = new Set(
    (await query<{ fixed_id: number; month: string }>(db, `SELECT r.fixed_id, r.month FROM money.fixed_expense_runs r JOIN money.fixed_expenses f ON f.id = r.fixed_id WHERE f.user_id = $1`, [userId])).map(
      (r) => `${r.fixed_id}:${r.month}`,
    ),
  );
  const due: Array<{ item: FixedExpenseRow; month: string; date: string }> = [];
  for (const item of items) {
    const first = item.starts_on.slice(0, 7) < oldest ? oldest : item.starts_on.slice(0, 7);
    for (let month = first; month <= thisMonth; month = addMonths(month, 1)) {
      const date = dueDateIn(month, item.day_of_month);
      if (date < item.starts_on || date > today || done.has(`${item.id}:${month}`)) continue;
      due.push({ item, month, date });
    }
  }
  if (due.length === 0) return;

  const categoryId = await ensureFixedCategory(db, userId);
  for (const d of due) {
    await withTransaction(async (tx) => {
      const run = await queryOne(tx, `INSERT INTO money.fixed_expense_runs (fixed_id, month, due_date) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING fixed_id`, [
        d.item.id,
        d.month,
        d.date,
      ]);
      if (!run) return; // 다른 요청이 먼저 만들었다
      await query(
        tx,
        `INSERT INTO money.records (user_id, kind, category_id, amount, memo, occurred_at, local_date, fixed_id)
         VALUES ($1, 'expense', $2, $3, $4, $5, $6, $7)`,
        [userId, categoryId, d.item.amount, d.item.name, kstDateTime(d.date, '09:00'), d.date, d.item.id],
      );
    });
  }
}

/**
 * fixed_id 가 생기기 전에 만들어진 고정 지출 기록에 그 표시를 붙인다 (db:init 의 시드 단계에서 한 번씩 돈다. 여러 번 돌려도 같다).
 * 그 항목이 그 날짜에 만든 기록이고 메모(지출명)·금액이 그대로인 것만 잇는다. 이름이나 금액을 고친 뒤의 옛 기록은 건드리지 않는다.
 */
export async function linkFixedRecords(db: Db): Promise<number> {
  const rows = await query(
    db,
    `UPDATE money.records r SET fixed_id = f.id
       FROM money.fixed_expense_runs u
       JOIN money.fixed_expenses f ON f.id = u.fixed_id
       JOIN money.categories c ON c.user_id = f.user_id AND c.is_fixed
      WHERE r.fixed_id IS NULL AND r.user_id = f.user_id AND r.category_id = c.id AND r.kind = 'expense'
        AND r.local_date = u.due_date AND r.memo = f.name AND r.amount = f.amount
      RETURNING r.id`,
  );
  return rows.length;
}

/**
 * 그 달에 고정 지출이 있는 날 (달력에 점으로 찍는다).
 *  - 이미 지출로 기록한 것: 기록한 그날 (나중에 날짜를 바꿔도 지난 점은 옮겨 가지 않는다).
 *  - 아직 오지 않은 날: 그 달의 그날. 금액은 그날이 되어야 합계에 들어간다.
 * 등록하기 전의 달은 빠진다.
 */
export async function fixedSchedule(db: Db, userId: string, month: string, today: string): Promise<Array<{ date: string; name: string }>> {
  const items = await listFixed(db, userId);
  if (items.length === 0) return [];
  const runs = new Map(
    (
      await query<{ fixed_id: number; due_date: string }>(
        db,
        `SELECT r.fixed_id, r.due_date FROM money.fixed_expense_runs r JOIN money.fixed_expenses f ON f.id = r.fixed_id WHERE f.user_id = $1 AND r.month = $2`,
        [userId, month],
      )
    ).map((r) => [r.fixed_id, r.due_date]),
  );
  const schedule: Array<{ date: string; name: string }> = [];
  for (const item of items) {
    const ran = runs.get(item.id);
    const date = ran ?? dueDateIn(month, item.day_of_month);
    if (!ran && (date < item.starts_on || date <= today)) continue;
    schedule.push({ date, name: item.name });
  }
  return schedule.sort((a, b) => a.date.localeCompare(b.date));
}
