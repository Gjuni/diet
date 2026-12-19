import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isValidPer100, servingNutrition } from '../src/lib/nutrition.js';
import { aiFailure, alcoholKcalPer100, slimAiRaw, validateFoodAnalysis } from '../src/services/foodAnalysis.js';
import { runFoodAnalysis } from '../src/services/foodPipeline.js';
import { __resetGeminiStateForTests } from '../src/services/gemini.js';
import { GeminiKeyPool } from '../src/services/geminiKeyPool.js';
import { answerChunks, errorResponse, keyOf, rateLimit, sse } from './helpers/fakeGemini.js';

const VALID = {
  is_food: true,
  items: [
    {
      name: '매콤달콤 돼지고기 제육볶음 정식 스페셜',
      category: '한식',
      estimated_grams: 250,
      grams_confidence: 'high',
      per_100g: { carbs: 8.53, protein: 14.2, fat: 9.8 },
      note: '밥 별도',
    },
    {
      name: '쌀밥',
      category: '밥류', // 목록에 없는 카테고리
      estimated_grams: null,
      grams_confidence: 'medium',
      per_100g: { carbs: 31.7, protein: 2.7, fat: 0.3 },
      note: null,
    },
  ],
};

describe('AI 분석 결과 검증 / 정규화', () => {
  it('정상 응답 정규화: 이름 15자, 카테고리, 0.1 단위, g null → low', () => {
    const r = validateFoodAnalysis(VALID);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const [a, b] = r.value.items;
    expect(Array.from(a!.name).length).toBeLessThanOrEqual(15);
    expect(a!.per_100g.carbs).toBe(8.5);
    expect(a!.nutrition).toEqual({ carbs_g: 21.3, protein_g: 35.5, fat_g: 24.5, kcal: 447.7 });
    expect(b!.category).toBe('기타');
    expect(b!.estimated_grams).toBeNull();
    expect(b!.grams_confidence).toBe('low');
    expect(b!.nutrition).toBeNull();
  });

  it('100g당 탄+단+지 > 100 이면 실패', () => {
    const bad = structuredClone(VALID);
    bad.items[0]!.per_100g = { carbs: 60, protein: 30, fat: 20 };
    expect(validateFoodAnalysis(bad)).toEqual({ ok: false, reason: 'macro_sum_over_100' });
  });

  it('음수 금지', () => {
    const bad = structuredClone(VALID);
    bad.items[0]!.per_100g.fat = -1;
    expect(validateFoodAnalysis(bad).ok).toBe(false);
    const badGrams = structuredClone(VALID);
    (badGrams.items[0] as { estimated_grams: number | null }).estimated_grams = -10;
    expect(validateFoodAnalysis(badGrams).ok).toBe(false);
  });

  it('스키마 불일치 실패, 음식 아님 → 빈 목록', () => {
    expect(validateFoodAnalysis({ is_food: true }).ok).toBe(false);
    expect(validateFoodAnalysis({ is_food: true, items: [{ name: 'x' }] }).ok).toBe(false);
    expect(validateFoodAnalysis({ is_food: false, items: [] })).toEqual({ ok: true, value: { is_food: false, image_types: ['none'], items: [] } });
  });

  it('실패 시 사용자 친화 메시지 + 수동 입력 안내', () => {
    const e = aiFailure('quota_exhausted');
    expect(e.code).toBe('AI_QUOTA_EXHAUSTED');
    expect(e.details).toEqual({ manual_entry_suggested: true });
    expect(aiFailure('timeout').status).toBe(504);
  });
});

