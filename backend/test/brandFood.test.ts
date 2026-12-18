import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { query } from '../src/db.js';
import { __resetFoodAiForTests } from '../src/services/foodAi.js';
import { slimAiRaw, toPieces, withOfficialFood, type AnalyzedItem } from '../src/services/foodAnalysis.js';
import { __setFoodDataForTests } from '../src/services/foodData.js';
import { __resetProductsForTests, __setLookupRuntimeForTests, lookupFoodByName } from '../src/services/foodLookup.js';
import { findPastFood, loadFoodMemory, recallFoods } from '../src/services/foodMemory.js';
import { __resetGeminiStateForTests } from '../src/services/gemini.js';
import { GeminiKeyPool } from '../src/services/geminiKeyPool.js';
import { completeMacros, type OfficialFood } from '../src/services/officialFood.js';
import { answerChunks, sse } from './helpers/fakeGemini.js';
import { realDb } from './helpers/foodFixture.js';
import { startTestApp, type TestUser } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

const kcalOf = (m: { carbs: number; protein: number; fat: number }) => m.carbs * 4 + m.protein * 4 + m.fat * 9;

beforeEach(() => {
  __resetFoodAiForTests();
  __resetGeminiStateForTests();
  __resetProductsForTests();
});

describe('업체가 내지 않은 탄수화물·지방 채우기', () => {
  const egg = { kcal: 306, protein: 19, carbs: null, fat: null, sugar: 3 };

  it('단백질과 열량은 그대로, 남은 열량을 그 음식의 비율로 나눈다 (4·4·9 가 열량과 같다)', () => {
    const m = completeMacros(egg, { carbs: 28, protein: 15, fat: 13 });
    expect(m.protein).toBe(19);
    expect(kcalOf(m)).toBeCloseTo(306, 5);
    expect(m.carbs / m.fat).toBeCloseTo(28 / 13, 5);
  });

  it('당류보다 적은 탄수화물은 나오지 않는다', () => {
    const sweet = completeMacros({ kcal: 200, protein: 2, carbs: null, fat: null, sugar: 40 }, { carbs: 5, protein: 2, fat: 20 });
    expect(sweet.carbs).toBeGreaterThanOrEqual(40);
    expect(kcalOf(sweet)).toBeCloseTo(200, 5);
  });

  it('적혀 있는 칸은 바꾸지 않고, 비율을 모르면 일반적인 비율로 나눈다. 음수는 나오지 않는다', () => {
    expect(completeMacros({ ...egg, carbs: 30, fat: 12 }, null)).toEqual({ carbs: 30, protein: 19, fat: 12 });
    expect(completeMacros({ ...egg, carbs: 30 }, null).fat).toBeCloseTo((306 - 76 - 120) / 9, 5);
    const odd = completeMacros({ kcal: 10, protein: 5, carbs: null, fat: null, sugar: 9 }, null);
    expect(Math.min(odd.carbs, odd.protein, odd.fat)).toBeGreaterThanOrEqual(0);
  });
});

// -----------------------------------------------------------------------------
const food = (over: Partial<OfficialFood> = {}): OfficialFood => ({
  brand: '맥도날드', menu: '에그 맥머핀', serving_g: 140, kcal: 306, protein: 19, carbs: null, fat: null, sugar: null, url: 'https://example.com/nutrition', ...over,
});
const seen = (grams: number | null, over: Record<string, unknown> = {}): AnalyzedItem => ({
  name: '에그머핀', category: '패스트푸드', amount_unit: 'g', estimated_grams: grams, grams_confidence: 'low', per_100g: { carbs: 20, protein: 11, fat: 10 },
  serving: null, macros_estimated: false, note: null, from_label: false, label: null, db: null, nutrition: { carbs_g: 40, protein_g: 22, fat_g: 20, kcal: 430 }, verify: null,
  ai_raw: { name: '에그머핀', brand: '맥도날드', menu: '에그 맥머핀', per_100g: { carbs: 20, protein: 11, fat: 10 }, ...over },
});
const PIECE = { count: 1, unit: '개', grams_each: 210 };

