import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fillFromFoodDb, runFoodAnalysis, validateFoodAnalysis, type AnalyzedItem } from '../src/services/foodAnalysis.js';
import { FoodDb, getFoodDb, nameKey, type FoodDbEntry } from '../src/services/foodDb.js';
import { __resetGeminiStateForTests } from '../src/services/gemini.js';
import { GeminiKeyPool } from '../src/services/geminiKeyPool.js';
import { answerChunks, sse } from './helpers/fakeGemini.js';

const entry = (name: string, kcal: number, carbs: number, protein: number, fat: number, extra: Partial<FoodDbEntry> = {}): FoodDbEntry => ({
  name,
  group: '밥류',
  origin: '가정식(분석값)',
  kcal,
  carbs,
  protein,
  fat,
  serving_g: null,
  ...extra,
});
const DB = new FoodDb([
  entry('김밥', 140, 20, 4.8, 4.6, { serving_g: 230 }),
  entry('김밥_참치', 174, 20.3, 7, 7.2, { serving_g: 250 }),
  entry('돌솥 비빔밥', 101, 17.5, 3.4, 1.8, { origin: '외식(재료량으로 계산)', serving_g: 575 }),
  entry('돼지고기볶음(제육볶음)', 195, 4.7, 12.2, 14.2, { group: '볶음류', serving_g: 250 }),
  entry('달걀말이', 193, 1.5, 17.2, 13.2, { group: '구이류' }),
  entry('소불고기', 170, 4.3, 16.4, 9.7, { group: '구이류', serving_g: 200 }),
  entry('오리불고기', 220, 5, 15, 15, { group: '구이류' }),
  entry('붕어찜', 110, 3, 15, 4, { group: '찜류' }),
  entry('커피_아메리카노 아이스(ICED)', 2, 0.4, 0, 0, { group: '음료 및 차류', origin: '업체가 낸 값', serving_g: 355 }),
  // 같은 이름이 두 자료에 있으면 분석한 값을 쓴다
  entry('비빔밥', 112, 17.7, 3.7, 2.7, { origin: '급식(재료량으로 계산)' }),
  entry('비빔밥', 142, 18.8, 6.9, 4.3, { origin: '가정식(분석값)', serving_g: 450 }),
]);

const item = (name: string, over: Partial<AnalyzedItem> = {}): AnalyzedItem => ({
  name,
  category: '한식',
  amount_unit: 'g',
  estimated_grams: 300,
  grams_confidence: 'medium',
  per_100g: { carbs: 33, protein: 6, fat: 4 }, // AI 가 추정한 값
  serving: null,
  macros_estimated: false,
  note: null,
  from_label: false,
  label: null,
  db: null,
  verify: null,
  nutrition: { carbs_g: 99, protein_g: 18, fat_g: 12, kcal: 576 },
  ai_raw: { name },
  ...over,
});
const usage = () => ({ attempts: 0, tokensIn: null as number | null, tokensOut: null as number | null });

describe('음식 자료에서 이름으로 찾기', () => {
  it('띄어쓰기·밑줄·낱말 순서·표기가 달라도 같은 이름이다', () => {
    expect(nameKey('돌솥 비빔밥')).toBe(nameKey('돌솥비빔밥'));
    expect(DB.findExact('돌솥비빔밥')?.name).toBe('돌솥 비빔밥');
    expect(DB.findExact('참치김밥')?.name).toBe('김밥_참치');
    expect(DB.findExact('참치 김밥')?.name).toBe('김밥_참치');
    expect(DB.findExact('제육볶음')?.name).toBe('돼지고기볶음(제육볶음)'); // 괄호 안의 다른 이름
    expect(DB.findExact('돼지고기볶음')?.name).toBe('돼지고기볶음(제육볶음)');
    expect(DB.findExact('계란말이')?.name).toBe('달걀말이'); // 계란 = 달걀
    expect(DB.findExact('비빔밥')).toMatchObject({ kcal: 142, origin: '가정식(분석값)' });
  });

  it('이름이 다르면 같은 음식으로 치지 않는다 (비슷한 이름은 후보로만 나온다)', () => {
    expect(DB.findExact('불고기')).toBeNull();
    expect(DB.findExact('붕어빵')).toBeNull();
    expect(DB.findExact('아이스 아메리카노')).toBeNull();
    expect(DB.findExact('참치')).toBeNull(); // "김밥_참치" 의 일부일 뿐이다
    expect(DB.candidates('불고기').map((e) => e.name)).toEqual(['소불고기', '오리불고기']);
    expect(DB.candidates('아이스 아메리카노')[0]?.name).toBe('커피_아메리카노 아이스(ICED)');
    expect(DB.candidates('파인애플')).toEqual([]);
  });

  it('저장소의 자료 파일을 읽는다', () => {
    const db = getFoodDb();
    expect(db.size).toBeGreaterThan(3000);
    expect(db.findExact('김밥')).toMatchObject({ name: '김밥', kcal: 140, serving_g: 230 });
  });
});