describe('runFoodAnalysis: 검증 재시도 / 키 풀 연동', () => {
  const image = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const tuning = { stallTimeoutMs: 1000, hedgeAfterMs: 0, minAttemptMs: 10, acquireWaitMs: 100 };
  beforeEach(() => __resetGeminiStateForTests());

  it('검증 실패(탄단지 합 > 100) → 1회 재요청 후 성공', async () => {
    const pool = new GeminiKeyPool(['k1', 'k2']);
    const bad = structuredClone(VALID);
    bad.items[0]!.per_100g = { carbs: 90, protein: 20, fat: 10 };
    let n = 0;
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks(n++ === 0 ? bad : VALID), init.signal));
    const run = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], { pool, fetchImpl, tuning });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(run.result?.items).toHaveLength(2);
    expect(run.attempts).toBe(2);
    expect(run.tokensIn).toBe(5000);

    // 요청: 서버 키 헤더, 이미지는 inlineData, 이미지 원문은 로그/결과에 없음
    const body = JSON.parse(fetchImpl.mock.calls[0]![1].body as string);
    expect(body.contents[0].parts[1].inlineData.mimeType).toBe('image/jpeg');
    // 1장이면 2장 안내가 붙지 않는다 (1장일 때의 요청은 2장 지원과 상관없이 같다)
    expect(body.contents[0].parts).toHaveLength(2);
    expect(body.contents[0].parts[0].text).not.toContain('2장');
    expect(JSON.stringify(run)).not.toContain(image.toString('base64'));
  });

  it('두 번 모두 검증 실패 → 수동 입력 안내용 오류 코드', async () => {
    const pool = new GeminiKeyPool(['k1']);
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks({ is_food: 'yes' }), init.signal));
    const run = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], { pool, fetchImpl, tuning });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(run.result).toBeNull();
    expect(run.errorCode).toBe('schema_mismatch');
  });

  it('키 하나가 429 여도 사용자는 모른 채 성공 (failover)', async () => {
    const pool = new GeminiKeyPool(['k1', 'k2', 'k3']);
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) =>
      keyOf(init) === 'k1' ? rateLimit('tokens', '5s') : sse(answerChunks(VALID), init.signal),
    );
    const run = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], { pool, fetchImpl, tuning });
    expect(run.result).not.toBeNull();
    expect(run.attempts).toBe(2);
  });

  it('사진 2장: 한 번의 요청에 두 장을 함께 보내고, 2장 규칙을 따르라고 알린다', async () => {
    const pool = new GeminiKeyPool(['k1']);
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks(VALID), init.signal));
    const second = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9]);
    const run = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }, { data: second, mimeType: 'image/png' }], { pool, fetchImpl, tuning, foodDb: null });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const parts = JSON.parse(fetchImpl.mock.calls[0]![1].body as string).contents[0].parts;
    expect(parts).toHaveLength(3);
    expect(parts[0].text).toContain('사진이 2장');
    expect([parts[1].inlineData.mimeType, parts[2].inlineData.mimeType]).toEqual(['image/jpeg', 'image/png']);
    // 음식 사진: 먹은 양을 추정하지 못한 항목도 빈칸으로 두지 않는다 (그 종류의 일반적인 1인분, 정확도 낮음)
    expect(run.result!.items.every((it) => it.estimated_grams !== null && it.nutrition !== null)).toBe(true);
    expect(run.result!.items[1]).toMatchObject({ estimated_grams: 150, grams_confidence: 'low' });
  });

  it('아무것도 찾지 못하면(항목 0개) 더 깊이 추론하게 해서 한 번만 다시 본다', async () => {
    const pool = new GeminiKeyPool(['k1']);
    const none = { image_type: 'none', is_food: false, list_total_kcal: null, items: [] };
    let n = 0;
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks(n++ === 0 ? none : VALID), init.signal));
    const found = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], { pool, fetchImpl, tuning, foodDb: null });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(found.result!.items).toHaveLength(2);
    const levels = fetchImpl.mock.calls.map((c) => JSON.parse(c[1].body as string).generationConfig.thinkingConfig.thinkingLevel);
    expect(levels[0]).not.toBe(levels[1]);
    // 두 번째에도 없으면 음식이 아닌 사진이다 (더 보지 않는다)
    __resetGeminiStateForTests();
    const empty = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks(none), init.signal));
    const nothing = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], { pool: new GeminiKeyPool(['k1']), fetchImpl: empty, tuning, foodDb: null });
    expect(empty).toHaveBeenCalledTimes(2);
    expect(nothing.result).toMatchObject({ is_food: false, items: [] });
  });

  it('제한 시간 초과 → timeout (재시도하지 않음)', async () => {
    const pool = new GeminiKeyPool(['k1', 'k2']);
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) =>
      sse(answerChunks(VALID), init.signal, { firstDelayMs: 5_000 }),
    );
    const run = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], { pool, fetchImpl, tuning: { ...tuning, stallTimeoutMs: 10_000 }, deadlineMs: 600 });
    expect(run.errorCode).toBe('timeout');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

// -----------------------------------------------------------------------------
// 영양성분을 읽은 사진: 적힌 숫자가 정답이다. 아래 값들은 수정사항 문서의 완료 기준이다.
// -----------------------------------------------------------------------------
const LABEL_BASE = { serving_name: null, serving_grams: null, total_grams: null, per_serving: null, per_total: null, per_100: null, check: null, legible: true, bbox: [0, 0, 1, 1] };
const ITEM_BASE = { name: '영양성분표 식품', generic_name: null, category: '기타', count: null, grams_each: null, estimated_grams: null, grams_confidence: 'high', reference: null, per_100g: null, note: null };
/** AI 가 영양성분을 읽고 답한 항목 */
const labelled = (label: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ ...ITEM_BASE, from_label: true, label: { ...LABEL_BASE, ...label }, ...over });
const col = (kcal: number | null, carbs: number | null = null, protein: number | null = null, fat: number | null = null) => ({ kcal, carbs_g: carbs, protein_g: protein, fat_g: fat });
const analyze = (items: unknown[], top: Record<string, unknown> = {}) => {
  const r = validateFoodAnalysis({ image_type: 'label', is_food: true, list_total_kcal: null, items, ...top });
  if (!r.ok) throw new Error(r.reason);
  return r.value;
};
const sum = (list: Array<number | undefined>) => Math.round(list.reduce<number>((s, v) => s + (v ?? 0), 0) * 10) / 10;