describe('업체가 낸 값을 항목에 넣기', () => {
  it('사진에서 210g 으로 봤어도 업체의 무게와 열량을 쓴다: 1개 140g 306kcal', () => {
    const r = toPieces(withOfficialFood(seen(210, PIECE), food())!);
    expect(r).toMatchObject({ amount_unit: 'serving', name: '에그 맥머핀', grams_confidence: 'high', official: { brand: '맥도날드', menu: '에그 맥머핀' } });
    expect(r.serving).toMatchObject({ name: '1개', count: 1, grams: 140 });
    expect(Math.round(r.nutrition!.kcal)).toBe(306);
    expect(r.nutrition!.protein_g).toBe(19);
    expect(r.ai_raw.official).toEqual({ brand: '맥도날드', menu: '에그 맥머핀', url: 'https://example.com/nutrition' });
  });

  it('2개를 먹었으면 두 배. 6개 묶음의 값이면 무게는 본 대로 두고 100g당 값만 쓴다', () => {
    expect(Math.round(toPieces(withOfficialFood(seen(400, { count: 2, unit: '개', grams_each: 200 }), food())!).nutrition!.kcal)).toBe(612);
    const pack = food({ menu: '맥너겟 6조각', serving_g: 96, kcal: 244, protein: 15 });
    const four = toPieces(withOfficialFood(seen(68, { count: 4, unit: '조각', grams_each: 17 }), pack)!);
    expect(four.serving).toMatchObject({ count: 4, grams: 17 });
    expect(Math.round(four.nutrition!.kcal)).toBe(173);
  });

  it('개수로 세지 않는 것: 업체의 1회분. 반도 안 남았으면 본 만큼, 두 개를 합쳐 봤으면 두 배', () => {
    const fries = food({ menu: '후렌치 후라이 미디엄', serving_g: 114, kcal: 324, protein: 5 });
    expect(withOfficialFood(seen(150), fries)!.estimated_grams).toBe(114);
    expect(withOfficialFood(seen(40), fries)!.estimated_grams).toBe(40);
    expect(withOfficialFood(seen(230), fries)!.estimated_grams).toBe(228);
    expect(withOfficialFood(seen(null), fries)!.estimated_grams).toBe(114);
  });

  it('무게가 적혀 있지 않으면 사진에서 본 무게로 나누되 열량은 그대로다', () => {
    expect(Math.round(toPieces(withOfficialFood(seen(130, { ...PIECE, grams_each: 130 }), food({ serving_g: null }))!).nutrition!.kcal)).toBe(306);
  });

  it('100g당 열량이 사진의 음식과 너무 다르면 다른 음식이다 → 쓰지 않는다 (사용자가 이름을 적은 것이면 쓴다)', () => {
    const powder = food({ serving_g: 60, kcal: 330, protein: 4 }); // 100g당 550kcal (사진의 음식은 214)
    expect(withOfficialFood(seen(140), powder)).toBeNull();
    expect(withOfficialFood(seen(140), powder, { trust: true })).not.toBeNull();
  });

  it('이름이 같아서 찾은 메뉴는 사진에서 부른 이름을 그대로 둔다', () => {
    expect(withOfficialFood(seen(210, PIECE), food(), { keepName: true })!.name).toBe('에그머핀');
  });

  it('술은 알코올의 열량을 탄수화물·지방으로 나누지 않는다', () => {
    const r = withOfficialFood(seen(480, { alcohol_abv: 4.5, per_100g: { carbs: 3, protein: 0.4, fat: 0 } }), food({ brand: '생활맥주', menu: '생맥주 500', serving_g: 500, kcal: 220, protein: 2 }))!;
    expect(r.nutrition).toMatchObject({ carbs_g: 15, fat_g: 0 });
    expect(Math.round(r.nutrition!.kcal)).toBe(220);
  });
});

