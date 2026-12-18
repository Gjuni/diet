import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { query } from '../src/db.js';
import { __resetFoodAiForTests, type PaidRoute } from '../src/services/foodAi.js';
import { runFoodAnalysis, slimAiRaw, toPieces, webNeed, withWebFood, type AnalyzedItem } from '../src/services/foodAnalysis.js';
import { __setFoodDataForTests } from '../src/services/foodData.js';
import { FoodDb } from '../src/services/foodDb.js';
import { lookupFoodByName } from '../src/services/foodLookup.js';
import { loadFoodMemory, recallFoods } from '../src/services/foodMemory.js';
import { __resetGeminiStateForTests } from '../src/services/gemini.js';
import { GeminiKeyPool } from '../src/services/geminiKeyPool.js';
import { __resetFactsForTests, acceptFact, completeMacros, type WebFood } from '../src/services/officialFacts.js';
import { realDb } from './helpers/foodFixture.js';
import { startTestApp, type TestUser } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

const kcalOf = (m: { carbs: number; protein: number; fat: number }) => m.carbs * 4 + m.protein * 4 + m.fat * 9;

beforeEach(() => {
  __resetFoodAiForTests();
  __resetGeminiStateForTests();
  __resetFactsForTests();
});

describe('업체가 적지 않은 탄수화물·지방 채우기', () => {
  const egg = { kcal: 306, protein: 19, carbs: null, fat: null, sugar: 3, sat: 5 };

  it('단백질과 열량은 그대로, 남은 열량을 그 음식의 비율로 나눈다 (4·4·9 가 열량과 같다)', () => {
    const m = completeMacros(egg, { carbs: 28, protein: 15, fat: 13 });
    expect(m.protein).toBe(19);
    expect(kcalOf(m)).toBeCloseTo(306, 5);
    expect(m.carbs / m.fat).toBeCloseTo(28 / 13, 5);
  });

  it('포화지방보다 적은 지방, 당류보다 적은 탄수화물은 나오지 않는다', () => {
    const lean = completeMacros({ ...egg, sat: 12 }, { carbs: 50, protein: 10, fat: 1 });
    expect(lean.fat).toBe(12);
    const sweet = completeMacros({ kcal: 200, protein: 2, carbs: null, fat: null, sugar: 40, sat: 0 }, { carbs: 5, protein: 2, fat: 20 });
    expect(sweet.carbs).toBeGreaterThanOrEqual(40);
    expect(kcalOf(sweet)).toBeCloseTo(200, 5);
  });

  it('적혀 있는 칸은 바꾸지 않고, 비율을 모르면 반씩 나눈다. 음수는 나오지 않는다', () => {
    expect(completeMacros({ ...egg, carbs: 30, fat: 12 }, null)).toEqual({ carbs: 30, protein: 19, fat: 12 });
    expect(completeMacros({ ...egg, carbs: 30 }, null).fat).toBeCloseTo((306 - 76 - 120) / 9, 5);
    const odd = completeMacros({ kcal: 10, protein: 5, carbs: null, fat: null, sugar: 9, sat: 3 }, null);
    expect(Math.min(odd.carbs, odd.protein, odd.fat)).toBeGreaterThanOrEqual(0);
  });
});

// -----------------------------------------------------------------------------
const food = (over: Partial<WebFood> = {}): WebFood => ({
  brand: '맥도날드', menu: '에그 맥머핀', official: true, serving_g: 140, kcal: 306, protein: 19, carbs: null, fat: null, sugar: null, sat: null, guess: null, url: 'https://example.com/nutrition', ...over,
});
const seen = (grams: number | null, over: Record<string, unknown> = {}): AnalyzedItem => ({
  name: '에그머핀', category: '패스트푸드', amount_unit: 'g', estimated_grams: grams, grams_confidence: 'low', per_100g: { carbs: 20, protein: 11, fat: 10 },
  serving: null, macros_estimated: false, note: null, from_label: false, label: null, db: null, nutrition: { carbs_g: 40, protein_g: 22, fat_g: 20, kcal: 430 }, verify: null,
  ai_raw: { name: '에그머핀', brand: '맥도날드', menu: '에그 맥머핀', per_100g: { carbs: 20, protein: 11, fat: 10 }, ...over },
});
const PIECE = { count: 1, unit: '개', grams_each: 210 };

