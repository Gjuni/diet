import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { clock } from '../src/lib/time.js';
import { __setCoachRuntimeForTests, clampWorkoutKcal } from '../src/services/coach.js';
import { __resetGeminiStateForTests } from '../src/services/gemini.js';
import { GeminiKeyPool } from '../src/services/geminiKeyPool.js';
import { DEFAULT_DURATION_MET, durationMet, estimateFromSets, MAX_TIMER_SEC, ruleKcal, strengthMet } from '../src/services/workoutSummary.js';
import { answerChunks, sse } from './helpers/fakeGemini.js';
import { startTestApp, type TestUser } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

// 서버 시각: 2026-11-20 (금) 19:00 KST 에서 시작하고, 테스트가 앞으로 돌린다
let now = new Date('2026-11-20T10:00:00Z');
const advance = (minutes: number) => {
  now = new Date(now.getTime() + minutes * 60_000);
};
const realNow = clock.now;

let db: TestDb;
let app: Awaited<ReturnType<typeof startTestApp>>;
let alice: TestUser;
let squatId: number;
let runId: number;

const PROFILE = { sex: 'male', birth_date: '1996-05-05', height_cm: 175, start_weight_kg: 80, goal_weight_kg: 72, activity_level: 'moderate', goal_type: 'lose' };

beforeAll(async () => {
  clock.now = () => now;
  db = await createTestDb();
  app = await startTestApp();
  alice = await app.signup('앨리스');
  const a = app.as(alice);
  await a.put('/me/profile', PROFILE);
  const tree = (await a.get('/workouts/categories')).body.categories as Array<{ id: number; exercises: Array<{ id: number; name: string }> }>;
  squatId = tree.flatMap((c) => c.exercises).find((e) => e.name === '스쿼트')!.id;
  runId = (await a.post('/workouts/exercises', { category_id: tree[0]!.id, name: '러닝머신', measure: 'duration' })).body.exercise.id;
}, 60_000);

afterEach(() => {
  __setCoachRuntimeForTests({ enabled: false, deps: undefined });
  __resetGeminiStateForTests();
});

afterAll(async () => {
  clock.now = realNow;
  await app.close();
  await db.end();
});

