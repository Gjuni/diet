import { dishKind, unbias } from '../src/services/dishBias.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fillFromFoodDb, plausibleMatch, validateFoodAnalysis, withFoodDb, type AnalyzedItem } from '../src/services/foodAnalysis.js';
import { runFoodAnalysis } from '../src/services/foodPipeline.js';
import { FoodDb, nameKey, type FoodDbEntry } from '../src/services/foodDb.js';
import { __resetGeminiStateForTests } from '../src/services/gemini.js';
import { GeminiKeyPool } from '../src/services/geminiKeyPool.js';
import { answerChunks, sse } from './helpers/fakeGemini.js';
import { realDb } from './helpers/foodFixture.js';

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

  it('식약처 API 가 준 줄로 자료를 만든다 (음식 묶음만, 같은 이름은 믿을 만한 줄부터)', () => {
    const db = realDb();
    expect(db.size).toBeGreaterThan(40);
    expect(db.findExact('김밥')).toMatchObject({ name: '김밥', origin: '가정식(분석값)', kcal: 140, serving_g: 230 });
    // 품목대표에 섞여 오는 원재료(농축수산물)는 넣지 않는다
    expect(db.candidates('멥쌀')).toEqual([]);
    expect(db.menus!.size).toBeGreaterThan(30);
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

  it('이름이 같지 않으면 비슷한 후보 가운데 같은 음식을 AI 가 고른다. 추정(est)이 없으면 있는 값만 쓴다', async () => {
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks({ picks: [{ i: 0, k: 0 }, { i: 1, k: null }, { i: 2, k: 9 }] }), init.signal));
    const run = usage();
    const out = await fillFromFoodDb([item('불고기'), item('붕어빵'), item('아이스 아메리카노', { category: '음료' })], DB, { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning }, 10_000, run);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(run.attempts).toBe(1);
    expect(out[0]).toMatchObject({ per_100g: { kcal: 170 }, db: { name: '소불고기', matched: 'similar' } });
    // 고르지 않은 음식과, 없는 번호를 답한 음식은 AI 추정값 그대로다
    expect(out[1]).toMatchObject({ per_100g: { carbs: 33, protein: 6, fat: 4 }, db: null });
    expect(out[2]).toMatchObject({ per_100g: { carbs: 33, protein: 6, fat: 4 }, db: null });

    // 보낸 것: 이름과 자료의 후보(100g당 값 포함)뿐. 사진도, 사진에서 추정한 값도 보내지 않는다 (따로 한 추정이어야 평균의 뜻이 있다)
    const body = JSON.parse(fetchImpl.mock.calls[0]![1].body as string);
    expect(body.systemInstruction.parts[0].text).toContain('식품 영양성분 자료의 이름');
    expect(body.generationConfig.temperature).toBe(0);
    const sent = JSON.parse(body.contents[0].parts[0].text);
    expect(sent.items[0]).toEqual({ i: 0, name: '불고기', generic_name: null, category: '한식', note: null, need: 'same', candidates: [expect.objectContaining({ k: 0, name: '소불고기', group: '구이류', measured: true, kcal: 170 }), expect.objectContaining({ k: 1, name: '오리불고기' })] });
    expect(body.contents[0].parts).toHaveLength(1);
    expect(Object.keys(sent.items[0])).toEqual(['i', 'name', 'generic_name', 'category', 'note', 'need', 'candidates']);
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
      // 재료량으로 계산한 값(101)은 AI 의 추정(24.5·5.8·4.2 → 159)과 반씩 섞는다
      ['돌솥비빔밥', '돌솥 비빔밥', 130, 585],
      // 이름이 같지 않은 자료(170)는 AI 의 추정(6·18·10 → 186)과 반씩 섞는다
      ['불고기', '소불고기', 178, 267],
    ]);
  });
});

