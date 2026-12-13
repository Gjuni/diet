import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays } from '../src/lib/time.js';
import { startTestApp, type TestUser } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

const PROFILE = { sex: 'male', birth_date: '1996-05-05', height_cm: 175, start_weight_kg: 80, goal_weight_kg: 72, activity_level: 'moderate', goal_type: 'lose' };

let db: TestDb;
let app: Awaited<ReturnType<typeof startTestApp>>;
let alice: TestUser;
let today = '';

const weigh = (daysAgo: number, kg: number) => app.as(alice).put(`/days/${addDays(today, -daysAgo)}/weight`, { weight_kg: kg });
const trend = async () => (await app.as(alice).get('/stats/weight?range=3m')).body as { trend_kg_per_week: number | null; trend_sample_size: number; change_from_start_kg: number | null };

beforeAll(async () => {
  db = await createTestDb();
  app = await startTestApp();
  alice = await app.signup('앨리스');
  await app.as(alice).put('/me/profile', PROFILE);
  today = (await app.as(alice).get('/time')).body.kst_date;
}, 60_000);

afterAll(async () => {
  await app.close();
  await db.end();
});

describe('체중 통계: 최근 2주 추세', () => {
  it('2주보다 오래된 기록은 추세에 넣지 않는다', async () => {
    // 20일 전과 오늘만 쟀다 → 최근 2주 안에는 기록이 하나뿐이라 추세를 낼 수 없다
    await weigh(20, 82);
    await weigh(0, 80);
    expect(await trend()).toMatchObject({ trend_kg_per_week: null, trend_sample_size: 1 });
  });

  it('최근 2주(오늘 포함 14일) 안에 7일 이상 떨어진 기록이 있으면 주당 변화를 낸다', async () => {
    // 13일 전 81.3kg → 오늘 80kg: 13일 동안 1.3kg 감소 = 주당 -0.7kg
    await weigh(13, 81.3);
    const t = await trend();
    expect(t.trend_sample_size).toBe(2);
    expect(t.trend_kg_per_week).toBeCloseTo(-0.7, 5);
    // 14일 전 기록은 창 밖이다
    await weigh(14, 90);
    expect((await trend()).trend_sample_size).toBe(2);
    // 시작 체중 대비는 기간과 상관없이 처음(80kg)부터의 변화다
    expect((await trend()).change_from_start_kg).toBe(0);
  });
});
