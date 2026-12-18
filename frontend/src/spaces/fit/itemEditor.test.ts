import { describe, expect, it } from 'vitest';
import type { AnalyzedItem, MealItem } from '../../api/types';
import { cropRegion } from '../../lib/image';
import {
  pieceUnit,
  stepPieces,
  applyLabelPick,
  applyLookup,
  changeGrams,
  changeServings,
  changeTotal,
  draftFromAnalysis,
  draftFromMealItem,
  draftToPatch,
  draftToPayload,
  draftTotals,
  emptyDraft,
  evaluateDraft,
  lookupRequest,
  servingAmountText,
  servingCountText,
  settleGrams,
  switchUnit,
  type DraftItem,
} from './ItemEditor';

// 실제 제품의 영양성분표: 총 내용량 74g (18.5g × 4봉지), 1봉지당 85kcal / 총 343kcal
const LABEL_ITEM: AnalyzedItem = {
  name: '영양성분표 식품',
  category: '디저트/간식',
  amount_unit: 'g',
  estimated_grams: 18.5,
  grams_confidence: 'high',
  per_100g: { carbs: 75.7, protein: 10.8, fat: 14.1, kcal: 459.5 },
  serving: null,
  macros_estimated: false,
  note: null,
  from_label: true,
  label: {
    options: [
      { kind: 'serving', name: '1봉지', grams: 18.5, per: { carbs: 14, protein: 2, fat: 2.6, kcal: 85 }, per_100g: { carbs: 75.7, protein: 10.8, fat: 14.1, kcal: 459.5 } },
      { kind: 'total', name: '총 내용량', grams: 74, per: { carbs: 54, protein: 7, fat: 11, kcal: 343 }, per_100g: { carbs: 73, protein: 9.5, fat: 14.9, kcal: 463.5 } },
    ],
    macros_estimated: false,
  },
  nutrition: { carbs_g: 14, protein_g: 2, fat_g: 2.6, kcal: 85 },
};
const eaten = (d: ReturnType<typeof emptyDraft>) => evaluateDraft(d).nutrition;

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
    amount_unit: 'g',
    estimated_grams: 300,
    grams_confidence: 'medium',
    per_100g: { carbs: 20, protein: 4.8, fat: 4.6, kcal: 140 },
    serving: null,
    macros_estimated: false,
    note: null,
    from_label: false,
    label: null,
    nutrition: { carbs_g: 60, protein_g: 14.4, fat_g: 13.8, kcal: 420 },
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