// -----------------------------------------------------------------------------
const tuning = { stallTimeoutMs: 1000, hedgeAfterMs: 0, minAttemptMs: 10, acquireWaitMs: 100 };
/** 이름을 어림하는 AI 흉내: 받은 요청을 모아 두고 정해 둔 답을 준다 */
function guesser(answer: (sent: { name: string; candidates: Array<{ k: number; name: string }> }) => unknown) {
  const sent: Array<{ system: string; body: any }> = [];
  const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    const text = JSON.parse(body.contents[0].parts[0].text);
    sent.push({ system: body.systemInstruction.parts[0].text, body: text });
    const a = answer(text);
    if (a === undefined) return new Response(JSON.stringify({ error: { code: 500, message: 'x', status: 'INTERNAL' } }), { status: 500 });
    return sse(answerChunks(a), init.signal);
  });
  return { sent, fetchImpl, deps: { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning, foodDb: realDb() } };
}
const NO_API = { fetchImpl: (async () => new Response(JSON.stringify({ header: { resultCode: '00' }, body: { totalCount: 0, items: [] } }))) as unknown as typeof fetch, apiKey: 'k' };
const EST = { carbs: 9, protein: 5, fat: 4 };

describe('이름으로 영양값 찾기: 똑같은 이름이 없을 때', () => {
  it('받아 둔 자료에 똑같은 이름이 있으면 AI 에 묻지 않는다', async () => {
    const g = guesser(() => undefined);
    expect(await lookupFoodByName({ name: '짬뽕' }, { ...g.deps, mfds: NO_API })).toMatchObject({ amount_unit: 'g', db: { name: '짬뽕', matched: 'name' } });
    expect(g.fetchImpl).not.toHaveBeenCalled();
  });

  it('자료에 같은 음식이 있다고 AI 가 고르면 그 값을 어림과 반씩 섞어 쓴다 (정확도 보통)', async () => {
    const g = guesser((t) => ({ k: t.candidates.find((c) => c.name === '짬뽕_차돌박이')!.k, packaged: false, per_100g: EST, serving_g: 700 }));
    const run = { attempts: 0, tokensIn: null, tokensOut: null, remote: false };
    const r = await lookupFoodByName({ name: '차돌 짬뽕' }, { ...g.deps, mfds: NO_API }, run);
    expect(r).toMatchObject({ name: '차돌 짬뽕', amount_unit: 'g', grams_confidence: 'medium', db: { name: '짬뽕_차돌박이', matched: 'similar' } });
    expect(r!.nutrition!.kcal).toBeGreaterThan(0);
    expect(run).toMatchObject({ attempts: 1, remote: true });
    // 보낸 것: 이름과 자료의 후보뿐
    expect(g.sent[0]!.system).toContain('음식 이름만');
    expect(Object.keys(g.sent[0]!.body)).toEqual(['name', 'candidates']);
    expect(g.sent[0]!.body.candidates.length).toBeGreaterThan(0);
  });

  it('어디에도 없는 일반 음식은 어림한 값을 쓴다: 정확도 낮음, 1인분은 어림한 무게. 제품 찾기를 기다리지 않는다', async () => {
    const g = guesser(() => ({ k: null, packaged: false, per_100g: EST, serving_g: 350 }));
    const never = { fetchImpl: (() => new Promise(() => {})) as unknown as typeof fetch, apiKey: 'k' };
    const r = await lookupFoodByName({ name: '닭가슴살 두부 덮밥' }, { ...g.deps, mfds: never });
    expect(r).toMatchObject({ name: '닭가슴살 두부 덮밥', amount_unit: 'g', estimated_grams: 350, grams_confidence: 'low', db: null });
    expect(r!.official ?? null).toBeNull();
    expect(r!.per_100g.kcal ?? kcalOf(r!.per_100g)).toBeGreaterThan(60);
    expect(r!.nutrition!.kcal).toBeGreaterThan(200);
    // 먹은 양을 적어 두었으면 그 양으로 계산한다
    const typed = await lookupFoodByName({ name: '닭가슴살 두부 덮밥', grams: 200 }, { ...g.deps, mfds: never });
    expect(typed!.estimated_grams).toBe(200);
  });

  it('제품 이름이면 식약처 API 의 답을 기다려 업체의 값을 쓰고, 거기에도 없으면 어림한 값을 쓴다', async () => {
    const g = guesser(() => ({ k: null, packaged: true, per_100g: { carbs: 60, protein: 8, fat: 18 }, serving_g: 120 }));
    const row = { FOOD_NM_KR: '매운 볶음라면', DB_GRP_NM: '가공식품', DB_CLASS_NM: '상용제품', MAKER_NM: '(주)어느식품', SERVING_SIZE: '100g', AMT_NUM1: '450', AMT_NUM3: '9', AMT_NUM4: '15', AMT_NUM6: '68', Z10500: '130g' };
    const api = { fetchImpl: (async () => new Response(JSON.stringify({ header: { resultCode: '00' }, body: { totalCount: 1, items: [row] } }))) as unknown as typeof fetch, apiKey: 'k' };
    const found = await lookupFoodByName({ name: '매운 볶음라면' }, { ...g.deps, mfds: api });
    expect(found).toMatchObject({ estimated_grams: 130, official: { brand: '어느식품', menu: '매운 볶음라면' }, per_100g: { kcal: 450 } });
    __resetProductsForTests();
    const rough = await lookupFoodByName({ name: '매운 볶음라면' }, { ...g.deps, mfds: NO_API });
    expect(rough).toMatchObject({ estimated_grams: 120, grams_confidence: 'low' });
    expect(rough!.official ?? null).toBeNull();
  });

  it('음식이 아닌 이름이거나 AI 가 실패하면 null. 값이 터무니없으면 쓰지 않는다', async () => {
    const none = guesser(() => ({ k: null, packaged: false, per_100g: null, serving_g: null }));
    expect(await lookupFoodByName({ name: '아무도모르는음식' }, { ...none.deps, mfds: NO_API })).toBeNull();
    const down = guesser(() => undefined);
    expect(await lookupFoodByName({ name: '아무도모르는음식' }, { ...down.deps, mfds: NO_API })).toBeNull();
    const wild = guesser(() => ({ k: 99, packaged: false, per_100g: { carbs: 80, protein: 30, fat: 20 }, serving_g: 300 }));
    expect(await lookupFoodByName({ name: '이상한 값' }, { ...wild.deps, mfds: NO_API })).toBeNull();
    // 무게를 어림하지 못했으면 먹은 양을 적어 둔 때만 값을 낸다
    const noServing = guesser(() => ({ k: null, packaged: false, per_100g: EST, serving_g: null }));
    expect(await lookupFoodByName({ name: '무게 모름' }, { ...noServing.deps, mfds: NO_API })).toBeNull();
    expect(await lookupFoodByName({ name: '무게 모름', grams: 100 }, { ...noServing.deps, mfds: NO_API })).toMatchObject({ estimated_grams: 100 });
  });

  it('하루 횟수를 다 썼으면 받아 둔 자료까지만 찾는다 (AI 도 API 도 부르지 않는다)', async () => {
    const g = guesser(() => ({ k: null, packaged: false, per_100g: EST, serving_g: 300 }));
    const api = vi.fn();
    const run = { attempts: 0, tokensIn: null, tokensOut: null, remote: false };
    expect(await lookupFoodByName({ name: '닭가슴살 두부 덮밥' }, { ...g.deps, mfds: { fetchImpl: api as unknown as typeof fetch, apiKey: 'k' }, remote: false }, run)).toBeNull();
    expect(g.fetchImpl).not.toHaveBeenCalled();
    expect(api).not.toHaveBeenCalled();
    expect(run.remote).toBe(false);
    expect(await lookupFoodByName({ name: '김밥' }, { ...g.deps, remote: false })).toMatchObject({ db: { name: '김밥' } });
  });

  it('전에 기록한 음식이 있으면 무엇보다 먼저 그 값을 쓴다', async () => {
    const g = guesser(() => undefined);
    const mine = { ...seen(250), name: '짬뽕', mine: true };
    const r = await lookupFoodByName({ name: '짬뽕' }, { ...g.deps, mfds: NO_API, past: async () => mine });
    expect(r).toBe(mine);
    // 기록을 찾다가 실패해도 다음 순서로 넘어간다
    const failing = await lookupFoodByName({ name: '짬뽕' }, { ...g.deps, mfds: NO_API, past: async () => Promise.reject(new Error('db')) });
    expect(failing).toMatchObject({ db: { name: '짬뽕' } });
  });
});