describe('사진 분석: 100g당 값을 자료에서 찾아 넣는다', () => {
  beforeEach(() => __resetGeminiStateForTests());
  const tuning = { stallTimeoutMs: 1000, hedgeAfterMs: 0, minAttemptMs: 10, acquireWaitMs: 100 };

  it('이름이 같으면 AI 를 다시 부르지 않고 자료의 값을 쓴다. 먹은 양은 사진에서 추정한 값 그대로다', async () => {
    const fetchImpl = vi.fn();
    const run = usage();
    const [kimbap] = await fillFromFoodDb([item('김밥')], DB, { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning }, 10_000, run);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(kimbap).toMatchObject({
      estimated_grams: 300,
      per_100g: { carbs: 20, protein: 4.8, fat: 4.6, kcal: 140 },
      db: { name: '김밥', origin: '가정식(분석값)', serving_g: 230, matched: 'name' },
      // 300g × 140kcal/100g (AI 추정값으로는 576kcal 였다)
      nutrition: { carbs_g: 60, protein_g: 14.4, fat_g: 13.8, kcal: 420 },
      ai_raw: { name: '김밥', food_db: { name: '김밥', matched: 'name' } },
    });
  });

  it('이름이 같지 않으면 비슷한 후보 가운데 같은 음식을 AI 가 고른다. AI 는 번호만 답한다', async () => {
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks({ picks: [{ i: 0, k: 0 }, { i: 1, k: null }, { i: 2, k: 9 }] }), init.signal));
    const run = usage();
    const out = await fillFromFoodDb([item('불고기'), item('붕어빵'), item('아이스 아메리카노', { category: '음료' })], DB, { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning }, 10_000, run);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(run.attempts).toBe(1);
    expect(out[0]).toMatchObject({ per_100g: { kcal: 170 }, db: { name: '소불고기', matched: 'similar' } });
    // 고르지 않은 음식과, 없는 번호를 답한 음식은 AI 추정값 그대로다
    expect(out[1]).toMatchObject({ per_100g: { carbs: 33, protein: 6, fat: 4 }, db: null });
    expect(out[2]).toMatchObject({ per_100g: { carbs: 33, protein: 6, fat: 4 }, db: null });

    // 보낸 것: 이름과 후보 이름뿐 (사진도, 영양값도 보내지 않는다)
    const body = JSON.parse(fetchImpl.mock.calls[0]![1].body as string);
    expect(body.systemInstruction.parts[0].text).toContain('식품 영양성분 자료의 이름');
    expect(body.generationConfig.temperature).toBe(0);
    const sent = JSON.parse(body.contents[0].parts[0].text);
    expect(sent.items[0]).toEqual({ i: 0, name: '불고기', generic_name: null, category: '한식', note: null, candidates: [{ k: 0, name: '소불고기', group: '구이류' }, { k: 1, name: '오리불고기', group: '구이류' }] });
    expect(JSON.stringify(sent)).not.toContain('kcal');
  });

  it('영양성분표에서 읽은 항목은 건드리지 않는다. 고르는 요청이 실패해도 분석 결과는 그대로 쓴다', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: { code: 400, message: 'bad', status: 'INVALID_ARGUMENT' } }), { status: 400 }));
    const label = item('김밥', { from_label: true });
    const out = await fillFromFoodDb([label, item('불고기')], DB, { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning }, 10_000, usage());
    expect(out[0]).toBe(label);
    expect(out[1]).toMatchObject({ db: null, per_100g: { carbs: 33, protein: 6, fat: 4 } });
    // 남은 시간이 모자라면 고르는 요청을 보내지 않는다
    const none = vi.fn();
    await fillFromFoodDb([item('불고기')], DB, { pool: new GeminiKeyPool(['k1']), fetchImpl: none, tuning }, 2_000, usage());
    expect(none).not.toHaveBeenCalled();
  });

  it('분석 한 번의 흐름: 사진 분석 → 자료에서 찾기', async () => {
    const analysis = {
      is_food: true,
      items: [
        { name: '돌솥비빔밥', category: '한식', estimated_grams: 450, grams_confidence: 'high', per_100g: { carbs: 24.5, protein: 5.8, fat: 4.2 }, note: '고추장 포함', from_label: false, label: null },
        { name: '불고기', category: '한식', estimated_grams: 150, grams_confidence: 'medium', per_100g: { carbs: 6, protein: 18, fat: 10 }, note: null, from_label: false, label: null },
      ],
    };
    expect(validateFoodAnalysis(analysis).ok).toBe(true);
    let n = 0;
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks(n++ === 0 ? analysis : { picks: [{ i: 1, k: 0 }] }), init.signal));
    const run = await runFoodAnalysis([{ data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), mimeType: 'image/jpeg' }], { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning, foodDb: DB });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(run.errorCode).toBeNull();
    expect(run.attempts).toBe(2);
    expect(run.result!.items.map((it) => [it.name, it.db?.name, it.per_100g.kcal, it.nutrition?.kcal])).toEqual([
      ['돌솥비빔밥', '돌솥 비빔밥', 101, 454.5],
      ['불고기', '소불고기', 170, 255],
    ]);
  });
});

