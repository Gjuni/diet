import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { query } from '../src/db.js';
import { clock } from '../src/lib/time.js';
import { __setCoachRuntimeForTests } from '../src/services/coach.js';
import { __resetGeminiStateForTests } from '../src/services/gemini.js';
import { GeminiKeyPool } from '../src/services/geminiKeyPool.js';
import { BIG_LIFT_FACTOR, bodyFatPercent, DEFAULT_DURATION_MET, durationMet, isBigLift, MAX_TIMER_SEC, MEAN_KCAL_PER_KG_SET, strengthBasePerSet, workoutKcal } from '../src/services/workoutSummary.js';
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

/** 테스트 프로필과 같은 몸: 남, 30세, 175cm, 80kg */
const MAN = { weightKg: 80, sex: 'male' as const, age: 30, heightCm: 175 };

describe('소모 칼로리 공식 (순 소모): 근력은 세트 × 세트당 기본 소모 + 볼륨, 시간 종목은 (MET − 1) × 체중 × 시간', () => {
  it('세트당 기본 소모: Lytle 2019 식의 몸에 따른 값을 연구의 세트 수(24.5)로 나눈다. 체지방률은 Deurenberg 1991 식', () => {
    // BMI 26.12 → 체지방률 1.20 × 26.12 + 0.23 × 30 − 10.8 − 5.4 = 22.05%
    expect(bodyFatPercent(MAN)).toBeCloseTo(22.047, 2);
    expect(bodyFatPercent({ weightKg: 58, heightCm: 163, age: 30, sex: 'female' })).toBeCloseTo(27.696, 2);
    // 체지방 17.64kg, 제지방 62.36kg → 0.874 × 175 − 0.596 × 30 − 1.016 × 17.64 + 1.638 × 62.36 − 110.742 = 108.56 → ÷ 24.5 = 4.43
    expect(strengthBasePerSet(MAN)).toEqual({ perSet: expect.closeTo(4.431, 2), fromProfile: true });
    expect(strengthBasePerSet({ weightKg: 58, sex: 'female', age: 30, heightCm: 163 }).perSet).toBeCloseTo(2.703, 2);
  });

  it('연구와 비슷한 운동(24.5세트)을 넣으면 연구의 실측 범위가 나온다 (평균 133.6, 남 167.7, 여 91.5 kcal)', () => {
    expect(workoutKcal({ body: MAN, strengthSets: 24.5, bigSets: 0, volumeKg: 10_000, cardio: [] }).kcal).toBe(134);
    expect(workoutKcal({ body: { weightKg: 58, sex: 'female', age: 30, heightCm: 163 }, strengthSets: 24.5, bigSets: 0, volumeKg: 6_000, cardio: [] }).kcal).toBe(81);
  });

  it('무게 × 횟수(볼륨)는 1,000kg 마다 2.461 kcal 를 더한다. 내역의 합이 합계와 같다', () => {
    const light = workoutKcal({ body: MAN, strengthSets: 20, bigSets: 0, volumeKg: 6_000, cardio: [] });
    const heavy = workoutKcal({ body: MAN, strengthSets: 20, bigSets: 0, volumeKg: 12_000, cardio: [] });
    expect(heavy).toEqual({
      kcal: 119,
      strength: { sets: 20, big_sets: 0, base_per_set: 4.4, base_kcal: 89, volume_kg: 12_000, volume_kcal: 30, from_profile: true },
      cardio: null,
    });
    expect(heavy.kcal - light.kcal).toBe(15); // 6,000kg × 2.461 / 1000 = 14.8
    expect(heavy.strength!.base_kcal + heavy.strength!.volume_kcal).toBe(heavy.kcal);
  });

  it('스쿼트·데드리프트 세트는 기본 소모를 1.6배로 센다 (Compendium 5.0 MET ÷ 3.5 MET 의 순 소모 비)', () => {
    expect(BIG_LIFT_FACTOR).toBeCloseTo(1.6, 10);
    expect(['스쿼트', '프론트 스쿼트', '루마니안 데드리프트', '데드 리프트', 'Back Squat'].every(isBigLift)).toBe(true);
    expect(['벤치프레스', '레그 프레스', '랫풀다운', '바벨 컬'].some(isBigLift)).toBe(false);
    // 4세트 모두 스쿼트: 4 × 4.431 × 1.6 = 28 + 볼륨 2,400kg → 6
    expect(workoutKcal({ body: MAN, strengthSets: 4, bigSets: 4, volumeKg: 2_400, cardio: [] })).toMatchObject({ kcal: 34, strength: { base_kcal: 28, volume_kcal: 6, big_sets: 4 } });
    // 스쿼트 4세트 + 벤치프레스 3세트: 4.431 × (3 + 4 × 1.6) = 42 + 볼륨 4,360kg → 11
    expect(workoutKcal({ body: { ...MAN, weightKg: 79.8 }, strengthSets: 7, bigSets: 4, volumeKg: 4_360, cardio: [] }).kcal).toBe(53);
  });

  it('시간으로 적은 종목은 안정 시 대사(1 MET)를 뺀 순 소모로 계산한다', () => {
    // 러닝머신 30분: (7 − 1) × 80 × 0.5 = 240
    expect(workoutKcal({ body: MAN, strengthSets: 0, bigSets: 0, volumeKg: 0, cardio: [{ sec: 1800, met: durationMet('러닝머신') }] })).toEqual({ kcal: 240, strength: null, cardio: { sec: 1800, kcal: 240, entered_kcal: 0 } });
    // 걷기 40분(3.5) + 플랭크 5분(2.8): 70 × (2/3 × 2.5 + 1/12 × 1.8) = 127
    expect(workoutKcal({ body: { ...MAN, weightKg: 70 }, strengthSets: 0, bigSets: 0, volumeKg: 0, cardio: [{ sec: 2400, met: durationMet('걷기') }, { sec: 300, met: durationMet('플랭크') }] }).kcal).toBe(127);
    expect(workoutKcal({ body: MAN, strengthSets: 0, bigSets: 0, volumeKg: 0, cardio: [] })).toEqual({ kcal: 0, strength: null, cardio: null });
  });

  it('프로필이 없으면 연구 평균(체중 1kg·세트당)으로 어림하고 볼륨 항은 더하지 않는다. 식의 범위 밖 몸은 그 절반 아래로 내려가지 않는다', () => {
    // 133.6 kcal ÷ 85.5kg ÷ 24.5세트 = 0.0638 → 80kg × 20세트 = 102
    expect(MEAN_KCAL_PER_KG_SET).toBeCloseTo(0.06378, 4);
    expect(workoutKcal({ body: { weightKg: 80, sex: null, age: null, heightCm: null }, strengthSets: 20, bigSets: 0, volumeKg: 12_000, cardio: [] })).toMatchObject({
      kcal: 102,
      strength: { base_per_set: 5.1, volume_kcal: 0, from_profile: false },
    });
    // 40kg, 150cm, 75세: 식 그대로는 세트당 0.7 → 평균의 절반(40 × 0.0638 ÷ 2 = 1.28)
    expect(strengthBasePerSet({ weightKg: 40, sex: 'female', age: 75, heightCm: 150 }).perSet).toBeCloseTo(1.276, 2);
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
});

describe('운동 타이머와 그날의 운동 정리', () => {
  it('시작 → 기록 → 종료: 시간·세트·볼륨은 기록에서 계산하고, 소모 칼로리는 공식 값', async () => {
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
    // 50분, 스쿼트 4세트, 볼륨 60 × 10 × 4 = 2,400kg → 4 × 4.43 × 1.6 = 28 + 볼륨 6 = 34. 잰 시간은 칼로리에 쓰지 않는다
    expect(stopped.body.summary).toMatchObject({ date: '2026-11-20', duration_sec: 3000, total_sets: 4, volume_kg: 2400, kcal: 34, source: 'rule', intensity: null, note: null });

    const day = (await a.get('/workouts/days/2026-11-20')).body;
    expect(day.active_timer).toBeNull();
    expect(day.summary).toMatchObject({ duration_sec: 3000, volume_kg: 2400, kcal: 34 });
    expect(day.burn).toMatchObject({ kcal: 34, strength: { sets: 4, big_sets: 4, base_per_set: 4.4, base_kcal: 28, volume_kg: 2400, volume_kcal: 6 }, cardio: null });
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
    // 50분 + 30분 = 80분. 근력 34 + 러닝머신 20분 (7 − 1) × 80 × 1/3 = 160
    expect(stopped.body.summary).toMatchObject({ duration_sec: 4800, total_sets: 5, volume_kg: 2400, kcal: 194, source: 'rule' });
  });

  it('기록을 고친 뒤 다시 계산할 수 있다. 잰 시간이 없는 날은 정리할 수 없다', async () => {
    const a = app.as(alice);
    await a.post('/workouts/sessions', { exercise_id: squatId, date: '2026-11-20', sets: [{ weight_kg: 100, reps: 5 }] });
    const again = await a.post('/workouts/days/2026-11-20/summary');
    // 스쿼트 5세트(볼륨 2,900kg): 35 + 7, 러닝머신 160
    expect(again.body.summary).toMatchObject({ total_sets: 6, volume_kg: 2900, duration_sec: 4800, kcal: 202 });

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

  it('코치(AI)는 한마디만 쓴다. 소모 칼로리·볼륨·세트는 AI 가 무엇을 답하든 계산한 값 그대로다', async () => {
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
    // 스쿼트 20세트(볼륨 12,800kg): 20 × 4.43 × 1.6 = 142 + 32 = 174. AI 가 적어 보낸 9,999 는 쓰이지 않는다
    expect(stopped.body.summary).toMatchObject({
      duration_sec: 3600,
      total_sets: 20,
      volume_kg: 12800,
      kcal: 174,
      intensity: null,
      source: 'ai',
      note: '하체 위주로 20세트를 채웠어요. 다음에는 등 운동을 더해 보세요.',
    });

    const body = JSON.parse(fetchImpl.mock.calls[0]![1].body as string);
    expect(body.systemInstruction.parts[0].text).toContain('오늘 운동 정리');
    const sent = JSON.parse(body.contents[0].parts[0].text.split('\n\n')[1]);
    expect(sent).toMatchObject({ duration_min: 60, totals: { sets: 20, volume_kg: 12800 }, profile: { weight_kg: 80 } });
    expect(sent.exercises[0]).toMatchObject({ name: '스쿼트', category: '하체', volume_kg: 12800 });
    // 칼로리는 AI 에게 묻지도, 알려 주지도 않는다
    expect(sent.rule).toBeUndefined();
    expect(body.generationConfig.responseSchema.properties.kcal).toBeUndefined();
    void date;
  });

  it('코치의 한마디에 소모 칼로리 숫자가 들어 있으면 버린다 (기록에 없는 숫자다)', async () => {
    const erin = await app.signup('에린');
    const e = app.as(erin);
    await e.put('/me/profile', PROFILE);
    const squat = ((await e.get('/workouts/categories')).body.categories as Array<{ exercises: Array<{ id: number; name: string }> }>).flatMap((x) => x.exercises).find((x) => x.name === '스쿼트')!.id;
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => sse(answerChunks({ note: '오늘 스쿼트로 약 450kcal 를 태웠어요. 다음에도 이대로 해 보세요.' }), init.signal));
    __setCoachRuntimeForTests({ enabled: true, deps: { pool: new GeminiKeyPool(['coach-key-1']), fetchImpl, tuning: { hedgeAfterMs: 0 } } });

    await e.post('/workouts/timer/start');
    await e.post('/workouts/sessions', { exercise_id: squat, date: (await e.get('/time')).body.kst_date, sets: [1, 2, 3, 4].map(() => ({ weight_kg: 60, reps: 10 })) });
    advance(30);
    const stopped = await e.post('/workouts/timer/stop');
    expect(fetchImpl).toHaveBeenCalled();
    expect(stopped.body.summary).toMatchObject({ kcal: 34, note: null, source: 'rule' });
  });
});

describe('타이머 없이 기록만 한 날의 소모 칼로리', () => {
  it('기록을 저장하면 타이머를 누르지 않아도 같은 공식으로 그날의 소모 칼로리가 나온다', async () => {
    const dana = await app.signup('데이나');
    const d = app.as(dana);
    await d.put('/me/profile', PROFILE);
    const day = (await d.get('/time')).body.kst_date as string;
    expect((await d.get(`/workouts/days/${day}`)).body.burn).toBeNull();

    const squat = ((await d.get('/workouts/categories')).body.categories as Array<{ exercises: Array<{ id: number; name: string }> }>).flatMap((x) => x.exercises).find((e) => e.name === '스쿼트')!.id;
    await d.post('/workouts/sessions', { exercise_id: squat, date: day, sets: [1, 2, 3, 4].map(() => ({ weight_kg: 60, reps: 10 })) });
    const burn = { kcal: 34, strength: { sets: 4, big_sets: 4, base_per_set: 4.4, base_kcal: 28, volume_kg: 2400, volume_kcal: 6, from_profile: true }, cardio: null };
    expect((await d.get(`/workouts/days/${day}`)).body.burn).toEqual(burn);

    // 타이머로 재도 값은 같다 (잰 시간은 운동 시간으로만 보여 준다)
    await d.post('/workouts/timer/start');
    advance(30);
    const stopped = await d.post('/workouts/timer/stop');
    expect(stopped.body.summary).toMatchObject({ kcal: 34, duration_sec: 1800 });
    const after = (await d.get(`/workouts/days/${day}`)).body;
    expect(after.burn).toEqual(burn);
    expect(after.summary.kcal).toBe(34);

    // 공식이 바뀌기 전에 저장된 운동 정리(예전 값)도 지금의 공식 값으로 보여 준다
    await query(db, `UPDATE workout_summaries SET kcal = 233, kcal_rule = 233 WHERE user_id = $1`, [dana.id]);
    expect((await d.get(`/workouts/days/${day}`)).body.summary).toMatchObject({ kcal: 34, duration_sec: 1800 });
  });
});