describe('영양성분: g 이 적혀 있지 않으면 "제공량 × 1" 로 기록한다', () => {
  it('카페 키오스크 "1회 제공량 기준" → 1회 제공량 × 1 · 255 kcal. AI 가 적은 100g당 값·먹은 양은 쓰지 않는다', () => {
    const [it] = analyze(
      [
        labelled(
          { serving_name: '1회 제공량', per_serving: col(255, 43.42, 12.18, 10.27) },
          // AI 가 "참고용"으로 지어낸 값: 1회 제공량 값을 100g당에 그대로 적고, 무게를 100g 으로 짐작했다
          { name: '미숫가루라떼', category: '음료', per_100g: { carbs: 43.4, protein: 12.2, fat: 10.3 }, estimated_grams: 100 },
        ),
      ],
      { image_type: 'nutrition_screen' },
    ).items;
    expect(it).toMatchObject({
      name: '미숫가루라떼',
      from_label: true,
      amount_unit: 'serving',
      estimated_grams: null,
      grams_confidence: 'high',
      serving: { name: '1회 제공량', count: 1, per: { carbs: 43.4, protein: 12.2, fat: 10.3, kcal: 255 } },
      nutrition: { carbs_g: 43.4, protein_g: 12.2, fat_g: 10.3, kcal: 255 },
      macros_estimated: false,
      note: null,
    });
  });

  it('앱의 영양소 상세 화면 (기준 표시 없음) → 1인분 × 1 · 977 kcal', () => {
    const [it] = analyze([labelled({ per_serving: col(977, 121, 34, 39) }, { name: '꽃게백짬뽕', per_100g: { carbs: 15, protein: 4.2, fat: 4.8 } })], { image_type: 'nutrition_screen' }).items;
    expect(it).toMatchObject({ amount_unit: 'serving', serving: { name: '1인분', count: 1 }, nutrition: { carbs_g: 121, protein_g: 34, fat_g: 39, kcal: 977 } });
  });

  it('"1개당 70kcal · 탄 9 · 단 1 · 지 3.5" → 1개 × 1 · 70 kcal, 2개면 140 kcal', () => {
    const [it] = analyze([labelled({ serving_name: '1개', per_serving: col(70, 9, 1, 3.5) })]).items;
    expect(it).toMatchObject({ amount_unit: 'serving', serving: { name: '1개', count: 1 }, nutrition: { kcal: 70 } });
    expect(servingNutrition(2, it!.serving!.per)).toEqual({ carbs_g: 18, protein_g: 2, fat_g: 7, kcal: 140 });
    expect(servingNutrition(1.5, it!.serving!.per)).toEqual({ carbs_g: 13.5, protein_g: 1.5, fat_g: 5.3, kcal: 105 });
  });

  it('분량을 나타내지 않는 말(제목의 "세트", 제품명)은 제공량의 이름으로 쓰지 않는다 → 1인분', () => {
    const name = (serving_name: string) => analyze([labelled({ serving_name, per_serving: col(977, 121, 34, 39) })]).items[0]!.serving!.name;
    expect(name('세트')).toBe('1인분');
    expect(name('꽃게백짬뽕')).toBe('1인분');
    expect(name('2조각')).toBe('2조각');
    expect(name('한 끼 1인분')).toBe('한 끼 1인분');
  });

  it('표에서 읽은 제공량의 이름은 12자까지, 줄바꿈·제어문자 없이', () => {
    const [it] = analyze([labelled({ serving_name: '1회\n제공량\u0007 기준으로 적은 아주 긴 이름입니다', per_serving: col(70, 9, 1, 3.5) })]).items;
    expect(it!.serving!.name).toBe('1회 제공량 기준으로');
    expect(Array.from(it!.serving!.name).length).toBeLessThanOrEqual(12);
  });
});

