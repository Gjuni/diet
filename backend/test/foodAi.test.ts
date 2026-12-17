import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FOOD_RESPONSE_SCHEMA, runFoodAnalysis, toPieces, validateFoodAnalysis, withFoodDb, type AnalyzedItem } from '../src/services/foodAnalysis.js';
import { __resetFoodAiForTests, askFood, getPaidRoutes, paidErrorKind, toJsonSchema, type PaidRoute } from '../src/services/foodAi.js';
import { recallFoods, type MemoryFood } from '../src/services/foodMemory.js';
import { unbias } from '../src/services/dishBias.js';
import { __resetGeminiStateForTests, GeminiError, type GeminiRequest } from '../src/services/gemini.js';
import { GeminiKeyPool } from '../src/services/geminiKeyPool.js';
import { answerChunks, errorResponse, sleep, sse } from './helpers/fakeGemini.js';

const ANSWER = { is_food: true, items: [] };
const REQ: GeminiRequest = {
  kind: 'analyze',
  photo: true,
  systemPrompt: '시스템 프롬프트',
  parts: [{ text: '분석해 주세요' }, { inlineData: { mimeType: 'image/jpeg', data: 'AAAA' } }],
  responseSchema: { type: 'OBJECT', properties: { is_food: { type: 'BOOLEAN' }, note: { type: 'STRING', nullable: true } }, required: ['is_food'], propertyOrdering: ['is_food', 'note'] },
  deadlineMs: 3_000,
};
const PAID: PaidRoute[] = [
  { provider: 'openai', model: 'gpt-6-sol', effort: 'medium', apiKey: 'paid-openai', keyId: 'o1', apiBase: 'https://openai.test/v1' },
  { provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'medium', apiKey: 'paid-anthropic', keyId: 'a1', apiBase: 'https://anthropic.test/v1' },
];
const tuning = { stallTimeoutMs: 500, hedgeAfterMs: 0, minAttemptMs: 10, acquireWaitMs: 100 };

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const openaiOk = (answer: unknown) =>
  json({ status: 'completed', output: [{ type: 'reasoning' }, { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(answer) }] }], usage: { input_tokens: 1000, output_tokens: 50 } });
const anthropicOk = (answer: unknown) =>
  json({ stop_reason: 'end_turn', content: [{ type: 'thinking' }, { type: 'text', text: '```json\n' + JSON.stringify(answer) + '\n```' }], usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 900, output_tokens: 40 } });

type Who = 'openai' | 'anthropic' | 'gemini';
const whoOf = (url: string): Who => (url.startsWith('https://openai.test') ? 'openai' : url.startsWith('https://anthropic.test') ? 'anthropic' : 'gemini');
function world(handlers: Partial<Record<Who, (init: RequestInit, n: number) => Response | Promise<Response>>>) {
  const calls: Who[] = [];
  const bodies: Array<{ who: Who; init: RequestInit }> = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    const who = whoOf(url);
    calls.push(who);
    bodies.push({ who, init });
    const h = handlers[who];
    if (!h) return who === 'gemini' ? sse(answerChunks(ANSWER), init.signal) : json({ error: { type: 'server_error' } }, 500);
    return h(init, calls.filter((c) => c === who).length);
  });
  return { fetchImpl, calls, bodies, deps: { fetchImpl, pool: new GeminiKeyPool(['g1', 'g2']), paid: PAID, tuning, paidHedgeAfterMs: 0 } };
}
const noCredit = {
  openai: () => json({ error: { type: 'insufficient_quota', code: 'credit_balance_exhausted', message: 'x' } }, 429),
  anthropic: () => json({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }, 400),
};

beforeEach(() => {
  __resetFoodAiForTests();
  __resetGeminiStateForTests();
});

