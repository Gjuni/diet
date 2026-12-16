import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool, query, queryOne } from '../src/db.js';
import { HttpError } from '../src/lib/errors.js';

import { clock } from '../src/lib/time.js';
import { buildWeeklyInput } from '../src/services/weeklyAdjustment.js';
import { normalizeSets, sessionVolume } from '../src/services/workoutService.js';
import { startTestApp, type TestUser } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

// 서버 시각 고정: 2026-11-20 (금) 12:00 KST
const NOW = '2026-11-20T03:00:00Z';

let db: TestDb;
let app: Awaited<ReturnType<typeof startTestApp>>;
let alice: TestUser;
let bob: TestUser;
const realNow = clock.now;

interface Exercise {
  id: number;
  name: string;
  measure: string;
  category_id: number;
}
interface CategoryNode {
  id: number;
  name: string;
  exercises: Exercise[];
}
let tree: CategoryNode[];
const exercise = (name: string) => tree.flatMap((c) => c.exercises).find((e) => e.name === name)!;
const exercisedOn = async (user: TestUser, date: string) =>
  (await queryOne<{ exercised: boolean }>(pool, `SELECT exercised FROM daily_logs WHERE user_id = $1 AND local_date = $2`, [user.id, date]))
    ?.exercised ?? null;

beforeAll(async () => {
  clock.now = () => new Date(NOW);
  db = await createTestDb();
  app = await startTestApp();
  alice = await app.signup('앨리스');
  bob = await app.signup('밥');
  tree = (await app.as(alice).get('/workouts/categories')).body.categories;
}, 60_000);

afterAll(async () => {
  clock.now = realNow;
  await app.close();
  await db.end();
});

describe('운동 카테고리와 종목', () => {
  it('가입하면 기본 카테고리·종목이 만들어진다', () => {
    expect(tree.map((c) => [c.name, c.exercises.map((e) => e.name)])).toEqual([
      ['가슴', ['벤치프레스', '덤벨 프레스']],
      ['등', ['데드리프트', '턱걸이']],
      ['하체', ['스쿼트', '런지']],
    ]);
    expect(tree.flatMap((c) => c.exercises).every((e) => e.measure === 'weight_reps')).toBe(true);
  });

  it('카테고리·종목 추가, 이름 중복 방지, 삭제(soft)', async () => {
    const a = app.as(alice);
    const cat = (await a.post('/workouts/categories', { name: '유산소' })).body.category;
    expect(cat).toMatchObject({ name: '유산소', exercises: [] });
    expect((await a.post('/workouts/categories', { name: '유산소' })).body.error.code).toBe('CATEGORY_EXISTS');

    const run = (await a.post('/workouts/exercises', { category_id: cat.id, name: '러닝', measure: 'duration' })).body.exercise;
    const pushup = (await a.post('/workouts/exercises', { category_id: cat.id, name: '버피', measure: 'reps' })).body.exercise;
    expect(run).toMatchObject({ name: '러닝', measure: 'duration', category_id: cat.id });
    expect((await a.post('/workouts/exercises', { category_id: cat.id, name: '러닝' })).body.error.code).toBe('EXERCISE_EXISTS');
    expect((await a.post('/workouts/exercises', { category_id: cat.id, name: '줄넘기', measure: 'laps' })).status).toBe(400);

    expect((await a.patch(`/workouts/exercises/${pushup.id}`, { name: '버피 테스트' })).body.exercise.name).toBe('버피 테스트');
    expect((await a.del(`/workouts/exercises/${pushup.id}`)).body).toEqual({ deleted: true });
    expect((await a.del(`/workouts/exercises/${pushup.id}`)).status).toBe(404);

    tree = (await a.get('/workouts/categories')).body.categories;
    expect(tree.find((c) => c.name === '유산소')!.exercises.map((e) => e.name)).toEqual(['러닝']);
  });

  it('남의 카테고리·종목은 고치거나 쓸 수 없다', async () => {
    const b = app.as(bob);
    const squat = exercise('스쿼트');
    expect((await b.patch(`/workouts/categories/${squat.category_id}`, { name: '탈취' })).status).toBe(404);
    expect((await b.del(`/workouts/categories/${squat.category_id}`)).status).toBe(404);
    expect((await b.patch(`/workouts/exercises/${squat.id}`, { name: '탈취' })).status).toBe(404);
    expect((await b.del(`/workouts/exercises/${squat.id}`)).status).toBe(404);
    const add = await b.post('/workouts/exercises', { category_id: squat.category_id, name: '레그프레스' });
    expect(add.body.error.code).toBe('INVALID_CATEGORY');
    const session = await b.post('/workouts/sessions', { exercise_id: squat.id, date: '2026-11-20', sets: [{ weight_kg: 60, reps: 5 }] });
    expect(session.body.error.code).toBe('INVALID_EXERCISE');
    expect(await exercisedOn(bob, '2026-11-20')).toBeNull();
  });
});

