/**
 * 영양 계산
 *  - 섭취 매크로(g) = 섭취 g / 100 × 100g당 값  (소수 첫째 자리 반올림)
 *  - kcal = 탄수화물 g × 4 + 단백질 g × 4 + 지방 g × 9  (반올림된 매크로 기준)
 *  - 100g당 열량을 따로 아는 음식(영양성분표의 표기 열량, 술)은 그 값으로 계산한다: kcal = 섭취 g / 100 × 100g당 kcal
 *    (4·4·9 공식은 알코올(1g = 7kcal)을 세지 못하고, 식이섬유·당알코올이 많으면 표기 열량과 어긋난다)
 *
 *  - 먹은 양을 g 이 아니라 "제공량 × 개수"로 적은 음식(영양성분표에 g 이 없을 때)은
 *    섭취 매크로 = 개수 × 제공량 1개의 값, kcal = 개수 × 제공량 1개의 표기 열량 (없으면 4·4·9)
 *
 * DB 의 GENERATED 컬럼(meal_items.carbs_g/.../kcal)과 "완전히 같은 값"이 나오도록
 * 부동소수점 대신 0.1 단위 정수 연산으로 계산한다.
 *   g(0.1 단위) = G/10, 100g당(0.1 단위) = P/10  →  섭취량 = G×P / 10000
 *   0.1 단위 반올림 = floor((G×P + 500) / 1000) / 10   (PostgreSQL round() 와 동일: half away from zero, 양수)
 */

export const CATEGORIES = [
  '한식',
  '중식',
  '일식',
  '양식',
  '분식',
  '아시안',
  '패스트푸드',
  '샐러드/건강식',
  '디저트/간식',
  '음료',
  '기타',
] as const;
export type Category = (typeof CATEGORIES)[number];

export const MAX_GRAMS = 5000;

export interface Per100g {
  carbs: number;
  protein: number;
  fat: number;
  /**
   * 100g당 열량(kcal)을 따로 아는 경우: 영양성분표의 표기 열량, 술처럼 탄·단·지 밖의 열량이 있는 음식.
   * 없으면(null / 생략) 탄×4 + 단×4 + 지×9 로 계산한다.
   */
  kcal?: number | null;
}

/** 100g당 열량의 상한 (순수한 지방이 900kcal. 표의 반올림 여유를 둔다) */
export const MAX_KCAL_PER_100 = 950;
/** 알코올 1g 의 열량, 알코올의 밀도(g/ml) */
export const KCAL_PER_G_ALCOHOL = 7;
export const ALCOHOL_G_PER_ML = 0.789;

export interface MacroTotals {
  carbs_g: number;
  protein_g: number;
  fat_g: number;
  kcal: number;
}

/** 표시용 소수 첫째 자리 반올림 (부동소수점 오차 보정) */
export function round1(x: number): number {
  return Math.round((x + Number.EPSILON) * 10) / 10;
}

/** 0.1 단위 정수 (입력값 정규화) */
export function toTenths(x: number): number {
  return Math.round((x + (x >= 0 ? Number.EPSILON : -Number.EPSILON)) * 10);
}

/** 섭취 g 과 100g당 값으로 섭취 매크로 g (0.1 단위, 정수 연산) */
function macroTenths(grams: number, per100: number): number {
  const G = toTenths(grams);
  const P = toTenths(per100);
  return Math.floor((G * P + 500) / 1000);
}

/** 음식 1개의 실제 섭취량. g 미입력이면 모두 null */
export function itemNutrition(grams: number | null, per100: Per100g): MacroTotals | null {
  if (grams === null) return null;
  const c = macroTenths(grams, per100.carbs);
  const p = macroTenths(grams, per100.protein);
  const f = macroTenths(grams, per100.fat);
  return {
    carbs_g: c / 10,
    protein_g: p / 10,
    fat_g: f / 10,
    kcal: kcalTenths(grams, per100, c, p, f) / 10,
  };
}