// -----------------------------------------------------------------------------
// g 이 적혀 있지 않은 영양성분: 제공량 × 개수
// -----------------------------------------------------------------------------
describe('제공량 단위 (g 이 적혀 있지 않은 영양성분)', () => {
  // 카페 키오스크: "1회 제공량 기준" 255kcal · 탄 43.42 · 단 12.18 · 지 10.27
  const KIOSK: AnalyzedItem = {
    name: '미숫가루라떼',
    category: '음료',
    amount_unit: 'serving',
    estimated_grams: null,
    grams_confidence: 'high',
    per_100g: { carbs: 0, protein: 0, fat: 0 },
    serving: { name: '1회 제공량', count: 1, per: { carbs: 43.4, protein: 12.2, fat: 10.3, kcal: 255 } },
    macros_estimated: false,
    note: null,
    from_label: true,
    label: { options: [{ kind: 'serving', name: '1회 제공량', grams: null, per: { carbs: 43.4, protein: 12.2, fat: 10.3, kcal: 255 }, per_100g: null }], macros_estimated: false },
    nutrition: { carbs_g: 43.4, protein_g: 12.2, fat_g: 10.3, kcal: 255 },
  };
  const PIECE: AnalyzedItem = {
    ...KIOSK,
    name: '초코파이',
    serving: { name: '1개', count: 1, per: { carbs: 9, protein: 1, fat: 3.5, kcal: 70 } },
    label: { options: [{ kind: 'serving', name: '1개', grams: null, per: { carbs: 9, protein: 1, fat: 3.5, kcal: 70 }, per_100g: null }], macros_estimated: false },
    nutrition: { carbs_g: 9, protein_g: 1, fat_g: 3.5, kcal: 70 },
  };

  it('입력 없이 바로 저장할 수 있다: 1회 제공량 × 1 · 255 kcal (g 을 묻지 않는다)', () => {
    const d = draftFromAnalysis(KIOSK, 0);
    expect(d).toMatchObject({ unit: 'serving', servingName: '1회 제공량', servings: '1', grams: '', analysisIndex: 0 });
    expect(evaluateDraft(d)).toMatchObject({ error: null, grams: null, nutrition: { carbs_g: 43.4, protein_g: 12.2, fat_g: 10.3, kcal: 255 } });
    expect(servingAmountText(d.servingName, 1)).toBe('1회 제공량 × 1');
    expect(draftToPayload(d, 'ai')).toEqual({
      name: '미숫가루라떼',
      category: '음료',
      note: null,
      analysis_index: 0,
      amount_unit: 'serving',
      servings: 1,
      serving_name: '1회 제공량',
      per_serving: { carbs: 43.4, protein: 12.2, fat: 10.3, kcal: 255 },
    });
    expect(draftTotals([d]).kcal).toBe(255);
  });

  it('"1개당 70kcal" → 1개 × 2 = 140 kcal, 1.5개 = 105 kcal (0.5 단위, 0.5개보다 적게는 고르지 않는다)', () => {
    const d = draftFromAnalysis(PIECE, 0);
    expect(eaten(changeServings(d, 2))).toEqual({ carbs_g: 18, protein_g: 2, fat_g: 7, kcal: 140 });
    expect(eaten(changeServings(d, 1.5))).toEqual({ carbs_g: 13.5, protein_g: 1.5, fat_g: 5.3, kcal: 105 });
    expect(changeServings(d, 0).servings).toBe('0.5');
    expect(changeServings(d, 99).servings).toBe('20');
    expect(servingAmountText('1개', 2)).toBe('2개');
    expect(servingAmountText('1조각', 1.5)).toBe('1.5조각');
    expect(servingAmountText(null, 0.5)).toBe('1인분 × 0.5');
  });

  it('g 을 아는 사람은 g 으로 적을 수 있다: 합계는 그대로 두고 g 칸만 비워 둔다. 다시 돌아갈 수도 있다', () => {
    const d = changeServings(draftFromAnalysis(PIECE, 0), 2);
    const g = switchUnit(d, 'g');
    expect(g).toMatchObject({ unit: 'g', grams: '', mode: 'total', total: { carbs: '18', protein: '2', fat: '7', kcal: '140' } });
    // g 을 적으면 그 양에 대한 값이 된다 → 합계는 140 kcal 그대로
    const typed = settleGrams(changeGrams(g, '80'));
    expect(eaten(typed)).toEqual({ carbs_g: 18, protein_g: 2, fat_g: 7, kcal: 140 });
    expect(draftToPayload(typed, 'ai')).toMatchObject({ amount_unit: 'g', grams: 80, per_100g: { carbs: 22.5, protein: 2.5, fat: 8.8, kcal: 175 } });
    const back = switchUnit(typed, 'serving');
    expect(eaten(back)).toEqual({ carbs_g: 18, protein_g: 2, fat_g: 7, kcal: 140 });
    expect(switchUnit(back, 'serving')).toBe(back);
  });

  it('열량이 적혀 있지 않으면 탄·단·지로 계산하고, 값이 말이 안 되면 저장하지 않는다', () => {
    const d = draftFromAnalysis(PIECE, 0);
    expect(eaten({ ...d, perServing: { carbs: '10', protein: '5', fat: '2', kcal: '' } })!.kcal).toBe(78);
    expect(evaluateDraft({ ...d, servings: '0' }).error).toContain('먹은 개수');
    expect(evaluateDraft({ ...d, servings: '120' }).error).toContain('먹은 개수');
    expect(evaluateDraft({ ...d, perServing: { ...d.perServing, fat: '-1' } }).error).toContain('0 이상');
    expect(evaluateDraft({ ...d, perServing: { ...d.perServing, kcal: '99999' } }).error).toContain('너무 커요');
    expect(evaluateDraft({ ...d, name: ' ' }).error).toContain('이름');
  });

  it('저장한 뒤 다시 열어도 제공량 단위가 남아 있다 (g 만 남지 않는다)', () => {
    const saved: MealItem = {
      id: 'i1', meal_id: 'm1', name: '초코파이', category: '디저트/간식', grams: null, grams_source: null, grams_confidence: null, needs_grams: false,
      per_100g: { carbs: 0, protein: 0, fat: 0, kcal: null }, amount_unit: 'serving', servings: 2, serving_name: '1개', per_serving: { carbs: 9, protein: 1, fat: 3.5, kcal: 70 },
      carbs_g: 18, protein_g: 2, fat_g: 7, kcal: 140, note: null,
    };
    const d = draftFromMealItem(saved);
    expect(d).toMatchObject({ unit: 'serving', servingName: '1개', servings: '2' });
    expect(draftToPatch(changeServings(d, 3))).toEqual({ name: '초코파이', category: '디저트/간식', note: null, amount_unit: 'serving', servings: 3, serving_name: '1개', per_serving: { carbs: 9, protein: 1, fat: 3.5, kcal: 70 } });
    // g 단위 음식을 고칠 때는 지금까지와 같은 칸만 보낸다
    const rice = draftFromMealItem({ ...saved, amount_unit: 'g', grams: 200, grams_source: 'user', servings: null, serving_name: null, per_serving: null, per_100g: { carbs: 30, protein: 3, fat: 0.5, kcal: null } });
    expect(draftToPatch(rice)).toEqual({ name: '초코파이', category: '디저트/간식', note: null, amount_unit: 'g', grams: 200, per_100g: { carbs: 30, protein: 3, fat: 0.5 } });
  });

  it('직접 추가한 음식에는 분석 번호가 붙지 않는다', () => {
    const manual = { ...emptyDraft(), name: '쌀밥', grams: '200', mode: 'per100' as const, per100: { carbs: '30', protein: '3', fat: '0.5', kcal: '' } };
    expect(draftToPayload(manual, 'ai').analysis_index).toBeNull();
    expect(draftToPayload(draftFromAnalysis(PIECE, 3), 'manual').analysis_index).toBeNull();
    expect(draftToPayload(draftFromAnalysis(PIECE, 3), 'ai').analysis_index).toBe(3);
    expect(draftToPayload(manual, 'ai')).not.toHaveProperty('ai_raw');
  });
});