describe('영양성분: 표기 열량을 그대로 쓴다', () => {
  it('제로 음료 "총 내용량 350ml 15kcal · 탄 22(에리스리톨 20)" → 350g · 15 kcal (공식으로 다시 만든 88kcal 이 아니다)', () => {
    const [it] = analyze([
      labelled({ total_grams: 350, per_total: col(15, 22, 0, 0), check: { basis: 'total', sugar_g: 0, fiber_g: null, sugar_alcohol_g: 20, sat_fat_g: 0, trans_fat_g: 0, sodium_mg: 35, carbs_pct: 7, protein_pct: 0, fat_pct: 0 } }, { category: '음료' }),
    ]).items;
    expect(it).toMatchObject({ amount_unit: 'g', estimated_grams: 350, grams_confidence: 'high', verify: 'ok', note: null });
    // 고를 수 있는 분량에는 적힌 숫자 그대로, 합계는 100g당 값(0.1 단위)을 거치므로 ±0.2 안에서 같다
    expect(it!.label!.options[0]).toMatchObject({ kind: 'total', grams: 350, per: { carbs: 22, protein: 0, fat: 0, kcal: 15 } });
    expect(Math.abs(it!.nutrition!.kcal - 15)).toBeLessThanOrEqual(0.2);
    expect(Math.round(it!.nutrition!.kcal)).toBe(15);
  });

  it('"총 내용량 450g / 1회 제공량 150g당 135kcal" → 150g · 135 kcal, 전부는 450g · 405 kcal (지금까지와 같다)', () => {
    const [it] = analyze([labelled({ serving_name: '1회 제공량', serving_grams: 150, total_grams: 450, per_serving: col(135, 6, 9, 8) })]).items;
    expect(it).toMatchObject({ amount_unit: 'g', estimated_grams: 150, nutrition: { carbs_g: 6, protein_g: 9, fat_g: 8, kcal: 135 }, serving: null });
    expect(it!.label!.options.map((o) => [o.kind, o.name, o.grams, o.per.kcal])).toEqual([
      ['serving', '1회 제공량', 150, 135],
      ['total', '총 내용량', 450, 405],
    ]);
  });

  it('2열 표: 1봉지를 고르면 1봉지당 숫자, 전부를 고르면 총 내용량당 숫자가 그대로 나온다', () => {
    const [it] = analyze([labelled({ serving_name: '1봉지', serving_grams: 18.5, total_grams: 74, per_serving: col(85, 14, 2, 2.6), per_total: col(343, 54, 7, 11) })]).items;
    const [one, all] = it!.label!.options;
    expect(one).toMatchObject({ kind: 'serving', name: '1봉지', grams: 18.5, per: { carbs: 14, protein: 2, fat: 2.6, kcal: 85 } });
    expect(all).toMatchObject({ kind: 'total', grams: 74, per: { carbs: 54, protein: 7, fat: 11, kcal: 343 } });
    expect(it!.nutrition).toEqual({ carbs_g: 14, protein_g: 2, fat_g: 2.6, kcal: 85 });
    expect(isValidPer100(one!.per_100g!)).toBe(true);
  });

  it('총 내용량당 열만 있는 표, 100g당 열만 있는 표, 100g당 + 총 내용량', () => {
    const total = analyze([labelled({ total_grams: 120, per_total: col(520, 68, 8, 24) })]).items[0]!;
    expect(total).toMatchObject({ estimated_grams: 120, nutrition: { carbs_g: 68, protein_g: 8, fat_g: 24, kcal: 520 } });
    const hundred = analyze([labelled({ per_100: col(450, 60, 6, 20) })]).items[0]!;
    expect(hundred).toMatchObject({ estimated_grams: 100, nutrition: { kcal: 450 } });
    expect(hundred.label!.options[0]).toMatchObject({ kind: 'hundred', name: '100g' });
    const both = analyze([labelled({ total_grams: 80, per_100: col(450, 60, 6, 20) })]).items[0]!;
    expect(both).toMatchObject({ estimated_grams: 80, nutrition: { carbs_g: 48, protein_g: 4.8, fat_g: 16, kcal: 360 } });
  });

  it('숫자가 서로 맞지 않는 표: 경고 문구도, 낮은 정확도도 없이 적힌 값이 채워진다 (다시 확인할 대상이라는 기록만 남는다)', () => {
    const [it] = analyze([labelled({ serving_name: '1봉지', serving_grams: 50, per_serving: col(300, 10, 2, 1) })]).items;
    expect(it).toMatchObject({ estimated_grams: 50, grams_confidence: 'high', note: null, nutrition: { carbs_g: 10, protein_g: 2, fat_g: 1, kcal: 300 }, verify: 'unresolved' });
    expect(JSON.stringify(it)).not.toMatch(/맞지 않|확인해|consistent/);
  });

  it('표가 있는 술(캔 뒷면): 표기 열량에 알코올이 이미 들어 있다 → 도수로 열량을 더하지 않는다', () => {
    const [it] = analyze([labelled({ total_grams: 500, per_total: col(225, 16, 2, 0) }, { name: '캔맥주', category: '음료', alcohol_abv: 4.5 })]).items;
    expect(it).toMatchObject({ estimated_grams: 500, note: null });
    expect(Math.abs(it!.nutrition!.kcal - 225)).toBeLessThanOrEqual(0.5);
  });

  it('표에 쓸 숫자가 없는 항목은 버린다. AI 가 추정값을 적었으면 음식으로 다룬다', () => {
    expect(analyze([labelled({})]).items).toEqual([]);
    const guessed = analyze([labelled({}, { name: '초코과자', per_100g: { carbs: 60, protein: 6, fat: 25 }, estimated_grams: 40, reference: '손' })]).items[0]!;
    expect(guessed).toMatchObject({ from_label: false, amount_unit: 'g', estimated_grams: 40, label: null });
  });

  it('저장할 때 붙이는 AI 원본은 이름·양·읽은 숫자·자료·검증 상태뿐이다', () => {
    const [it] = analyze([labelled({ serving_name: '1개', per_serving: col(70, 9, 1, 3.5) }, { name: '초코파이', note: '메모', per_100g: { carbs: 50, protein: 5.6, fat: 19.4 } })]).items;
    const raw = slimAiRaw(it!);
    expect(Object.keys(raw).sort()).toEqual(['estimated_grams', 'food_db', 'label', 'name', 'verify']);
    expect(raw).toMatchObject({ name: '초코파이', estimated_grams: null, verify: 'ok' });
  });
});