describe('POST /api/meals/lookup, 전에 기록한 음식, 업체 값을 쓴 메뉴의 기억', () => {
  let db: TestDb;
  let app: Awaited<ReturnType<typeof startTestApp>>;
  let user: TestUser;
  let other: TestUser;
  const ai = guesser((t) => (t.name === '아무도모르는음식' ? { k: null, packaged: false, per_100g: null, serving_g: null } : { k: null, packaged: false, per_100g: EST, serving_g: 400 }));
  beforeAll(async () => {
    db = await createTestDb();
    app = await startTestApp();
    user = await app.signup('찾기');
    other = await app.signup('다른사람');
    __setFoodDataForTests(realDb());
  }, 60_000);
  beforeEach(() => __setLookupRuntimeForTests({ pool: new GeminiKeyPool(['k1']), fetchImpl: ai.fetchImpl, tuning, mfds: NO_API }));
  afterAll(async () => {
    __setFoodDataForTests(null);
    __setLookupRuntimeForTests();
    await app?.close();
    await db?.end();
  });
  const saveGrams = (u: TestUser, name: string, grams: number, per: { carbs: number; protein: number; fat: number; kcal?: number }, daysAgo = 0) =>
    query(
      db,
      `WITH m AS (INSERT INTO meals (user_id, eaten_at, local_date, meal_slot, source) VALUES ($1, now() - make_interval(days => $7), ((now() - make_interval(days => $7)) AT TIME ZONE 'Asia/Seoul')::date, 'lunch', 'manual') RETURNING id)
       INSERT INTO meal_items (meal_id, position, name, category, amount_unit, grams, grams_source, carbs_per_100g, protein_per_100g, fat_per_100g, kcal_per_100g)
       SELECT id, 0, $2, '한식', 'g', $3, 'user', $4, $5, $6, $8 FROM m`,
      [u.id, name, grams, per.carbs, per.protein, per.fat, daysAgo, per.kcal ?? null],
    );

  it('찾은 항목을 돌려준다. AI 원본은 내보내지 않고, 음식이 아닌 이름이면 null', async () => {
    const r = await app.as(user).post('/meals/lookup', { name: '김밥', grams: 300 });
    expect(r.status).toBe(200);
    expect(r.body.item).toMatchObject({ amount_unit: 'g', estimated_grams: 300, name: '김밥' });
    expect(r.body.item.ai_raw).toBeUndefined();
    expect((await app.as(user).post('/meals/lookup', { name: '아무도모르는음식' })).body).toEqual({ item: null });
    // 자료에 없는 음식은 어림한 값 (정확도 낮음)
    const rough = await app.as(user).post('/meals/lookup', { name: '두부 유부 전골' });
    expect(rough.body.item).toMatchObject({ name: '두부 유부 전골', estimated_grams: 400, grams_confidence: 'low' });
    expect(rough.body.item.mine).toBeUndefined();
  });

  it('잘못된 값은 거절한다', async () => {
    expect((await app.as(user).post('/meals/lookup', { name: 'ㄱ' })).status).toBe(400);
    expect((await app.as(user).post('/meals/lookup', { name: '빅맥', grams: -1 })).status).toBe(400);
  });

  it('전에 기록한 같은 이름의 음식은 그때의 양과 값을 그대로 준다 (가장 최근 것, 본인 것만)', async () => {
    await saveGrams(user, '우리집 김밥', 250, { carbs: 21, protein: 5, fat: 4, kcal: 141 }, 3);
    await saveGrams(user, '우리집 김밥', 280, { carbs: 22, protein: 6, fat: 5 }, 1);
    await saveGrams(other, '남의 음식', 100, { carbs: 10, protein: 10, fat: 10 });
    const before = ai.fetchImpl.mock.calls.length;
    const r = await app.as(user).post('/meals/lookup', { name: '우리집  김밥' });
    expect(r.body.item).toMatchObject({ name: '우리집 김밥', mine: true, amount_unit: 'g', estimated_grams: 280, per_100g: { carbs: 22, protein: 6, fat: 5 } });
    expect(r.body.item.nutrition.kcal).toBeCloseTo(439.6, 1); // 280g × (22·4 + 6·4 + 5·9)kcal/100g
    expect(ai.fetchImpl.mock.calls.length).toBe(before); // AI 에 묻지 않는다
    // 지금 적어 둔 양이 있으면 그 양으로
    expect((await app.as(user).post('/meals/lookup', { name: '우리집김밥', grams: 100 })).body.item).toMatchObject({ estimated_grams: 100, mine: true });
    // 자료에 있는 이름이어도 내가 기록한 값이 먼저다
    await saveGrams(user, '김밥', 200, { carbs: 30, protein: 3, fat: 2 });
    expect((await app.as(user).post('/meals/lookup', { name: '김밥' })).body.item).toMatchObject({ mine: true, per_100g: { carbs: 30 } });
    // 다른 사람의 기록은 쓰지 않는다
    expect((await app.as(user).post('/meals/lookup', { name: '남의 음식' })).body.item.mine).toBeUndefined();
    expect((await app.as(other).post('/meals/lookup', { name: '우리집 김밥' })).body.item.mine).toBeUndefined();
  });

  it('개수로 기록한 음식은 1개의 값과 그때의 개수를 준다. 지금 세는 단위가 같으면 지금의 개수', async () => {
    await query(
      db,
      `WITH m AS (INSERT INTO meals (user_id, eaten_at, local_date, meal_slot, source) VALUES ($1, now(), (now() AT TIME ZONE 'Asia/Seoul')::date, 'lunch', 'manual') RETURNING id)
       INSERT INTO meal_items (meal_id, position, name, category, amount_unit, servings, serving_name, carbs_per_serving, protein_per_serving, fat_per_serving, kcal_per_serving, carbs_per_100g, protein_per_100g, fat_per_100g)
       SELECT id, 0, '동네 붕어빵', '디저트/간식', 'serving', 2, '1개', 24, 3, 2, 126, 0, 0, 0 FROM m`,
      [user.id],
    );
    const past = await findPastFood(db, user.id, { name: '동네 붕어빵' });
    expect(past).toMatchObject({ mine: true, amount_unit: 'serving', serving: { name: '1개', count: 2, per: { carbs: 24, protein: 3, fat: 2, kcal: 126 } }, nutrition: { kcal: 252 } });
    expect((await findPastFood(db, user.id, { name: '동네 붕어빵', unit: '개', count: 3 }))!.nutrition!.kcal).toBe(378);
    expect((await findPastFood(db, user.id, { name: '동네 붕어빵', unit: '조각', count: 3 }))!.serving!.count).toBe(2);
    expect(await findPastFood(db, user.id, { name: '없는 음식' })).toBeNull();
    expect(await findPastFood(db, user.id, { name: 'ㄱ' })).toBeNull();
  });

  it('업체의 값으로 저장한 메뉴는 다음 사진에서 포장이 안 보여도 그 값을 쓴다', async () => {
    const item = toPieces(withOfficialFood(seen(210, PIECE), food())!);
    await query(
      db,
      `WITH m AS (INSERT INTO meals (user_id, eaten_at, local_date, meal_slot, source) VALUES ($1, now(), (now() AT TIME ZONE 'Asia/Seoul')::date, 'lunch', 'ai') RETURNING id)
       INSERT INTO meal_items (meal_id, position, name, category, amount_unit, servings, serving_name, carbs_per_serving, protein_per_serving, fat_per_serving, kcal_per_serving, carbs_per_100g, protein_per_100g, fat_per_100g, ai_raw)
       SELECT id, 0, $2, $3, 'serving', 1, $4, $5, $6, $7, $8, 0, 0, 0, $9 FROM m`,
      [other.id, item.name, item.category, item.serving!.name, item.serving!.per.carbs, item.serving!.per.protein, item.serving!.per.fat, item.serving!.per.kcal, JSON.stringify(slimAiRaw(item))],
    );
    const memory = await loadFoodMemory(db, other.id);
    expect(memory.foods.map((f) => f.name)).toContain('에그 맥머핀');
    const [again] = recallFoods([{ ...seen(200, { ...PIECE, count: 2, grams_each: 100, brand: null, menu: null, mine: memory.foods.findIndex((f) => f.name === '에그 맥머핀') + 1 }), name: '에그 맥머핀' }], memory.foods);
    expect(again!.serving).toMatchObject({ count: 2 });
    expect(Math.round(again!.nutrition!.kcal)).toBe(612);
  });
});