describe('먹은 양: 자료의 1인분을 사전값으로 쓴다', () => {
  const fill = async (it: AnalyzedItem) => (await fillFromFoodDb([it], DB, {}, 0, usage()))[0]!;

  it('사진에서 본 양이 1인분의 0.4~2배 안이면 그대로, 벗어나면 1인분 쪽으로 당기고 정확도를 낮춘다', async () => {
    expect(await fill(item('김밥', { estimated_grams: 300, grams_confidence: 'high' }))).toMatchObject({ estimated_grams: 300, grams_confidence: 'high' });
    // 1인분 230g: 2,000g 은 말이 안 된다 → 460g (2배)
    expect(await fill(item('김밥', { estimated_grams: 2000, grams_confidence: 'high' }))).toMatchObject({ estimated_grams: 460, grams_confidence: 'low', nutrition: { kcal: 644 } });
    // 30g 도 → 92g (0.4배)
    expect(await fill(item('김밥', { estimated_grams: 30, grams_confidence: 'medium' }))).toMatchObject({ estimated_grams: 92, grams_confidence: 'low' });
  });

  it('먹은 양을 추정하지 못했으면 자료의 1인분, 자료에도 없으면 그 종류의 일반적인 1인분 (빈칸으로 두지 않는다)', async () => {
    expect(await fill(item('김밥', { estimated_grams: null, nutrition: null }))).toMatchObject({ estimated_grams: 230, grams_confidence: 'low', nutrition: { kcal: 322 } });
    expect(await fill(item('달걀말이', { estimated_grams: null, nutrition: null }))).toMatchObject({ estimated_grams: 300, grams_confidence: 'low' });
    const unknown = await fill(item('처음 보는 음식', { category: '디저트/간식', estimated_grams: null, nutrition: null }));
    expect(unknown).toMatchObject({ estimated_grams: 80, grams_confidence: 'low', db: null });
    expect(unknown.nutrition).not.toBeNull();
  });

  it('보이는 이름이 자료에 없으면 흔한 이름으로 찾는다 (이름은 보이는 대로 둔다)', async () => {
    const r = await fill(item('꽃게백김밥', { ai_raw: { name: '꽃게백김밥', generic_name: '김밥' } }));
    expect(r).toMatchObject({ name: '꽃게백김밥', db: { name: '김밥', matched: 'name' }, per_100g: { kcal: 140 } });
  });
});