/** 음식 1개의 kcal (0.1 단위 정수). 100g당 열량을 따로 알면 그 값으로, 아니면 4·4·9 */
function kcalTenths(grams: number, per100: Per100g, c: number, p: number, f: number): number {
  return per100.kcal === null || per100.kcal === undefined ? c * 4 + p * 4 + f * 9 : macroTenths(grams, per100.kcal);
}

/** 제공량 1개(1회 제공량, 1개, 1인분 …)에 든 값. g 을 모르는 영양성분표의 숫자 그대로 */
export interface PerServing {
  carbs: number;
  protein: number;
  fat: number;
  /** 표에 적힌 열량. 없으면(null / 생략) 4·4·9 로 계산한다 */
  kcal?: number | null;
}

export const MAX_SERVINGS = 99;
/** 제공량 1개에 든 영양소 g / 열량 kcal 의 상한 (한 끼 분량을 넉넉히 넘는 값. 잘못 읽은 숫자를 거른다) */
export const MAX_PER_SERVING_G = 2000;
export const MAX_PER_SERVING_KCAL = 9999;

/** 개수(0.1 단위) × 제공량 1개의 값(0.1 단위) → 0.1 단위 정수. PostgreSQL round(servings × per, 1) 과 같다 */
function servingTenths(servings: number, per: number): number {
  return Math.floor((toTenths(servings) * toTenths(per) + 5) / 10);
}

/** 제공량 단위로 적은 음식 1개의 실제 섭취량 */
export function servingNutrition(servings: number, per: PerServing): MacroTotals {
  const c = servingTenths(servings, per.carbs);
  const p = servingTenths(servings, per.protein);
  const f = servingTenths(servings, per.fat);
  const k = per.kcal === null || per.kcal === undefined ? c * 4 + p * 4 + f * 9 : servingTenths(servings, per.kcal);
  return { carbs_g: c / 10, protein_g: p / 10, fat_g: f / 10, kcal: k / 10 };
}

export function normalizePerServing(v: PerServing): PerServing {
  return {
    carbs: Math.max(0, toTenths(v.carbs)) / 10,
    protein: Math.max(0, toTenths(v.protein)) / 10,
    fat: Math.max(0, toTenths(v.fat)) / 10,
    ...(v.kcal === null || v.kcal === undefined ? {} : { kcal: Math.max(0, toTenths(v.kcal)) / 10 }),
  };
}

export function isValidPerServing(v: PerServing): boolean {
  if ([v.carbs, v.protein, v.fat].some((x) => !Number.isFinite(x) || x < 0 || x > MAX_PER_SERVING_G)) return false;
  return v.kcal === null || v.kcal === undefined || (Number.isFinite(v.kcal) && v.kcal >= 0 && v.kcal <= MAX_PER_SERVING_KCAL);
}

/**
 * 100g당 탄수화물 + 단백질 + 지방 합계의 상한.
 * 물리적으로는 100g 을 넘을 수 없지만, 영양성분표는 값을 반올림해 적기 때문에 표의 숫자를 그대로 옮기면
 * 조금 넘는 일이 있다 (예: 1봉지 18.5g 에 탄 14 + 단 2 + 지 2.6 = 18.6g → 100g당 100.6g).
 * 표에 적힌 값을 고치지 않고 담을 수 있게 5g 의 여유를 둔다. (DB 의 meal_items_macro_sum 과 같은 값)
 * AI 가 음식을 보고 추정한 값에는 이 여유를 주지 않는다 (foodAnalysis: 100 초과면 다시 시킨다).
 */
export const MAX_MACRO_SUM_PER_100 = 105;

/** 100g당 값 정규화: 0.1 단위 반올림, 음수 금지. 따로 아는 열량(kcal)이 있으면 그것도 함께 */
export function normalizePer100(v: Per100g): Per100g {
  return {
    carbs: Math.max(0, toTenths(v.carbs)) / 10,
    protein: Math.max(0, toTenths(v.protein)) / 10,
    fat: Math.max(0, toTenths(v.fat)) / 10,
    ...(v.kcal === null || v.kcal === undefined ? {} : { kcal: Math.max(0, toTenths(v.kcal)) / 10 }),
  };
}

