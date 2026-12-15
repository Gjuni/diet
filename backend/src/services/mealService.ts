import { query, queryOne, type Db } from '../db.js';
import { badRequest } from '../lib/errors.js';
import { MAX_SERVINGS, isValidPer100, isValidPerServing, normalizePer100, normalizePerServing, type Category, type Per100g, type PerServing } from '../lib/nutrition.js';
import { toKstIso, toKstTime, type MealSlot } from '../lib/time.js';
import { COACH_COLUMNS, mealCoachView, type CoachColumns } from './mealCoachView.js';

export interface MealRow extends CoachColumns {
  id: string;
  user_id: string;
  eaten_at: Date;
  local_date: string;
  meal_slot: MealSlot;
  source: 'ai' | 'manual';
  created_at: Date;
}

const MEAL_COLUMNS = `id, user_id, eaten_at, local_date, meal_slot, source, created_at, ${COACH_COLUMNS}`;

export interface MealItemRow {
  id: string;
  meal_id: string;
  position: number;
  name: string;
  category: Category;
  grams: number | null;
  grams_source: 'ai' | 'user' | null;
  grams_confidence: 'high' | 'medium' | 'low' | null;
  carbs_per_100g: number;
  protein_per_100g: number;
  fat_per_100g: number;
  kcal_per_100g: number | null;
  /** 먹은 양의 단위: g(grams × 100g당 값) 또는 serving(servings × 제공량 1개의 값. g 이 없는 영양성분표) */
  amount_unit: 'g' | 'serving';
  servings: number | null;
  serving_name: string | null;
  carbs_per_serving: number | null;
  protein_per_serving: number | null;
  fat_per_serving: number | null;
  kcal_per_serving: number | null;
  note: string | null;
  carbs_g: number | null;
  protein_g: number | null;
  fat_g: number | null;
  kcal: number | null;
  created_at: Date;
}

/** 먹은 양: g 단위면 grams + per_100g, 제공량 단위면 servings + per_serving */
export interface ItemAmount {
  amount_unit?: 'g' | 'serving';
  grams?: number | null;
  grams_source?: 'ai' | 'user' | null;
  per_100g?: Per100g;
  servings?: number | null;
  serving_name?: string | null;
  per_serving?: PerServing | null;
}

export interface NewItem extends ItemAmount {
  name: string;
  category: Category;
  grams_confidence?: 'high' | 'medium' | 'low' | null;
  note?: string | null;
  ai_raw?: Record<string, unknown> | null;
}

const ITEM_COLUMN_NAMES = [
  'id', 'meal_id', 'position', 'name', 'category', 'grams', 'grams_source', 'grams_confidence',
  'carbs_per_100g', 'protein_per_100g', 'fat_per_100g', 'kcal_per_100g',
  'amount_unit', 'servings', 'serving_name', 'carbs_per_serving', 'protein_per_serving', 'fat_per_serving', 'kcal_per_serving',
  'note', 'carbs_g', 'protein_g', 'fat_g', 'kcal', 'created_at',
] as const;
export const ITEM_COLUMNS = ITEM_COLUMN_NAMES.join(', ');

export function serializeItem(r: MealItemRow) {
  return {
    id: r.id,
    meal_id: r.meal_id,
    name: r.name,
    category: r.category,
    amount_unit: r.amount_unit,
    grams: r.grams,
    grams_source: r.grams_source,
    grams_confidence: r.grams_confidence,
    /** g 미입력 → "g 입력 필요" 배지, 일일 합계에서 제외. 제공량 단위는 g 이 없는 것이 정상이다 */
    needs_grams: r.amount_unit === 'g' && r.grams === null,
    /** kcal: 100g당 열량을 따로 아는 경우(표기 열량, 술). null 이면 탄·단·지로 계산한 값을 쓴다 */
    per_100g: { carbs: r.carbs_per_100g, protein: r.protein_per_100g, fat: r.fat_per_100g, kcal: r.kcal_per_100g },
    /** 제공량 단위일 때: 몇 개를 먹었는지, 제공량의 이름("1회 제공량", "1개"), 제공량 1개의 값 */
    servings: r.servings,
    serving_name: r.serving_name,
    per_serving:
      r.amount_unit === 'serving'
        ? { carbs: r.carbs_per_serving ?? 0, protein: r.protein_per_serving ?? 0, fat: r.fat_per_serving ?? 0, kcal: r.kcal_per_serving }
        : null,
    carbs_g: r.carbs_g,
    protein_g: r.protein_g,
    fat_g: r.fat_g,
    kcal: r.kcal,
    note: r.note,
  };
}

