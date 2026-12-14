import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clock } from '../src/lib/time.js';
import { WORKOUT_CATALOG } from '../src/services/workoutCatalog.js';
import { durationMet, LONG_TIMER_SEC, workoutKcal } from '../src/services/workoutSummary.js';
import { startTestApp, type TestUser } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

// 서버 시각: 2026-11-20 (금) 19:00 KST 에서 시작하고, 테스트가 앞으로 돌린다
let now = new Date('2026-11-20T10:00:00Z');
const advance = (minutes: number) => {
  now = new Date(now.getTime() + minutes * 60_000);
};
const realNow = clock.now;
const DAY = '2026-11-20';

let db: TestDb;
let app: Awaited<ReturnType<typeof startTestApp>>;
let alice: TestUser;

/** 남성 30세, 175cm, 80kg */
const PROFILE = { sex: 'male', birth_date: '1996-05-05', height_cm: 175, start_weight_kg: 80, goal_weight_kg: 72, activity_level: 'moderate', goal_type: 'lose' };

type Tree = Array<{ id: number; name: string; exercises: Array<{ id: number; name: string; measure: string; kcal_per_min: number | null }> }>;
type Catalog = Array<{ name: string; cardio: boolean; items: Array<{ name: string; measure: string; owned_id: number | null; kcal_per_min: number | null }> }>;

beforeAll(async () => {
  clock.now = () => now;
  db = await createTestDb();
  app = await startTestApp();
  alice = await app.signup('앨리스');
  await app.as(alice).put('/me/profile', PROFILE);
}, 60_000);

afterAll(async () => {
  clock.now = realNow;
  await app.close();
  await db.end();
});

describe('추천 종목: 이름을 치지 않고 골라서 내 종목으로 만든다', () => {
  it('부위별 목록. 이미 내 종목인 것은 owned_id 가 있고, 유산소에는 1분의 소모 칼로리가 붙는다', async () => {
    const a = app.as(alice);
    const tree = (await a.get('/workouts/categories')).body.categories as Tree;
    const squatId = tree.flatMap((c) => c.exercises).find((e) => e.name === '스쿼트')!.id;
    const groups = (await a.get('/workouts/categories')).body.catalog as Catalog;

    expect(groups.map((g) => g.name)).toEqual(['가슴', '등', '하체', '어깨', '팔', '코어', '유산소']);
    expect(groups.filter((g) => g.cardio).map((g) => g.name)).toEqual(['유산소']);
    const find = (name: string) => groups.flatMap((g) => g.items).find((i) => i.name === name)!;
    expect(find('스쿼트')).toEqual({ name: '스쿼트', measure: 'weight_reps', owned_id: squatId, kcal_per_min: null });
    expect(find('랫풀다운').owned_id).toBeNull();
    // 걷기 3.5 MET: (3.5 − 1) × 80kg ÷ 60분 = 3.33kcal, 러닝 8.3 MET: 9.73kcal
    expect(find('걷기')).toEqual({ name: '걷기', measure: 'duration', owned_id: null, kcal_per_min: 3.33 });
    expect(find('러닝').kcal_per_min).toBe(9.73);
  });

  it('유산소 이름은 모두 MET 표에서 찾아진다 (이름을 못 찾아 기본값으로 떨어지는 것이 없다)', () => {
    const expected: Record<string, number> = { 걷기: 3.5, '빠르게 걷기': 4.3, 러닝: 8.3, 러닝머신: 7.0, '실내 자전거': 7.0, 스텝밀: 9.0, 일립티컬: 5.0, '로잉 머신': 4.8, 줄넘기: 8.8, 수영: 5.8, 등산: 6.0 };
    const cardio = WORKOUT_CATALOG.find((g) => g.cardio)!.items.map((i) => i.name);
    expect(Object.fromEntries(cardio.map((n) => [n, durationMet(n)]))).toEqual(expected);
  });

  it('고르면 그 부위의 카테고리와 종목이 만들어지고, 다시 골라도 하나뿐이다. 이미 있는 종목은 그대로 돌려준다', async () => {
    const a = app.as(alice);
    const walk = await a.post('/workouts/catalog/add', { name: '걷기' });
    expect(walk.status).toBe(200);
    expect(walk.body.exercise).toMatchObject({ name: '걷기', measure: 'duration', kcal_per_min: 3.33 });
    expect((await a.post('/workouts/catalog/add', { name: ' 걷 기 ' })).body.exercise.id).toBe(walk.body.exercise.id);
    await a.post('/workouts/catalog/add', { name: '러닝' });

    const tree = (await a.get('/workouts/categories')).body.categories as Tree;
    const cardio = tree.filter((c) => c.name === '유산소');
    expect(cardio).toHaveLength(1);
    expect(cardio[0]!.exercises.map((e) => [e.name, e.measure, e.kcal_per_min])).toEqual([
      ['걷기', 'duration', 3.33],
      ['러닝', 'duration', 9.73],
    ]);
    // 무게로 적는 종목에는 붙지 않는다
    const squat = tree.flatMap((c) => c.exercises).find((e) => e.name === '스쿼트')!;
    expect(squat.kcal_per_min).toBeNull();
    expect((await a.post('/workouts/catalog/add', { name: '스쿼트' })).body.exercise.id).toBe(squat.id);
    expect((await a.get('/workouts/categories')).body.catalog.flatMap((g: Catalog[number]) => g.items).find((i: { name: string }) => i.name === '걷기').owned_id).toBe(walk.body.exercise.id);

    expect((await a.post('/workouts/catalog/add', { name: '없는 운동' })).status).toBe(404);
  });
});