describe('웹에서 찾은 값을 항목에 넣기', () => {
  it('사진에서 210g 으로 봤어도 공식 무게와 열량을 쓴다: 1개 140g 306kcal', () => {
    const r = toPieces(withWebFood(seen(210, PIECE), food())!);
    expect(r).toMatchObject({ amount_unit: 'serving', name: '에그 맥머핀', grams_confidence: 'high', official: { brand: '맥도날드', menu: '에그 맥머핀', official: true } });
    expect(r.serving).toMatchObject({ name: '1개', count: 1, grams: 140 });
    expect(Math.round(r.nutrition!.kcal)).toBe(306);
    expect(r.nutrition!.protein_g).toBe(19);
  });

  it('2개를 먹었으면 두 배. 잘못해서 6개 묶음의 값을 가져왔으면 무게는 본 대로 두고 100g당 값만 쓴다', () => {
    expect(Math.round(toPieces(withWebFood(seen(400, { count: 2, unit: '개', grams_each: 200 }), food())!).nutrition!.kcal)).toBe(612);
    const pack = food({ menu: '맥너겟 6조각', serving_g: 96, kcal: 244, protein: 15 });
    const four = toPieces(withWebFood(seen(68, { count: 4, unit: '조각', grams_each: 17 }), pack)!);
    expect(four.serving).toMatchObject({ count: 4, grams: 17 });
    expect(Math.round(four.nutrition!.kcal)).toBe(173);
  });

  it('개수로 세지 않는 것: 공식 1회분. 반도 안 남았으면 본 만큼, 두 개를 합쳐 봤으면 두 배', () => {
    const fries = food({ menu: '후렌치 후라이 미디엄', serving_g: 114, kcal: 324, protein: 5 });
    expect(withWebFood(seen(150), fries)!.estimated_grams).toBe(114);
    expect(withWebFood(seen(40), fries)!.estimated_grams).toBe(40);
    expect(withWebFood(seen(230), fries)!.estimated_grams).toBe(228);
    expect(withWebFood(seen(null), fries)!.estimated_grams).toBe(114);
  });

  it('무게가 적혀 있지 않으면 사진에서 본 무게로 나누되 열량은 그대로다', () => {
    expect(Math.round(toPieces(withWebFood(seen(130, { ...PIECE, grams_each: 130 }), food({ serving_g: null }))!).nutrition!.kcal)).toBe(306);
  });

  it('100g당 열량이 사진의 음식과 너무 다르면 다른 음식이다 → 쓰지 않는다 (사용자가 이름을 적은 것이면 쓴다)', () => {
    const powder = food({ serving_g: 60, kcal: 330, protein: 4 }); // 100g당 550kcal (사진의 음식은 214)
    expect(withWebFood(seen(140), powder)).toBeNull();
    expect(withWebFood(seen(140), powder, { trust: true })).not.toBeNull();
  });

  it('브랜드가 없는 음식은 가게마다 다르다 → 찾은 일반적인 값과 사진의 추정을 반씩 섞고, 공식 값이라고 하지 않는다', () => {
    const bun = seen(180, { count: 2, unit: '개', grams_each: 90, brand: null, menu: null });
    const r = toPieces(withWebFood({ ...bun, name: '붕어빵' }, food({ brand: null, menu: '팥 붕어빵', official: false, serving_g: 50, kcal: 125, protein: 3 }))!);
    expect(r).toMatchObject({ name: '붕어빵', official: null, grams_confidence: 'low' });
    expect(r.serving!.grams).toBeCloseTo(Math.sqrt(90 * 50), 0);
    expect(r.nutrition!.kcal / 2).toBeGreaterThan(125);
    expect(r.nutrition!.kcal / 2).toBeLessThan(195);
  });

  it('술은 알코올의 열량을 탄수화물·지방으로 나누지 않는다', () => {
    const r = withWebFood(seen(480, { alcohol_abv: 4.5, per_100g: { carbs: 3, protein: 0.4, fat: 0 } }), food({ brand: '생활맥주', menu: '생맥주 500', serving_g: 500, kcal: 220, protein: 2 }))!;
    expect(r.nutrition).toMatchObject({ carbs_g: 15, fat_g: 0 });
    expect(Math.round(r.nutrition!.kcal)).toBe(220);
  });
});