describe('세션 기록', () => {
  it('세션이 생기면 그날의 운동 여부가 자동으로 켜지고, 모두 지워도 꺼지지 않는다', async () => {
    const a = app.as(alice);
    expect(await exercisedOn(alice, '2026-11-19')).toBeNull();
    const created = await a.post('/workouts/sessions', {
      exercise_id: exercise('스쿼트').id,
      date: '2026-11-19',
      time: '19:30',
      memo: ' 무릎 주의 ',
      sets: [
        { weight_kg: 60, reps: 10 },
        { weight_kg: 62.5, reps: 8 },
        { weight_kg: 62.5, reps: 6 },
      ],
    });
    expect(created.status).toBe(201);
    expect(created.body.session).toMatchObject({
      local_date: '2026-11-19',
      time_kst: '19:30',
      memo: '무릎 주의',
      exercise: { name: '스쿼트', measure: 'weight_reps', category_name: '하체', deleted: false },
      volume_kg: 1475, // 60×10 + 62.5×8 + 62.5×6
    });
    expect(created.body.session.sets).toEqual([
      { set_no: 1, weight_kg: 60, reps: 10, duration_sec: null },
      { set_no: 2, weight_kg: 62.5, reps: 8, duration_sec: null },
      { set_no: 3, weight_kg: 62.5, reps: 6, duration_sec: null },
    ]);
    expect(await exercisedOn(alice, '2026-11-19')).toBe(true);
    // 기존 식단 API 의 일별 응답에도 반영된다
    expect((await a.get('/days/2026-11-19')).body.daily_log.exercised).toBe(true);

    expect((await a.del(`/workouts/sessions/${created.body.session.id}`)).body).toEqual({ deleted: true });
    expect((await a.get('/workouts/days/2026-11-19')).body.sessions).toEqual([]);
    // 그날 남은 세션이 없으면 운동 여부도 꺼진다 (화면에 직접 끄는 스위치가 없다)
    expect(await exercisedOn(alice, '2026-11-19')).toBe(false);
  });

  it('세션이 하나라도 남아 있으면 운동 여부는 켜진 채로 둔다', async () => {
    const a = app.as(alice);
    const body = { exercise_id: exercise('스쿼트').id, date: '2026-11-17', sets: [{ weight_kg: 40, reps: 10 }] };
    const first = await a.post('/workouts/sessions', body);
    const second = await a.post('/workouts/sessions', body);
    await a.del(`/workouts/sessions/${first.body.session.id}`);
    expect(await exercisedOn(alice, '2026-11-17')).toBe(true);
    await a.del(`/workouts/sessions/${second.body.session.id}`);
    expect(await exercisedOn(alice, '2026-11-17')).toBe(false);
  });

  it('이미 입력한 체중은 운동 자동 체크로 지워지지 않는다', async () => {
    const a = app.as(alice);
    await a.put('/days/2026-11-18/weight', { weight_kg: 61.2 });
    await a.post('/workouts/sessions', { exercise_id: exercise('런지').id, date: '2026-11-18', sets: [{ weight_kg: 20, reps: 12 }] });
    expect((await a.get('/days/2026-11-18')).body.daily_log).toEqual({ exercised: true, weight_kg: 61.2 });
  });

  it('미래 날짜는 403 (쓰기와 조회 모두)', async () => {
    const a = app.as(alice);
    const r = await a.post('/workouts/sessions', { exercise_id: exercise('스쿼트').id, date: '2026-11-21', sets: [{ weight_kg: 60, reps: 5 }] });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('FUTURE_DATE');
    expect((await a.get('/workouts/days/2026-11-21')).status).toBe(403);
    expect((await a.get('/workouts/days/2026-13-01')).status).toBe(400);
    expect(await exercisedOn(alice, '2026-11-21')).toBeNull();
  });

  it('시각을 생략하면 오늘은 현재 시각, 지난 날짜는 12:00', async () => {
    const a = app.as(alice);
    const today = await a.post('/workouts/sessions', { exercise_id: exercise('벤치프레스').id, date: '2026-11-20', sets: [{ weight_kg: 40, reps: 10 }] });
    expect(today.body.session.time_kst).toBe('12:00'); // NOW = 12:00 KST
    const past = await a.post('/workouts/sessions', { exercise_id: exercise('벤치프레스').id, date: '2026-11-17', sets: [{ weight_kg: 40, reps: 10 }] });
    expect(past.body.session).toMatchObject({ local_date: '2026-11-17', time_kst: '12:00' });
  });

  it('측정 방식에 맞는 값만 받는다', async () => {
    const a = app.as(alice);
    const post = (name: string, sets: unknown) => a.post('/workouts/sessions', { exercise_id: exercise(name).id, date: '2026-11-20', sets });
    for (const bad of [[], [{ reps: 10 }], [{ weight_kg: 0, reps: 10 }], [{ weight_kg: 50, reps: 0 }], [{ weight_kg: 50, reps: 2.5 }], [{ weight_kg: 1001, reps: 1 }]]) {
      const r = await post('스쿼트', bad);
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }
    expect((await post('러닝', [{ weight_kg: 10, reps: 10 }])).body.error.code).toBe('INVALID_SETS');
    const run = await post('러닝', [{ duration_sec: 1800 }, { duration_sec: 600, weight_kg: 99 }]);
    expect(run.body.session.sets).toEqual([
      { set_no: 1, weight_kg: null, reps: null, duration_sec: 1800 },
      { set_no: 2, weight_kg: null, reps: null, duration_sec: 600 },
    ]);
    expect(run.body.session.volume_kg).toBe(0);
    expect((await post('스쿼트', Array.from({ length: 51 }, () => ({ weight_kg: 20, reps: 1 })))).status).toBe(400);
  });

  it('수정: 세트는 전체 교체, 날짜를 옮기면 새 날짜의 운동 여부가 켜진다', async () => {
    const a = app.as(alice);
    const s = (await a.post('/workouts/sessions', { exercise_id: exercise('데드리프트').id, date: '2026-11-20', time: '07:00', sets: [{ weight_kg: 80, reps: 5 }, { weight_kg: 90, reps: 3 }] })).body.session;

    const replaced = await a.patch(`/workouts/sessions/${s.id}`, { sets: [{ weight_kg: 100, reps: 2 }] });
    expect(replaced.body.session.sets).toEqual([{ set_no: 1, weight_kg: 100, reps: 2, duration_sec: null }]);
    expect(replaced.body.moved_from).toBeNull();
    const stored = await query(db, `SELECT set_no FROM workout_sets WHERE session_id = $1`, [s.id]);
    expect(stored).toHaveLength(1);

    expect(await exercisedOn(alice, '2026-11-16')).toBeNull();
    const moved = await a.patch(`/workouts/sessions/${s.id}`, { date: '2026-11-16' });
    expect(moved.body).toMatchObject({ moved_from: '2026-11-20', session: { local_date: '2026-11-16', time_kst: '07:00' } });
    expect(await exercisedOn(alice, '2026-11-16')).toBe(true);

    expect((await a.patch(`/workouts/sessions/${s.id}`, { date: '2026-11-21' })).status).toBe(403);
    expect((await a.patch(`/workouts/sessions/${s.id}`, { sets: [] })).status).toBe(400);
    expect((await a.patch(`/workouts/sessions/${s.id}`, {})).status).toBe(400);
    // 남의 세션은 없는 것으로 취급
    expect((await app.as(bob).patch(`/workouts/sessions/${s.id}`, { memo: 'x' })).status).toBe(404);
    expect((await app.as(bob).del(`/workouts/sessions/${s.id}`)).status).toBe(404);
    expect((await app.as(bob).get('/workouts/days/2026-11-16')).body.sessions).toEqual([]);
  });

  it('기록이 있는 종목은 측정 방식을 바꿀 수 없고, 지워도 지난 세션에는 이름이 남는다', async () => {
    const a = app.as(alice);
    const dead = exercise('데드리프트');
    expect((await a.patch(`/workouts/exercises/${dead.id}`, { measure: 'reps' })).body.error.code).toBe('MEASURE_LOCKED');
    // 기록이 없는 종목은 바꿀 수 있다
    expect((await a.patch(`/workouts/exercises/${exercise('턱걸이').id}`, { measure: 'reps' })).body.exercise.measure).toBe('reps');

    await a.del(`/workouts/exercises/${dead.id}`);
    const day = (await a.get('/workouts/days/2026-11-16')).body;
    expect(day.sessions[0].exercise).toMatchObject({ name: '데드리프트', deleted: true });
    const again = await a.post('/workouts/sessions', { exercise_id: dead.id, date: '2026-11-20', sets: [{ weight_kg: 60, reps: 5 }] });
    expect(again.body.error.code).toBe('INVALID_EXERCISE');
  });
});

