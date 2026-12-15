/**
 * 영양 계산 (백엔드 src/lib/nutrition.ts 와 같은 규칙 — 화면 미리보기용)
 *  - 섭취 매크로 = g / 100 × 100g당 값, 소수 첫째 자리 반올림 (DB GENERATED 컬럼과 동일한 정수 연산)
 *  - kcal = 탄수화물 g × 4 + 단백질 g × 4 + 지방 g × 9
 *  - 100g당 열량을 따로 아는 음식(영양성분표의 표기 열량, 술)은 kcal = g / 100 × 100g당 kcal
 */
import type { Per100g, PerServing } from '../api/types';

const tenths = (x: number) => Math.round((x + (x >= 0 ? Number.EPSILON : -Number.EPSILON)) * 10);
const macroTenths = (grams: number, per100: number) => Math.floor((tenths(grams) * tenths(per100) + 500) / 1000);

export interface Macros {
  carbs_g: number;
  protein_g: number;
  fat_g: number;
  kcal: number;
}

export function itemNutrition(grams: number | null, per100: Per100g): Macros | null {
  if (grams === null || !Number.isFinite(grams) || grams <= 0) return null;
  const c = macroTenths(grams, per100.carbs);
  const p = macroTenths(grams, per100.protein);
  const f = macroTenths(grams, per100.fat);
  const k = per100.kcal === null || per100.kcal === undefined ? c * 4 + p * 4 + f * 9 : macroTenths(grams, per100.kcal);
  return { carbs_g: c / 10, protein_g: p / 10, fat_g: f / 10, kcal: k / 10 };
}

/** 제공량 단위의 상한 (백엔드와 같은 값) */
export const MAX_SERVINGS = 99;
export const MAX_PER_SERVING_G = 2000;
export const MAX_PER_SERVING_KCAL = 9999;

const servingTenths = (servings: number, per: number) => Math.floor((tenths(servings) * tenths(per) + 5) / 10);

/** 제공량 단위로 적은 음식의 섭취량 = 개수 × 제공량 1개의 값 (서버·DB 와 같은 정수 연산) */
export function servingNutrition(servings: number | null, per: PerServing): Macros | null {
  if (servings === null || !Number.isFinite(servings) || servings <= 0) return null;
  const c = servingTenths(servings, per.carbs);
  const p = servingTenths(servings, per.protein);
  const f = servingTenths(servings, per.fat);
  const k = per.kcal === null || per.kcal === undefined ? c * 4 + p * 4 + f * 9 : servingTenths(servings, per.kcal);
  return { carbs_g: c / 10, protein_g: p / 10, fat_g: f / 10, kcal: k / 10 };
}

export function round1(x: number): number {
  return Math.round((x + Number.EPSILON) * 10) / 10;
}

/** 섭취량 기준 입력(총 g) → 100g당 값 */
export function per100FromTotal(totalG: number, grams: number): number {
  if (!grams) return 0;
  return round1((totalG * 100) / grams);
}

/**
 * 100g당 탄 + 단 + 지 합계의 상한 (백엔드 MAX_MACRO_SUM_PER_100 과 같은 값).
 * 영양성분표는 값을 반올림해 적어서 표의 숫자를 그대로 옮기면 100g 을 조금 넘는 일이 있다 → 5g 의 여유.
 */
export const MAX_MACRO_SUM_PER_100 = 105;

/** 100g당 열량의 상한 (백엔드 MAX_KCAL_PER_100 과 같은 값) */
export const MAX_KCAL_PER_100 = 950;

export function per100Valid(v: Per100g): boolean {
  const vals = [v.carbs, v.protein, v.fat];
  return vals.every((x) => Number.isFinite(x) && x >= 0) && tenths(v.carbs) + tenths(v.protein) + tenths(v.fat) <= MAX_MACRO_SUM_PER_100 * 10;
}
