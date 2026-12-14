import { describe, expect, it } from 'vitest';
import type { AnalyzedItem } from '../../api/types';
import { itemNutrition } from '../../lib/nutrition';
import { applyLabelPick, draftFromAnalysis, draftToPayload, draftTotals, emptyDraft, evaluateDraft, servingCountText } from './ItemEditor';

// 실제 제품의 영양성분표: 총 내용량 74g (18.5g × 4봉지), 1봉지당 85kcal / 총 343kcal
const LABEL_ITEM: AnalyzedItem = {
  name: '영양성분표 식품',
  category: '디저트/간식',
  estimated_grams: 18.5,
  grams_confidence: 'high',
  per_100g: { carbs: 75.7, protein: 10.8, fat: 14.1, kcal: 459.5 },
  note: '1봉지 18.5g, 표기 85kcal',
  from_label: true,
  label: {
    options: [
      { kind: 'serving', name: '1봉지', grams: 18.5, per_100g: { carbs: 75.7, protein: 10.8, fat: 14.1, kcal: 459.5 }, printed: { kcal: 85, carbs_g: 14, protein_g: 2, fat_g: 2.6 } },
      { kind: 'total', name: '총 내용량', grams: 74, per_100g: { carbs: 73, protein: 9.5, fat: 14.9, kcal: 463.5 }, printed: { kcal: 343, carbs_g: 54, protein_g: 7, fat_g: 11 } },
    ],
    per_100: null,
    consistent: true,
  },
  nutrition: { carbs_g: 14, protein_g: 2, fat_g: 2.6, kcal: 85 },
  ai_raw: {},
};
const eaten = (d: ReturnType<typeof emptyDraft>) => {
  const e = evaluateDraft(d);
  return e.per100 ? itemNutrition(e.grams, e.per100) : null;
};

describe('영양성분표에서 먹은 만큼 고르기', () => {
  it('기본은 1봉지: 합계가 표의 1봉지당 숫자와 같다', () => {
    const d = draftFromAnalysis(LABEL_ITEM);
    expect(d.pick).toEqual({ kind: 'serving', count: 1 });
    expect(d.grams).toBe('18.5');
    expect(eaten(d)).toEqual({ carbs_g: 14, protein_g: 2, fat_g: 2.6, kcal: 85 });
  });

  it('봉지 수를 바꾸면 먹은 양이 따라 바뀌고, 전부를 고르면 표의 총 내용량당 숫자가 된다', () => {
    const d = draftFromAnalysis(LABEL_ITEM);
    const two = applyLabelPick(d, 'serving', 2);
    expect(two.grams).toBe('37');
    expect(eaten(two)).toEqual({ carbs_g: 28, protein_g: 4, fat_g: 5.2, kcal: 170 });
    const half = applyLabelPick(d, 'serving', 0.5);
    expect(half.grams).toBe('9.3');
    expect(applyLabelPick(d, 'serving', 0).pick).toEqual({ kind: 'serving', count: 0.5 }); // 반 봉지보다 적게는 직접 g 으로
    const all = applyLabelPick(two, 'total', 1);
    expect(all.grams).toBe('74');
    expect(eaten(all)).toEqual({ carbs_g: 54, protein_g: 7, fat_g: 11, kcal: 343 });
    expect(draftToPayload(all, 'ai')).toMatchObject({ grams: 74, grams_source: 'user', per_100g: { carbs: 73, protein: 9.5, fat: 14.9, kcal: 463.5 } });
  });

  it('분량 이름: 1봉지 × 2 → 2봉지', () => {
    expect(servingCountText('1봉지', 2)).toBe('2봉지');
    expect(servingCountText('1회 제공량', 1.5)).toBe('1.5회 제공량');
    expect(servingCountText('한 컵', 2)).toBe('한 컵 × 2');
  });
});

describe('열량을 따로 적는 칸', () => {
  const base = { ...emptyDraft(), name: '맥주', grams: '500', mode: 'per100' as const };

  it('비워 두면 탄·단·지로 계산하고, 적으면 그 값을 쓴다', () => {
    const blank = { ...base, per100: { carbs: '3.1', protein: '0.3', fat: '0', kcal: '' } };
    expect(evaluateDraft(blank).per100).toEqual({ carbs: 3.1, protein: 0.3, fat: 0 });
    expect(eaten(blank)!.kcal).toBe(68);
    const stated = { ...base, per100: { carbs: '3.1', protein: '0.3', fat: '0', kcal: '38.5' } };
    expect(evaluateDraft(stated).per100).toEqual({ carbs: 3.1, protein: 0.3, fat: 0, kcal: 38.5 });
    expect(eaten(stated)!.kcal).toBe(192.5);
  });

  it('먹은 양 기준으로 적으면 100g당 값으로 바꿔 담는다', () => {
    const d = { ...base, mode: 'total' as const, total: { carbs: '15.5', protein: '1.5', fat: '0', kcal: '190' } };
    expect(evaluateDraft(d).per100).toEqual({ carbs: 3.1, protein: 0.3, fat: 0, kcal: 38 });
    expect(eaten(d)!.kcal).toBe(190);
  });

  it('말이 안 되는 열량은 막는다', () => {
    expect(evaluateDraft({ ...base, per100: { carbs: '1', protein: '1', fat: '1', kcal: '1200' } }).error).toContain('950kcal');
    expect(evaluateDraft({ ...base, per100: { carbs: '1', protein: '1', fat: '1', kcal: '-3' } }).error).toContain('0 이상');
  });
});

