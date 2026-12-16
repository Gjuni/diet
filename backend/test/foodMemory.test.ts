import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { query } from '../src/db.js';
import { clock } from '../src/lib/time.js';
import { runFoodAnalysis, slimAiRaw, validateFoodAnalysis, type AnalyzedItem } from '../src/services/foodAnalysis.js';
import { FoodDb } from '../src/services/foodDb.js';
import { loadFoodMemory, memoryPrompt, recallFoods, sameIngredients, withUserGrams, type MemoryFood } from '../src/services/foodMemory.js';
import { __resetGeminiStateForTests } from '../src/services/gemini.js';
import { GeminiKeyPool } from '../src/services/geminiKeyPool.js';
import { answerChunks, sse } from './helpers/fakeGemini.js';
import { startTestApp, type TestUser } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

// 서버 시각: 2026-12-15 (화) 21:00 KST
const now = new Date('2026-12-15T12:00:00Z');
const realNow = clock.now;
let db: TestDb;
let app: Awaited<ReturnType<typeof startTestApp>>;
let alice: TestUser;
let bob: TestUser;

beforeAll(async () => {
  clock.now = () => now;
  db = await createTestDb();
  app = await startTestApp();
  alice = await app.signup('앨리스');
  bob = await app.signup('밥');
}, 60_000);
afterAll(async () => {
  clock.now = realNow;
  await app.close();
  await db.end();
});

const raw = (name: string, over: Record<string, unknown> = {}) => ({
  from_label: false, label: null, name, generic_name: name, visible: [], category: '중식', count: null, grams_each: null, estimated_grams: 700,
  grams_confidence: 'high', reference: '그릇', per_100g: { carbs: 12, protein: 5, fat: 3 }, ...over,
});
const analysed = (items: unknown[], top: Record<string, unknown> = {}): AnalyzedItem[] => {
  const r = validateFoodAnalysis({ image_type: 'food', is_food: true, list_total_kcal: null, items, ...top });
  if (!r.ok) throw new Error(r.reason);
  return r.value.items;
};
const column = (kcal: number, carbs: number | null = null, protein: number | null = null, fat: number | null = null) => ({ kcal, carbs_g: carbs, protein_g: protein, fat_g: fat });
const menuRow = (name: string, kcal: number, over: Record<string, unknown> = {}) =>
  raw(name, {
    from_label: true, source_image: 1, estimated_grams: 800,
    label: { serving_name: null, serving_grams: null, total_grams: null, per_serving: column(kcal), per_total: null, per_100: null, check: null, legible: true, bbox: null, image: 2 },
    ...over,
  });

let minute = 0;
/** 분석한 음식을 사용자가 저장한다 (edit: 화면에서 고친 값) */
async function saveAnalysed(user: TestUser, item: AnalyzedItem, edit: { grams?: number; per_100g?: Record<string, number>; name?: string } = {}) {
  const res = await app.as(user).post('/meals', {
    eaten_at: `2026-12-14T12:${String(minute++).padStart(2, '0')}:00+09:00`,
    source: 'ai',
    items: [{ name: edit.name ?? item.name, category: item.category, grams: edit.grams ?? item.estimated_grams, grams_source: edit.grams ? 'user' : 'ai', per_100g: edit.per_100g ?? item.per_100g }],
  });
  expect(res.status).toBe(201);
  await query(db, 'UPDATE meal_items SET ai_raw = $2 WHERE id = $1', [res.body.meal.items[0].id, JSON.stringify(slimAiRaw(item))]);
}
const jjamppong: MemoryFood = {
  name: '꽃게백짬뽕', category: '중식', visible: ['꽃게', '배추', '두부', '흰 국물'],
  per100: { carbs: 10.7, protein: 3.6, fat: 1.9, kcal: 74.4 }, portion: { per: { carbs: 85.6, protein: 28.8, fat: 15.2, kcal: 595 }, grams: 800, each: false },
};
const typed = (name: string, kcal: number, visible: string[] = []): MemoryFood => ({ name, category: '중식', visible, per100: { carbs: 10, protein: 4, fat: 2, kcal }, portion: null });