describe('열량만 적힌 화면 (메뉴별 칼로리 목록)', () => {
  const ROWS: Array<[string, number, { carbs: number; protein: number; fat: number }]> = [
    ['꽃게백짬뽕', 595, { carbs: 9, protein: 4, fat: 2 }],
    ['동파육만두튀김', 133, { carbs: 25, protein: 8, fat: 12 }],
    ['콘샐러드', 173, { carbs: 12, protein: 2, fat: 9 }],
    ['중국식오이무침', 72, { carbs: 6, protein: 1, fat: 3 }],
    ['단무지', 4, { carbs: 3, protein: 0.2, fat: 0 }],
  ];
  const rows = (over: (i: number) => Record<string, unknown> = () => ({})) =>
    ROWS.map(([name, kcal, ratio], i) => labelled({ per_serving: col(kcal) }, { name, generic_name: name, category: '중식', per_100g: ratio, ...over(i) }));

  it('줄마다 항목 1개: 595 / 133 / 173 / 72 / 4 kcal, 합계 977 kcal. 탄·단·지는 추정 표시', () => {
    const { items, image_types } = analyze(rows(), { image_type: 'menu_kcal', list_total_kcal: 977 });
    expect(image_types).toEqual(['menu_kcal']);
    expect(items.map((i) => [i.name, i.nutrition!.kcal])).toEqual(ROWS.map(([name, kcal]) => [name, kcal]));
    expect(sum(items.map((i) => i.nutrition!.kcal))).toBe(977);
    for (const it of items) {
      expect(it).toMatchObject({ amount_unit: 'serving', serving: { name: '1인분', count: 1 }, macros_estimated: true, verify: 'ok' });
      // 탄·단·지는 그 음식의 일반적인 비율을 표기 열량에 맞춰 나눈 값이다
      const { carbs, protein, fat, kcal } = it.serving!.per;
      expect(Math.abs(carbs * 4 + protein * 4 + fat * 9 - kcal!)).toBeLessThan(1.5);
    }
  });

  it('"총 칼로리" 줄은 항목이 아니라 검산용이다: 줄의 합과 다르면 다시 확인할 대상으로 남긴다', () => {
    const { items } = analyze(rows(), { image_type: 'menu_kcal', list_total_kcal: 1077 });
    expect(items).toHaveLength(5);
    expect(items.every((i) => i.verify === 'unresolved')).toBe(true);
  });

  it('메뉴 목록 + 영양소 상세 2장 (음식 사진 없음): 끼니 합계 977 kcal · 탄 121 · 단 34 · 지 39', () => {
    const { items } = analyze(rows(), { image_type: 'menu_kcal', image_types: ['menu_kcal', 'nutrition_screen'], list_total_kcal: 977, list_total: col(977, 121, 34, 39) });
    expect(items).toHaveLength(5);
    expect(sum(items.map((i) => i.nutrition!.kcal))).toBe(977);
    expect(sum(items.map((i) => i.nutrition!.carbs_g))).toBe(121);
    expect(sum(items.map((i) => i.nutrition!.protein_g))).toBe(34);
    expect(sum(items.map((i) => i.nutrition!.fat_g))).toBe(39);
  });

  it('모델이 합계를 줄마다 나눠 적어 왔어도(계산한 값) 다시 나눈다: 더하면 적힌 합계와 정확히 같다', () => {
    // 실제 모델의 답: 121·34·39 를 열량의 몫대로 나눠 줄마다 적었다 → 그대로 더하면 121.3 · 33.9 가 된다
    const invented = ROWS.map(([name, kcal]) =>
      labelled({ per_serving: col(kcal, Math.round((kcal / 977) * 1213) / 10, Math.round((kcal / 977) * 339) / 10, Math.round((kcal / 977) * 390) / 10) }, { name, category: '중식' }),
    );
    const { items } = analyze(invented, { image_type: 'menu_kcal', image_types: ['menu_kcal', 'nutrition_screen'], list_total_kcal: 977, list_total: col(977, 121, 34, 39) });
    expect(sum(items.map((i) => i.nutrition!.carbs_g))).toBe(121);
    expect(sum(items.map((i) => i.nutrition!.protein_g))).toBe(34);
    expect(sum(items.map((i) => i.nutrition!.fat_g))).toBe(39);
    expect(sum(items.map((i) => i.nutrition!.kcal))).toBe(977);
    expect(items.every((i) => i.macros_estimated && i.label!.macros_estimated)).toBe(true);
  });

  it('다른 세트의 상세 화면이면(열량 합이 다르다) 합계를 섞지 않는다', () => {
    const { items } = analyze(rows(), { image_type: 'menu_kcal', list_total_kcal: 977, list_total: col(1500, 200, 50, 60) });
    expect(sum(items.map((i) => i.nutrition!.carbs_g))).not.toBe(200);
  });
});