/**
 * 끼니 한 건의 합계. 하루 합계(v_daily_nutrition)와 같은 규칙: 먹은 양(g)을 적지 않은 음식은 값이 없어 빠진다.
 * 음식마다 값이 0.1 단위라서 10배 한 정수로 더한다 (부동소수점 오차가 끼지 않게).
 */
export function mealTotals(items: Pick<MealItemRow, 'carbs_g' | 'protein_g' | 'fat_g' | 'kcal'>[]) {
  const sum = (pick: (i: (typeof items)[number]) => number | null) => items.reduce((a, i) => a + Math.round((pick(i) ?? 0) * 10), 0) / 10;
  return {
    carbs_g: sum((i) => i.carbs_g),
    protein_g: sum((i) => i.protein_g),
    fat_g: sum((i) => i.fat_g),
    kcal: sum((i) => i.kcal),
  };
}

export function serializeMeal(m: MealRow, items: MealItemRow[]) {
  const sorted = [...items].sort((a, b) => a.position - b.position || a.created_at.getTime() - b.created_at.getTime());
  return {
    id: m.id,
    eaten_at: m.eaten_at.toISOString(),
    eaten_at_kst: toKstIso(m.eaten_at),
    time_kst: toKstTime(m.eaten_at).slice(0, 5),
    local_date: m.local_date,
    meal_slot: m.meal_slot,
    source: m.source,
    /** 코치의 한마디 (없으면 null). status 가 pending 이면 만드는 중이다 */
    coach: mealCoachView(m),
    items: sorted.map(serializeItem),
    /** 이 끼니에 든 음식들의 탄·단·지·kcal 합계 */
    totals: mealTotals(sorted),
  };
}

async function itemsFor(db: Db, mealIds: string[]): Promise<MealItemRow[]> {
  if (mealIds.length === 0) return [];
  return query<MealItemRow>(db, `SELECT ${ITEM_COLUMNS} FROM meal_items WHERE meal_id = ANY($1::uuid[])`, [mealIds]);
}

export async function loadMealsForDate(db: Db, userId: string, date: string) {
  const meals = await query<MealRow>(
    db,
    `SELECT ${MEAL_COLUMNS} FROM meals
      WHERE user_id = $1 AND local_date = $2 ORDER BY eaten_at, created_at`,
    [userId, date],
  );
  const items = await itemsFor(
    db,
    meals.map((m) => m.id),
  );
  return meals.map((m) =>
    serializeMeal(
      m,
      items.filter((i) => i.meal_id === m.id),
    ),
  );
}

/** 본인 식사만 조회 (남의 식사는 404 로 취급해 존재 여부도 숨긴다) */
export async function findOwnMeal(db: Db, userId: string, mealId: string, forUpdate = false): Promise<MealRow | null> {
  return queryOne<MealRow>(
    db,
    `SELECT ${MEAL_COLUMNS} FROM meals
      WHERE id = $1 AND user_id = $2 ${forUpdate ? 'FOR UPDATE' : ''}`,
    [mealId, userId],
  );
}

export async function loadMeal(db: Db, meal: MealRow) {
  return serializeMeal(meal, await itemsFor(db, [meal.id]));
}