describe('웹에서 찾아볼 음식', () => {
  it('브랜드를 안 것, 브랜드를 모르는 패스트푸드, 자료에 없는 길거리 간식만 찾는다', () => {
    expect(webNeed(seen(210, PIECE), false)).toBe('menu');
    expect(webNeed(seen(210, { ...PIECE, brand: null }), true)).toBe('menu');
    const snack = { ...seen(120, { count: 2, unit: '개', grams_each: 60, brand: null }), category: '디저트/간식' as const };
    expect(webNeed(snack, false)).toBe('typical');
    expect(webNeed(snack, true)).toBeNull();
    expect(webNeed({ ...seen(300, { brand: null }), category: '한식' }, false)).toBeNull();
  });

  it('영양성분을 읽은 것, 기억한 것, 블랙커피처럼 열량이 거의 없는 것은 찾지 않는다', () => {
    expect(webNeed({ ...seen(210, PIECE), from_label: true }, false)).toBeNull();
    expect(webNeed(seen(210, { ...PIECE, remembered: '에그 맥머핀' }), false)).toBeNull();
    expect(webNeed({ ...seen(330), nutrition: { carbs_g: 1, protein_g: 1, fat_g: 0, kcal: 8 } }, false)).toBeNull();
  });
});

// -----------------------------------------------------------------------------
const PAID: PaidRoute[] = [
  { provider: 'openai', model: 'gpt-6-sol', effort: 'medium', apiKey: 'paid-openai', keyId: 'o1', apiBase: 'https://openai.test/v1' },
  { provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'medium', apiKey: 'paid-anthropic', keyId: 'a1', apiBase: 'https://anthropic.test/v1' },
];
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const openaiOk = (answer: unknown) => reply({ status: 'completed', output: [{ type: 'web_search_call' }, { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(answer) }] }], usage: { input_tokens: 10, output_tokens: 5 } });
const anthropicOk = (answer: unknown) => reply({ stop_reason: 'end_turn', content: [{ type: 'server_tool_use' }, { type: 'text', text: JSON.stringify(answer) }], usage: { input_tokens: 10, output_tokens: 5 } });

const photo = (items: Array<Record<string, unknown>>) => ({
  image_type: 'food', is_food: true, list_total_kcal: null,
  items: items.map((x) => ({
    from_label: false, label: null, generic_name: null, brand: null, menu: null, category: '패스트푸드', count: 1, unit: '개', grams_each: 210, estimated_grams: 210, grams_confidence: 'medium', reference: '손',
    per_100g: { carbs: 22, protein: 11, fat: 12 }, alcohol_abv: null, note: null, source_image: null, visible: null, ...x,
  })),
});
const fact = (over: Record<string, unknown> = {}) => ({
  i: 0, part_of: null, found: true, brand: '맥도날드', menu: '그릴드 치킨 모닝 버거', name_is_enough: false, official: true, serving_g: 164, kcal: 358, carbs_g: null, protein_g: 19, fat_g: null, sugar_g: 9, sat_fat_g: 4.4,
  guess: { carbs: 33, protein: 19, fat: 16 }, url: 'https://brand.test/nutrition', ...over,
});

