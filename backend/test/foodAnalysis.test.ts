import { beforeEach, describe, expect, it, vi } from 'vitest';
import { itemNutrition } from '../src/lib/nutrition.js';
import { aiFailure, alcoholKcalPer100, resolveLabel, runFoodAnalysis, validateFoodAnalysis } from '../src/services/foodAnalysis.js';
import { __resetGeminiStateForTests } from '../src/services/gemini.js';
import { GeminiKeyPool } from '../src/services/geminiKeyPool.js';
import { answerChunks, keyOf, rateLimit, sse } from './helpers/fakeGemini.js';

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
    expect(validateFoodAnalysis({ is_food: false, items: [] })).toEqual({ ok: true, value: { is_food: false, items: [] } });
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
    const run = await runFoodAnalysis(image, 'image/jpeg', { pool, fetchImpl, tuning });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(run.result?.items).toHaveLength(2);
    expect(run.attempts).toBe(2);
    expect(run.tokensIn).toBe(5000);

    // 요청: 서버 키 헤더, 이미지는 inlineData, 이미지 원문은 로그/결과에 없음
    const body = JSON.parse(fetchImpl.mock.calls[0]![1].body as string);
    expect(body.contents[0].parts[1].inlineData.mimeType).toBe('image/jpeg');
    expect(JSON.stringify(run)).not.toContain(image.toString('base64'));
  });

  it('두 번 모두 검증 실패 → 수동 입력 안내용 오류 코드', async () => {
    const pool = new GeminiKeyPool(['k1']);
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks({ is_food: 'yes' }), init.signal));
    const run = await runFoodAnalysis(image, 'image/jpeg', { pool, fetchImpl, tuning });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(run.result).toBeNull();
    expect(run.errorCode).toBe('schema_mismatch');
  });

  it('키 하나가 429 여도 사용자는 모른 채 성공 (failover)', async () => {
    const pool = new GeminiKeyPool(['k1', 'k2', 'k3']);
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) =>
      keyOf(init) === 'k1' ? rateLimit('tokens', '5s') : sse(answerChunks(VALID), init.signal),
    );
    const run = await runFoodAnalysis(image, 'image/jpeg', { pool, fetchImpl, tuning });
    expect(run.result).not.toBeNull();
    expect(run.attempts).toBe(2);
  });

  it('제한 시간 초과 → timeout (재시도하지 않음)', async () => {
    const pool = new GeminiKeyPool(['k1', 'k2']);
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) =>
      sse(answerChunks(VALID), init.signal, { firstDelayMs: 5_000 }),
    );
    const run = await runFoodAnalysis(image, 'image/jpeg', { pool, fetchImpl, tuning: { ...tuning, stallTimeoutMs: 10_000 }, deadlineMs: 600 });
    expect(run.errorCode).toBe('timeout');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('영양성분표 사진 (from_label)', () => {
  const LABEL = {
    is_food: true,
    items: [
      {
        from_label: true,
        name: '영양성분표 식품',
        category: '디저트/간식',
        estimated_grams: 120,
        grams_confidence: 'high',
        per_100g: { carbs: 56.7, protein: 6.7, fat: 20 },
        note: '총 120g, 표기 520kcal',
      },
    ],
  };

  it('표에서 읽은 항목은 from_label 이 true 이고, 총 내용량 기준 섭취량이 계산된다', () => {
    const r = validateFoodAnalysis(LABEL);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.items[0]).toMatchObject({
      from_label: true,
      estimated_grams: 120,
      grams_confidence: 'high',
      nutrition: { carbs_g: 68, protein_g: 8, fat_g: 24, kcal: 520 },
    });
  });

  it('from_label 이 없거나 null 이면 false (음식 사진 추정)', () => {
    const r = validateFoodAnalysis(VALID);
    expect(r.ok && r.value.items.every((it) => it.from_label === false)).toBe(true);
    const withNull = structuredClone(LABEL);
    (withNull.items[0] as { from_label: boolean | null }).from_label = null;
    const n = validateFoodAnalysis(withNull);
    expect(n.ok && n.value.items[0]!.from_label).toBe(false);
  });
});