describe('표 영역 잘라내기 (작은 글자를 다시 읽을 때)', () => {
  it('사진 대비 좌표에 여백 5% 를 더해 원본 픽셀로 바꾼다', () => {
    expect(cropRegion([0.2, 0.3, 0.8, 0.7], 4000, 3000)).toEqual({ x: 600, y: 750, width: 2800, height: 1500 });
  });
  it('여백이 사진 밖으로 나가지 않는다', () => {
    expect(cropRegion([0, 0, 1, 1], 1000, 800)).toEqual({ x: 0, y: 0, width: 1000, height: 800 });
    expect(cropRegion([0.97, 0.98, 1, 1], 1000, 800)).toEqual({ x: 920, y: 744, width: 80, height: 56 });
  });
});

// -----------------------------------------------------------------------------
// 개수로 세는 음식: 햄버거 1개, 피자 3조각
// -----------------------------------------------------------------------------
describe('개수로 세는 음식 (사진 분석)', () => {
  const PIZZA: AnalyzedItem = {
    name: '페퍼로니 피자',
    category: '패스트푸드',
    amount_unit: 'serving',
    estimated_grams: null,
    grams_confidence: 'medium',
    per_100g: { carbs: 30.6, protein: 14.7, fat: 11.9 },
    serving: { name: '1조각', count: 3, per: { carbs: 36.7, protein: 17.6, fat: 14.3 }, grams: 120 },
    macros_estimated: false,
    note: null,
    from_label: false,
    label: null,
    nutrition: { carbs_g: 110.1, protein_g: 52.8, fat_g: 42.9, kcal: 1037.7 },
  };

  it('먹은 양은 조각 수이고, 영양값은 1조각의 값이다', () => {
    const d = draftFromAnalysis(PIZZA, 0);
    expect(d).toMatchObject({ unit: 'serving', servingName: '1조각', servings: '3', pieceGrams: 120, perServing: { carbs: '36.7', protein: '17.6', fat: '14.3', kcal: '' } });
    expect(pieceUnit(d.servingName)).toBe('조각');
    expect(evaluateDraft(d).nutrition).toEqual({ carbs_g: 110.1, protein_g: 52.8, fat_g: 42.9, kcal: 1037.7 });
    expect(draftToPayload(d, 'ai')).toEqual({
      name: '페퍼로니 피자', category: '패스트푸드', note: null, analysis_index: 0, amount_unit: 'serving', servings: 3, serving_name: '1조각', per_serving: { carbs: 36.7, protein: 17.6, fat: 14.3 },
    });
  });

  it('−/+ 는 1개씩, 1개보다 적게는 반 개. 바로 적은 값도 쓴다', () => {
    const d = draftFromAnalysis(PIZZA, 0);
    expect(stepPieces(d, 1).servings).toBe('4');
    expect(stepPieces(stepPieces(d, -1), -1).servings).toBe('1');
    expect(stepPieces({ ...d, servings: '1' }, -1).servings).toBe('0.5');
    expect(stepPieces({ ...d, servings: '0.5' }, 1).servings).toBe('1');
    expect(stepPieces({ ...d, servings: '99' }, 1).servings).toBe('99');
    expect(evaluateDraft({ ...d, servings: '1.5' }).nutrition?.carbs_g).toBe(55.1);
    expect(evaluateDraft({ ...d, servings: '' }).error).toContain('먹은 개수');
  });

  it('g 으로 바꾸면 1개의 무게로 g 이 채워지고 합계는 같다. g 을 고치면 값도 따라간다', () => {
    const g = switchUnit(draftFromAnalysis(PIZZA, 0), 'g');
    expect(g).toMatchObject({ unit: 'g', grams: '360', aiGrams: 360 });
    expect(Math.round(evaluateDraft(g).nutrition!.carbs_g)).toBe(110);
    expect(changeGrams(g, '180').total.carbs).toBe('55.1');
    expect(switchUnit(g, 'serving')).toMatchObject({ unit: 'serving', servings: '3' });
  });

  it('1회 제공량·1인분은 개수로 세는 음식이 아니다', () => {
    for (const name of ['1회 제공량', '1인분', '1봉지', '', null]) expect(pieceUnit(name)).toBeNull();
  });
});