/**
 * 같은 시각(분까지 같은)의 다른 식사. 있으면 그 칸으로 합친다 (한 시각에 식사 칸은 하나).
 * 여러 개면 먼저 만든 것을 고른다. exceptId 는 지금 옮기고 있는 식사 자신.
 */
export async function findMealAtSameMinute(db: Db, userId: string, eatenAt: Date, exceptId: string): Promise<MealRow | null> {
  return queryOne<MealRow>(
    db,
    `SELECT ${MEAL_COLUMNS} FROM meals
      WHERE user_id = $1 AND id <> $3
        AND date_trunc('minute', eaten_at) = date_trunc('minute', $2::timestamptz)
      ORDER BY created_at, id LIMIT 1 FOR UPDATE`,
    [userId, eatenAt, exceptId],
  );
}

/** fromId 의 음식을 intoId 의 음식 뒤에 순서대로 붙이고, 비게 된 fromId 를 지운다 */
export async function mergeMeals(db: Db, fromId: string, intoId: string): Promise<void> {
  await query(
    db,
    `UPDATE meal_items
        SET meal_id = $2,
            position = position + (SELECT coalesce(max(position) + 1, 0) FROM meal_items WHERE meal_id = $2)
      WHERE meal_id = $1`,
    [fromId, intoId],
  );
  await query(db, `DELETE FROM meals WHERE id = $1`, [fromId]);
}

export async function findOwnItem(db: Db, userId: string, itemId: string) {
  return queryOne<MealItemRow & { local_date: string; user_id: string }>(
    db,
    `SELECT ${ITEM_COLUMN_NAMES.map((c) => `mi.${c}`).join(', ')}, m.local_date, m.user_id
       FROM meal_items mi JOIN meals m ON m.id = mi.meal_id
      WHERE mi.id = $1 AND m.user_id = $2
      FOR UPDATE OF mi`,
    [itemId, userId],
  );
}

export function preparePer100(v: Per100g): Per100g {
  const n = normalizePer100(v);
  if (!isValidPer100(n)) {
    throw badRequest('100g당 영양값이 맞지 않습니다 (탄수화물·단백질·지방의 합은 100g, 열량은 950kcal 을 넘을 수 없습니다).', 'INVALID_MACROS');
  }
  return n;
}

/** 제공량의 이름: 12자 이하, 줄바꿈·제어문자 없이 (표에서 읽은 말이라 그대로 믿지 않는다) */
export function cleanServingName(name: string | null | undefined): string | null {
  const s = Array.from(name ?? '')
    .map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch))
    .join('')
    .split(' ')
    .filter(Boolean)
    .join(' ');
  return Array.from(s).slice(0, 12).join('').trim() || null;
}

/** meal_items 에 담을 먹은 양·영양값 (두 단위 가운데 하나만 채운다) */
export interface AmountColumns {
  amount_unit: 'g' | 'serving';
  grams: number | null;
  grams_source: 'ai' | 'user' | null;
  carbs_per_100g: number;
  protein_per_100g: number;
  fat_per_100g: number;
  kcal_per_100g: number | null;
  servings: number | null;
  serving_name: string | null;
  carbs_per_serving: number | null;
  protein_per_serving: number | null;
  fat_per_serving: number | null;
  kcal_per_serving: number | null;
}

/**
 * 먹은 양을 검증하고 DB 컬럼 값으로 바꾼다.
 *  - g 단위: grams(없어도 된다 → "g 입력 필요") + 100g당 값
 *  - 제공량 단위: 개수 + 제공량 1개의 값. g 과 100g당 값은 비운다 (지어내지 않는다)
 * defaultSource: g 을 적었는데 출처가 없을 때 쓸 값
 */