describe('음식 분석의 AI 순서: ChatGPT → Claude → Gemini', () => {
  it('ChatGPT 가 답하면 다른 곳에는 묻지 않는다. 추론은 medium, 요청을 남겨 두지 않게(store: false) 보낸다', async () => {
    const w = world({ openai: () => openaiOk(ANSWER) });
    const r = await askFood(REQ, w.deps);
    expect(r).toMatchObject({ model: 'gpt-6-sol', keyId: 'o1', attempts: 1, tokensIn: 1000, tokensOut: 50 });
    expect(JSON.parse(r.text)).toEqual(ANSWER);
    expect(w.calls).toEqual(['openai']);
    const body = JSON.parse(w.bodies[0]!.init.body as string);
    expect(body).toMatchObject({ model: 'gpt-6-sol', store: false, reasoning: { effort: 'medium' }, instructions: '시스템 프롬프트' });
    expect(body.input[0].content[1]).toEqual({ type: 'input_image', image_url: 'data:image/jpeg;base64,AAAA', detail: 'high' });
    expect(body.text.format).toMatchObject({ type: 'json_schema', strict: true, schema: { required: ['is_food', 'note'], additionalProperties: false } });
  });

  it('ChatGPT 의 크레딧이 떨어지면 Claude 로, 둘 다 떨어지면 Gemini 로. 떨어진 곳은 한동안 다시 묻지 않는다', async () => {
    const w = world({ openai: noCredit.openai, anthropic: () => anthropicOk(ANSWER) });
    const r = await askFood(REQ, w.deps);
    expect(r).toMatchObject({ model: 'claude-sonnet-5-5', attempts: 2, tokensIn: 910, tokensOut: 40 });
    expect(JSON.parse(r.text)).toEqual(ANSWER); // 코드 울타리는 벗긴다
    const body = JSON.parse(w.bodies[1]!.init.body as string);
    expect(body).toMatchObject({ model: 'claude-sonnet-5-5', output_config: { effort: 'medium' } });
    expect(body.messages[0].content.map((c: { type: string }) => c.type)).toEqual(['image', 'text']);
    expect(body.system[0].text).toContain('"is_food"'); // 답의 형식은 지시문에 적는다

    const both = world(noCredit);
    const g = await askFood(REQ, both.deps);
    expect(both.calls).toEqual(['anthropic', 'gemini']); // ChatGPT 는 이미 건너뛰는 중이다
    expect(g.model).toMatch(/^gemini/);
    await askFood(REQ, both.deps);
    expect(both.calls).toEqual(['anthropic', 'gemini', 'gemini']);
  });

  it('30분이 지나면 다시 확인한다 (충전했으면 다시 쓴다)', async () => {
    const w = world(noCredit);
    await askFood(REQ, w.deps);
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now + 31 * 60_000);
    try {
      const again = world({ openai: () => openaiOk(ANSWER) });
      expect((await askFood(REQ, again.deps)).model).toBe('gpt-6-sol');
    } finally {
      spy.mockRestore();
    }
  });

  it('크레딧이 없다는 오류와 잠깐의 분당 한도를 가른다', () => {
    expect(paidErrorKind('openai', 429, { code: 'credit_balance_exhausted' })).toBe('credit');
    expect(paidErrorKind('openai', 429, { type: 'insufficient_quota' })).toBe('credit');
    expect(paidErrorKind('openai', 429, { code: 'project_spend_limit_exceeded' })).toBe('credit');
    expect(paidErrorKind('openai', 429, { code: 'rate_limit_exceeded' })).toBe('rate_limited');
    expect(paidErrorKind('openai', 429, { type: 'rate_limit_error', code: 'slow_down' })).toBe('rate_limited');
    expect(paidErrorKind('anthropic', 402, { type: 'billing_error' })).toBe('credit');
    expect(paidErrorKind('anthropic', 429, { type: 'rate_limit_error', details: { error_code: 'enforced_spend_limit_reached' } })).toBe('credit');
    expect(paidErrorKind('anthropic', 429, { type: 'rate_limit_error' })).toBe('rate_limited');
    expect(paidErrorKind('anthropic', 400, { type: 'invalid_request_error', message: 'messages: too long' })).toBe('other');
    expect(paidErrorKind('anthropic', 401, { type: 'authentication_error' })).toBe('invalid_key');
  });

  it('서버 오류·깨진 답·거절이면 기다리지 않고 다음으로', async () => {
    const broken = world({ openai: () => json({ status: 'completed', output: [{ content: [{ type: 'output_text', text: '{"is_food": tr' }] }] }), anthropic: () => json({ stop_reason: 'refusal', content: [] }) });
    expect((await askFood(REQ, broken.deps)).model).toMatch(/^gemini/);
    expect(broken.calls).toEqual(['openai', 'anthropic', 'gemini']);
    // 잠깐의 실패였으므로 다음 요청은 다시 ChatGPT 부터 묻는다
    const w = world({ openai: () => openaiOk(ANSWER) });
    expect((await askFood(REQ, w.deps)).model).toBe('gpt-6-sol');
  });

  it('답이 늦으면 다음 AI 에게도 묻고 먼저 온 답을 쓴다', async () => {
    const w = world({ openai: async () => (await sleep(300), openaiOk(ANSWER)), anthropic: () => anthropicOk(ANSWER) });
    const started = Date.now();
    const r = await askFood(REQ, { ...w.deps, paidHedgeAfterMs: 40 });
    expect(r).toMatchObject({ model: 'claude-sonnet-5-5', hedged: true });
    expect(Date.now() - started).toBeLessThan(250);
  });

  it('모두 실패했을 때: 유료 모델이 잠깐 안 된 것이면 그 오류로 알린다 (작업이 조금 뒤 다시 시도된다)', async () => {
    const day = () => errorResponse(429, { status: 'RESOURCE_EXHAUSTED', details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }] });
    const w = world({ openai: () => json({ error: {} }, 503), anthropic: noCredit.anthropic, gemini: day });
    await expect(askFood(REQ, w.deps)).rejects.toMatchObject({ code: 'upstream_error', attempts: 4 });
    __resetFoodAiForTests();
    __resetGeminiStateForTests();
    const out = world({ ...noCredit, gemini: day });
    await expect(askFood(REQ, out.deps)).rejects.toMatchObject({ code: 'quota_exhausted' });
  });

  it('취소하면 더 묻지 않는다', async () => {
    const ctrl = new AbortController();
    const w = world({ openai: (init) => new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted')))) });
    const p = askFood(REQ, { ...w.deps, signal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 20);
    await expect(p).rejects.toBeInstanceOf(GeminiError);
    expect(w.calls).toEqual(['openai']);
  });

  it('오류 로그에 키와 사진을 남기지 않는다', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await askFood(REQ, world(noCredit).deps);
      const logged = warn.mock.calls.flat().join(' ');
      expect(logged).toContain('gpt-6-sol');
      expect(logged).not.toMatch(/paid-openai|paid-anthropic|AAAA/);
    } finally {
      warn.mockRestore();
    }
  });

  it('키를 넣지 않았거나 Gemini 키 풀만 준 요청은 지금까지와 같다', async () => {
    expect(getPaidRoutes()).toEqual([]);
    const w = world({});
    await askFood(REQ, { fetchImpl: w.fetchImpl, pool: w.deps.pool, tuning });
    expect(w.calls).toEqual(['gemini']);
  });

  it('아무것도 찾지 못한 사진은 다른 모델에게 한 번 더 보인다', async () => {
    const none = { image_type: 'none', is_food: false, items: [] };
    const w = world({ openai: () => openaiOk(none), anthropic: () => anthropicOk(none) });
    const r = await runFoodAnalysis([{ data: Buffer.from('x'), mimeType: 'image/jpeg' }], { ...w.deps, deadlineMs: 30_000 });
    expect(w.calls).toEqual(['openai', 'anthropic']);
    expect(r.result?.items).toEqual([]);
  });

  it('음식 스키마를 표준 JSON 스키마로: 모든 칸이 필수이고, 비울 수 있는 칸은 null 을 받는다', () => {
    const s = toJsonSchema(FOOD_RESPONSE_SCHEMA as never) as { required: string[]; properties: Record<string, { items?: { properties: Record<string, unknown>; required: string[] } }> };
    expect(s.required).toEqual(['image_type', 'image_types', 'is_food', 'list_total_kcal', 'list_total', 'items']);
    const item = s.properties.items!.items!;
    expect(item.required).toContain('visible');
    expect(item.properties.unit).toMatchObject({ type: ['string', 'null'], enum: ['개', '조각', '장', '줄', '마리', '대', '꼬치', null] });
  });
});