describe('운동 통계와 연동', () => {
  it('통계: 운동일 수 · 총 세트 · 종목별 볼륨', async () => {
    const s = (await app.as(alice).get('/workouts/stats?range=1w')).body;
    // 11/14 ~ 11/20: 11/16 데드리프트 1세트(100×2), 11/17 벤치 1, 11/18 런지 1(20×12), 11/20 벤치 1 + 러닝 2
    expect(s).toMatchObject({ from: '2026-11-14', to: '2026-11-20', workout_days: 4, total_sessions: 5, total_sets: 6, total_volume_kg: 1240 });
    expect(s.days).toEqual([
      { date: '2026-11-16', sessions: 1, sets: 1, volume_kg: 200 },
      { date: '2026-11-17', sessions: 1, sets: 1, volume_kg: 400 },
      { date: '2026-11-18', sessions: 1, sets: 1, volume_kg: 240 },
      { date: '2026-11-20', sessions: 2, sets: 3, volume_kg: 400 },
    ]);
    const bench = s.by_exercise.find((e: { name: string }) => e.name === '벤치프레스');
    expect(bench).toMatchObject({ sessions: 2, sets: 2, volume_kg: 800, total_reps: 20, best_weight_kg: 40, category_name: '가슴' });
    const run = s.by_exercise.find((e: { name: string }) => e.name === '러닝');
    expect(run).toMatchObject({ measure: 'duration', sets: 2, total_duration_sec: 2400, volume_kg: 0 });
    expect((await app.as(bob).get('/workouts/stats?range=1w')).body).toMatchObject({ workout_days: 0, total_sets: 0, by_exercise: [] });
  });

  it('홈 요약의 운동 숫자가 운동 화면과 같다', async () => {
    const a = app.as(alice);
    const home = (await a.get('/home/today')).body;
    const day = (await a.get('/workouts/days/2026-11-20')).body;
    expect(home.fit).toMatchObject({ exercised: true, workout_sessions: day.totals.sessions, workout_sets: day.totals.sets });
    expect(day.totals).toEqual({ sessions: 2, sets: 3, volume_kg: 400 });
    // 최근 체중은 11/18 에 입력한 값
    expect(home.fit).toMatchObject({ latest_weight_kg: 61.2, latest_weight_date: '2026-11-18', today_weight_kg: null, target_kcal: null });
  });

  it('주간 칼로리 조정 입력에 주간 운동 요약(운동일 수, 총 세트 수)이 들어간다', async () => {
    await query(
      db,
      `INSERT INTO user_profiles (user_id, sex, birth_date, height_cm, start_weight_kg, goal_weight_kg, activity_level, goal_type, target_kcal)
       VALUES ($1, 'female', '1995-03-01', 162, 62, 55, 'light', 'lose', 1500)`,
      [alice.id],
    );
    // 다음 주 월요일(11/23) 배치가 보는 "지난주" = 11/16 ~ 11/22
    const input = await buildWeeklyInput(pool, alice.id, '2026-11-23');
    // 보는 기간은 직전 2주
    expect(input!.window).toEqual({ from: '2026-11-09', to: '2026-11-22' });
    expect(input!.daily).toHaveLength(14);
    expect(input!.weekly_summary.map((w) => w.week_start)).toEqual(['2026-11-09', '2026-11-16']);
    expect(input!.last_week).toMatchObject({ week_start: '2026-11-16', workout_days: 4, workout_sets: 6 });
    // 운동 여부(체크)는 11/19 에 직접 껐으므로 세션이 있는 4일만 남는다
    expect(input!.last_week.exercise_count).toBe(4);
    expect([input!.weekly_summary[0]!.workout_days, input!.weekly_summary[0]!.workout_sets]).toEqual([0, 0]);
    expect(input!.daily.find((d) => d.date === '2026-11-20')).toMatchObject({ workout_sets: 3, exercised: true });
    expect(input!.daily.find((d) => d.date === '2026-11-19')).toMatchObject({ workout_sets: 0, exercised: false });
  });
});