describe('소모 칼로리 공식: MET × 체중 × 시간', () => {
  it('근력 운동은 쉬는 시간(시간당 세트 수)으로 강도를 본다: 일반 3.5 / 쉬는 시간이 짧으면 5.0 / 거의 쉬지 않으면 6.0', () => {
    const none = { cardio_sec: 0, cardio_met: null };
    // 세트 하나에 3분(시간당 20세트) = 세트 사이에 2~3분 쉬는 일반적인 근력 운동
    expect(ruleKcal({ weightKg: 80, durationSec: 3600, strengthSets: 20, cardio: [] })).toEqual({ kcal: 280, met: 3.5, sets_per_hour: 20, ...none });
    expect(ruleKcal({ weightKg: 80, durationSec: 3600, strengthSets: 26, cardio: [] })).toEqual({ kcal: 400, met: 5, sets_per_hour: 26, ...none });
    expect(ruleKcal({ weightKg: 80, durationSec: 3600, strengthSets: 40, cardio: [] })).toEqual({ kcal: 480, met: 6, sets_per_hour: 40, ...none });
    expect([23.9, 24, 35.9, 36].map(strengthMet)).toEqual([3.5, 5, 5, 6]);
  });

  it('시간으로 적은 종목은 그 종목의 MET, 나머지 시간만 근력 운동으로 본다', () => {
    // 60분 중 30분 러닝(8.3) + 30분 근력 8세트(시간당 16세트 → 3.5): 80 × (0.5 × 8.3 + 0.5 × 3.5) = 472
    expect(ruleKcal({ weightKg: 80, durationSec: 3600, strengthSets: 8, cardio: [{ sec: 1800, met: durationMet('러닝') }] })).toEqual({
      kcal: 472,
      met: 3.5,
      sets_per_hour: 16,
      cardio_sec: 1800,
      cardio_met: 8.3,
    });
    // 걷기 40분(3.5) + 플랭크 5분(2.8): 70 × (2/3 × 3.5 + 1/12 × 2.8) = 180
    expect(ruleKcal({ weightKg: 70, durationSec: 2700, strengthSets: 0, cardio: [{ sec: 2400, met: durationMet('걷기') }, { sec: 300, met: durationMet('플랭크') }] }).kcal).toBe(180);
    // 시간으로 적은 기록이 잰 시간보다 길면 잰 시간에 맞춘다
    expect(ruleKcal({ weightKg: 60, durationSec: 1800, strengthSets: 0, cardio: [{ sec: 3600, met: 7 }] }).kcal).toBe(210);
    expect(ruleKcal({ weightKg: 80, durationSec: 0, strengthSets: 5, cardio: [] }).kcal).toBe(0);
  });

  it('시간으로 적는 종목의 MET 은 종목 이름으로 고른다 (2011 Compendium of Physical Activities)', () => {
    expect(durationMet('걷기')).toBe(3.5);
    expect(durationMet('빠르게 걷기')).toBe(4.3);
    expect(durationMet('러닝머신 걷기')).toBe(3.5); // 걷기가 먼저다
    expect(durationMet('러닝머신')).toBe(7);
    expect(durationMet('야외 러닝')).toBe(8.3);
    expect(durationMet('실내 자전거')).toBe(7);
    expect(durationMet('천국의계단')).toBe(9);
    expect(durationMet('줄넘기')).toBe(8.8);
    expect(durationMet('플랭크')).toBe(2.8);
    expect(durationMet('스트레칭')).toBe(2.3);
    expect(durationMet('수영')).toBe(5.8);
    expect(durationMet('내가 만든 종목')).toBe(DEFAULT_DURATION_MET);
  });

  it('AI 가 정한 값은 공식 값의 0.6~1.6배 안으로 자른다 (10kcal 단위)', () => {
    expect(clampWorkoutKcal(312, 300)).toBe(310);
    expect(clampWorkoutKcal(50, 300)).toBe(180);
    expect(clampWorkoutKcal(2000, 300)).toBe(480);
  });
});