type Kind = 'photo' | 'match' | 'web';
/** 요청을 종류별로 답하는 가짜 서버. 답이 없는 종류는 서버 오류 */
function world(answers: Partial<Record<Kind, unknown>>, claude: Partial<Record<Kind, unknown>> = {}) {
  const calls: Array<{ who: string; kind: Kind; body: any }> = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    const who = url.includes('openai') ? 'openai' : 'anthropic';
    const system = typeof body.system === 'string' ? body.system : (body.instructions ?? body.system?.[0]?.text ?? '');
    const kind: Kind = body.tools ? 'web' : /자료의 이름/.test(system) ? 'match' : 'photo';
    calls.push({ who, kind, body });
    const answer = who === 'anthropic' ? claude[kind] : (answers[kind] ?? (kind === 'match' ? { picks: [] } : undefined));
    if (answer instanceof Promise) await answer;
    if (answer === undefined) return reply({ error: { type: 'server_error' } }, 500);
    return who === 'openai' ? openaiOk(answer) : anthropicOk(answer);
  });
  const deps = { fetchImpl, pool: new GeminiKeyPool([]), paid: PAID, paidHedgeAfterMs: 0, foodDb: new FoodDb([]), web: true };
  return { calls, deps, web: () => calls.filter((c) => c.kind === 'web') };
}
const IMG = [{ data: Buffer.from('jpg'), mimeType: 'image/jpeg' }];
const BURGER = photo([{ name: '토마토 치킨버거', brand: '맥도날드', menu: '토마토 치킨버거' }]);