describe('이름으로 영양값 찾기', () => {
  const guess: AnalyzedItem = {
    name: '에그머핀', category: '패스트푸드', amount_unit: 'serving', estimated_grams: null, grams_confidence: 'low', per_100g: { carbs: 22, protein: 11, fat: 12 },
    serving: { name: '1개', count: 2, per: { carbs: 46, protein: 23, fat: 25 }, grams: 210 }, macros_estimated: false, note: null, from_label: false, label: null, nutrition: null,
  };
  const official: AnalyzedItem = {
    ...guess, name: '맥도날드 에그 맥머핀', category: '기타', grams_confidence: 'high', serving: { name: '1개', count: 2, per: { carbs: 30.4, protein: 19, fat: 12, kcal: 306 }, grams: 140 },
    official: { brand: '맥도날드', menu: '에그 맥머핀' },
  };

  it('이름과 지금의 먹은 양을 보낸다: 개수로 세면 단위와 개수, 아니면 g', () => {
    const d = { ...draftFromAnalysis(guess, 0), name: '맥도날드 에그 맥머핀' };
    expect(lookupRequest(d)).toEqual({ name: '맥도날드 에그 맥머핀', unit: '개', count: 2, grams: 420 });
    expect(lookupRequest({ ...emptyDraft(), name: ' 김치찌개 ' })).toEqual({ name: '김치찌개', unit: null, count: null, grams: null });
    expect(lookupRequest({ ...emptyDraft(), name: '김치찌개', grams: '300' })).toMatchObject({ grams: 300, unit: null });
  });

  it('앞서 다른 이름으로 찾아 채워진 양은 보내지 않는다 (직접 고친 양과 사진에서 본 양만 보낸다)', () => {
    const jjamppong: AnalyzedItem = { ...guess, name: '차돌짬뽕', amount_unit: 'g', serving: null, estimated_grams: 700, per_100g: { carbs: 8.4, protein: 4, fat: 2.9 } };
    const filled = applyLookup({ ...emptyDraft(), name: '차돌짬뽕' }, jjamppong);
    expect(filled.grams).toBe('700');
    expect(lookupRequest({ ...filled, name: '포카칩' })).toEqual({ name: '포카칩', unit: null, count: null, grams: null });
    expect(lookupRequest({ ...filled, name: '포카칩', grams: '66' })).toMatchObject({ grams: 66 });
    // 사진에서 본 양은 이름을 고쳐도 그 음식의 양이다
    expect(lookupRequest({ ...draftFromAnalysis(jjamppong, 0), name: '삼선짬뽕' })).toMatchObject({ grams: 700 });
    // 개수로 세는 음식: 앞서 찾은 1개의 무게를 다른 음식에 넘기지 않는다
    const donut = applyLookup({ ...emptyDraft(), name: '도넛' }, official);
    expect(lookupRequest({ ...donut, name: '왕만두' })).toEqual({ name: '왕만두', unit: '개', count: 2, grams: null });
  });

  it('찾은 값으로 채운다: 이름·카테고리·분석 결과의 자리는 그대로, 값과 무게는 공식 값', () => {
    const d = { ...draftFromAnalysis(guess, 3), name: '맥도날드 에그 맥머핀' };
    const next = applyLookup(d, official);
    expect(next).toMatchObject({ key: d.key, name: '맥도날드 에그 맥머핀', category: '패스트푸드', analysisIndex: 3, valueName: '맥도날드 에그 맥머핀', official: '맥도날드 공식 값', pieceGrams: 140, servings: '2' });
    expect(eaten(next)!.kcal).toBe(612);
    expect(draftToPayload(next, 'ai')).toMatchObject({ amount_unit: 'serving', servings: 2, analysis_index: 3 });
  });

  it('직접 적은 g 은 지키고, AI 가 어림한 g 은 공식 무게로 바꾼다', () => {
    const fries: AnalyzedItem = { ...guess, name: '후렌치 후라이', amount_unit: 'g', serving: null, estimated_grams: 114, per_100g: { carbs: 36, protein: 4.4, fat: 13.6, kcal: 284.2 }, official: official.official };
    const before = draftFromAnalysis({ ...fries, estimated_grams: 150, official: null }, 0);
    expect(applyLookup(before, fries).grams).toBe('114');
    const typed = applyLookup({ ...before, grams: '60' }, fries);
    expect(typed.grams).toBe('60');
    expect(eaten(typed)!.kcal).toBeCloseTo(170.5, 1);
    expect(draftToPayload(typed, 'ai')).toMatchObject({ grams: 60, grams_source: 'user' });
  });

  it('출처: AI 가 어림한 값이면 비어 있고, 업체가 낸 값과 전에 기록한 값은 그렇게 적는다', () => {
    expect(draftFromAnalysis(guess).official).toBeNull();
    expect(draftFromAnalysis(official).official).toBe('맥도날드 공식 값');
    expect(draftFromAnalysis({ ...guess, mine: true }).official).toBe('전에 기록한 값');
  });

  it('전에 기록한 값을 받으면 그때의 양과 값으로 채우고, 값을 고치면 출처가 지워진다', () => {
    const past: AnalyzedItem = { ...guess, name: '우리집 김밥', category: '분식', amount_unit: 'g', serving: null, estimated_grams: 250, grams_confidence: 'high', per_100g: { carbs: 20, protein: 5, fat: 4.5, kcal: 140.5 }, mine: true };
    const next = applyLookup({ ...emptyDraft(), name: '우리집 김밥' }, past);
    expect(next).toMatchObject({ name: '우리집 김밥', category: '한식', grams: '250', official: '전에 기록한 값', valueName: '우리집 김밥' });
    expect(eaten(next)!.kcal).toBeCloseTo(351.3, 1);
    // 이름으로 어림한 값: 출처는 비어 있고 정확도가 낮음으로 온다 → 화면에 "AI 추정"으로 보인다
    const rough = applyLookup({ ...emptyDraft(), name: '차돌짬뽕' }, { ...past, name: '차돌짬뽕', mine: undefined, grams_confidence: 'low', estimated_grams: 600 });
    expect(rough).toMatchObject({ official: null, confidence: 'low', aiGrams: 600, grams: '600' });
  });
});