describe('운동 타이머와 그날의 운동 정리', () => {
  it('시작 → 기록 → 종료: 시간·세트·볼륨은 기록에서 계산하고, 코치를 못 쓰면 칼로리는 공식 값', async () => {
    const a = app.as(alice);
    expect((await a.get('/workouts/days/2026-11-20')).body).toMatchObject({ summary: null, active_timer: null });

    const started = await a.post('/workouts/timer/start');
    expect(started.status).toBe(201);
    expect(started.body.active_timer).toEqual({ started_at: '2026-11-20T10:00:00.000Z', local_date: '2026-11-20' });
    // 이미 운동 중이면 또 시작할 수 없다
    const again = await a.post('/workouts/timer/start');
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('TIMER_ACTIVE');
    expect((await a.get('/workouts/days/2026-11-20')).body.active_timer.local_date).toBe('2026-11-20');

    advance(10);
    await a.post('/workouts/sessions', { exercise_id: squatId, date: '2026-11-20', sets: [1, 2, 3, 4].map(() => ({ weight_kg: 60, reps: 10 })) });
    advance(40);

    const stopped = await a.post('/workouts/timer/stop');
    expect(stopped.status).toBe(200);
    expect(stopped.body.date).toBe('2026-11-20');
    // 50분, 4세트, 볼륨 60 × 10 × 4 = 2,400kg, 시간당 4.8세트 → MET 3.5 → 80 × (50/60) × 3.5 = 233
    expect(stopped.body.summary).toMatchObject({ date: '2026-11-20', duration_sec: 3000, total_sets: 4, volume_kg: 2400, kcal: 233, source: 'rule', intensity: null, note: null });

    const day = (await a.get('/workouts/days/2026-11-20')).body;
    expect(day.active_timer).toBeNull();
    expect(day.summary).toMatchObject({ duration_sec: 3000, volume_kg: 2400, kcal: 233 });
    // 끝난 뒤에는 종료할 것이 없다
    expect((await a.post('/workouts/timer/stop')).status).toBe(404);
  });

  it('같은 날 다시 운동하면 시간이 더해지고, 유산소 시간은 따로 센다', async () => {
    const a = app.as(alice);
    advance(60);
    await a.post('/workouts/timer/start');
    advance(5);
    await a.post('/workouts/sessions', { exercise_id: runId, date: '2026-11-20', sets: [{ duration_sec: 1200 }] });
    advance(25);
    const stopped = await a.post('/workouts/timer/stop');
    // 50분 + 30분 = 80분. 러닝 20분(MET 7) + 나머지 60분 근력 4세트(시간당 4세트 → 3.5): 80 × (1/3 × 7 + 1 × 3.5) = 467
    expect(stopped.body.summary).toMatchObject({ duration_sec: 4800, total_sets: 5, volume_kg: 2400, kcal: 467, source: 'rule' });
  });

  it('기록을 고친 뒤 다시 계산할 수 있다. 잰 시간이 없는 날은 정리할 수 없다', async () => {
    const a = app.as(alice);
    await a.post('/workouts/sessions', { exercise_id: squatId, date: '2026-11-20', sets: [{ weight_kg: 100, reps: 5 }] });
    const again = await a.post('/workouts/days/2026-11-20/summary');
    expect(again.body.summary).toMatchObject({ total_sets: 6, volume_kg: 2900, duration_sec: 4800 });

    const none = await a.post('/workouts/days/2026-11-19/summary');
    expect(none.status).toBe(400);
    expect(none.body.error.code).toBe('NO_WORKOUT_TIME');
  });

  it('잘못 누른 시작은 취소할 수 있고, 취소한 시간은 세지 않는다', async () => {
    const a = app.as(alice);
    advance(30);
    await a.post('/workouts/timer/start');
    advance(20);
    expect((await a.del('/workouts/timer')).body).toEqual({ canceled: true });
    expect((await a.del('/workouts/timer')).body).toEqual({ canceled: false });
    expect((await a.get('/workouts/days/2026-11-20')).body.active_timer).toBeNull();
    expect((await a.post('/workouts/days/2026-11-20/summary')).body.summary.duration_sec).toBe(4800);
  });

  it('끄는 것을 잊은 타이머는 6시간까지만 센다', async () => {
    const bob = await app.signup('밥');
    const b = app.as(bob);
    await b.put('/me/profile', PROFILE);
    await b.post('/workouts/timer/start');
    advance(20 * 60);
    const stopped = await b.post('/workouts/timer/stop');
    expect(stopped.body.summary.duration_sec).toBe(MAX_TIMER_SEC);
    // 자정을 넘겨 끝내도 시작한 날의 운동이다
    expect(stopped.body.date).toBe('2026-11-20');
  });

  it('코치(AI)는 소모 칼로리와 한마디만 정한다. 볼륨·세트는 기록에서 계산한 값 그대로다', async () => {
    const carol = await app.signup('캐럴');
    const c = app.as(carol);
    await c.put('/me/profile', PROFILE);
    const squat = ((await c.get('/workouts/categories')).body.categories as Array<{ exercises: Array<{ id: number; name: string }> }>).flatMap((x) => x.exercises).find((e) => e.name === '스쿼트')!.id;
    const date = clock.now().toISOString().slice(0, 10);
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) =>
      sse(answerChunks({ kcal: 9999, intensity: 'vigorous', note: '하체 위주로 20세트를 채웠어요. 다음에는 등 운동을 더해 보세요.' }), init.signal),
    );
    __setCoachRuntimeForTests({ enabled: true, deps: { pool: new GeminiKeyPool(['coach-key-1']), fetchImpl, tuning: { hedgeAfterMs: 0 } } });

    await c.post('/workouts/timer/start');
    await c.post('/workouts/sessions', { exercise_id: squat, date: (await c.get('/time')).body.kst_date, sets: Array.from({ length: 20 }, () => ({ weight_kg: 80, reps: 8 })) });
    advance(60);
    const stopped = await c.post('/workouts/timer/stop');
    // 60분 20세트 → MET 3.5 → 공식 280. AI 의 9,999 는 1.6배(448 → 10 단위 450)로 잘린다
    expect(stopped.body.summary).toMatchObject({
      duration_sec: 3600,
      total_sets: 20,
      volume_kg: 12800,
      kcal: 450,
      intensity: 'vigorous',
      source: 'ai',
      note: '하체 위주로 20세트를 채웠어요. 다음에는 등 운동을 더해 보세요.',
    });

    const body = JSON.parse(fetchImpl.mock.calls[0]![1].body as string);
    expect(body.systemInstruction.parts[0].text).toContain('오늘 운동 정리');
    const sent = JSON.parse(body.contents[0].parts[0].text.split('\n\n')[1]);
    expect(sent).toMatchObject({ duration_min: 60, totals: { sets: 20, volume_kg: 12800 }, rule: { kcal: 280, met: 3.5, sets_per_hour: 20, cardio_sec: 0, cardio_met: null }, profile: { weight_kg: 80 } });
    expect(sent.exercises[0]).toMatchObject({ name: '스쿼트', category: '하체', volume_kg: 12800 });
    void date;
  });
});

