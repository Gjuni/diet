import { query, type Db } from '../db.js';
import { isValidPer100, itemNutrition, normalizePer100, normalizePerServing, servingNutrition, type Category } from '../lib/nutrition.js';
import { clock, toKstDate } from '../lib/time.js';
import type { AnalyzedItem } from './foodAnalysis.js';
import { nameKey } from './foodDb.js';

/**
 * 이름으로 찾기: 전에 기록한 같은 이름의 음식 (반드시 그 사용자의 기록만).
 *
 * 사용자가 음식 이름을 직접 적었을 때만 쓴다 (routes/meals.ts 의 이름으로 영양값 찾기).
 * 사진 분석에는 쓰지 않는다: 사진에 무엇이 얼마나 있는지는 그 사진에서만 읽는다. 전에 먹은 음식·양을 사진 분석에 넣었더니
 * 사진에 없는 밥이 전에 기록한 제품 이름과 그날 적은 양으로 나왔다 (docs/DECISIONS.md 52).
 */
const DAYS = 180;
const num = (v: number | string | null): number | null => (v === null ? null : Number(v));

interface PastRow {
  name: string;
  category: Category;
  amount_unit: 'g' | 'serving';
  grams: number | string | null;
  servings: number | string | null;
  serving_name: string | null;
  carbs: number | string;
  protein: number | string;
  fat: number | string;
  kcal: number | string | null;
  s_carbs: number | string | null;
  s_protein: number | string | null;
  s_fat: number | string | null;
  s_kcal: number | string | null;
}

/**
 * 이 사용자가 전에 기록한 같은 이름의 음식 가운데 가장 최근 것을 그때의 값 그대로 돌려준다. 없으면 null.
 * 추정한 값이든 고친 값이든 가리지 않는다: 사용자가 그 이름으로 저장한 값이고, 같은 음식은 같은 값으로 적히는 편이 낫다.
 * 먹은 양은 지금 적어 둔 양(grams, 같은 단위의 count)이 있으면 그것을, 없으면 그때의 양을 쓴다.
 */
export async function findPastFood(db: Db, userId: string, input: { name: string; unit?: string | null; count?: number | null; grams?: number | null }): Promise<AnalyzedItem | null> {
  const key = nameKey(input.name);
  if (key.length < 2) return null;
  const rows = await query<PastRow>(
    db,
    `SELECT mi.name, mi.category, mi.amount_unit, mi.grams, mi.servings, mi.serving_name,
            mi.carbs_per_100g AS carbs, mi.protein_per_100g AS protein, mi.fat_per_100g AS fat, mi.kcal_per_100g AS kcal,
            mi.carbs_per_serving AS s_carbs, mi.protein_per_serving AS s_protein, mi.fat_per_serving AS s_fat, mi.kcal_per_serving AS s_kcal
       FROM meals m JOIN meal_items mi ON mi.meal_id = m.id
      WHERE m.user_id = $1 AND m.local_date >= $2
      ORDER BY m.eaten_at DESC, mi.position
      LIMIT 600`,
    [userId, toKstDate(new Date(clock.now().getTime() - DAYS * 86_400_000))],
  );
  const r = rows.find((x) => nameKey(x.name) === key);
  if (!r) return null;
  const base = { name: r.name, category: r.category, grams_confidence: 'high' as const, macros_estimated: false, note: null, from_label: false, label: null, db: null, verify: null, mine: true, ai_raw: { name: r.name } };
  if (r.amount_unit === 'serving') {
    const per = normalizePerServing({ carbs: num(r.s_carbs) ?? 0, protein: num(r.s_protein) ?? 0, fat: num(r.s_fat) ?? 0, kcal: num(r.s_kcal) });
    const name = r.serving_name ?? '1인분';
    // 지금 세고 있는 단위가 그때와 같으면(1개 ↔ 개) 지금의 개수를 쓴다
    const count = input.unit && input.count && input.count > 0 && name === `1${input.unit}` ? input.count : (num(r.servings) ?? 1);
    return { ...base, amount_unit: 'serving', estimated_grams: null, per_100g: { carbs: 0, protein: 0, fat: 0 }, serving: { name, count, per }, nutrition: servingNutrition(count, per) };
  }
  const per100 = normalizePer100({ carbs: Number(r.carbs), protein: Number(r.protein), fat: Number(r.fat), kcal: num(r.kcal) });
  const grams = input.grams && input.grams > 0 && !input.unit ? input.grams : num(r.grams);
  if (!isValidPer100(per100) || grams === null) return null;
  return { ...base, amount_unit: 'g', estimated_grams: grams, per_100g: per100, serving: null, nutrition: itemNutrition(grams, per100) };
}