describe('무엇을 기억하나: 정확히 안 값만, 그 사용자의 것만', () => {
  it('메뉴에서 읽은 값·직접 적은 값·고친 값을 기억한다. AI 의 추정과 다른 사람의 기록은 기억하지 않는다', async () => {
    const [menu] = analysed([menuRow('꽃게백짬뽕', 595, { visible: ['꽃게', '두부', '흰 국물'] })], { image_types: ['food', 'menu_kcal'] });
    await saveAnalysed(alice, menu!);
    const [guess, fixed, weighed] = analysed([raw('제육볶음'), raw('순두부찌개', { visible: ['순두부', '빨간 국물'] }), raw('김치볶음밥')]);
    await saveAnalysed(alice, guess!);
    await saveAnalysed(alice, fixed!, { per_100g: { carbs: 4, protein: 6, fat: 5 } });
    await saveAnalysed(alice, weighed!, { grams: 420 }); // g 만 고쳤다
    await app.as(alice).post('/meals', { eaten_at: '2026-12-14T18:00:00+09:00', source: 'manual', items: [{ name: '구내카페 라떼', category: '음료', grams: 355, per_100g: { carbs: 4.5, protein: 3.1, fat: 3.4 } }] });
    await app.as(bob).post('/meals', { eaten_at: '2026-12-14T18:00:00+09:00', source: 'manual', items: [{ name: '밥의 도시락', category: '한식', grams: 500, per_100g: { carbs: 20, protein: 5, fat: 5 } }] });

    const m = await loadFoodMemory(db, alice.id);
    expect(m.foods.map((f) => f.name).sort()).toEqual(['구내카페 라떼', '꽃게백짬뽕', '순두부찌개']);
    const noodle = m.foods.find((f) => f.name === '꽃게백짬뽕')!;
    expect(noodle.visible).toEqual(['꽃게', '두부', '흰 국물']);
    expect(noodle.portion!.per.kcal).toBe(595); // 메뉴에 적힌 열량
    expect(noodle.portion!.grams!).toBeGreaterThan(790);
    expect(noodle.portion!.grams!).toBeLessThan(810);
    expect(m.foods.find((f) => f.name === '순두부찌개')!.per100).toMatchObject({ carbs: 4, protein: 6, fat: 5 });
    // g 만 고친 음식: g 은 기억하고, AI 의 추정값은 굳히지 않는다
    expect([...m.grams.entries()].sort()).toEqual([['구내카페라떼', 355], ['김치볶음밥', 420]]);
    expect((await loadFoodMemory(db, bob.id)).foods.map((f) => f.name)).toEqual(['밥의 도시락']);
  });

  it('조회에 실패해도 분석은 이어진다 (빈 목록)', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = { query: async () => { throw new Error('연결 끊김'); } } as unknown as TestDb;
    expect((await loadFoodMemory(broken, alice.id)).foods).toEqual([]);
    log.mockRestore();
  });
});

describe('미세하게 다른 음식을 가른다', () => {
  const f = (name: string, visible: string[] = []) => ({ name, visible });
  it('얹은 재료가 한쪽에만 있으면 다른 음식이다', () => {
    const different: Array<[ReturnType<typeof f>, ReturnType<typeof f>]> = [
      [f('짬뽕', ['오징어', '홍합', '빨간 국물']), f('차돌짬뽕', ['차돌박이', '숙주', '빨간 국물'])],
      [f('차돌짬뽕'), f('짬뽕')],
      [f('김밥', ['햄', '당근', '시금치']), f('참치김밥', ['참치', '깻잎'])],
      [f('김치찌개', ['두부']), f('참치김치찌개', ['참치'])],
      [f('돈가스'), f('치즈돈가스')],
      [f('떡볶이'), f('로제떡볶이')],
      [f('해물칼국수', ['바지락', '새우']), f('닭칼국수', ['닭고기'])],
      [f('라떼'), f('바닐라라떼')],
      [f('아이스 아메리카노'), f('카페라떼')],
      [f('콜라', ['얼음']), f('제로콜라')],
    ];
    for (const [a, b] of different) {
      expect(sameIngredients(a, b), `${a.name} / ${b.name}`).toBe(false);
      expect(sameIngredients(b, a), `${b.name} / ${a.name}`).toBe(false);
    }
  });
  it('이름만 다르게 읽었고 보이는 재료가 맞으면 같은 음식이다', () => {
    expect(sameIngredients(f('꽃게우동', ['꽃게', '배추', '두부']), f('꽃게백짬뽕', ['꽃게', '두부']))).toBe(true);
    expect(sameIngredients(f('짬뽕', ['차돌박이', '숙주']), f('차돌짬뽕'))).toBe(true);
    expect(sameIngredients(f('해물짬뽕', ['오징어']), f('짬뽕', ['오징어', '홍합']))).toBe(true);
    expect(sameIngredients(f('굴비구이'), f('굴비'))).toBe(true);
  });
  it('AI 가 잘못 골라도 재료가 다르면 서버가 쓰지 않는다', () => {
    const [it_] = recallFoods(analysed([raw('차돌짬뽕', { visible: ['차돌박이', '숙주', '빨간 국물'], mine: 1 })]), [typed('짬뽕', 58, ['오징어', '홍합', '빨간 국물'])]);
    expect(it_!.name).toBe('차돌짬뽕');
    expect(it_!.ai_raw.remembered).toBeUndefined();
  });
});