describe('메뉴 목록 + 영양소 상세: 자료를 찾은 뒤에도 더하면 적힌 합계와 같다', () => {
  beforeEach(() => __resetGeminiStateForTests());
  it('자료에서 찾은 음식은 그 비율을 몫으로 삼아 다시 나눈다 (합계 300 kcal · 탄 40 · 단 10 · 지 11)', async () => {
    const row = (name: string, kcal: number) => ({
      from_label: true,
      label: { serving_name: null, serving_grams: null, total_grams: null, per_serving: { kcal, carbs_g: null, protein_g: null, fat_g: null }, per_total: null, per_100: null, check: null, legible: true, bbox: [0, 0, 1, 1] },
      name, generic_name: name, category: '분식', count: null, grams_each: null, estimated_grams: null, grams_confidence: 'high', reference: null, per_100g: { carbs: 20, protein: 5, fat: 5 },
    });
    const analysis = { image_type: 'menu_kcal', image_types: ['menu_kcal', 'nutrition_screen'], is_food: true, list_total_kcal: 300, list_total: { kcal: 300, carbs_g: 40, protein_g: 10, fat_g: 11 }, items: [row('김밥', 200), row('처음 보는 반찬', 100)] };
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks(analysis), init.signal));
    const run = await runFoodAnalysis([{ data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]), mimeType: 'image/jpeg' }, { data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 2]), mimeType: 'image/jpeg' }], {
      pool: new GeminiKeyPool(['k1']), fetchImpl, tuning: { stallTimeoutMs: 1000, hedgeAfterMs: 0, minAttemptMs: 10, acquireWaitMs: 100 }, foodDb: DB,
    });
    const items = run.result!.items;
    expect(items[0]!.db?.name).toBe('김밥');
    const total = (k: 'carbs_g' | 'protein_g' | 'fat_g' | 'kcal') => Math.round(items.reduce((s, i) => s + i.nutrition![k], 0) * 10) / 10;
    expect([total('kcal'), total('carbs_g'), total('protein_g'), total('fat_g')]).toEqual([300, 40, 10, 11]);
    expect(items.every((i) => i.macros_estimated)).toBe(true);
  });
});

describe('열량만 적힌 줄: 탄·단·지는 자료의 비율을 표기 열량에 맞춰 나눈다', () => {
  it('열량은 적힌 값 그대로, 탄·단·지는 자료의 비율, 추정 표시는 남는다', async () => {
    const v = validateFoodAnalysis({
      image_type: 'menu_kcal',
      is_food: true,
      list_total_kcal: null,
      items: [
        {
          from_label: true,
          label: { serving_name: null, serving_grams: null, total_grams: null, per_serving: { kcal: 300, carbs_g: null, protein_g: null, fat_g: null }, per_total: null, per_100: null, check: null, legible: true, bbox: [0, 0, 1, 1] },
          name: '김밥', generic_name: '김밥', category: '분식', count: null, grams_each: null, estimated_grams: null, grams_confidence: 'high', reference: null,
          per_100g: { carbs: 50, protein: 1, fat: 1 }, // AI 가 적은 비율
        },
      ],
    });
    if (!v.ok) throw new Error(v.reason);
    const [r] = await fillFromFoodDb(v.value.items, DB, {}, 0, usage());
    // 자료의 김밥 100g: 탄 20 · 단 4.8 · 지 4.6 → 4·4·9 로 140.6kcal → 300kcal 이면 2.134배
    expect(r).toMatchObject({
      amount_unit: 'serving',
      macros_estimated: true,
      from_label: true,
      db: { name: '김밥', matched: 'name' },
      serving: { name: '1인분', count: 1, per: { carbs: 42.7, protein: 10.2, fat: 9.8, kcal: 300 } },
      nutrition: { kcal: 300 },
    });
  });
});