describe('사진 분석: 파는 음식은 웹에서 공식 값을 찾는다', () => {
  it('사진과 이름을 함께 보내 어느 메뉴인지 찾게 하고, 찾은 값을 쓴다', async () => {
    const w = world({ photo: BURGER, web: { facts: [fact()] } });
    const r = await runFoodAnalysis(IMG, w.deps);
    const [web] = w.web();
    expect(web).toMatchObject({ who: 'openai', body: { store: false, reasoning: { effort: 'medium' }, max_tool_calls: 5, tools: [{ type: 'web_search' }] } });
    expect(web!.body.input[0].content.map((c: { type: string }) => c.type)).toEqual(['input_image', 'input_text']);
    expect(JSON.parse(web!.body.input[0].content[1].text).items).toEqual([{ i: 0, name: '토마토 치킨버거', brand: '맥도날드', menu: '토마토 치킨버거', count: 1, unit: '개', grams_each: 210 }]);
    expect(r.result!.items[0]).toMatchObject({ name: '그릴드 치킨 모닝 버거', serving: { grams: 164 }, official: { brand: '맥도날드', official: true } });
    expect(Math.round(r.result!.items[0]!.nutrition!.kcal)).toBe(358);
  });

  it('사진을 봐야 알 수 있던 이름으로는 기억하지 않는다. 정식 이름으로 알아보면 다시 찾지 않는다', async () => {
    const w = world({ photo: BURGER, web: { facts: [fact()] } });
    await runFoodAnalysis(IMG, w.deps);
    await runFoodAnalysis(IMG, w.deps);
    expect(w.web()).toHaveLength(2); // "토마토 치킨버거"는 다음에 다른 메뉴일 수 있다
    const named = world({ photo: photo([{ name: '그릴드 치킨 모닝 버거', brand: '맥도날드', menu: '그릴드 치킨 모닝 버거' }]) });
    const r = await runFoodAnalysis(IMG, named.deps);
    expect(named.web()).toHaveLength(0);
    expect(Math.round(r.result!.items[0]!.nutrition!.kcal)).toBe(358);
  });

  it('샌드위치 앞에 놓인 속재료처럼 메뉴의 값에 이미 들어 있는 항목은 뺀다. 따로 파는 감자튀김은 남긴다', async () => {
    const w = world({
      photo: photo([{ name: '치킨 샌드위치', brand: 'A카페' }, { name: '치킨텐더', brand: 'A카페', count: 3, unit: '조각', grams_each: 35, estimated_grams: 105 }, { name: '감자튀김', brand: 'A카페', count: null, unit: null, grams_each: null, estimated_grams: 110 }]),
      web: { facts: [fact({ menu: '치킨텐더 샌드위치', serving_g: 269, kcal: 710 }), fact({ i: 1, part_of: 0, found: false, kcal: null, url: null }), fact({ i: 2, menu: '감자튀김', serving_g: 114, kcal: 324, protein_g: 5 })] },
    });
    const r = await runFoodAnalysis(IMG, w.deps);
    expect(r.result!.items.map((i) => i.name)).toEqual(['치킨텐더 샌드위치', '감자튀김']);
    // 그 메뉴의 값을 찾지 못했으면 빼지 않는다
    __resetFactsForTests();
    const miss = world({ photo: photo([{ name: '치킨 샌드위치', brand: 'A카페' }, { name: '치킨텐더', brand: 'A카페' }]), web: { facts: [fact({ found: false, kcal: null, url: null }), fact({ i: 1, part_of: 0, found: false })] } });
    expect((await runFoodAnalysis(IMG, miss.deps)).result!.items).toHaveLength(2);
  });

  it('브랜드가 없는 길거리 음식은 사진 없이 이름만 보내고, 한 번 찾으면 기억한다', async () => {
    const bun = photo([{ name: '붕어빵', category: '디저트/간식', count: 2, grams_each: 60, estimated_grams: 120 }]);
    const w = world({ photo: bun, web: { facts: [fact({ brand: null, menu: '붕어빵', official: false, serving_g: 50, kcal: 125, protein_g: 3 })] } });
    const r = await runFoodAnalysis(IMG, w.deps);
    expect(w.web()[0]!.body.input[0].content).toEqual([{ type: 'input_text', text: JSON.stringify({ items: [{ i: 0, name: '붕어빵' }] }) }]);
    expect(r.result!.items[0]).toMatchObject({ name: '붕어빵', serving: { count: 2 } });
    expect(r.result!.items[0]!.official ?? null).toBeNull();
    await runFoodAnalysis(IMG, w.deps);
    expect(w.web()).toHaveLength(1);
  });

  it('못 찾았으면 추정값을 쓴다. ChatGPT 가 답했으면 Claude 에게 또 묻지 않는다 (검색은 비싸다)', async () => {
    const w = world({ photo: BURGER, web: { facts: [fact({ found: false, kcal: null, url: null })] } }, { web: { facts: [fact()] } });
    const r = await runFoodAnalysis(IMG, w.deps);
    expect(w.web().map((c) => c.who)).toEqual(['openai']);
    expect(r.result!.items[0]).toMatchObject({ name: '토마토 치킨버거', serving: { grams: 210 } });
  });

  it('ChatGPT 가 실패하면 Claude 가 찾고, 둘 다 실패해도 분석은 추정값으로 끝난다', async () => {
    const a = world({ photo: BURGER }, { web: { facts: [fact()] } });
    expect((await runFoodAnalysis(IMG, a.deps)).result!.items[0]!.official).toMatchObject({ brand: '맥도날드' });
    expect(a.web().map((c) => c.who)).toEqual(['openai', 'anthropic']);
    expect(a.web()[1]!.body).toMatchObject({ output_config: { effort: 'medium' }, tools: [{ name: 'web_search', max_uses: 5 }] });
    __resetFactsForTests();
    const b = await runFoodAnalysis(IMG, world({ photo: BURGER }).deps);
    expect(b.errorCode).toBeNull();
    expect(b.result!.items[0]!.nutrition!.kcal).toBeGreaterThan(0);
  });

  it('검색만 거절당해도(403) 사진 분석은 계속 ChatGPT 로 한다', async () => {
    const w = world({ photo: BURGER });
    const real = w.deps.fetchImpl;
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => (JSON.parse(init.body as string).tools ? (await real(url, init), reply({ error: { type: 'permission_error' } }, 403)) : real(url, init)));
    const deps = { ...w.deps, fetchImpl };
    expect((await runFoodAnalysis(IMG, deps)).model).toBe('gpt-6-sol');
    expect((await runFoodAnalysis(IMG, deps)).model).toBe('gpt-6-sol');
  });

  it('찾는 동안 알리고(onSpare), "바로 보기"를 누르면(hurry) 기다리지 않고 추정값으로 끝낸다', async () => {
    const never = new Promise<never>(() => {});
    const w = world({ photo: BURGER, web: never });
    const hurry = new AbortController();
    const r = await runFoodAnalysis(IMG, { ...w.deps, hurry: hurry.signal, onSpare: () => setTimeout(() => hurry.abort(), 20) });
    expect(r.latencyMs).toBeLessThan(3_000);
    expect(r.result!.items[0]!.serving).toMatchObject({ grams: 210 });
  });

  it('유료 모델이 없거나 꺼 두면(FOOD_WEB_SEARCH=false) 찾지 않는다', async () => {
    const w = world({ photo: BURGER, web: { facts: [fact()] } });
    await runFoodAnalysis(IMG, { ...w.deps, web: false });
    expect(w.web()).toHaveLength(0);
  });
});