describe('타이머 없이 기록만 한 날의 소모 칼로리 (세트 수로 어림)', () => {
  it('세트 하나를 3분(쉬는 시간 포함)으로 보고 일반적인 근력 운동의 MET 3.5 로 계산한다. 시간으로 적은 종목은 적힌 시간 그대로', () => {
    // 20세트 = 60분 → 80 × 1 × 3.5 = 280 (60분 동안 20세트를 타이머로 잰 날과 같은 값)
    expect(estimateFromSets({ weightKg: 80, strengthSets: 20, cardio: [] })).toEqual({ kcal: 280, duration_sec: 3600 });
    expect(estimateFromSets({ weightKg: 80, strengthSets: 20, cardio: [] }).kcal).toBe(ruleKcal({ weightKg: 80, durationSec: 3600, strengthSets: 20, cardio: [] }).kcal);
    // 러닝머신 30분 → 80 × 0.5 × 7 = 280
    expect(estimateFromSets({ weightKg: 80, strengthSets: 0, cardio: [{ sec: 1800, met: durationMet('러닝머신') }] })).toEqual({ kcal: 280, duration_sec: 1800 });
    expect(estimateFromSets({ weightKg: 60, strengthSets: 0, cardio: [] })).toEqual({ kcal: 0, duration_sec: 0 });
  });

  it('기록을 저장하면 타이머를 누르지 않아도 그날의 소모 칼로리가 나온다', async () => {
    const dana = await app.signup('데이나');
    const d = app.as(dana);
    await d.put('/me/profile', PROFILE);
    const day = (await d.get('/time')).body.kst_date as string;
    expect((await d.get(`/workouts/days/${day}`)).body.burn).toBeNull();

    const squat = ((await d.get('/workouts/categories')).body.categories as Array<{ exercises: Array<{ id: number; name: string }> }>).flatMap((x) => x.exercises).find((e) => e.name === '스쿼트')!.id;
    await d.post('/workouts/sessions', { exercise_id: squat, date: day, sets: [1, 2, 3, 4].map(() => ({ weight_kg: 60, reps: 10 })) });
    // 4세트 = 12분 → 80 × (12/60) × 3.5 = 56
    expect((await d.get(`/workouts/days/${day}`)).body.burn).toEqual({ kcal: 56, duration_sec: 720, basis: 'sets', source: 'rule' });

    // 타이머로 재면 그 뒤로는 운동 정리의 값(잰 시간 기준)을 보여 준다
    await d.post('/workouts/timer/start');
    advance(30);
    const stopped = await d.post('/workouts/timer/stop');
    const after = (await d.get(`/workouts/days/${day}`)).body;
    expect(after.burn).toEqual({ kcal: stopped.body.summary.kcal, duration_sec: 1800, basis: 'timer', source: 'rule' });
  });
});
