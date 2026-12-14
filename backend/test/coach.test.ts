import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { pool, queryOne } from '../src/db.js';
import { clock } from '../src/lib/time.js';
import {
  __setCoachRuntimeForTests,
  baselineTarget,
  getMealCoach,
  proposalLevel,
  ruleMessage,
  sanitizeAdvice,
  sanitizeMealFeedback,
  weeksToFloor,
} from '../src/services/coach.js';
import { __resetGeminiStateForTests } from '../src/services/gemini.js';
import { GeminiKeyPool } from '../src/services/geminiKeyPool.js';
import { answerChunks, sse } from './helpers/fakeGemini.js';
import { startTestApp, type TestUser } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

// 서버 시각 고정: 2026-11-20 (금) 12:00 KST
const NOW = '2026-11-20T03:00:00Z';
const realNow = clock.now;

let db: TestDb;
let app: Awaited<ReturnType<typeof startTestApp>>;
let alice: TestUser;

/** 남성 30세(1996-05-05), 175cm, 80kg, 보통 활동 → BMR 1,749 / TDEE 2,711, 최소 목표 1,749 */
const PROFILE = { sex: 'male', birth_date: '1996-05-05', height_cm: 175, start_weight_kg: 80, goal_weight_kg: 72, activity_level: 'moderate', goal_type: 'lose' };
const CTX = { sex: 'male' as const, goal: 'lose' as const, bmr: 1749, tdee: 2711 };

beforeAll(async () => {
  clock.now = () => new Date(NOW);
  db = await createTestDb();
  app = await startTestApp();
  alice = await app.signup('앨리스');
  await app.as(alice).put('/me/profile', PROFILE);
}, 60_000);

afterEach(() => {
  __setCoachRuntimeForTests({ enabled: false, deps: undefined, mealDebounceMs: 1_500 });
  __resetGeminiStateForTests();
});

afterAll(async () => {
  clock.now = realNow;
  getMealCoach().stop();
  await app.close();
  await db.end();
});

describe('목표 칼로리: 사용자가 정한 값을 그대로 저장한다', () => {
  it('처음에는 공식으로 계산한 목표, 주간 감량 0', async () => {
    const me = (await app.as(alice).get('/me')).body;
    expect(me.profile).toMatchObject({ target_kcal: 2210, weekly_reduction_kcal: 0, bmr_kcal_input: null, tdee_kcal_input: null });
    expect(me.metrics).toMatchObject({ bmr: 1749, tdee: 2711, bmr_source: 'formula', tdee_source: 'formula', min_target_kcal: 1749 });
  });

  it('최소 권장보다 낮아도 사용자가 정한 대로 저장된다', async () => {
    const r = await app.as(alice).put('/me/target', { target_kcal: 1400, weekly_reduction_kcal: 100, bmr_kcal: null, tdee_kcal: null });
    expect(r.status).toBe(200);
    expect(r.body.profile).toMatchObject({ target_kcal: 1400, weekly_reduction_kcal: 100 });
    expect(r.body.profile.target_macros_g).toEqual({ carbs_g: 140, protein_g: 105, fat_g: 46.7 });
  });

  it('입력한 기초대사량 / 활동대사량이 공식 대신 쓰인다', async () => {
    const r = await app.as(alice).put('/me/target', { target_kcal: 1900, weekly_reduction_kcal: 50, bmr_kcal: 1600, tdee_kcal: 2400 });
    expect(r.body.profile).toMatchObject({ bmr_kcal_input: 1600, tdee_kcal_input: 2400 });
    expect(r.body.metrics).toMatchObject({
      bmr: 1600,
      tdee: 2400,
      bmr_source: 'input',
      tdee_source: 'input',
      bmr_formula: 1749,
      tdee_formula: 2711,
      min_target_kcal: 1600,
    });
    // 기초대사량만 입력하면 활동대사량은 그 값 × 활동 계수(보통 1.55)
    const onlyBmr = await app.as(alice).put('/me/target', { target_kcal: 1900, weekly_reduction_kcal: 50, bmr_kcal: 1600, tdee_kcal: null });
    expect(onlyBmr.body.metrics).toMatchObject({ bmr: 1600, tdee: 2480, bmr_source: 'input', tdee_source: 'formula' });
  });

  it('범위를 벗어나거나 활동대사량이 기초대사량보다 작으면 400', async () => {
    const a = app.as(alice);
    const body = { target_kcal: 1900, weekly_reduction_kcal: 50, bmr_kcal: null, tdee_kcal: null };
    expect((await a.put('/me/target', { ...body, target_kcal: 700 })).status).toBe(400);
    expect((await a.put('/me/target', { ...body, weekly_reduction_kcal: 300 })).status).toBe(400);
    expect((await a.put('/me/target', { ...body, weekly_reduction_kcal: -10 })).status).toBe(400);
    expect((await a.put('/me/target', { ...body, target_kcal: 1900.5 })).status).toBe(400);
    const bad = await a.put('/me/target', { ...body, bmr_kcal: 1800, tdee_kcal: 1700 });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('기초대사량보다 작을 수 없습니다');
  });

  it('프로필을 고쳐도 "다시 계산"을 고르지 않으면 정해 둔 목표가 유지된다', async () => {
    const a = app.as(alice);
    await a.put('/me/target', { target_kcal: 1850, weekly_reduction_kcal: 50, bmr_kcal: null, tdee_kcal: null });
    const kept = await a.put('/me/profile', { ...PROFILE, goal_weight_kg: 70 });
    expect(kept.body.profile).toMatchObject({ target_kcal: 1850, weekly_reduction_kcal: 50, goal_weight_kg: 70 });
    const recalculated = await a.put('/me/profile', { ...PROFILE, recalculate_target: true });
    expect(recalculated.body.profile.target_kcal).toBe(2210);
  });
});