describe('식약처 자료에서 찾은 음식', () => {
  // 사진: 김밥 300g 으로 추정, 100g당 값은 자료에서 (140kcal · 탄 20 · 단 4.8 · 지 4.6), 자료의 1인분 230g
  const FOOD_ITEM: AnalyzedItem = {
    name: '김밥',
    category: '분식',
    estimated_grams: 300,
    grams_confidence: 'medium',
    per_100g: { carbs: 20, protein: 4.8, fat: 4.6, kcal: 140 },
    note: null,
    from_label: false,
    label: null,
    db: { name: '김밥', origin: '가정식(분석값)', serving_g: 230, matched: 'name' },
    nutrition: { carbs_g: 60, protein_g: 14.4, fat_g: 13.8, kcal: 420 },
    ai_raw: {},
  };

  it('먹은 양은 사진에서 추정한 값으로 시작하고, 자료의 1인분으로 바꿀 수 있다', () => {
    const d = draftFromAnalysis(FOOD_ITEM);
    expect(d.db).toMatchObject({ name: '김밥', serving_g: 230 });
    expect(d.pick).toBeNull();
    expect(d.grams).toBe('300');
    expect(eaten(d)).toEqual({ carbs_g: 60, protein_g: 14.4, fat_g: 13.8, kcal: 420 });
    const one = applyLabelPick(d, 'serving', 1);
    expect(one.grams).toBe('230');
    expect(eaten(one)!.kcal).toBe(322);
    expect(applyLabelPick(one, 'serving', 1.5).grams).toBe('345');
    expect(servingCountText('1인분', 1.5)).toBe('1.5인분');
    // 저장할 때: 자료의 값(열량 포함)이 그대로 간다. 1인분으로 바꿨으니 먹은 양의 출처는 사용자다
    expect(draftToPayload(d, 'ai')).toMatchObject({ grams: 300, grams_source: 'ai', per_100g: { carbs: 20, protein: 4.8, fat: 4.6, kcal: 140 } });
    expect(draftToPayload(one, 'ai')).toMatchObject({ grams: 230, grams_source: 'user' });
  });

  it('자료에 1인분 무게가 없으면 고르는 버튼은 없다. 자료에서 못 찾은 음식은 출처가 없다', () => {
    const noServing = draftFromAnalysis({ ...FOOD_ITEM, db: { ...FOOD_ITEM.db!, serving_g: null } });
    expect(noServing.db).not.toBeNull();
    expect(noServing.label).toBeNull();
    expect(draftFromAnalysis({ ...FOOD_ITEM, db: null }).db).toBeNull();
  });
});

describe('저장하기 전의 끼니 합계', () => {
  const food = (name: string, grams: string, carbs: string, protein: string, fat: string) => ({
    ...emptyDraft(),
    name,
    grams,
    mode: 'per100' as const,
    per100: { carbs, protein, fat, kcal: '' },
  });
  const rice = food('쌀밥', '400', '32', '2.5', '0.3'); // 128 / 10 / 1.2 → 562.8kcal
  const salad = food('닭가슴살 샐러드', '300', '4', '12', '3'); // 12 / 36 / 9 → 273kcal

  it('음식마다 계산한 값을 더한다 (서버가 저장한 뒤 돌려주는 끼니 합계와 같은 숫자)', () => {
    expect(draftTotals([rice, salad])).toEqual({ carbs_g: 140, protein_g: 46, fat_g: 10.2, kcal: 835.8 });
    // 0.1 단위 값을 여러 번 더해도 오차가 끼지 않는다
    const tenth = food('소스', '10', '1', '1', '1'); // 0.1 / 0.1 / 0.1 → 1.7kcal
    expect(draftTotals([tenth, tenth, tenth])).toEqual({ carbs_g: 0.3, protein_g: 0.3, fat_g: 0.3, kcal: 5.1 });
  });

  it('먹은 양을 적지 않았거나 아직 맞지 않는 음식은 빠진다', () => {
    expect(draftTotals([rice, { ...salad, grams: '' }])).toEqual({ carbs_g: 128, protein_g: 10, fat_g: 1.2, kcal: 562.8 });
    expect(draftTotals([rice, { ...salad, name: '' }, { ...salad, grams: '-5' }])).toEqual({ carbs_g: 128, protein_g: 10, fat_g: 1.2, kcal: 562.8 });
    expect(draftTotals([])).toEqual({ carbs_g: 0, protein_g: 0, fat_g: 0, kcal: 0 });
  });
});