describe('normalizeSets / sessionVolume (순수 함수)', () => {
  it('무게는 0.01kg 단위로 반올림하고, 볼륨은 정수 연산으로 더한다', () => {
    expect(normalizeSets('weight_reps', [{ weight_kg: 22.505, reps: 3 }])).toEqual([{ weight_kg: 22.51, reps: 3, duration_sec: null }]);
    // 0.1 + 0.2 같은 부동소수점 오차가 합계에 남지 않는다
    expect(sessionVolume([{ weight_kg: 0.1, reps: 1 }, { weight_kg: 0.2, reps: 1 }])).toBe(0.3);
    expect(sessionVolume([{ weight_kg: 33.33, reps: 3 }, { weight_kg: null, reps: 10 }])).toBe(99.99);
  });

  it('잘못된 세트는 몇 번째 세트인지 알려 준다', () => {
    try {
      normalizeSets('weight_reps', [{ weight_kg: 50, reps: 5 }, { weight_kg: 50 }]);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(HttpError);
      expect((e as HttpError).code).toBe('INVALID_SETS');
      expect((e as HttpError).message).toContain('2세트');
    }
  });
});

describe('종목 목록: 예전에 했던 종목 찾기용 정보', () => {
  it('종목마다 마지막으로 한 날과 기록 횟수를 준다. 기록이 없으면 null / 0, 남의 기록은 세지 않는다', async () => {
    const carol = await app.signup('캐럴');
    const dave = await app.signup('데이브');
    const c = app.as(carol);
    const list = async () => (await c.get('/workouts/categories')).body.categories.flatMap((cat: CategoryNode) => cat.exercises) as Array<Exercise & { last_date: string | null; session_count: number }>;
    const squat = (await list()).find((e) => e.name === '스쿼트')!;
    expect(squat).toMatchObject({ last_date: null, session_count: 0 });

    const sets = [{ weight_kg: 60, reps: 5 }];
    await c.post('/workouts/sessions', { exercise_id: squat.id, date: '2026-11-10', sets });
    await c.post('/workouts/sessions', { exercise_id: squat.id, date: '2026-11-17', sets });
    const daveSquat = (await app.as(dave).get('/workouts/categories')).body.categories.flatMap((cat: CategoryNode) => cat.exercises).find((e: Exercise) => e.name === '스쿼트');
    await app.as(dave).post('/workouts/sessions', { exercise_id: daveSquat.id, date: '2026-11-19', sets });

    const after = await list();
    expect(after.find((e) => e.name === '스쿼트')).toMatchObject({ last_date: '2026-11-17', session_count: 2 });
    expect(after.find((e) => e.name === '런지')).toMatchObject({ last_date: null, session_count: 0 });
  });
});

