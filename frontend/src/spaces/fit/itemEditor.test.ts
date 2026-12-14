import { describe, expect, it } from 'vitest';
import type { AnalyzedItem } from '../../api/types';
import { itemNutrition } from '../../lib/nutrition';
import { applyLabelPick, changeGrams, changeTotal, draftFromAnalysis, draftToPayload, draftTotals, emptyDraft, evaluateDraft, servingCountText, settleGrams, type DraftItem } from './ItemEditor';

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

  it('먹은 양은 사진에서 추정한 값으로 시작하고 g 으로 고친다. 영양값은 자료의 값(열량 포함)이 그대로 저장된다', () => {
    const d = draftFromAnalysis(FOOD_ITEM);
    expect(d.grams).toBe('300');
    expect(eaten(d)).toEqual({ carbs_g: 60, protein_g: 14.4, fat_g: 13.8, kcal: 420 });
    expect(draftToPayload(d, 'ai')).toMatchObject({ grams: 300, grams_source: 'ai', per_100g: { carbs: 20, protein: 4.8, fat: 4.6, kcal: 140 } });
    // 먹은 양을 고치면 양의 출처는 사용자이고, 100g당 값은 그대로다
    const less = changeGrams(d, '230');
    expect(eaten(less)!.kcal).toBe(322);
    expect(draftToPayload(less, 'ai')).toMatchObject({ grams: 230, grams_source: 'user', per_100g: { carbs: 20, protein: 4.8, fat: 4.6, kcal: 140 } });
  });

  it('봉지·1인분으로 고르는 버튼은 영양성분표를 읽었을 때만 있다 (음식 사진은 자료에 1인분 무게가 있어도 두지 않는다)', () => {
    const d = draftFromAnalysis(FOOD_ITEM);
    expect(d.label).toBeNull();
    expect(d.pick).toBeNull();
    expect(applyLabelPick(d, 'serving', 1)).toBe(d);
    expect(draftFromAnalysis(LABEL_ITEM).label!.options.map((o) => o.name)).toEqual(['1봉지', '총 내용량']);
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

describe('먹은 양을 고치면 "먹은 양 기준" 값이 따라 바뀐다', () => {
  /** 한 글자씩 치는 것처럼 먹은 양을 차례로 바꾼다 */
  const type = (d: DraftItem, ...steps: string[]) => steps.reduce((acc, text) => changeGrams(acc, text), d);
  // 김밥 250g: 먹은 양 기준 탄 50 · 단 12 · 지 11.5 · 350kcal (100g당 20 / 4.8 / 4.6 / 140)
  const kimbap: DraftItem = {
    ...emptyDraft(),
    name: '김밥',
    grams: '250',
    mode: 'total',
    total: { carbs: '50', protein: '12', fat: '11.5', kcal: '350' },
    totalBasis: { carbs: 20, protein: 4.8, fat: 4.6, kcal: 140 },
  };

  it('같은 비율로 바뀌고, 100g당 값은 그대로다', () => {
    const more = changeGrams(kimbap, '300');
    expect(more.total).toEqual({ carbs: '60', protein: '14.4', fat: '13.8', kcal: '420' });
    expect(evaluateDraft(more).per100).toEqual({ carbs: 20, protein: 4.8, fat: 4.6, kcal: 140 });
    expect(eaten(more)).toEqual({ carbs_g: 60, protein_g: 14.4, fat_g: 13.8, kcal: 420 });
  });

  it('한 글자씩 지우고 다시 적어도 오차가 쌓이지 않는다. 비운 동안에는 값을 그대로 둔다', () => {
    const cleared = type(kimbap, '25', '2', '');
    expect(cleared.total).toEqual({ carbs: '0.4', protein: '0.1', fat: '0.1', kcal: '2.8' }); // 2g 일 때의 값이 남아 있다
    expect(type(cleared, '3', '30', '300').total).toEqual({ carbs: '60', protein: '14.4', fat: '13.8', kcal: '420' });
    expect(type(kimbap, '25', '2', '', '2', '25', '250').total).toEqual(kimbap.total);
    expect(changeGrams(kimbap, '0').total).toEqual(kimbap.total);
    expect(changeGrams(kimbap, 'abc').total).toEqual(kimbap.total);
  });

  it('열량을 비워 둔 칸은 비운 채로 둔다 (탄·단·지로 계산한다)', () => {
    const d = changeTotal({ ...emptyDraft(), name: '두부', grams: '100' }, 'carbs', '2');
    const typed = changeTotal(changeTotal(d, 'protein', '8'), 'fat', '5');
    const more = changeGrams(typed, '150');
    expect(more.total).toEqual({ carbs: '3', protein: '12', fat: '7.5', kcal: '' });
    expect(eaten(more)!.kcal).toBe(127.5);
  });

  it('값을 고치면 그때의 먹은 양을 기준으로 다시 잡는다', () => {
    const fixed = changeTotal(kimbap, 'carbs', '75'); // 250g 에 탄수화물 75g → 100g당 30
    expect(changeGrams(fixed, '500').total).toEqual({ carbs: '150', protein: '24', fat: '23', kcal: '700' });
  });

  it('값부터 적고 먹은 양을 나중에 적는 동안에는 값을 건드리지 않는다. 칸을 떠난 뒤부터 따라 바뀐다', () => {
    let d = changeTotal(changeTotal(changeTotal({ ...emptyDraft(), name: '도시락' }, 'carbs', '80'), 'protein', '25'), 'fat', '20');
    expect(d.totalBasis).toBeNull();
    d = type(d, '4', '45', '450');
    expect(d.total).toEqual({ carbs: '80', protein: '25', fat: '20', kcal: '' });
    d = settleGrams(d);
    expect(settleGrams(d)).toBe(d); // 이미 잡혀 있으면 그대로
    expect(changeGrams(d, '225').total).toEqual({ carbs: '40', protein: '12.5', fat: '10', kcal: '' });
  });

  it('100g당 값으로 적는 중에는 먹은 양만 바뀐다', () => {
    const d = { ...draftFromAnalysis(LABEL_ITEM), pick: null };
    const more = changeGrams(d, '37');
    expect(more.per100).toEqual(d.per100);
    expect(more.total).toEqual(d.total);
    expect(settleGrams(more)).toBe(more);
  });
});
