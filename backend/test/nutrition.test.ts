import { describe, expect, it } from 'vitest';
import {
  bmi,
  bmrMifflin,
  initialTargetKcal,
  isValidPer100,
  itemNutrition,
  macroKcalRatio,
  macroTargetGrams,
  minTargetKcal,
  normalizePer100,
  tdee,
} from '../src/lib/nutrition.js';

const JEYUK = { carbs: 8.5, protein: 14.2, fat: 9.8 };

describe('g 변경에 따른 섭취 매크로 / kcal 재계산', () => {
  it('섭취 g / 100 × 100g당 값, kcal = C×4 + P×4 + F×9', () => {
    // DB GENERATED 컬럼 결과와 동일해야 한다 (PostgreSQL 에서 확인한 값)
    expect(itemNutrition(250, JEYUK)).toEqual({ carbs_g: 21.3, protein_g: 35.5, fat_g: 24.5, kcal: 447.7 });
  });

  it('g 을 바꾸면 즉시 다시 계산된다', () => {
    const before = itemNutrition(250, JEYUK)!;
    const after = itemNutrition(300, JEYUK)!;
    expect(after).toEqual({ carbs_g: 25.5, protein_g: 42.6, fat_g: 29.4, kcal: 537 });
    expect(after.kcal).toBeGreaterThan(before.kcal);
    expect(itemNutrition(125, JEYUK)).toEqual({ carbs_g: 10.6, protein_g: 17.8, fat_g: 12.3, kcal: 224.3 });
  });

  it('g 이 null 이면 섭취량도 null', () => {
    expect(itemNutrition(null, JEYUK)).toBeNull();
  });

  it('반올림은 PostgreSQL round() 와 같다 (부동소수점 오차 없음)', () => {
    // 9.2g × 87.5 / 100 = 8.05 → 8.1  (부동소수점으로는 8.049999… 이라 단순 반올림하면 8.0 이 되어 DB 와 어긋난다)
    expect(Math.round(((9.2 * 87.5) / 100) * 10) / 10).toBe(8);
    const carbsOf = (grams: number, per100: number) => itemNutrition(grams, { carbs: per100, protein: 0, fat: 0 })!.carbs_g;
    expect(carbsOf(9.2, 87.5)).toBe(8.1);
    expect(carbsOf(2.8, 87.5)).toBe(2.5);
    expect(carbsOf(50, 0.9)).toBe(0.5); // 0.45 → 0.5
    expect(carbsOf(250, 8.5)).toBe(21.3); // 21.25 → 21.3
    expect(itemNutrition(100, { carbs: 0.1, protein: 0.2, fat: 0.3 })!.kcal).toBe(3.9);
  });

  it('100g당 열량을 따로 알면 그 값으로 계산한다 (영양성분표의 표기 열량, 술)', () => {
    // 표: 1봉지 18.5g 85kcal → 100g당 459.5kcal. 4·4·9 로는 87.4kcal 가 나온다
    const label = { carbs: 75.7, protein: 10.8, fat: 14.1 };
    expect(itemNutrition(18.5, label)!.kcal).toBe(87.4);
    expect(itemNutrition(18.5, { ...label, kcal: 459.5 })).toEqual({ carbs_g: 14, protein_g: 2, fat_g: 2.6, kcal: 85 });
    // 맥주 500ml: 탄·단·지만으로는 68kcal, 알코올을 포함하면 192.5kcal
    expect(itemNutrition(500, { carbs: 3.1, protein: 0.3, fat: 0 })!.kcal).toBe(68);
    expect(itemNutrition(500, { carbs: 3.1, protein: 0.3, fat: 0, kcal: 38.5 })!.kcal).toBe(192.5);
    // null 이면 따로 아는 열량이 없는 것이다
    expect(itemNutrition(250, { ...JEYUK, kcal: null })!.kcal).toBe(447.7);
    expect(isValidPer100({ ...JEYUK, kcal: 950 })).toBe(true);
    expect(isValidPer100({ ...JEYUK, kcal: 951 })).toBe(false);
    expect(normalizePer100({ ...JEYUK, kcal: 459.46 })).toEqual({ ...JEYUK, kcal: 459.5 });
  });
});

describe('100g당 값 검증 / 정규화', () => {
  it('합계가 상한(표의 반올림 여유 포함 105)을 넘거나 음수면 무효', () => {
    expect(isValidPer100({ carbs: 50, protein: 30, fat: 20 })).toBe(true);
    // 영양성분표의 반올림: 1봉지 18.5g 에 탄 14 + 단 2 + 지 2.6 → 100g당 합계 100.6
    expect(isValidPer100({ carbs: 75.7, protein: 10.8, fat: 14.1 })).toBe(true);
    expect(isValidPer100({ carbs: 50, protein: 30, fat: 25 })).toBe(true);
    expect(isValidPer100({ carbs: 50, protein: 30, fat: 25.1 })).toBe(false);
    expect(isValidPer100({ carbs: -1, protein: 30, fat: 20 })).toBe(false);
  });

  it('정규화는 0.1 단위로 반올림만 한다 (값을 깎지 않는다)', () => {
    expect(normalizePer100({ carbs: 33.35, protein: 33.35, fat: 33.3 })).toEqual({ carbs: 33.4, protein: 33.4, fat: 33.3 });
    expect(normalizePer100({ carbs: -3, protein: 10.04, fat: 0 })).toEqual({ carbs: 0, protein: 10, fat: 0 });
  });
});

describe('BMR / TDEE / 목표 칼로리', () => {
  it('Mifflin-St Jeor', () => {
    expect(bmrMifflin({ sex: 'male', weightKg: 80, heightCm: 180, age: 30 })).toBe(1780);
    expect(bmrMifflin({ sex: 'female', weightKg: 60, heightCm: 165, age: 30 })).toBeCloseTo(1320.25);
    expect(tdee(1780, 'moderate')).toBeCloseTo(2759);
  });

  it('감량 목표는 TDEE - 500, 최소값(여 1200 / 남 1500 / BMR) 보장', () => {
    expect(initialTargetKcal({ sex: 'male', bmr: 1780, tdee: 2759, goal: 'lose' })).toBe(2260);
    expect(initialTargetKcal({ sex: 'male', bmr: 1780, tdee: 2759, goal: 'maintain' })).toBe(2760);
    // 좌식 여성: TDEE 1500 - 500 = 1000 → max(1200, BMR 1250) = 1250
    expect(initialTargetKcal({ sex: 'female', bmr: 1250, tdee: 1500, goal: 'lose' })).toBe(1250);
    expect(minTargetKcal('female', 1100)).toBe(1200);
    expect(minTargetKcal('male', 1600.2)).toBe(1601);
  });

  it('BMI, 목표 g, 실제 비율', () => {
    expect(bmi(70, 175)).toBe(22.9);
    expect(macroTargetGrams(2000, { carbs: 40, protein: 30, fat: 30 })).toEqual({ carbs_g: 200, protein_g: 150, fat_g: 66.7 });
    expect(macroKcalRatio({ carbs_g: 100, protein_g: 50, fat_g: 0 })).toEqual({ carbs: 66.7, protein: 33.3, fat: 0 });
    expect(macroKcalRatio({ carbs_g: 0, protein_g: 0, fat_g: 0 })).toBeNull();
  });
});