export function prepareAmount(it: ItemAmount, defaultSource: 'ai' | 'user'): AmountColumns {
  if (it.amount_unit === 'serving') {
    const servings = typeof it.servings === 'number' ? Math.round(it.servings * 10) / 10 : NaN;
    if (!(servings > 0 && servings <= MAX_SERVINGS)) throw badRequest(`먹은 개수는 0보다 크고 ${MAX_SERVINGS} 이하여야 합니다.`, 'INVALID_SERVINGS');
    if (!it.per_serving) throw badRequest('제공량 1개의 영양값을 입력해 주세요.', 'INVALID_MACROS');
    const per = normalizePerServing(it.per_serving);
    if (!isValidPerServing(per)) throw badRequest('제공량 1개의 영양값이 맞지 않습니다.', 'INVALID_MACROS');
    return {
      amount_unit: 'serving',
      grams: null,
      grams_source: null,
      carbs_per_100g: 0,
      protein_per_100g: 0,
      fat_per_100g: 0,
      kcal_per_100g: null,
      servings,
      serving_name: cleanServingName(it.serving_name) ?? '1인분',
      carbs_per_serving: per.carbs,
      protein_per_serving: per.protein,
      fat_per_serving: per.fat,
      kcal_per_serving: per.kcal ?? null,
    };
  }
  if (!it.per_100g) throw badRequest('100g당 영양값을 입력해 주세요.', 'INVALID_MACROS');
  const per = preparePer100(it.per_100g);
  const grams = it.grams === null || it.grams === undefined ? null : Math.round(it.grams * 10) / 10;
  return {
    amount_unit: 'g',
    grams,
    grams_source: grams === null ? null : (it.grams_source ?? defaultSource),
    carbs_per_100g: per.carbs,
    protein_per_100g: per.protein,
    fat_per_100g: per.fat,
    kcal_per_100g: per.kcal ?? null,
    servings: null,
    serving_name: null,
    carbs_per_serving: null,
    protein_per_serving: null,
    fat_per_serving: null,
    kcal_per_serving: null,
  };
}

/** AmountColumns 를 UPDATE / INSERT 에 넣는 순서 */
export const AMOUNT_COLUMN_NAMES = [
  'amount_unit', 'grams', 'grams_source', 'carbs_per_100g', 'protein_per_100g', 'fat_per_100g', 'kcal_per_100g',
  'servings', 'serving_name', 'carbs_per_serving', 'protein_per_serving', 'fat_per_serving', 'kcal_per_serving',
] as const;
export const amountValues = (a: AmountColumns): unknown[] => AMOUNT_COLUMN_NAMES.map((k) => a[k]);

export async function insertItems(db: Db, mealId: string, items: NewItem[], mealSource: 'ai' | 'manual') {
  let pos = 0;
  for (const it of items) {
    const amount = prepareAmount(it, mealSource === 'ai' ? 'ai' : 'user');
    const head = [mealId, pos++, it.name.trim(), it.category, it.grams_confidence ?? null, it.note?.trim() || null, it.ai_raw ? JSON.stringify(it.ai_raw) : null];
    await query(
      db,
      `INSERT INTO meal_items (meal_id, position, name, category, grams_confidence, note, ai_raw, ${AMOUNT_COLUMN_NAMES.join(', ')})
       VALUES (${[...head, ...AMOUNT_COLUMN_NAMES].map((_, i) => `$${i + 1}`).join(', ')})`,
      [...head, ...amountValues(amount)],
    );
  }
}

export interface DayTotalsRow {
  meal_count: number;
  item_count: number;
  items_missing_grams: number;
  carbs_g: number;
  protein_g: number;
  fat_g: number;
  kcal: number;
}

export async function dayTotals(db: Db, userId: string, date: string): Promise<DayTotalsRow> {
  const row = await queryOne<DayTotalsRow>(
    db,
    `SELECT meal_count, item_count, items_missing_grams, carbs_g, protein_g, fat_g, kcal
       FROM v_daily_nutrition WHERE user_id = $1 AND local_date = $2`,
    [userId, date],
  );
  return row ?? { meal_count: 0, item_count: 0, items_missing_grams: 0, carbs_g: 0, protein_g: 0, fat_g: 0, kcal: 0 };
}