describe('양: 사진에서 본 양이 먼저다. 자료의 1인분은 양을 모를 때만 쓴다', () => {
  const fill = async (it: AnalyzedItem) => (await fillFromFoodDb([it], DB, {}, 0, usage()))[0]!;

  it('사진에서 본 양은 자료의 1인분(230g)과 많이 달라도 그대로 둔다: 여럿이 먹는 큰 접시, 몇 개만 덜어 낸 접시', async () => {
    expect(await fill(item('김밥', { estimated_grams: 300, grams_confidence: 'high' }))).toMatchObject({ estimated_grams: 300, grams_confidence: 'high' });
    expect(await fill(item('김밥', { estimated_grams: 2000, grams_confidence: 'high' }))).toMatchObject({ estimated_grams: 2000, grams_confidence: 'high', nutrition: { kcal: 2800 } });
    expect(await fill(item('김밥', { estimated_grams: 30, grams_confidence: 'medium' }))).toMatchObject({ estimated_grams: 30, grams_confidence: 'medium', nutrition: { kcal: 42 } });
  });

  it('먹은 양을 추정하지 못했으면 자료의 1인분, 자료에도 없으면 그 종류의 일반적인 1인분 (빈칸으로 두지 않는다)', async () => {
    expect(await fill(item('김밥', { estimated_grams: null, nutrition: null }))).toMatchObject({ estimated_grams: 230, grams_confidence: 'low', nutrition: { kcal: 322 } });
    expect(await fill(item('달걀말이', { estimated_grams: null, nutrition: null }))).toMatchObject({ estimated_grams: 300, grams_confidence: 'low' });
    const unknown = await fill(item('처음 보는 음식', { category: '디저트/간식', estimated_grams: null, nutrition: null }));
    expect(unknown).toMatchObject({ estimated_grams: 80, grams_confidence: 'low', db: null });
    expect(unknown.nutrition).not.toBeNull();
  });

  it('보이는 이름이 자료에 없으면 흔한 이름으로 찾는다 (이름은 보이는 대로 둔다). 같은 음식은 아니므로 "비슷한 이름"으로 다룬다', async () => {
    const r = await fill(item('꽃게백김밥', { ai_raw: { name: '꽃게백김밥', generic_name: '김밥' } }));
    expect(r).toMatchObject({ name: '꽃게백김밥', db: { name: '김밥', matched: 'similar' }, per_100g: { kcal: 140 } });
    // 사진에서 본 추정(꽃게가 든 김밥)이 있으면 반씩 섞는다: 140 과 176 → 158
    const per = { carbs: 20, protein: 10, fat: 6.2 };
    const m = await fill(item('꽃게백김밥', { per_100g: per, ai_raw: { name: '꽃게백김밥', generic_name: '김밥', per_100g: per } }));
    expect(m.per_100g).toMatchObject({ carbs: 20, protein: 7.4, kcal: 157.9 });
  });
});