describe('코치 추천: 서버 규칙', () => {
  it('공식 추천: 감량은 활동대사량의 20% 적자(300~500), 증량 +300, 유지 그대로. 주간 감량은 권하지 않는다', () => {
    expect(baselineTarget(CTX)).toMatchObject({ target_kcal: 2210, weekly_reduction_kcal: 0, floor: 1749 });
    expect(baselineTarget({ ...CTX, goal: 'gain' }).target_kcal).toBe(3010);
    expect(baselineTarget({ ...CTX, goal: 'maintain' }).target_kcal).toBe(2710);
    // 적자를 빼면 최소 목표 아래로 내려가는 사람은 최소 목표를 권한다
    expect(baselineTarget({ sex: 'female', goal: 'lose', bmr: 1250, tdee: 1500 })).toMatchObject({ target_kcal: 1250, floor: 1250 });
  });

  it('사용자가 적은 값의 위험도', () => {
    const p = (target_kcal: number, weekly_reduction_kcal = 0) => ({ target_kcal, weekly_reduction_kcal });
    expect(proposalLevel(p(2200), CTX)).toBe('ok');
    expect(proposalLevel(p(2200, 50), CTX)).toBe('ok');
    expect(proposalLevel(p(1700), CTX)).toBe('danger'); // 최소 목표(1,749)보다 낮음
    expect(proposalLevel(p(1900), CTX)).toBe('caution'); // 적자 811 > 활동대사량의 25%(678)
    expect(proposalLevel(p(2800), CTX)).toBe('caution'); // 감량 목표인데 활동대사량 이상
    expect(proposalLevel(p(2200, 150), CTX)).toBe('caution'); // 주간 감량 폭이 큼
    expect(proposalLevel(p(2040, 100), CTX)).toBe('caution'); // 3주 만에 최소 목표에 닿음 (4주 미만)
    expect(proposalLevel(p(2100, 100), CTX)).toBe('ok'); // 4주 걸리면 무난
    expect(proposalLevel(p(2700, 50), { ...CTX, goal: 'maintain' })).toBe('caution'); // 유지 목표인데 주간 감량
  });

  it('몇 주 뒤에 최소 목표에 닿는지', () => {
    expect(weeksToFloor(2200, 0, 1749)).toBeNull();
    expect(weeksToFloor(2200, 100, 1749)).toBe(5);
    expect(weeksToFloor(1700, 100, 1749)).toBe(0);
  });

  it('AI 를 쓸 수 없을 때의 안내문에는 추천값과 주의할 점이 들어간다', () => {
    const msg = ruleMessage({ target_kcal: 1500, weekly_reduction_kcal: 100 }, CTX);
    expect(msg).toContain('2,210kcal');
    expect(msg).toContain('최소 권장(1,749kcal)보다 낮아서');
  });

  it('AI 의 추천값은 안전한 범위로 다시 자르고, 위험도는 더 엄격한 쪽을 쓴다', () => {
    const proposal = { target_kcal: 1500, weekly_reduction_kcal: 100 };
    const r = sanitizeAdvice({ recommended_kcal: 1204, recommended_weekly_reduction_kcal: 300, level: 'ok', message: '  괜찮아요.\n그대로 가세요. ' }, proposal, CTX);
    expect(r).toEqual({ recommended_kcal: 1750, recommended_weekly_reduction_kcal: 0, level: 'danger', message: '괜찮아요. 그대로 가세요.' });
    // 추천 목표에 여유가 있으면 주간 감량은 100 까지
    expect(sanitizeAdvice({ recommended_kcal: 2204, recommended_weekly_reduction_kcal: 300, level: 'ok', message: 'm' }, { target_kcal: 2200, weekly_reduction_kcal: 0 }, CTX)).toMatchObject({
      recommended_kcal: 2200,
      recommended_weekly_reduction_kcal: 100,
      level: 'ok',
    });
    // 서버 규칙으로는 무난해도 AI 가 조심하라고 하면 조심
    expect(sanitizeAdvice({ recommended_kcal: 2200, recommended_weekly_reduction_kcal: 0, level: 'caution', message: 'm' }, { target_kcal: 2200, weekly_reduction_kcal: 0 }, CTX).level).toBe('caution');
  });

  it('끼니 피드백: 문구나 이유가 없으면 보여 줄 것이 없다(ok)', () => {
    expect(sanitizeMealFeedback({ level: 'adjust', flags: ['carbs_high', 'carbs_high', '모르는값'], note: ' 탄수화물이 많았어요. ' })).toEqual({
      level: 'adjust',
      flags: ['carbs_high'],
      note: '탄수화물이 많았어요.',
    });
    expect(sanitizeMealFeedback({ level: 'adjust', flags: [], note: '뭔가 이상해요' })).toEqual({ level: 'ok', flags: [], note: null });
    expect(sanitizeMealFeedback({ level: 'adjust', flags: ['protein_low'], note: '  ' })).toEqual({ level: 'ok', flags: [], note: null });
    expect(sanitizeMealFeedback({ level: 'ok', flags: ['protein_low'], note: '좋아요' })).toEqual({ level: 'ok', flags: [], note: null });
  });
});