describe('웹에서 찾은 값의 검사', () => {
  const ask = { name: '에그마요', brand: '써브웨이' };
  const raw = (over: Record<string, unknown> = {}) => fact({ brand: '써브웨이', menu: '에그마요® 15cm', serving_g: 238, kcal: 416, protein_g: 16.4, ...over }) as never;

  it('쓸 수 있는 값만 받는다', () => {
    expect(acceptFact(raw(), ask)).toMatchObject({ menu: '에그마요 15cm', kcal: 416, protein: 16.4, carbs: null, fat: null, serving_g: 238, official: true });
    expect(acceptFact(raw({ found: false }), ask)).toBeNull();
    expect(acceptFact(raw({ kcal: null }), ask)).toBeNull();
    expect(acceptFact(raw({ url: null }), ask)).toBeNull(); // 어디서 읽었는지 모른다
    expect(acceptFact(raw({ url: 'javascript:alert(1)' }), ask)).toBeNull();
    expect(acceptFact(raw({ serving_g: 10 }), ask)).toBeNull(); // 100g당 4160kcal
  });

  it('영양정보 사이트나 블로그에서 읽은 값은 공식 값이라고 하지 않는다', () => {
    expect(acceptFact(raw({ url: 'https://www.fatsecret.kr/x' }), ask)!.official).toBe(false);
    expect(acceptFact(raw({ url: 'https://blog.naver.com/x' }), ask)!.official).toBe(false);
    expect(acceptFact(raw({ official: false }), ask)!.official).toBe(false);
  });

  it('영양소가 열량과 맞지 않으면 열량만 쓴다', () => {
    expect(acceptFact(raw({ carbs_g: 120, protein_g: 16, fat_g: 20 }), ask)).toMatchObject({ kcal: 416, carbs: null, protein: null, fat: null });
    expect(acceptFact(raw({ carbs_g: 5, protein_g: 5, fat_g: 5 }), ask)).toMatchObject({ kcal: 416, carbs: null });
    expect(acceptFact(raw({ carbs_g: 42.8, fat_g: 20 }), ask)).toMatchObject({ carbs: 42.8, protein: 16.4, fat: 20 });
  });
});

// -----------------------------------------------------------------------------
describe('이름으로 영양값 찾기', () => {
  it('브랜드와 메뉴를 적으면 웹에서 찾은 공식 값. 세고 있던 개수와 단위, 적은 이름은 그대로다', async () => {
    const w = world({ web: { facts: [fact({ menu: '에그 맥머핀', serving_g: 140, kcal: 306 })] } });
    const run = { attempts: 0, tokensIn: null, tokensOut: null };
    const r = await lookupFoodByName({ name: '맥도날드 에그 치즈 머핀', unit: '개', count: 2, grams: 420 }, w.deps, run);
    expect(r).toMatchObject({ name: '맥도날드 에그 치즈 머핀', amount_unit: 'serving', serving: { name: '1개', count: 2, grams: 140 }, official: { menu: '에그 맥머핀', official: true } });
    expect(Math.round(r!.nutrition!.kcal)).toBe(612);
    expect(run.attempts).toBe(1);
    expect(w.calls[0]!.body.input[0].content).toHaveLength(1); // 사진은 보내지 않는다
    await lookupFoodByName({ name: '맥도날드 에그 치즈 머핀' }, w.deps);
    expect(w.calls).toHaveLength(1);
  });

  it('식약처 자료에 똑같은 이름이 있으면 바로 쓴다. 어디에도 없으면 null', async () => {
    expect(await lookupFoodByName({ name: '짬뽕' }, { foodDb: realDb() })).toMatchObject({ amount_unit: 'g', db: { name: '짬뽕' } });
    expect(await lookupFoodByName({ name: '아무도모르는음식' }, { foodDb: realDb() })).toBeNull();
    const w = world({ web: { facts: [fact({ found: false, kcal: null })] } });
    expect(await lookupFoodByName({ name: '아무도모르는음식' }, w.deps)).toBeNull();
  });
});