describe('미세하게 다른 음식: 차돌짬뽕에 짬뽕의 값을 넣지 않는다', () => {
  const seen = (name: string, generic: string, per = { carbs: 10, protein: 5, fat: 4 }) => item(name, { per_100g: per, ai_raw: { name, generic_name: generic, per_100g: per } });

  it('만든 자료에서 세부 종류를 찾는다 (줄여 쓴 말, 낱말 순서가 달라도)', () => {
    const db = realDb();
    const find = (name: string, generic: string) => db.findVariant(name, generic)?.name ?? null;
    expect(find('차돌짬뽕', '짬뽕')).toBe('짬뽕_차돌박이');
    expect(find('차돌박이 짬뽕', '짬뽕')).toBe('짬뽕_차돌박이');
    expect(find('굴짬뽕', '짬뽕')).toBe('짬뽕_굴');
    expect(find('꽃게백짬뽕', '짬뽕')).toBe('짬뽕_백짬뽕');
    // 자료에 없는 세부 종류는 억지로 고르지 않는다
    expect(find('고기짬뽕', '짬뽕')).toBeNull();
    expect(find('짬뽕', '짬뽕')).toBeNull();
  });

  it('AI 를 더 부르지 않고 차돌박이 짬뽕의 값을 쓴다 (사진의 추정과 반씩)', async () => {
    const fetchImpl = vi.fn();
    const [plain, beef] = await fillFromFoodDb([seen('짬뽕', '짬뽕'), seen('차돌짬뽕', '짬뽕')], realDb(), { pool: new GeminiKeyPool(['k1']), fetchImpl }, 10_000, usage());
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(plain!.db).toMatchObject({ name: '짬뽕', matched: 'name' });
    expect(beef!.db).toMatchObject({ name: '짬뽕_차돌박이', matched: 'similar' });
    expect(beef!.per_100g.kcal!).toBeGreaterThan(plain!.per_100g.kcal! * 1.2);
    expect(beef!.per_100g.fat).toBeGreaterThan(plain!.per_100g.fat * 1.5);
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

describe('열량만 적힌 줄은 이름이 같은 업체의 값·괄호 안 이름의 줄도 전처럼 자료의 비율을 그대로 쓴다', () => {
  // 사진에서 본 음식이면 이런 줄을 "비슷한 이름"으로 다뤄 본 값과 섞지만, 메뉴 목록의 줄은 음식을 본 것이 아니어서 섞을 값이 없다
  const kcalOnly = (name: string) => {
    const v = validateFoodAnalysis({
      image_type: 'menu_kcal',
      is_food: true,
      list_total_kcal: null,
      items: [
        {
          from_label: true,
          label: { serving_name: null, serving_grams: null, total_grams: null, per_serving: { kcal: 300, carbs_g: null, protein_g: null, fat_g: null }, per_total: null, per_100: null, check: null, legible: true, bbox: [0, 0, 1, 1] },
          name, generic_name: name, category: '양식', count: null, grams_each: null, estimated_grams: null, grams_confidence: 'high', reference: null,
          per_100g: { carbs: 50, protein: 1, fat: 1 }, // AI 가 적은 비율 (음식을 보지 않고 적은 것이다)
        },
      ],
    });
    if (!v.ok) throw new Error(v.reason);
    return v.value.items;
  };
  const db = new FoodDb([entry('새우버거', 260, 26, 10, 13, { origin: '업체가 낸 값' }), entry('쑥전(부침개)', 180, 24, 5, 7)]);

  it('업체가 낸 값의 줄', async () => {
    const [r] = await fillFromFoodDb(kcalOnly('새우버거'), db, {}, 0, usage());
    // 자료의 비율 26 · 10 · 13 (4·4·9 로 261kcal) 을 300kcal 에 맞춘다 → 29.9 · 11.5 · 14.9
    expect(r).toMatchObject({ from_label: true, macros_estimated: true, db: { name: '새우버거', matched: 'name' }, nutrition: { kcal: 300 } });
    expect(r!.serving!.per).toMatchObject({ carbs: 29.9, protein: 11.5, fat: 14.9 });
  });

  it('괄호 안의 다른 이름으로 찾은 줄', async () => {
    const [r] = await fillFromFoodDb(kcalOnly('부침개'), db, {}, 0, usage());
    expect(r).toMatchObject({ db: { name: '쑥전(부침개)', matched: 'name' }, nutrition: { kcal: 300 } });
  });
});

// -----------------------------------------------------------------------------
// 열량만 적힌 줄: 열량 = 탄 × 4 + 단 × 4 + 지 × 9 가 항상 성립한다 (탄·단·지 0 · 0 · 0 은 내보내지 않는다)
// -----------------------------------------------------------------------------
describe('열량만 적힌 줄의 탄·단·지: 자료 → 가장 가까운 음식 → AI 의 추정 → 종류별 일반 비율', () => {
  beforeEach(() => __resetGeminiStateForTests());
  const tuning = { stallTimeoutMs: 1000, hedgeAfterMs: 0, minAttemptMs: 10, acquireWaitMs: 100 };
  const formula = (n: { carbs_g: number; protein_g: number; fat_g: number }) => n.carbs_g * 4 + n.protein_g * 4 + n.fat_g * 9;
  /** 실제 모델의 답 그대로: 음식 사진 + 메뉴 목록, 맞춘 줄에 열량만 있고 per_100g 는 null */
  const matched = (name: string, generic: string, kcal: number, grams: number, over: Record<string, unknown> = {}) => ({
    from_label: true,
    label: { serving_name: null, serving_grams: null, total_grams: null, per_serving: { kcal, carbs_g: null, protein_g: null, fat_g: null }, per_total: null, per_100: null, check: null, legible: true, bbox: [0, 0, 1, 1], image: 2 },
    name, generic_name: generic, category: '중식', count: null, grams_each: null, estimated_grams: grams, grams_confidence: 'medium', reference: '그릇', per_100g: null, ...over,
  });
  const analyzed = (items: unknown[], top: Record<string, unknown> = {}) => {
    const v = validateFoodAnalysis({ image_type: 'food', image_types: ['food', 'menu_kcal'], is_food: true, list_total_kcal: 977, items, ...top });
    if (!v.ok) throw new Error(v.reason);
    return v.value.items;
  };

  it('AI 가 비율을 적지 않았고 자료에도 없어도 0 · 0 · 0 이 아니다: 종류별 일반 비율로 나누고 식이 성립한다', () => {
    const [it] = analyzed([matched('동파육만두튀김', '튀김만두', 133, 120)]);
    expect(it).toMatchObject({ amount_unit: 'g', estimated_grams: 120, macros_estimated: true });
    expect(it!.ai_raw.ratio_from).toBe('category');
    const n = it!.nutrition!;
    expect(n.carbs_g).toBeGreaterThan(0);
    expect(n.protein_g).toBeGreaterThan(0);
    expect(n.fat_g).toBeGreaterThan(0);
    expect(Math.abs(n.kcal - 133)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(formula(n) - 133)).toBeLessThanOrEqual(4);
    // 음식 사진 없이 목록만 올렸을 때(제공량 단위)도 같다
    const [alone] = analyzed([matched('동파육만두튀김', '튀김만두', 133, 120, { estimated_grams: null })], { image_type: 'menu_kcal', image_types: ['menu_kcal'] });
    expect(alone!.amount_unit).toBe('serving');
    expect(Math.abs(formula(alone!.nutrition!) - 133)).toBeLessThanOrEqual(1);
  });

  it('AI 가 0 · 0 · 0 을 비율로 적어 와도 비율로 쓰지 않는다', () => {
    const [it] = analyzed([matched('동파육만두튀김', '튀김만두', 133, 120, { per_100g: { carbs: 0, protein: 0, fat: 0 } })]);
    expect(it!.ai_raw.ratio_from).toBe('category');
    expect(formula(it!.nutrition!)).toBeGreaterThan(125);
  });

  it('자료에 같은 음식이 없으면 가장 가까운 음식의 비율을 쓴다 (열량은 적힌 값 그대로)', async () => {
    const items = analyzed([matched('동파육불고기튀김', '불고기튀김', 300, 150)]);
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks({ picks: [{ i: 0, k: 0, est: null }] }), init.signal));
    const [r] = await fillFromFoodDb(items, DB, { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning }, 20_000, usage());
    const sent = JSON.parse(JSON.parse(fetchImpl.mock.calls[0]![1].body as string).contents[0].parts[0].text);
    expect(sent.items[0]).toMatchObject({ need: 'closest', name: '동파육불고기튀김' });
    expect(sent.items[0].candidates.length).toBeGreaterThan(0);
    expect(r).toMatchObject({ db: { matched: 'closest' }, macros_estimated: true });
    expect(r!.ai_raw.ratio_from).toBe('db_closest');
    expect(Math.abs(r!.nutrition!.kcal - 300)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(formula(r!.nutrition!) - 300)).toBeLessThanOrEqual(5);
  });

  it('가까운 음식도 없으면 AI 가 그 음식의 일반 값을 추정하고, 그 비율로 나눈다. 틀린 추정(합 > 100, 0 · 0 · 0)은 쓰지 않는다', async () => {
    const items = analyzed([matched('쿵파오치킨', '쿵파오치킨', 420, 250)]);
    expect(items[0]!.ai_raw.ratio_from).toBe('category');
    const ask = async (est: unknown) => {
      __resetGeminiStateForTests();
      const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks({ picks: [{ i: 0, k: null, est }] }), init.signal));
      const [r] = await fillFromFoodDb(items, DB, { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning }, 20_000, usage());
      expect(fetchImpl).toHaveBeenCalledTimes(1); // 후보가 없어도 물어본다
      return r!;
    };
    const good = await ask({ carbs: 8, protein: 16, fat: 10 });
    expect(good.ai_raw.ratio_from).toBe('ai');
    // 8 : 16 : 10 → 186kcal/100g → 420kcal 이면 2.258배
    expect(good.nutrition).toMatchObject({ kcal: 420 });
    expect(Math.abs(good.nutrition!.carbs_g - 18.1)).toBeLessThanOrEqual(0.3);
    expect(Math.abs(good.nutrition!.protein_g - 36.1)).toBeLessThanOrEqual(0.3);
    expect(Math.abs(formula(good.nutrition!) - 420)).toBeLessThanOrEqual(5);
    for (const bad of [{ carbs: 0, protein: 0, fat: 0 }, { carbs: 80, protein: 30, fat: 20 }, null]) {
      const kept = await ask(bad);
      expect(kept.ai_raw.ratio_from).toBe('category');
      expect(formula(kept.nutrition!)).toBeGreaterThan(400);
    }
  });

  it('메뉴 목록 + 영양소 상세: 더하면 적힌 합계와 같고, 줄마다도 열량의 식이 성립한다', () => {
    const rows = [['꽃게백짬뽕', 595], ['동파육만두튀김', 133], ['콘샐러드', 173], ['중국식오이무침', 72], ['단무지', 4]] as const;
    const items = analyzed(rows.map(([name, kcal]) => matched(name, name, kcal, 0, { estimated_grams: null })), {
      image_type: 'menu_kcal', image_types: ['menu_kcal', 'nutrition_screen'], list_total: { kcal: 977, carbs_g: 121, protein_g: 34, fat_g: 39 },
    });
    const total = (k: 'carbs_g' | 'protein_g' | 'fat_g') => Math.round(items.reduce((s, i) => s + i.nutrition![k], 0) * 10) / 10;
    expect([total('carbs_g'), total('protein_g'), total('fat_g')]).toEqual([121, 34, 39]);
    // 적힌 합계의 4·4·9 는 971kcal (표기 977 과 0.6% 차이) → 줄마다 그 몫만큼
    items.forEach((it, i) => {
      const want = (rows[i]![1] * 971) / 977;
      expect(Math.abs(formula(it.nutrition!) - want), it.name).toBeLessThanOrEqual(Math.max(1.5, want * 0.02));
      expect(it.nutrition!.kcal).toBe(rows[i]![1]);
    });
  });
});

