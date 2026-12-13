import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool, query } from '../src/db.js';
import { addDays } from '../src/lib/time.js';
import { buildWeeklyInput, RECORD_WEEKS } from '../src/services/weeklyAdjustment.js';
import { startTestApp, type TestUser } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

// 2026-11-23(월) 배치가 보는 기간: 11/09(월) ~ 11/22(일)
const WEEK = '2026-11-23';
const day = (offset: number) => addDays(WEEK, offset);

let db: TestDb;
let app: Awaited<ReturnType<typeof startTestApp>>;
let user: TestUser;

const weigh = (date: string, kg: number) =>
  query(pool, `INSERT INTO daily_logs (user_id, local_date, weight_kg) VALUES ($1, $2, $3) ON CONFLICT (user_id, local_date) DO UPDATE SET weight_kg = EXCLUDED.weight_kg`, [user.id, date, kg]);
const eat = async (date: string, kcalGrams: number) => {
  const meal = await query<{ id: string }>(pool, `INSERT INTO meals (user_id, eaten_at, local_date, meal_slot, source) VALUES ($1, $2::date + time '12:00', $2, 'lunch', 'manual') RETURNING id`, [user.id, date]);
  // 탄수화물 100g/100g → 1g 당 4kcal
  await query(pool, `INSERT INTO meal_items (meal_id, position, name, category, grams, grams_source, carbs_per_100g, protein_per_100g, fat_per_100g) VALUES ($1, 0, '밥', '한식', $2, 'user', 100, 0, 0)`, [meal[0]!.id, kcalGrams]);
};

beforeAll(async () => {
  db = await createTestDb();
  app = await startTestApp();
  user = await app.signup('주간');
  await query(
    pool,
    `INSERT INTO user_profiles (user_id, sex, birth_date, height_cm, start_weight_kg, goal_weight_kg, activity_level, goal_type, target_kcal, weekly_reduction_kcal)
     VALUES ($1, 'male', '1996-05-05', 175, 82, 72, 'moderate', 'lose', 2000, 100)`,
    [user.id],
  );
}, 60_000);

afterAll(async () => {
  await app.close();
  await db.end();
});

describe('주간 칼로리 조정이 보는 기록: 최근 2주', () => {
  it('직전 2주(14일)의 기록만 넘긴다. 그보다 오래된 식사·체중은 들어가지 않는다', async () => {
    expect(RECORD_WEEKS).toBe(2);
    await weigh(day(-30), 95); // 한 달 전의 체중: 보지 않는다
    await eat(day(-25), 900); // 3주도 더 전의 식사: 보지 않는다
    await weigh(day(-14), 81.0);
    await weigh(day(-10), 80.8);
    await weigh(day(-7), 80.9);
    await weigh(day(-1), 80.7);
    await eat(day(-14), 500);
    await eat(day(-2), 450);

    const input = (await buildWeeklyInput(pool, user.id, WEEK))!;
    expect(input.window).toEqual({ from: '2026-11-09', to: '2026-11-22' });
    expect(input.daily).toHaveLength(14);
    expect(input.daily[0]!.date).toBe('2026-11-09');
    expect(input.weekly_summary.map((w) => w.week_start)).toEqual(['2026-11-09', '2026-11-16']);
    expect(input.last_week.week_start).toBe('2026-11-16');
    expect(JSON.stringify(input)).not.toContain('"weight_kg":95');
    expect(input.daily.filter((d) => d.kcal !== null).map((d) => [d.date, d.kcal])).toEqual([
      ['2026-11-09', 2000],
      ['2026-11-21', 1800],
    ]);
    expect(input.weekly_summary.map((w) => w.logged_days)).toEqual([1, 1]);
    expect(input.missing_days_last_week).toBe(6);
    expect(input.missing_days_total).toBe(12);
  });

  it('지지난주의 체중 변화는 그 앞 주의 평균 체중과 비교한다 (없으면 null). 2주 모두 줄지 않았으면 정체 2주', async () => {
    // 앞 주(11/02~11/08)에 체중 기록이 없다 → 지지난주의 변화는 알 수 없다(null), 지난주는 80.9 → 80.8
    let input = (await buildWeeklyInput(pool, user.id, WEEK))!;
    expect(input.weekly_summary.map((w) => [w.avg_weight_kg, w.weight_change_kg])).toEqual([
      [80.9, null],
      [80.8, -0.1],
    ]);
    // 변화를 알 수 없는 주와, 0.25% 보다 적게 줄어든 주는 모두 "의미 있는 감량이 없던 주"로 센다
    expect(input.stalled_weeks).toBe(2);

    // 앞 주에 체중을 쟀다면(평균 81.9) 지지난주는 -1.0kg(-1.22%)로 잘 빠진 주다 → 정체는 지난주 1주뿐
    await weigh(day(-18), 81.9);
    input = (await buildWeeklyInput(pool, user.id, WEEK))!;
    expect(input.weekly_summary[0]).toMatchObject({ avg_weight_kg: 80.9, weight_change_kg: -1, weight_change_pct: -1.22 });
    expect(input.stalled_weeks).toBe(1);
    // 앞 주의 체중은 변화 계산에만 쓰고, 기록으로는 넘기지 않는다
    expect(input.daily.some((d) => d.date === day(-18))).toBe(false);
  });
});
