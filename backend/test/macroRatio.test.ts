import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool, query, queryOne } from '../src/db.js';
import { todayKst, weekStartOf } from '../src/lib/time.js';
import { startTestApp, type TestUser } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

const PROFILE = { sex: 'male', birth_date: '1996-05-05', height_cm: 175, start_weight_kg: 80, goal_weight_kg: 72, activity_level: 'moderate', goal_type: 'lose' };

let db: TestDb;
let app: Awaited<ReturnType<typeof startTestApp>>;
let alice: TestUser;
let today = '';

const targetsOf = async () => (await app.as(alice).get(`/days/${today}`)).body.targets as { kcal: number; macro_ratio: { carbs: number; protein: number; fat: number }; carbs_g: number; protein_g: number; fat_g: number };
const r1 = (v: number) => Math.round(v * 10) / 10;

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

describe('목표 탄단지 비율 → 식단 화면의 목표 g', () => {
  it('설정에서 비율을 바꾸면 그날의 탄수화물·단백질·지방 목표 g 이 바로 따라 바뀐다', async () => {
    const before = await targetsOf();
    expect(before.macro_ratio).toEqual({ carbs: 40, protein: 30, fat: 30 });
    expect(before).toMatchObject({ carbs_g: r1((before.kcal * 0.4) / 4), protein_g: r1((before.kcal * 0.3) / 4), fat_g: r1((before.kcal * 0.3) / 9) });

    const put = await app.as(alice).put('/me/macro-ratio', { carbs: 30, protein: 40, fat: 30 });
    expect(put.status).toBe(200);
    const after = await targetsOf();
    expect(after.kcal).toBe(before.kcal);
    expect(after.macro_ratio).toEqual({ carbs: 30, protein: 40, fat: 30 });
    // 탄수화물과 단백질의 목표 g 이 서로 바뀐다 (둘 다 1g = 4kcal)
    expect(after).toMatchObject({ carbs_g: before.protein_g, protein_g: before.carbs_g, fat_g: before.fat_g });
    // 설정 화면이 읽는 값도 같다
    expect((await app.as(alice).get('/me')).body.profile.macro_ratio).toEqual({ carbs: 30, protein: 40, fat: 30 });
  });

  it('목표 칼로리나 프로필을 고쳐도 정해 둔 비율은 그대로이고, g 은 새 칼로리로 다시 계산된다', async () => {
    await app.as(alice).put('/me/target', { target_kcal: 2000, weekly_reduction_kcal: 0, bmr_kcal: null, tdee_kcal: null });
    expect(await targetsOf()).toEqual({ kcal: 2000, macro_ratio: { carbs: 30, protein: 40, fat: 30 }, carbs_g: 150, protein_g: 200, fat_g: 66.7 });
    await app.as(alice).put('/me/profile', { ...PROFILE, goal_weight_kg: 70 });
    expect((await targetsOf()).macro_ratio).toEqual({ carbs: 30, protein: 40, fat: 30 });
  });

  it('합이 100 이 아니거나 범위를 벗어난 비율은 받지 않는다', async () => {
    expect((await app.as(alice).put('/me/macro-ratio', { carbs: 30, protein: 40, fat: 29 })).status).toBe(400);
    expect((await app.as(alice).put('/me/macro-ratio', { carbs: 90, protein: 5, fat: 5 })).status).toBe(400);
    expect((await targetsOf()).macro_ratio).toEqual({ carbs: 30, protein: 40, fat: 30 });
  });

  it('주간 조정을 거부하면 칼로리만 되돌린다. 그사이 설정에서 바꾼 비율은 그대로다', async () => {
    // 이번 주에 2,100 → 2,000 으로 내린 조정이 적용돼 있고(그때의 비율은 40/30/30), 그 뒤 사용자가 비율을 30/40/30 으로 바꿨다
    const week = weekStartOf(todayKst());
    const adj = await queryOne<{ id: string }>(
      pool,
      `INSERT INTO weekly_calorie_adjustments (user_id, week_start, prev_target_kcal, adjustment_kcal, new_target_kcal, prev_macro_ratio, macro_ratio, reason, confidence)
       VALUES ($1, $2, 2100, -100, 2000, $3, $3, '테스트', 'medium') RETURNING id`,
      [alice.id, week, JSON.stringify({ carbs: 40, protein: 30, fat: 30 })],
    );
    const r = await app.as(alice).post(`/adjustments/${adj!.id}/reject`);
    expect(r.status).toBe(200);
    expect(await targetsOf()).toMatchObject({ kcal: 2100, macro_ratio: { carbs: 30, protein: 40, fat: 30 } });
    await query(pool, `DELETE FROM weekly_calorie_adjustments WHERE id = $1`, [adj!.id]);
  });
});
