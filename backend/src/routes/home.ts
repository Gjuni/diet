import { Router } from 'express';
import { pool, queryOne } from '../db.js';
import { clock, todayKst } from '../lib/time.js';
import { getAuth, requireAuth } from '../middleware/auth.js';
import { dayTotals } from '../services/mealService.js';
import { syncFixedExpenses } from '../services/fixedExpenses.js';
import { rangeTotals } from '../services/moneyService.js';
import { loadSessionsForDate } from '../services/workoutService.js';

export const homeRouter = Router();
homeRouter.use(requireAuth);

/**
 * GET /api/home/today — 홈 요약.
 * 각 공간 화면이 쓰는 것과 같은 집계(dayTotals / rangeTotals / loadSessionsForDate)를 그대로 써서
 * 홈의 숫자와 공간 안의 숫자가 어긋나지 않게 한다.
 */
homeRouter.get('/today', async (req, res) => {
  const { userId } = getAuth(req);
  const today = todayKst(clock.now());
  const monthStart = `${today.slice(0, 7)}-01`;

  const [user, profile, log, latestWeight, nutrition, workouts] = await Promise.all([
    queryOne<{ money_enabled: boolean }>(pool, `SELECT money_enabled FROM users WHERE id = $1`, [userId]),
    queryOne<{ target_kcal: number }>(pool, `SELECT target_kcal FROM user_profiles WHERE user_id = $1`, [userId]),
    queryOne<{ exercised: boolean; weight_kg: number | null }>(
      pool,
      `SELECT exercised, weight_kg FROM daily_logs WHERE user_id = $1 AND local_date = $2`,
      [userId, today],
    ),
    queryOne<{ local_date: string; weight_kg: number }>(
      pool,
      `SELECT local_date, weight_kg FROM daily_logs
        WHERE user_id = $1 AND local_date <= $2 AND weight_kg IS NOT NULL
        ORDER BY local_date DESC LIMIT 1`,
      [userId, today],
    ),
    dayTotals(pool, userId, today),
    loadSessionsForDate(pool, userId, today),
  ]);

  const moneyEnabled = user?.money_enabled ?? true;
  let money: { today_income: number; today_expense: number; month_income: number; month_expense: number } | null = null;
  if (moneyEnabled) {
    // 오늘이 날짜인 고정 지출은 먼저 지출로 기록한다 → 오늘 쓴 돈에 들어간다
    await syncFixedExpenses(pool, userId, today);
    const [day, month] = await Promise.all([
      rangeTotals(pool, userId, today, today),
      rangeTotals(pool, userId, monthStart, today),
    ]);
    money = { today_income: day.income, today_expense: day.expense, month_income: month.income, month_expense: month.expense };
  }

  res.json({
    today,
    money_enabled: moneyEnabled,
    money,
    fit: {
      kcal: nutrition.kcal,
      target_kcal: profile?.target_kcal ?? null,
      meal_count: nutrition.meal_count,
      items_missing_grams: nutrition.items_missing_grams,
      exercised: log?.exercised ?? false,
      workout_sessions: workouts.totals.sessions,
      workout_sets: workouts.totals.sets,
      today_weight_kg: log?.weight_kg ?? null,
      latest_weight_kg: latestWeight?.weight_kg ?? null,
      latest_weight_date: latestWeight?.local_date ?? null,
    },
  });
});