describe('개수로 세는 음식: 먹은 양은 개수, 영양값은 1개의 값', () => {
  const raw = (over: Record<string, unknown>) => ({
    name: '페퍼로니 피자', generic_name: '피자', category: '패스트푸드', count: 3, unit: '조각', grams_each: 120, estimated_grams: 360, grams_confidence: 'medium', reference: '접시',
    per_100g: { carbs: 30, protein: 12, fat: 11 }, from_label: false, label: null, ...over,
  });
  const one = (over: Record<string, unknown> = {}, imageType = 'food'): AnalyzedItem => {
    const v = validateFoodAnalysis({ image_type: imageType, is_food: true, items: [raw(over)] });
    if (!v.ok) throw new Error(v.reason);
    return v.value.items[0]!;
  };

  it('피자 3조각: 1조각 = 120g 의 값, 합계는 조각 수를 곱한 값', () => {
    const p = toPieces(one());
    expect(p).toMatchObject({
      amount_unit: 'serving',
      estimated_grams: null,
      serving: { name: '1조각', count: 3, per: { carbs: 36, protein: 14.4, fat: 13.2 }, grams: 120 },
      nutrition: { carbs_g: 108, protein_g: 43.2, fat_g: 39.6, kcal: 961.2 },
    });
    expect(p.serving!.per.kcal).toBeUndefined(); // 열량은 탄·단·지로 계산한다
  });

  it('세는 단위가 없거나(밥·국·반찬), 모르는 단위이거나, 1개의 무게를 모르면 지금까지처럼 g', () => {
    for (const over of [{ count: null, unit: null, grams_each: null }, { unit: '그릇' }, { grams_each: null }, { count: 0 }]) {
      expect(toPieces(one(over))).toMatchObject({ amount_unit: 'g', estimated_grams: 360, serving: null });
    }
  });

  it('메뉴에 열량이 적힌 음식은 개수로 나눠도 적힌 열량 그대로다', () => {
    const label = { serving_name: null, serving_grams: null, total_grams: null, per_serving: { kcal: 133, carbs_g: null, protein_g: null, fat_g: null }, per_total: null, per_100: null, check: null, legible: true, bbox: null };
    const p = toPieces(one({ name: '동파육만두튀김', count: 4, unit: '개', grams_each: 35, estimated_grams: 140, from_label: true, label }, 'mixed'));
    expect(p).toMatchObject({ amount_unit: 'serving', serving: { name: '1개', count: 4 } });
    expect(Math.round(p.nutrition!.kcal)).toBe(133);
  });

  it('자료의 1인분(250g)에 맞추느라 만두 1개의 무게를 늘리지 않는다', () => {
    const entry = { name: '군만두', group: '만두류', origin: '가정식(분석값)', kcal: 250, carbs: 28, protein: 9, fat: 11, serving_g: 257 };
    const dumpling = withFoodDb(one({ name: '군만두', generic_name: '군만두', count: 1, unit: '개', grams_each: 35, estimated_grams: 35 }), entry, 'name');
    expect(toPieces(dumpling)).toMatchObject({ serving: { name: '1개', count: 1, grams: 35, per: { carbs: 9.8, kcal: 87.5 } } });
    // g 으로 적는 음식은 지금까지처럼 1인분 쪽으로 당긴다
    expect(withFoodDb(one({ name: '군만두', count: null, unit: null, grams_each: null, estimated_grams: 35 }), entry, 'name').estimated_grams).toBe(102.8);
  });

  it('1개의 값을 기억한 음식은 그 값에 이번 개수를 곱한다', () => {
    const food: MemoryFood = { name: '붕어빵', category: '디저트/간식', visible: [], per100: null, portion: { per: { carbs: 30, protein: 4, fat: 3, kcal: 163 }, grams: null, each: true } };
    const [r] = recallFoods([one({ name: '붕어빵', generic_name: null, count: 2, unit: '개', grams_each: 80, estimated_grams: 160 })], [food]);
    expect(toPieces(r!)).toMatchObject({ amount_unit: 'serving', serving: { name: '1개', count: 2, per: { kcal: 163 } }, nutrition: { kcal: 326 } });
  });

  it('세는 단위가 다르면 기억한 값을 쓰지 않는다: 김밥 "1줄"의 값을 17조각에 곱하지 않는다', () => {
    const food: MemoryFood = { name: '김밥', category: '분식', visible: [], per100: null, portion: { per: { carbs: 50, protein: 10, fat: 10, kcal: 330 }, grams: null, each: true, unit: '줄' } };
    const photo = one({ name: '김밥', generic_name: null, count: 17, unit: '조각', grams_each: 23, estimated_grams: 391 });
    expect(recallFoods([photo], [food])[0]).toBe(photo);
    const roll = one({ name: '김밥', generic_name: null, count: 1, unit: '줄', grams_each: 230, estimated_grams: 230 });
    expect(recallFoods([roll], [food])[0]).toMatchObject({ serving: { name: '1줄', count: 1 }, nutrition: { kcal: 330 } });
  });

  it('분석 전체를 거쳐도 개수로 나온다', async () => {
    const w = world({ openai: () => openaiOk({ image_type: 'food', is_food: true, items: [raw({}), raw({ name: '콜라', category: '음료', count: null, unit: null, grams_each: null, estimated_grams: 350, per_100g: { carbs: 11, protein: 0, fat: 0 } })] }) });
    const r = await runFoodAnalysis([{ data: Buffer.from('x'), mimeType: 'image/jpeg' }], w.deps);
    expect(r.result?.items.map((i) => [i.name, i.amount_unit, i.serving?.count ?? i.estimated_grams])).toEqual([
      ['페퍼로니 피자', 'serving', 3],
      ['콜라', 'g', 350],
    ]);
  });
});

describe('추정의 치우침은 모델마다 다르다', () => {
  it('국물 음식: Gemini 의 추정은 낮추고, GPT 의 추정은 그대로 둔다', () => {
    const soup = { carbs: 4, protein: 4, fat: 2 };
    expect(unbias(soup, ['된장찌개'], 'one', 'gpt')).toEqual(soup);
    expect(unbias(soup, ['된장찌개'], 'one').carbs).toBeCloseTo(2.84);
  });
});