describe('음식 사진 + 영양성분 2장: 무엇을 얼마나 먹었는지는 음식 사진, 숫자는 영양성분', () => {
  const MATCHED = [
    labelled({ per_serving: col(595), image: 2 }, { name: '꽃게백짬뽕', generic_name: '짬뽕', category: '중식', estimated_grams: 700, grams_confidence: 'medium', reference: '숟가락', per_100g: { carbs: 9, protein: 4, fat: 2 }, source_image: 1 }),
    labelled({ per_serving: col(133), image: 2 }, { name: '동파육만두튀김', generic_name: '군만두', category: '중식', count: 4, grams_each: 30, estimated_grams: 120, grams_confidence: 'medium', reference: '젓가락', per_100g: { carbs: 25, protein: 8, fat: 12 }, source_image: 1 }),
    labelled({ per_serving: col(72), image: 2 }, { name: '중국식오이무침', generic_name: '오이무침', category: '중식', estimated_grams: 40, grams_confidence: 'low', reference: null, per_100g: { carbs: 6, protein: 1, fat: 3 }, source_image: 1 }),
  ];

  it('사진에 있는 3개만: 꽃게백짬뽕 595 / 동파육만두튀김 133 / 중국식오이무침 72, 합계 800 kcal. 먹은 양은 사진에서 추정한 g', () => {
    const { items } = analyze(MATCHED, { image_type: 'food', image_types: ['food', 'menu_kcal'], list_total_kcal: 977 });
    expect(items.map((i) => i.name)).toEqual(['꽃게백짬뽕', '동파육만두튀김', '중국식오이무침']);
    expect(items.map((i) => [i.amount_unit, i.estimated_grams])).toEqual([['g', 700], ['g', 120], ['g', 40]]);
    // 100g당 값을 0.1 단위로 담기 때문에 표기 값과 조금 어긋날 수 있다
    const want = [595, 133, 72];
    items.forEach((it, i) => {
      expect(Math.abs(it.nutrition!.kcal - want[i]!)).toBeLessThanOrEqual(0.5);
      expect(isValidPer100(it.per_100g)).toBe(true);
      expect(it.from_label).toBe(true);
    });
    expect(Math.abs(sum(items.map((i) => i.nutrition!.kcal)) - 800)).toBeLessThanOrEqual(1);
    // 목록의 합계(977)는 사진에 없는 음식의 몫이 들어 있다 → 검산에 쓰지 않는다
    expect(items.every((i) => i.verify === 'ok')).toBe(true);
  });

  it('추정한 g 이 너무 작으면 100g당 값이 담기는 최소 g 으로 올리고 정확도를 낮춘다', () => {
    const [it] = analyze([labelled({ per_serving: col(600, 80, 25, 15) }, { name: '덮밥', estimated_grams: 20, grams_confidence: 'high', reference: '숟가락' })], { image_type: 'food', image_types: ['food', 'nutrition_screen'] }).items;
    expect(it!.amount_unit).toBe('g');
    expect(it!.estimated_grams!).toBeGreaterThan(114);
    expect(it!.grams_confidence).toBe('low');
    expect(isValidPer100(it!.per_100g)).toBe(true);
    expect(Math.abs(it!.nutrition!.kcal - 600)).toBeLessThanOrEqual(1);
  });

  it('음식 사진: 개수로 센 음식은 개수 × 1개의 무게, 크기의 기준이 없으면 정확도는 낮음', () => {
    const food = { ...ITEM_BASE, from_label: false, label: null, category: '중식', per_100g: { carbs: 25, protein: 8, fat: 12 } };
    const { items } = analyze(
      [
        { ...food, name: '군만두', count: 4, grams_each: 30, estimated_grams: 200, grams_confidence: 'high', reference: '젓가락' },
        { ...food, name: '오이무침', estimated_grams: 40, grams_confidence: 'high', reference: null },
      ],
      { image_type: 'food' },
    );
    expect(items[0]).toMatchObject({ estimated_grams: 120, grams_confidence: 'high' });
    expect(items[1]).toMatchObject({ estimated_grams: 40, grams_confidence: 'low' });
  });
});