describe('자료를 그대로 믿지 않는다: 다른 음식에 맞춰지거나, 계산값이 낮은 것', () => {
  const kit = entry('스테이크_간편조리세트_양갈비 스테이크', 151, 13.1, 9.5, 6.8, { origin: '외식(분석값)', serving_g: 555 });
  const lamb = (over: Partial<AnalyzedItem> = {}) => {
    const per = { carbs: 1, protein: 22, fat: 18 };
    return item('양갈비구이', { per_100g: per, estimated_grams: 250, ai_raw: { name: '양갈비구이', per_100g: per }, ...over });
  };

  it('"비슷한 이름"이어도 열량의 구성이 사진의 음식과 다르면 쓰지 않는다 (양갈비구이에 탄수화물 46g 이 나오던 것)', () => {
    expect(plausibleMatch({ carbs: 1, protein: 22, fat: 18 }, kit, false)).toBe(false);
    const kept = withFoodDb(lamb(), kit, 'similar');
    expect(kept.db).toBeNull();
    expect(kept.per_100g).toEqual({ carbs: 1, protein: 22, fat: 18 });
    // 같은 종류의 고기구이면 쓴다
    const beef = entry('갈비구이_소고기', 241, 1.6, 25.9, 14.6, { origin: '가정식(분석값)' });
    expect(withFoodDb(lamb(), beef, 'similar').db?.name).toBe('갈비구이_소고기');
    // 구성은 같아도 100g당 열량이 1.8배 넘게 다르면 다른 음식이다 (국물 음식 ↔ 마른 음식)
    expect(plausibleMatch({ carbs: 20, protein: 5, fat: 4 }, entry('죽', 45, 6.8, 1.7, 1.2), false)).toBe(false);
  });

  it('재료량으로 계산한 값은 치우침을 바로잡은 AI 의 추정과 반씩 섞고, 실제로 분석한 값은 그대로 쓴다', () => {
    const per = { carbs: 20, protein: 12, fat: 12 }; // 236kcal
    const it_ = item('탕수육', { per_100g: per, ai_raw: { name: '탕수육', per_100g: per } });
    const calc = entry('탕수육', 173.3, 17.2, 10.3, 6.7, { origin: '외식(재료량으로 계산)' });
    // 추정 20·12·12 → 튀김이라 ×1.19 → 23.8·14.3·14.3 (280.8kcal). 이 음식의 실측값은 227kcal
    expect(withFoodDb(it_, calc, 'name').per_100g).toEqual({ carbs: 20.5, protein: 12.3, fat: 10.5, kcal: 227.1 });
    const measured = entry('탕수육', 227, 20.5, 12.4, 10.7, { origin: '외식(분석값)' });
    expect(withFoodDb(it_, measured, 'name').per_100g).toEqual({ carbs: 20.5, protein: 12.4, fat: 10.7, kcal: 227 });
  });

  it('만든 자료: 밀키트가 없고, 성분을 더하면 100g 이 안 되던 계산값이 바로잡혀 있다', () => {
    const db = realDb();
    expect(db.candidates('양갈비구이', 20).some((c) => c.name.includes('간편조리'))).toBe(false);
    expect(db.findExact('탕수육')!.kcal).toBeGreaterThan(160); // 전에는 113
    expect(db.findExact('돼지갈비구이')!.protein).toBeGreaterThan(12); // 전에는 8
    expect(db.findExact('짬뽕')!.kcal).toBe(58); // 분석한 값은 그대로
  });
});