export function isValidPer100(v: Per100g): boolean {
  const vals = [v.carbs, v.protein, v.fat];
  if (vals.some((x) => !Number.isFinite(x) || x < 0)) return false;
  if (v.kcal !== null && v.kcal !== undefined && (!Number.isFinite(v.kcal) || v.kcal < 0 || v.kcal > MAX_KCAL_PER_100)) return false;
  return toTenths(v.carbs) + toTenths(v.protein) + toTenths(v.fat) <= MAX_MACRO_SUM_PER_100 * 10;
}

// -----------------------------------------------------------------------------
// BMR / TDEE / 목표 칼로리
// -----------------------------------------------------------------------------
export type Sex = 'male' | 'female';
export type ActivityLevel = 'sedentary' | 'light' | 'moderate' | 'active' | 'very_active';
export type GoalType = 'lose' | 'maintain' | 'gain';

export const ACTIVITY_FACTORS: Record<ActivityLevel, number> = {
  sedentary: 1.2,
  light: 1.375,
  moderate: 1.55,
  active: 1.725,
  very_active: 1.9,
};

/** 감량 시 TDEE 에서 빼는 기본값 / 증량 시 더하는 기본값 */
export const LOSE_DEFICIT_KCAL = 500;
export const GAIN_SURPLUS_KCAL = 300;

/** Mifflin-St Jeor */
export function bmrMifflin(input: { sex: Sex; weightKg: number; heightCm: number; age: number }): number {
  const base = 10 * input.weightKg + 6.25 * input.heightCm - 5 * input.age;
  return input.sex === 'male' ? base + 5 : base - 161;
}

export function tdee(bmr: number, activity: ActivityLevel): number {
  return bmr * ACTIVITY_FACTORS[activity];
}

/** 최소 목표 칼로리: 여성 1,200 / 남성 1,500 이상, 그리고 BMR 이상 */
export function minTargetKcal(sex: Sex, bmr: number): number {
  return Math.max(sex === 'female' ? 1200 : 1500, Math.ceil(bmr));
}

/** 초기 목표 칼로리 (10kcal 단위 반올림, 최소값 보장) */
export function initialTargetKcal(input: { sex: Sex; bmr: number; tdee: number; goal: GoalType }): number {
  let raw = input.tdee;
  if (input.goal === 'lose') raw -= LOSE_DEFICIT_KCAL;
  if (input.goal === 'gain') raw += GAIN_SURPLUS_KCAL;
  const rounded = Math.round(raw / 10) * 10;
  return Math.min(6000, Math.max(minTargetKcal(input.sex, input.bmr), rounded));
}

export function bmi(weightKg: number, heightCm: number): number {
  const m = heightCm / 100;
  return round1(weightKg / (m * m));
}

export interface MacroRatio {
  carbs: number;
  protein: number;
  fat: number;
}

/** 목표 kcal 과 비율(%)로 목표 g */
export function macroTargetGrams(targetKcal: number, ratio: MacroRatio): { carbs_g: number; protein_g: number; fat_g: number } {
  return {
    carbs_g: round1((targetKcal * ratio.carbs) / 100 / 4),
    protein_g: round1((targetKcal * ratio.protein) / 100 / 4),
    fat_g: round1((targetKcal * ratio.fat) / 100 / 9),
  };
}

/** 실제 섭취 g → kcal 기준 비율(%) */
export function macroKcalRatio(t: { carbs_g: number; protein_g: number; fat_g: number }): MacroRatio | null {
  const c = t.carbs_g * 4;
  const p = t.protein_g * 4;
  const f = t.fat_g * 9;
  const total = c + p + f;
  if (total <= 0) return null;
  return { carbs: round1((c / total) * 100), protein: round1((p / total) * 100), fat: round1((f / total) * 100) };
}