describe('술: 알코올의 열량은 도수로 따로 계산한다', () => {
  it('kcal = 탄×4 + 단×4 + 지×9 + 도수 × 0.789 × 7 (100g당)', () => {
    // 맥주 4.5%: 탄 3.1g × 4 + 단 0.3g × 4 + 알코올 3.55g × 7 = 12.4 + 1.2 + 24.9 = 38.5kcal/100g (4·4·9 만으로는 13.6)
    expect(alcoholKcalPer100({ carbs: 3.1, protein: 0.3, fat: 0 }, 4.5)).toBe(38.5);
    // 소주 16.5%: 알코올 13.0g × 7 = 91.1kcal/100g → 360ml 한 병 약 328kcal
    expect(alcoholKcalPer100({ carbs: 0, protein: 0, fat: 0 }, 16.5)).toBe(91.1);
    expect(alcoholKcalPer100({ carbs: 3.1, protein: 0.3, fat: 0 }, null)).toBeNull();
    expect(alcoholKcalPer100({ carbs: 3.1, protein: 0.3, fat: 0 }, 0)).toBeNull();
    expect(alcoholKcalPer100({ carbs: 3.1, protein: 0.3, fat: 0 }, 96)).toBeNull(); // 말이 안 되는 도수
  });

  it('술로 분석된 항목은 100g당 열량이 따로 붙고, 먹은 양의 kcal 도 그 값으로 계산된다', () => {
    const v = validateFoodAnalysis({
      is_food: true,
      items: [
        { name: '맥주', category: '음료', estimated_grams: 500, grams_confidence: 'medium', per_100g: { carbs: 3.1, protein: 0.3, fat: 0 }, alcohol_abv: 4.5, note: '500ml 한 잔' },
        { name: '치킨', category: '패스트푸드', estimated_grams: 300, grams_confidence: 'medium', per_100g: { carbs: 9, protein: 17, fat: 15 }, alcohol_abv: null, note: null },
      ],
    });
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.value.items[0]).toMatchObject({ per_100g: { carbs: 3.1, protein: 0.3, fat: 0, kcal: 38.5 }, note: '500ml 한 잔 · 알코올 4.5% 의 열량 포함' });
    expect(v.value.items[0]!.nutrition).toEqual({ carbs_g: 15.5, protein_g: 1.5, fat_g: 0, kcal: 192.5 });
    // 술이 아닌 음식은 지금까지처럼 4·4·9
    expect(v.value.items[1]!.per_100g).toEqual({ carbs: 9, protein: 17, fat: 15 });
    expect(v.value.items[1]!.nutrition!.kcal).toBe(717);
  });
});