describe('이전 최대: 종목마다 그날 전에 든 가장 무거운 세트', () => {
  const bests = async (u: TestUser, date: string) => (await app.as(u).get(`/workouts/days/${date}`)).body.bests as Record<string, { weight_kg: number | null; reps: number; date: string }>;

  it('가장 무거운 세트(같은 무게면 횟수가 많은 것)를 주고, 그날 한 것과 남의 기록은 넣지 않는다', async () => {
    const carol = await app.signup('캐롤');
    const mine = (await app.as(carol).get('/workouts/categories')).body.categories as CategoryNode[];
    const id = (name: string) => mine.flatMap((c) => c.exercises).find((e) => e.name === name)!.id;
    const log = (u: TestUser, exercise_id: number, date: string, sets: unknown[]) => app.as(u).post('/workouts/sessions', { exercise_id, date, sets });
    const squat = id('스쿼트');
    expect(await bests(carol, '2026-11-20')).toEqual({});
    await log(carol, squat, '2026-11-10', [{ weight_kg: 60, reps: 5 }, { weight_kg: 60, reps: 6 }, { weight_kg: 50, reps: 12 }]);
    await log(carol, squat, '2026-11-15', [{ weight_kg: 55, reps: 10 }]);
    await log(carol, squat, '2026-11-20', [{ weight_kg: 80, reps: 3 }]);
    await log(bob, exercise('스쿼트').id, '2026-11-10', [{ weight_kg: 200, reps: 1 }]);
    expect((await bests(carol, '2026-11-20'))[String(squat)]).toEqual({ weight_kg: 60, reps: 6, date: '2026-11-10' });
    // 지난 날짜를 열면 그날 전의 것만
    expect(await bests(carol, '2026-11-10')).toEqual({});
    // 횟수만 적는 종목은 가장 많이 한 횟수
    const pull = (await app.as(carol).post('/workouts/exercises', { category_id: mine[0]!.id, name: '맨몸 풀업', measure: 'reps' })).body.exercise.id as number;
    await log(carol, pull, '2026-11-12', [{ reps: 8 }, { reps: 11 }]);
    expect((await bests(carol, '2026-11-20'))[String(pull)]).toEqual({ weight_kg: null, reps: 11, date: '2026-11-12' });
  });
});