describe('AI 추정의 치우침을 바로잡고, 따로 한 두 추정을 평균한다', () => {
  beforeEach(() => __resetGeminiStateForTests());
  const tuning = { stallTimeoutMs: 1000, hedgeAfterMs: 0, minAttemptMs: 10, acquireWaitMs: 100 };
  const seen = (name: string, per: { carbs: number; protein: number; fat: number }, over: Partial<AnalyzedItem> = {}) => item(name, { per_100g: per, ai_raw: { name, per_100g: per }, ...over });
  const answer = (picks: unknown[]) => ({ pool: new GeminiKeyPool(['k1']), tuning, fetchImpl: vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks({ picks }), init.signal)) });

  it('이름의 끝말로 종류를 나눈다. 재어 보지 않았거나 결과가 엇갈린 종류는 손대지 않는다', () => {
    const kinds = (names: string[]) => names.map((n) => dishKind(n));
    expect(kinds(['육개장', '김치찌개', '갈비탕', '부대 전골'])).toEqual(['국물', '국물', '국물', '국물']);
    expect(kinds(['꽃게백짬뽕', '칼국수', '라면', '국수_비빔국수'])).toEqual(['면', '면', '면', '면']);
    expect(kinds(['시금치나물', '양갈비구이', '치즈돈까스', '깍두기'])).toEqual(['무침', '구이', '튀김', '절임']);
    expect(kinds(['크림파스타', '연어샐러드', '사탕', '제육볶음', '호박죽', '비빔밥', '모둠회', '갈비찜'])).toEqual(Array(8).fill(null));
  });

  it('세 영양소에 같은 값을 곱한다 → 탄·단·지 비율과 열량 식은 그대로다. 100g 을 넘지 않는다', () => {
    const r = unbias({ carbs: 6, protein: 5, fat: 4 }, ['육개장'], 'one');
    expect(r.carbs / r.protein).toBeCloseTo(6 / 5);
    expect(r.carbs * 4 + r.protein * 4 + r.fat * 9).toBeCloseTo(80 * 0.71);
    const full = unbias({ carbs: 60, protein: 10, fat: 25 }, ['감자튀김'], 'one');
    expect(full.carbs + full.protein + full.fat).toBeCloseTo(100);
    // 보이는 이름으로 모르면 흔한 이름으로
    expect(unbias({ carbs: 10, protein: 5, fat: 5 }, ['얼큰이', '순두부찌개'], 'one').carbs).toBeCloseTo(7.1);
  });

  it('자료에 없는 음식: 사진의 추정과 따로 한 추정의 평균 → 종류별 보정. 먹은 양은 그대로 두고 열량만 다시 계산한다', async () => {
    const [r] = await fillFromFoodDb([seen('버섯들깨탕', { carbs: 6, protein: 5, fat: 4 }, { estimated_grams: 400 })], DB, answer([{ i: 0, k: null, est: { carbs: 4, protein: 3, fat: 2 } }]), 10_000, usage());
    // 평균 5·4·3 → 국물 ×0.81
    expect(r).toMatchObject({ estimated_grams: 400, db: null, per_100g: { carbs: 4.1, protein: 3.2, fat: 2.4 }, ai_raw: { est: { carbs: 4, protein: 3, fat: 2 } } });
    expect(r!.nutrition!.kcal).toBeLessThan(400 * 0.8);
  });

  it('따로 한 추정이 없거나 말이 안 되면 사진의 추정만 바로잡는다 (한 번만)', async () => {
    const own = { carbs: 6, protein: 5, fat: 4 };
    for (const est of [null, { carbs: 0, protein: 0, fat: 0 }, { carbs: 90, protein: 30, fat: 5 }, { carbs: -1, protein: 3, fat: 2 }]) {
      const [r] = await fillFromFoodDb([seen('버섯들깨탕', own)], DB, answer([{ i: 0, k: null, est }]), 10_000, usage());
      expect(r!.per_100g).toMatchObject({ carbs: 4.3, protein: 3.6, fat: 2.8 });
      __resetGeminiStateForTests();
    }
  });

  it('열량이 거의 없는 것과 술(알코올의 열량이 따로 있다)은 건드리지 않는다', async () => {
    const tea = seen('보리차 냉국', { carbs: 0.5, protein: 0.1, fat: 0 });
    const beer = item('생맥주탕', { per_100g: { carbs: 3, protein: 0.5, fat: 0, kcal: 46 }, ai_raw: { name: '생맥주탕', per_100g: { carbs: 3, protein: 0.5, fat: 0 } } });
    const out = await fillFromFoodDb([tea, beer], DB, {}, 0, usage());
    expect(out[0]!.per_100g).toEqual(tea.per_100g);
    expect(out[1]!.per_100g).toEqual(beer.per_100g);
  });

  it('표기만 다른 이름은 같은 음식으로 찾는다 (모둠/모듬, 자장/짜장, 찌게/찌개)', () => {
    const db = new FoodDb([entry('모듬회', 120, 2, 20, 3), entry('짜장면', 130, 22, 4, 3), entry('김치찌개', 60, 3, 5, 3)]);
    expect(['모둠회', '자장면', '김치찌게'].map((n) => db.findExact(n)?.name)).toEqual(['모듬회', '짜장면', '김치찌개']);
  });
});