describe('기억한 값을 넣는다', () => {
  it('메뉴의 열량만 알던 음식: 양이 비슷하면 적혀 있던 595kcal 그대로, g 은 새 사진에서 본 양이다', () => {
    const [r] = recallFoods(analysed([raw('꽃게우동', { visible: ['꽃게', '두부', '흰 국물'], mine: 1 })]), [jjamppong]);
    expect(r).toMatchObject({ name: '꽃게백짬뽕', estimated_grams: 700, amount_unit: 'g' });
    expect(Math.abs(r!.nutrition!.kcal - 595)).toBeLessThanOrEqual(1);
  });
  it('양이 많이 다르면(반 그릇) 양에 맞춘다', () => {
    const [r] = recallFoods(analysed([raw('꽃게우동', { visible: ['꽃게', '두부'], estimated_grams: 400, mine: 1 })]), [jjamppong]);
    expect(Math.abs(r!.nutrition!.kcal - 297.6)).toBeLessThanOrEqual(1);
  });
  it('무게 없이 "1개당 70kcal"로 기억한 음식은 사진의 개수만큼', () => {
    const cookie: MemoryFood = { name: '쿠키', category: '디저트/간식', visible: [], per100: null, portion: { per: { carbs: 9, protein: 1, fat: 3.3, kcal: 70 }, grams: null, each: true } };
    const [r] = recallFoods(analysed([raw('쿠키', { count: 3, grams_each: 15, mine: 1 })]), [cookie]);
    expect(r!.estimated_grams).toBe(45);
    expect(Math.abs(r!.nutrition!.kcal - 210)).toBeLessThanOrEqual(1);
  });
  it('고르지 않은 음식, 영양성분을 읽은 음식, 없는 번호는 그대로 둔다. 한 음식은 한 항목에만 쓴다', () => {
    const visible = ['꽃게', '두부'];
    const items = analysed([raw('꽃게탕', { visible, mine: null }), raw('꽃게찜', { visible, mine: 9 }), raw('꽃게우동', { visible, mine: 1 }), raw('꽃게라면', { visible, mine: 1 }), menuRow('꽃게백짬뽕', 600, { mine: 1 })], { image_types: ['food', 'menu_kcal'] });
    expect(recallFoods(items, [jjamppong]).map((i) => i.ai_raw.remembered ?? null)).toEqual([null, null, '꽃게백짬뽕', null, null]);
  });
  it('AI 가 고르지 않았어도 이름이 똑같고 사진 없이 적은 기록이면 쓴다. 겉모습을 아는데 고르지 않았으면 AI 의 판단을 따른다', () => {
    const items = () => analysed([raw('짬뽕', { visible: ['숙주', '빨간 국물'], mine: null })]);
    expect(recallFoods(items(), [typed('짬뽕', 80)])[0]!.ai_raw.remembered).toBe('짬뽕');
    expect(recallFoods(items(), [typed('짬뽕', 80, ['오징어', '흰 국물'])])[0]!.ai_raw.remembered).toBeUndefined();
  });
  it('전에 고친 g: 사진에서 본 양과 비슷하면 쓰고, 크게 다르면 사진을 따른다. 값은 새로 분석한 것이다', () => {
    const grams = new Map([['김치볶음밥', 420]]);
    const [a] = withUserGrams(analysed([raw('김치볶음밥', { estimated_grams: 350 })]), grams);
    expect(a).toMatchObject({ estimated_grams: 420, grams_confidence: 'high', per_100g: { carbs: 12, protein: 5, fat: 3 } });
    const [b] = withUserGrams(analysed([raw('김치볶음밥', { estimated_grams: 150 })]), grams);
    expect(b!.estimated_grams).toBe(150);
  });
});

describe('분석 요청: 느려지지 않는다', () => {
  beforeEach(() => __resetGeminiStateForTests());
  const image = { data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), mimeType: 'image/jpeg' };
  const tuning = { stallTimeoutMs: 1000, hedgeAfterMs: 0, minAttemptMs: 10, acquireWaitMs: 100 };
  const run = async (mine: number | null, memory: MemoryFood[]) => {
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks({ image_type: 'food', is_food: true, list_total_kcal: null, items: [raw('꽃게우동', { visible: ['꽃게', '두부'], mine })] }), init.signal));
    const r = await runFoodAnalysis([image], { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning, foodDb: new FoodDb([]), memory });
    return { r, calls: fetchImpl.mock.calls.map((c) => JSON.parse(c[1].body as string)) };
  };

  it('기억한 음식은 사진 분석 요청에 함께 묻는다. 찾으면 자료 맞추기 요청을 건너뛴다 (모두 1번)', async () => {
    const { r, calls } = await run(1, [jjamppong]);
    expect(calls).toHaveLength(1);
    expect(calls[0].contents[0].parts.at(-1).text).toBe(memoryPrompt([jjamppong]));
    expect(JSON.stringify(calls[0].generationConfig.responseSchema)).toContain('"mine"');
    expect(r.result!.items[0]!.name).toBe('꽃게백짬뽕');
    expect(Math.abs(r.result!.items[0]!.nutrition!.kcal - 595)).toBeLessThanOrEqual(1);
  });
  it('기억한 음식이 없으면 요청에 아무것도 덧붙이지 않는다', async () => {
    const { calls } = await run(null, []);
    expect(calls[0].contents[0].parts).toHaveLength(2);
    expect(JSON.stringify(calls[0].generationConfig.responseSchema)).not.toContain('"mine"');
  });
});