describe('유산소: 시간만 적으면 계산하고, 직접 적은 칼로리가 있으면 그 값으로 센다', () => {
  it('공식: 직접 적은 종목은 그 값, 나머지는 (MET − 1) × 체중 × 시간', () => {
    const body = { weightKg: 80, sex: 'male' as const, age: 30, heightCm: 175 };
    const base = { body, strengthSets: 0, bigSets: 0, volumeKg: 0 };
    expect(workoutKcal({ ...base, cardio: [{ sec: 1800, met: 3.5 }] }).cardio).toEqual({ sec: 1800, kcal: 100, entered_kcal: 0 });
    expect(workoutKcal({ ...base, cardio: [{ sec: 1800, met: 3.5, kcal: 250 }] }).cardio).toEqual({ sec: 1800, kcal: 250, entered_kcal: 250 });
    // 걷기 30분은 계산(100), 러닝머신 20분은 기계에 찍힌 값(230)
    const mixed = workoutKcal({ ...base, cardio: [{ sec: 1800, met: 3.5, kcal: null }, { sec: 1200, met: 7, kcal: 230 }] });
    expect(mixed).toMatchObject({ kcal: 330, cardio: { sec: 3000, kcal: 330, entered_kcal: 230 } });
  });

  it('기록: 시간만 → 계산값, 칼로리를 적으면 그 값, 지우면 다시 계산값', async () => {
    const a = app.as(alice);
    const walk = (await a.post('/workouts/catalog/add', { name: '걷기' })).body.exercise.id as number;
    const made = await a.post('/workouts/sessions', { exercise_id: walk, date: DAY, sets: [{ duration_sec: 1800 }] });
    expect(made.status).toBe(201);
    expect(made.body.session.kcal_input).toBeNull();
    const burn = async () => (await a.get(`/workouts/days/${DAY}`)).body.burn;
    expect(await burn()).toEqual({ kcal: 100, strength: null, cardio: { sec: 1800, kcal: 100, entered_kcal: 0 } });

    const id = made.body.session.id as number;
    expect((await a.patch(`/workouts/sessions/${id}`, { kcal: 250 })).body.session.kcal_input).toBe(250);
    expect(await burn()).toEqual({ kcal: 250, strength: null, cardio: { sec: 1800, kcal: 250, entered_kcal: 250 } });
    // 시간만 고치면 적어 둔 칼로리는 남는다
    expect((await a.patch(`/workouts/sessions/${id}`, { sets: [{ duration_sec: 2400 }] })).body.session.kcal_input).toBe(250);
    expect((await a.patch(`/workouts/sessions/${id}`, { kcal: null })).body.session.kcal_input).toBeNull();
    expect((await burn()).cardio).toEqual({ sec: 2400, kcal: 133, entered_kcal: 0 });

    for (const kcal of [0, 5001, 12.5]) expect((await a.patch(`/workouts/sessions/${id}`, { kcal })).status).toBe(400);
  });

  it('처음부터 칼로리를 적어 저장할 수 있다. 무게로 적는 종목에 보낸 칼로리는 쓰지 않는다', async () => {
    const bob = await app.signup('밥');
    const b = app.as(bob);
    await b.put('/me/profile', PROFILE);
    const run = (await b.post('/workouts/catalog/add', { name: '러닝머신' })).body.exercise.id as number;
    const squat = ((await b.get('/workouts/categories')).body.categories as Tree).flatMap((c) => c.exercises).find((e) => e.name === '스쿼트')!.id;
    expect((await b.post('/workouts/sessions', { exercise_id: run, date: DAY, sets: [{ duration_sec: 1200 }], kcal: 230 })).body.session.kcal_input).toBe(230);
    expect((await b.post('/workouts/sessions', { exercise_id: squat, date: DAY, sets: [{ weight_kg: 60, reps: 10 }], kcal: 999 })).body.session.kcal_input).toBeNull();
    const burn = (await b.get(`/workouts/days/${DAY}`)).body.burn;
    expect(burn.cardio).toEqual({ sec: 1200, kcal: 230, entered_kcal: 230 });
    expect(burn.kcal).toBe(230 + burn.strength.base_kcal + burn.strength.volume_kcal);
  });
});