describe('POST /api/meals/lookup, 공식 값을 쓴 메뉴의 기억', () => {
  let db: TestDb;
  let app: Awaited<ReturnType<typeof startTestApp>>;
  let user: TestUser;
  beforeAll(async () => {
    db = await createTestDb();
    app = await startTestApp();
    user = await app.signup('찾기');
    __setFoodDataForTests(realDb());
  }, 60_000);
  afterAll(async () => {
    __setFoodDataForTests(null);
    await app?.close();
    await db?.end();
  });

  it('찾은 항목을 돌려준다. AI 원본은 내보내지 않고, 없으면 null', async () => {
    const r = await app.as(user).post('/meals/lookup', { name: '김밥', grams: 300 });
    expect(r.status).toBe(200);
    expect(r.body.item).toMatchObject({ amount_unit: 'g', estimated_grams: 300, name: '김밥' });
    expect(r.body.item.ai_raw).toBeUndefined();
    expect((await app.as(user).post('/meals/lookup', { name: '아무도모르는음식' })).body).toEqual({ item: null });
  });

  it('잘못된 값은 거절한다', async () => {
    expect((await app.as(user).post('/meals/lookup', { name: 'ㄱ' })).status).toBe(400);
    expect((await app.as(user).post('/meals/lookup', { name: '빅맥', grams: -1 })).status).toBe(400);
  });

  it('공식 값으로 저장한 메뉴는 다음 사진에서 포장이 안 보여도 그 값을 쓴다. 일반적인 값(붕어빵)은 기억하지 않는다', async () => {
    const save = (item: AnalyzedItem) =>
      query(
        db,
        `WITH m AS (INSERT INTO meals (user_id, eaten_at, local_date, meal_slot, source) VALUES ($1, now(), (now() AT TIME ZONE 'Asia/Seoul')::date, 'lunch', 'ai') RETURNING id)
         INSERT INTO meal_items (meal_id, position, name, category, amount_unit, servings, serving_name, carbs_per_serving, protein_per_serving, fat_per_serving, kcal_per_serving, carbs_per_100g, protein_per_100g, fat_per_100g, ai_raw)
         SELECT id, 0, $2, $3, 'serving', 1, $4, $5, $6, $7, $8, 0, 0, 0, $9 FROM m`,
        [user.id, item.name, item.category, item.serving!.name, item.serving!.per.carbs, item.serving!.per.protein, item.serving!.per.fat, item.serving!.per.kcal, JSON.stringify(slimAiRaw(item))],
      );
    await save(toPieces(withWebFood(seen(210, PIECE), food())!));
    await save(toPieces(withWebFood({ ...seen(60, { ...PIECE, grams_each: 60, brand: null, menu: null }), name: '붕어빵' }, food({ brand: null, official: false, menu: '붕어빵', serving_g: 50, kcal: 125, protein: 3 }))!));
    const memory = await loadFoodMemory(db, user.id);
    expect(memory.foods.map((f) => f.name)).toEqual(['에그 맥머핀']);
    const [again] = recallFoods([{ ...seen(200, { ...PIECE, count: 2, grams_each: 100, brand: null, menu: null, mine: 1 }), name: '에그 맥머핀' }], memory.foods);
    expect(again!.serving).toMatchObject({ count: 2 });
    expect(Math.round(again!.nutrition!.kcal)).toBe(612);
    expect(webNeed(again!, false)).toBeNull();
  });
});
