import type { Macros } from './dishBias.js';

/**
 * 업체가 낸 메뉴·제품 1개(1회분)의 값. 식약처 자료에서 찾는다 (services/brandMenus.ts, services/foodLookup.ts).
 * 무게와 열량을 사진으로 어림하는 대신 이 값을 쓴다: 빅맥은 223g, 582kcal 이다.
 */
export interface OfficialFood {
  brand: string;
  menu: string;
  /** 1개(1회분)의 무게 g. 모르면 null */
  serving_g: number | null;
  /** 아래는 그 1개(1회분)의 값. 업체가 내지 않은 칸은 null */
  kcal: number;
  carbs: number | null;
  protein: number | null;
  fat: number | null;
  sugar: number | null;
  /** 값의 출처 */
  url: string;
}

/** AI 에 물은 횟수와 토큰 (요청 하나의 합계) */
export interface RunTally {
  attempts: number;
  tokensIn: number | null;
  tokensOut: number | null;
}

/**
 * 업체가 내지 않은 탄수화물·지방(·단백질)을 채운다. 열량과 적혀 있는 값은 건드리지 않는다.
 *   남은 열량 = 열량 − 4·단 − 4·탄 − 9·지 (아는 것만) 을, 그 음식의 비율(own)로 나눈다.
 *   당류는 탄수화물에 들어 있으므로 탄수화물이 그보다 작아지지 않게 한다.
 * own: 사진을 보고 추정한 그 음식의 탄·단·지 (비율만 쓴다). 없으면 일반적인 비율.
 */
export function completeMacros(f: Pick<OfficialFood, 'kcal' | 'protein' | 'carbs' | 'fat' | 'sugar'>, own: Macros | null): Macros {
  const ownKcal = own ? own.carbs * 4 + own.protein * 4 + own.fat * 9 : 0;
  const share = own && ownKcal > 0 ? { c: (own.carbs * 4) / ownKcal, p: (own.protein * 4) / ownKcal, f: (own.fat * 9) / ownKcal } : { c: 0.45, p: 0.15, f: 0.4 };
  const protein = f.protein ?? (f.kcal * share.p) / 4;
  const rest = Math.max(0, f.kcal - protein * 4 - (f.carbs ?? 0) * 4 - (f.fat ?? 0) * 9);
  if (f.carbs !== null && f.fat !== null) return { carbs: f.carbs, protein, fat: f.fat };
  if (f.carbs !== null) return { carbs: f.carbs, protein, fat: rest / 9 };
  if (f.fat !== null) return { carbs: rest / 4, protein, fat: f.fat };
  const both = share.c + share.f;
  const wanted = (rest * (both > 0 ? share.f / both : 0.5)) / 9;
  const most = Math.max(0, (rest - (f.sugar ?? 0) * 4) / 9);
  const fat = Math.min(wanted, most);
  return { carbs: Math.max(0, (rest - fat * 9) / 4), protein, fat };
}