describe('운동 시간 고치기: 종료를 잊었거나 시작을 누르지 않았을 때', () => {
  it('3시간 넘게 잰 운동은 길게 재졌다고 알려 주고, 시간을 고치면 운동 정리가 그 값으로 바뀐다', async () => {
    const carol = await app.signup('캐럴');
    const c = app.as(carol);
    await c.put('/me/profile', PROFILE);
    const squat = ((await c.get('/workouts/categories')).body.categories as Tree).flatMap((x) => x.exercises).find((e) => e.name === '스쿼트')!.id;
    const day = (await c.get('/time')).body.kst_date as string;
    await c.post('/workouts/timer/start');
    await c.post('/workouts/sessions', { exercise_id: squat, date: day, sets: [{ weight_kg: 60, reps: 10 }] });
    advance(200); // 종료를 잊고 3시간 20분 뒤에 눌렀다
    const stopped = await c.post('/workouts/timer/stop');
    expect(stopped.body).toMatchObject({ timer_sec: 12_000, long: true, summary: { duration_sec: 12_000 } });
    expect(LONG_TIMER_SEC).toBe(10_800);

    const fixed = await c.put(`/workouts/days/${day}/duration`, { minutes: 50 });
    expect(fixed.status).toBe(200);
    expect(fixed.body.summary).toMatchObject({ duration_sec: 3000, total_sets: 1 });
    expect((await c.get(`/workouts/days/${day}`)).body.summary.duration_sec).toBe(3000);
    // 다시 고칠 수 있고, 그 뒤에 새로 잰 운동은 더해진다
    expect((await c.put(`/workouts/days/${day}/duration`, { minutes: 65 })).body.summary.duration_sec).toBe(3900);
    await c.post('/workouts/timer/start');
    advance(10);
    expect((await c.post('/workouts/timer/stop')).body).toMatchObject({ timer_sec: 600, long: false, summary: { duration_sec: 4500 } });
  });

  it('시작을 누르지 않고 기록만 한 날에도 운동 시간을 적을 수 있다. 범위 밖 값과 앞날은 받지 않는다', async () => {
    const dave = await app.signup('데이브');
    const d = app.as(dave);
    await d.put('/me/profile', PROFILE);
    const day = (await d.get('/time')).body.kst_date as string;
    const walk = (await d.post('/workouts/catalog/add', { name: '걷기' })).body.exercise.id as number;
    await d.post('/workouts/sessions', { exercise_id: walk, date: day, sets: [{ duration_sec: 1800 }] });
    expect((await d.get(`/workouts/days/${day}`)).body.summary).toBeNull();

    const set = await d.put(`/workouts/days/${day}/duration`, { minutes: 40 });
    expect(set.body.summary).toMatchObject({ duration_sec: 2400, kcal: 100 });
    expect((await d.get(`/workouts/days/${day}`)).body).toMatchObject({ summary: { duration_sec: 2400 }, active_timer: null });

    for (const minutes of [0, 361, 12.5, '40']) expect((await d.put(`/workouts/days/${day}/duration`, { minutes })).status).toBe(400);
    expect((await d.put('/workouts/days/2026-12-31/duration', { minutes: 30 })).status).toBe(403);
    // 돌고 있는 타이머는 건드리지 않는다
    await d.post('/workouts/timer/start');
    await d.put(`/workouts/days/${day}/duration`, { minutes: 30 });
    expect((await d.get(`/workouts/days/${day}`)).body.active_timer).not.toBeNull();
    await d.del('/workouts/timer');
  });
});