describe('영양성분표: 표에 적힌 숫자로 서버가 계산한다 (label)', () => {
  // 실제 제품의 표: 총 내용량 74g (18.5g × 4봉지), 1봉지당 85kcal / 총 343kcal
  const RAW = {
    serving_name: '1봉지',
    serving_grams: 18.5,
    total_grams: 74,
    per_serving: { kcal: 85, carbs_g: 14, protein_g: 2, fat_g: 2.6 },
    per_total: { kcal: 343, carbs_g: 54, protein_g: 7, fat_g: 11 },
    per_100: null,
  };
  const item = (label: unknown, extra: Record<string, unknown> = {}) => ({
    is_food: true,
    items: [
      {
        from_label: true,
        label,
        name: '영양성분표 식품',
        category: '디저트/간식',
        // AI 가 직접 계산해 적은 값은 일부러 틀리게 둔다 → 서버는 쓰지 않아야 한다
        estimated_grams: 999,
        grams_confidence: 'low',
        per_100g: { carbs: 1, protein: 1, fat: 1 },
        note: '1봉지 18.5g, 표기 85kcal',
        ...extra,
      },
    ],
  });

  it('분량마다 표의 그 열로 계산한다: 1봉지를 고르면 1봉지당 숫자, 전부를 고르면 총 내용량당 숫자가 그대로 나온다', () => {
    const r = resolveLabel(RAW)!;
    expect(r.view.consistent).toBe(true);
    expect(r.view.options).toEqual([
      // 100g당 열량도 표기 열량에서 낸다: 85 ÷ 18.5 × 100 = 459.5, 343 ÷ 74 × 100 = 463.5
      { kind: 'serving', name: '1봉지', grams: 18.5, per_100g: { carbs: 75.7, protein: 10.8, fat: 14.1, kcal: 459.5 }, printed: { kcal: 85, carbs_g: 14, protein_g: 2, fat_g: 2.6 } },
      { kind: 'total', name: '총 내용량', grams: 74, per_100g: { carbs: 73, protein: 9.5, fat: 14.9, kcal: 463.5 }, printed: { kcal: 343, carbs_g: 54, protein_g: 7, fat_g: 11 } },
    ]);
    // 기본 분량은 1봉지
    expect(r.grams).toBe(18.5);
    expect(r.per100).toEqual({ carbs: 75.7, protein: 10.8, fat: 14.1, kcal: 459.5 });
    // 그래서 고른 분량의 합계가 표에 적힌 숫자와 같다 (4·4·9 로 계산하면 1봉지가 87.4kcal 로 나온다)
    expect(r.view.options.map((o) => itemNutrition(o.grams, o.per_100g))).toEqual([
      { carbs_g: 14, protein_g: 2, fat_g: 2.6, kcal: 85 },
      { carbs_g: 54, protein_g: 7, fat_g: 11, kcal: 343 },
    ]);
  });

  it('AI 가 적은 100g당 값·먹은 양은 쓰지 않고, 표의 숫자로 계산한 값을 쓴다', () => {
    const v = validateFoodAnalysis(item(RAW));
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    const it0 = v.value.items[0]!;
    expect(it0).toMatchObject({ from_label: true, estimated_grams: 18.5, grams_confidence: 'high', per_100g: { carbs: 75.7, protein: 10.8, fat: 14.1 } });
    // 1봉지: 표의 85kcal / 탄 14 / 단 2 / 지 2.6 과 같다
    expect(it0.nutrition).toEqual({ carbs_g: 14, protein_g: 2, fat_g: 2.6, kcal: 85 });
    expect(it0.label?.options).toHaveLength(2);
  });

  it('총 내용량당 열만 있는 표, 100g당 열만 있는 표', () => {
    const totalOnly = resolveLabel({ serving_name: null, serving_grams: null, total_grams: 120, per_serving: null, per_total: { kcal: 520, carbs_g: 68, protein_g: 8, fat_g: 24 }, per_100: null })!;
    expect(totalOnly.grams).toBe(120);
    expect(totalOnly.view.options.map((o) => [o.kind, o.grams])).toEqual([['total', 120]]);
    expect(totalOnly.per100).toEqual({ carbs: 56.7, protein: 6.7, fat: 20, kcal: 433.3 });

    // 음료: 100ml당 열 + 총 내용량 500ml → 100g당 값은 표 그대로, 분량은 총 내용량 (그 기준으로 적힌 값은 없다)
    const per100 = resolveLabel({ serving_name: null, serving_grams: null, total_grams: 500, per_serving: null, per_total: null, per_100: { kcal: 45, carbs_g: 11, protein_g: 0.3, fat_g: 0 } })!;
    expect(per100.per100).toEqual({ carbs: 11, protein: 0.3, fat: 0, kcal: 45 });
    expect(per100.view.options).toEqual([{ kind: 'total', name: '총 내용량', grams: 500, per_100g: { carbs: 11, protein: 0.3, fat: 0, kcal: 45 }, printed: null }]);
    expect(per100.view.per_100).toEqual({ kcal: 45, carbs_g: 11, protein_g: 0.3, fat_g: 0 });

    // 분량이 전혀 없으면 100g당 값만 알고, 먹은 양은 사용자가 적는다
    const noGrams = resolveLabel({ serving_name: null, serving_grams: null, total_grams: null, per_serving: null, per_total: null, per_100: { kcal: 45, carbs_g: 11, protein_g: 0.3, fat_g: 0 } })!;
    expect(noGrams.grams).toBeNull();
    expect(noGrams.view.options).toEqual([]);
  });

  it('1회 분량 열만 있으면 총 내용량도 그 값으로 환산한다 (적힌 값은 아니다)', () => {
    const r = resolveLabel({ serving_name: '1회 제공량', serving_grams: 30, total_grams: 300, per_serving: { kcal: 150, carbs_g: 19, protein_g: 2, fat_g: 7 }, per_total: null, per_100: null })!;
    expect(r.view.options[1]).toEqual({ kind: 'total', name: '총 내용량', grams: 300, per_100g: { carbs: 63.3, protein: 6.7, fat: 23.3, kcal: 500 }, printed: null });
  });

  it('잘못 읽은 표는 알아챈다: 열량이 탄단지와 맞지 않거나, 1봉지 × 개수가 총 내용량과 맞지 않으면 확인을 부탁한다', () => {
    // 지방 2.6 을 26 으로 읽음 → 1봉지 18.5g 에 영양소가 42g: 그 열은 쓰지 않고 총 내용량 열로 계산한다
    const misread = resolveLabel({ ...RAW, per_serving: { kcal: 85, carbs_g: 14, protein_g: 2, fat_g: 26 } })!;
    expect(misread.view.consistent).toBe(false);
    expect(misread.view.options[0]).toMatchObject({ kind: 'serving', per_100g: { carbs: 73, protein: 9.5, fat: 14.9 }, printed: null });

    // % 값(4%)을 탄수화물로 읽음 → 4 × 4봉지 ≠ 54
    const pct = resolveLabel({ ...RAW, per_serving: { kcal: 85, carbs_g: 4, protein_g: 2, fat_g: 2.6 } })!;
    expect(pct.view.consistent).toBe(false);

    const v = validateFoodAnalysis(item({ ...RAW, per_serving: { kcal: 85, carbs_g: 4, protein_g: 2, fat_g: 2.6 } }));
    expect(v.ok && v.value.items[0]).toMatchObject({ grams_confidence: 'low', note: '표의 숫자가 서로 맞지 않아요. 표와 비교해 확인해 주세요.' });
  });

  it('표에서 쓸 숫자가 없으면 표로 다루지 않는다 (AI 가 적은 값은 100g 합계 규칙을 그대로 지켜야 한다)', () => {
    expect(resolveLabel(null)).toBeNull();
    expect(resolveLabel({ serving_name: '1봉지', serving_grams: 18.5, total_grams: 74, per_serving: null, per_total: null, per_100: null })).toBeNull();
    const v = validateFoodAnalysis(item(null, { per_100g: { carbs: 60, protein: 30, fat: 20 } }));
    expect(v).toEqual({ ok: false, reason: 'macro_sum_over_100' });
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