describe('규칙에 맞지 않는 답: 다른 모델에게 한 번 더 묻고, 그래도면 고쳐서 쓴다 (전체를 버리지 않는다)', () => {
  beforeEach(() => __resetGeminiStateForTests());
  const image = { data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), mimeType: 'image/jpeg' };
  const tuning = { stallTimeoutMs: 1000, hedgeAfterMs: 0, minAttemptMs: 10, acquireWaitMs: 100, overloadBackoffMs: 10 };
  const broken = () => {
    const bad = structuredClone(VALID);
    bad.items[0]!.per_100g = { carbs: 60, protein: 30, fat: 30 }; // 합 120
    return { ...bad, items: [...bad.items, { name: '', category: '기타', per_100g: { carbs: 1, protein: 1, fat: 1 } }, { name: '값 없는 항목', category: '기타' }] };
  };

  it('탄+단+지 > 100 은 비율을 지켜 줄이고, 이름·영양값이 없는 항목만 뺀다', () => {
    expect(validateFoodAnalysis(broken()).ok).toBe(false);
    const r = validateFoodAnalysis(broken(), { repair: true });
    if (!r.ok) throw new Error(r.reason);
    expect(r.value.items.map((i) => i.name)).toEqual([expect.stringContaining('매콤달콤'), '쌀밥']);
    expect(r.value.items[0]!.per_100g).toEqual({ carbs: 50, protein: 25, fat: 25 });
    expect(validateFoodAnalysis({ is_food: true, items: [{ name: '값 없는 항목', category: '기타' }] }, { repair: true }).ok).toBe(false);
  });

  it('두 번 다 규칙에 맞지 않아도 고친 답을 내보낸다. 두 번째는 다른 모델에게 묻는다', async () => {
    const asked: string[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      asked.push(/models\/([^:]+):/.exec(url)![1]!);
      return sse(answerChunks(broken()), init.signal);
    };
    const run = await runFoodAnalysis([image], { pool: new GeminiKeyPool(['k1']), fallbacks: [{ model: 'other', pool: new GeminiKeyPool(['k1']) }], fetchImpl, tuning, foodDb: null });
    expect(asked).toHaveLength(2);
    expect(asked[1]).toBe('other');
    expect(run.errorCode).toBeNull();
    expect(run.result!.items).toHaveLength(2);
  });

  it('다시 묻다가 AI 가 응답하지 않아도 앞의 답을 고쳐서 쓴다', async () => {
    let n = 0;
    const fetchImpl = async (_u: string, init: RequestInit) => (n++ === 0 ? sse(answerChunks(broken()), init.signal) : errorResponse(503, { message: 'high demand' }));
    const run = await runFoodAnalysis([image], { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning, foodDb: null, deadlineMs: 1_500 });
    expect(run.result!.items).toHaveLength(2);
    expect(run.errorCode).toBeNull();
  });
});

describe('음식 사진이면 먹은 양(g)이 항상 나온다 (어림값)', () => {
  const top = { image_type: 'food', image_types: ['food', 'menu_kcal'] };
  const row = (over: Record<string, unknown>) => labelled({ per_serving: col(133), image: 2 }, { name: '고기만두튀김', generic_name: '군만두', category: '중식', source_image: 1, per_100g: { carbs: 25, protein: 9, fat: 12 }, ...over });

  it('AI 가 g 을 적지 않았으면 적힌 열량 ÷ 100g당 열량으로 어림하고, 정확도는 낮음으로 둔다. 열량은 적힌 값 그대로', () => {
    const [it] = analyze([row({ estimated_grams: null })], top).items;
    // 100g당 25×4 + 9×4 + 12×9 = 244kcal → 133kcal 이면 54.5g
    expect(it).toMatchObject({ amount_unit: 'g', estimated_grams: 54.5, grams_confidence: 'low' });
    expect(Math.abs(it!.nutrition!.kcal - 133)).toBeLessThanOrEqual(0.5);
  });

  it('AI 가 사진을 보고 적은 g 이 있으면 그것을 쓴다', () => {
    expect(analyze([row({ estimated_grams: 110 })], top).items[0]).toMatchObject({ amount_unit: 'g', estimated_grams: 110 });
    expect(analyze([row({ count: 4, grams_each: 28, estimated_grams: 90 })], top).items[0]).toMatchObject({ estimated_grams: 112 });
  });

  it('100g당 값도 모르면 그 종류의 일반적인 1인분으로 채운다 (g 이 빈칸인 항목은 없다)', () => {
    const [it] = analyze([row({ estimated_grams: null, per_100g: null })], top).items;
    expect(it).toMatchObject({ amount_unit: 'g', grams_confidence: 'low' });
    expect(it!.estimated_grams).toBeGreaterThan(0);
  });

  it('사진과 관계없는 제품의 표(g 없음)는 지어내지 않고 "1회 제공량 × 1" 그대로다', () => {
    const drink = labelled({ serving_name: '1회 제공량', per_serving: col(255, 43.4, 12.2, 10.3), image: 2 }, { name: '라떼', category: '음료', source_image: 2 });
    expect(analyze([drink], { image_type: 'food', image_types: ['food', 'nutrition_screen'] }).items[0]).toMatchObject({ amount_unit: 'serving', serving: { name: '1회 제공량', count: 1 } });
  });
});