describe('POST /api/coach/target-advice', () => {
  const proposal = { target_kcal: 1500, weekly_reduction_kcal: 100, bmr_kcal: null, tdee_kcal: null };

  it('AI 를 쓸 수 없으면 공식으로 계산한 추천을 준다 (아무것도 저장하지 않는다)', async () => {
    const before = (await app.as(alice).get('/me')).body.profile.target_kcal;
    const r = await app.as(alice).post('/coach/target-advice', proposal);
    expect(r.status).toBe(200);
    expect(r.body.advice).toMatchObject({
      source: 'rule',
      recommended_kcal: 2210,
      recommended_weekly_reduction_kcal: 0,
      level: 'danger',
      basis: { bmr_kcal: 1749, tdee_kcal: 2711, bmr_source: 'formula', min_target_kcal: 1749 },
    });
    expect((await app.as(alice).get('/me')).body.profile.target_kcal).toBe(before);
  });

  it('화면에 적은 기초대사량 / 활동대사량으로 계산한다', async () => {
    const r = await app.as(alice).post('/coach/target-advice', { ...proposal, target_kcal: 1900, weekly_reduction_kcal: 0, bmr_kcal: 1500, tdee_kcal: 2300 });
    expect(r.body.advice).toMatchObject({ recommended_kcal: 1840, level: 'ok', basis: { bmr_kcal: 1500, tdee_kcal: 2300, bmr_source: 'input', tdee_source: 'input', min_target_kcal: 1500 } });
  });

  it('코치(AI)의 추천: 전담 코치 프롬프트 + 높은 추론 수준으로 묻고, 숫자는 서버가 다시 자른다', async () => {
    const coachPool = new GeminiKeyPool(['coach-key-1']);
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) =>
      sse(answerChunks({ recommended_kcal: 2150, recommended_weekly_reduction_kcal: 50, level: 'caution', message: '하루 2,150kcal 를 권해요.' }), init.signal),
    );
    __setCoachRuntimeForTests({ enabled: true, deps: { pool: coachPool, fetchImpl, tuning: { hedgeAfterMs: 0 } } });

    const r = await app.as(alice).post('/coach/target-advice', proposal);
    expect(r.body.advice).toMatchObject({ source: 'ai', recommended_kcal: 2150, recommended_weekly_reduction_kcal: 50, level: 'danger', message: '하루 2,150kcal 를 권해요.' });

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toContain('models/gemini-3.5-flash-lite:');
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('coach-key-1');
    const body = JSON.parse(init.body as string);
    expect(body.generationConfig.thinkingConfig.thinkingLevel).toBe('HIGH');
    expect(body.systemInstruction.parts[0].text).toContain('전담 다이어트·운동 코치');
    expect(body.systemInstruction.parts[0].text).toContain('목표 칼로리 추천');
    const sent = JSON.parse(body.contents[0].parts[0].text.split('\n\n')[1]);
    // 차이와 비율은 서버가 계산해 넣는다 (코치가 직접 계산하지 않게): 2,711 − 1,500 = 1,211kcal, 45%
    expect(sent.proposal).toEqual({ target_kcal: 1500, weekly_reduction_kcal: 100, weeks_to_floor: 0, deficit_kcal: 1211, deficit_pct: 45 });
    expect(sent.energy).toMatchObject({ bmr_kcal: 1749, tdee_kcal: 2711, min_target_kcal: 1749 });

    // 같은 값으로 다시 물으면 AI 를 다시 부르지 않는다
    await app.as(alice).post('/coach/target-advice', proposal);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const log = await queryOne<{ n: number }>(pool, `SELECT count(*)::int AS n FROM ai_usage_logs WHERE user_id = $1 AND kind = 'coach_target'`, [alice.id]);
    expect(log!.n).toBe(1);
  });

  it('AI 응답이 형식에 맞지 않으면 공식 추천으로 돌아간다', async () => {
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => sse(answerChunks({ nope: true }), init.signal));
    __setCoachRuntimeForTests({ enabled: true, deps: { pool: new GeminiKeyPool(['coach-key-1']), fetchImpl, tuning: { hedgeAfterMs: 0 } } });
    const r = await app.as(alice).post('/coach/target-advice', { ...proposal, target_kcal: 2000 });
    expect(r.body.advice).toMatchObject({ source: 'rule', recommended_kcal: 2210 });
    expect(fetchImpl).toHaveBeenCalledTimes(2); // 한 번 더 물어본다
  });
});

describe('끼니 피드백', () => {
  const meal = (items: unknown[]) => ({ eaten_at: '2026-11-20T03:00:00Z', meal_slot: 'lunch', source: 'manual', items });
  const rice = { name: '쌀밥', category: '한식', grams: 400, per_100g: { carbs: 32, protein: 2.5, fat: 0.3 } };

  it('코치를 쓸 수 없으면 피드백이 없다', async () => {
    const r = await app.as(alice).post('/meals', meal([rice]));
    expect(r.status).toBe(201);
    expect(r.body.meal.coach).toBeNull();
    expect((await app.as(alice).get(`/meals/${r.body.meal.id}/coach?wait=1`)).body).toEqual({ coach: null });
  });

  it('저장하면 뒤에서 살펴보고, 조절할 점이 있으면 한마디를 남긴다', async () => {
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) =>
      sse(answerChunks({ level: 'adjust', flags: ['carbs_high', 'protein_low'], fiber_g_estimate: 1, note: '탄수화물이 128g 으로 많았어요. 다음 끼니는 밥을 반 공기로 줄여 보세요.' }), init.signal),
    );
    __setCoachRuntimeForTests({ enabled: true, mealDebounceMs: 0, deps: { pool: new GeminiKeyPool(['coach-key-1']), fetchImpl, tuning: { hedgeAfterMs: 0 } } });

    const created = await app.as(alice).post('/meals', meal([rice]));
    expect(created.body.meal.coach).toEqual({ status: 'pending', level: null, note: null, flags: [] });

    const done = await app.as(alice).get(`/meals/${created.body.meal.id}/coach?wait=10`);
    expect(done.body.coach).toEqual({
      status: 'done',
      level: 'adjust',
      flags: ['carbs_high', 'protein_low'],
      note: '탄수화물이 128g 으로 많았어요. 다음 끼니는 밥을 반 공기로 줄여 보세요.',
    });
    // 그날 기록에도 함께 나온다
    const day = await app.as(alice).get('/days/2026-11-20');
    expect(day.body.meals.find((m: { id: string }) => m.id === created.body.meal.id).coach.level).toBe('adjust');

    const body = JSON.parse(fetchImpl.mock.calls[0]![1].body as string);
    expect(body.systemInstruction.parts[0].text).toContain('방금 기록한 끼니 살펴보기');
    const sent = JSON.parse(body.contents[0].parts[0].text.split('\n\n')[1]);
    expect(sent.meal).toMatchObject({ slot: 'lunch', time: '12:00', items_missing_grams: 0, totals: { carbs_g: 128, protein_g: 10, fat_g: 1.2, kcal: 562.8 } });
    expect(sent.meal.items[0]).toMatchObject({ name: '쌀밥', grams: 400 });
    expect(sent.targets.kcal).toBe((await app.as(alice).get('/me')).body.profile.target_kcal);
  });

  it('조절할 점이 없으면 문구 없이 끝난다. 음식을 고치면 다시 살펴본다', async () => {
    let answer: unknown = { level: 'ok', flags: [], fiber_g_estimate: 8, note: '' };
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => sse(answerChunks(answer), init.signal));
    __setCoachRuntimeForTests({ enabled: true, mealDebounceMs: 0, deps: { pool: new GeminiKeyPool(['coach-key-1']), fetchImpl, tuning: { hedgeAfterMs: 0 } } });
    const a = app.as(alice);

    const created = await a.post('/meals', meal([{ name: '닭가슴살 샐러드', category: '샐러드/건강식', grams: 300, per_100g: { carbs: 4, protein: 12, fat: 3 } }]));
    const first = await a.get(`/meals/${created.body.meal.id}/coach?wait=10`);
    expect(first.body.coach).toEqual({ status: 'done', level: 'ok', note: null, flags: [] });

    // 2,000g × 91kcal/100g = 1,820kcal
    answer = { level: 'adjust', flags: ['kcal_high'], fiber_g_estimate: 8, note: '이 끼니만 1,820kcal 였어요. 다음 끼니는 가볍게 드세요.' };
    const patched = await a.patch(`/meal-items/${created.body.meal.items[0].id}`, { grams: 2000 });
    expect(patched.body.meal_coach).toMatchObject({ status: 'pending' });
    const second = await a.get(`/meals/${created.body.meal.id}/coach?wait=10`);
    expect(second.body.coach).toMatchObject({ status: 'done', level: 'adjust', flags: ['kcal_high'] });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('지어낸 숫자나 계산과 어긋나는 판정은 쓰지 않는다: 다시 묻고, 그래도 같으면 문구를 보여 주지 않는다', async () => {
    // 실제로는 300g × 91kcal/100g = 273kcal, 단백질 36g 인 끼니
    let answer: unknown = { level: 'adjust', flags: ['protein_low'], fiber_g_estimate: 8, note: '단백질이 5g 뿐이에요. 다음 끼니에 달걀을 더해 보세요.' };
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => sse(answerChunks(answer), init.signal));
    __setCoachRuntimeForTests({ enabled: true, mealDebounceMs: 0, deps: { pool: new GeminiKeyPool(['coach-key-1']), fetchImpl, tuning: { hedgeAfterMs: 0 } } });
    const a = app.as(alice);
    const item = { name: '닭가슴살 샐러드', category: '샐러드/건강식', grams: 300, per_100g: { carbs: 4, protein: 12, fat: 3 } };

    const invented = await a.post('/meals', meal([item]));
    expect((await a.get(`/meals/${invented.body.meal.id}/coach?wait=10`)).body.coach).toMatchObject({ status: 'failed', note: null });
    expect(fetchImpl).toHaveBeenCalledTimes(2); // 한 번 더 물어봤다

    // 탄수화물이 하루 목표의 45% 에 한참 못 미치는데 탄수화물 과다라고 한 답
    answer = { level: 'adjust', flags: ['carbs_high'], fiber_g_estimate: 8, note: '탄수화물이 많았어요. 다음 끼니는 밥을 반 공기로 줄여 보세요.' };
    const wrongFlag = await a.post('/meals', meal([item]));
    expect((await a.get(`/meals/${wrongFlag.body.meal.id}/coach?wait=10`)).body.coach).toMatchObject({ status: 'failed', note: null });

    // 입력에 있는 숫자(단백질 36g)를 그대로 쓴 답은 통과한다
    answer = { level: 'adjust', flags: ['fiber_low'], fiber_g_estimate: 2, note: '단백질은 36g 으로 충분했어요. 다음 끼니에 나물을 한 접시 더해 보세요.' };
    const ok = await a.post('/meals', meal([item]));
    expect((await a.get(`/meals/${ok.body.meal.id}/coach?wait=10`)).body.coach).toMatchObject({ status: 'done', level: 'adjust', flags: ['fiber_low'] });
  });

  it('먹은 양을 아는 음식이 없으면 살펴보지 않는다. AI 가 실패하면 failed 로 끝난다', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: { code: 400, message: 'bad', status: 'INVALID_ARGUMENT' } }), { status: 400 }));
    __setCoachRuntimeForTests({ enabled: true, mealDebounceMs: 0, deps: { pool: new GeminiKeyPool(['coach-key-1']), fetchImpl, tuning: { hedgeAfterMs: 0 } } });
    const a = app.as(alice);

    const unknown = await a.post('/meals', meal([{ ...rice, grams: null }]));
    expect((await a.get(`/meals/${unknown.body.meal.id}/coach?wait=10`)).body).toEqual({ coach: null });
    expect(fetchImpl).not.toHaveBeenCalled();

    const failed = await a.post('/meals', meal([rice]));
    expect((await a.get(`/meals/${failed.body.meal.id}/coach?wait=10`)).body.coach).toMatchObject({ status: 'failed', level: null, note: null });
  });

  it('남의 끼니는 볼 수 없다', async () => {
    const bob = await app.signup('밥');
    const mine = await app.as(alice).post('/meals', meal([rice]));
    expect((await app.as(bob).get(`/meals/${mine.body.meal.id}/coach`)).status).toBe(404);
  });

  it('끼니마다 탄·단·지·kcal 합계가 함께 온다 (먹은 양을 모르는 음식은 빠진다)', async () => {
    const carol = await app.signup('캐럴');
    const c = app.as(carol);
    const salad = { name: '닭가슴살 샐러드', category: '샐러드/건강식', grams: 300, per_100g: { carbs: 4, protein: 12, fat: 3 } };
    const created = await c.post('/meals', meal([rice, salad, { ...rice, name: '국', grams: null }]));
    // 쌀밥 400g: 128 / 10 / 1.2 / 562.8kcal + 샐러드 300g: 12 / 36 / 9 / 273kcal
    const totals = { carbs_g: 140, protein_g: 46, fat_g: 10.2, kcal: 835.8 };
    expect(created.body.meal.totals).toEqual(totals);

    const day = (await c.get('/days/2026-11-20')).body;
    expect(day.meals[0].totals).toEqual(totals);
    // 한 끼뿐인 날은 하루 합계와 같다
    expect(day.totals).toMatchObject({ ...totals, items_missing_grams: 1 });

    // 음식을 고치면 합계도 따라 바뀐다
    const saladId = created.body.meal.items[1].id;
    await c.patch(`/meal-items/${saladId}`, { grams: 100 });
    expect((await c.get('/days/2026-11-20')).body.meals[0].totals).toEqual({ carbs_g: 132, protein_g: 22, fat_g: 4.2, kcal: 653.8 });
  });
});

describe('입력 검증: 예상하지 못한 값은 400', () => {
  it('통계 범위에 객체의 상속 키(constructor 등)를 넣어도 서버 오류가 나지 않는다', async () => {
    const a = app.as(alice);
    for (const range of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const r = await a.get(`/stats/weight?range=${range}`);
      expect(r.status, range).toBe(400);
    }
    expect((await a.get('/stats/weight?range=1w')).status).toBe(200);
  });
});
