import { Router } from 'express';
import { z } from 'zod';
import { pool, queryOne, withTransaction } from '../db.js';
import { badRequest, unauthorized } from '../lib/errors.js';
import { clearRefreshCookie } from '../lib/http.js';
import { macroTargetGrams } from '../lib/nutrition.js';
import { ageOn, clock, todayKst } from '../lib/time.js';
import { dateString, decimal1, parse } from '../lib/validate.js';
import { getAuth, requireAuth } from '../middleware/auth.js';
import { passwordChangeLimiter } from '../middleware/rateLimits.js';
import { deleteAccount } from '../services/authService.js';
import {
  computeMetrics,
  getLatestWeight,
  getProfile,
  ratioOf,
  saveTarget,
  serializeProfile,
  upsertProfile,
} from '../services/profileService.js';

export const meRouter = Router();
meRouter.use(requireAuth);

const macroRatio = z
  .object({
    carbs: z.number().int().min(5).max(80),
    protein: z.number().int().min(5).max(80),
    fat: z.number().int().min(5).max(80),
  })
  .refine((r) => r.carbs + r.protein + r.fat === 100, { message: '탄수화물·단백질·지방 비율의 합은 100이어야 합니다.' });

const profileSchema = z.object({
  sex: z.enum(['male', 'female'], { message: '성별을 선택해 주세요.' }),
  birth_date: dateString,
  height_cm: decimal1(100, 250, '키'),
  start_weight_kg: decimal1(20, 300, '시작 체중'),
  goal_weight_kg: decimal1(20, 300, '목표 체중'),
  activity_level: z.enum(['sedentary', 'light', 'moderate', 'active', 'very_active'], {
    message: '활동 수준을 선택해 주세요.',
  }),
  goal_type: z.enum(['lose', 'maintain', 'gain'], { message: '목표를 선택해 주세요.' }),
  macro_ratio: macroRatio.optional(),
  recalculate_target: z.boolean().optional(),
});

const kcalInt = (min: number, max: number, label: string) =>
  z
    .number({ message: `${label}을(를) 숫자로 입력해 주세요.` })
    .int({ message: `${label}은(는) 정수로 입력해 주세요.` })
    .min(min, { message: `${label}은(는) ${min.toLocaleString('ko-KR')} 이상이어야 합니다.` })
    .max(max, { message: `${label}은(는) ${max.toLocaleString('ko-KR')} 이하여야 합니다.` });

/** 목표 칼로리: 사용자가 정한 값. 기초대사량 / 활동대사량은 선택(없으면 null → 공식으로 계산) */
export const targetSchema = z
  .object({
    target_kcal: kcalInt(800, 6000, '하루 목표 칼로리'),
    weekly_reduction_kcal: kcalInt(0, 250, '주간 감량 칼로리'),
    bmr_kcal: kcalInt(500, 5000, '기초대사량').nullable(),
    tdee_kcal: kcalInt(500, 9000, '활동대사량').nullable(),
  })
  .refine((v) => v.bmr_kcal === null || v.tdee_kcal === null || v.tdee_kcal >= v.bmr_kcal, {
    message: '활동대사량(하루 총 소비 칼로리)은 기초대사량보다 작을 수 없습니다.',
    path: ['tdee_kcal'],
  });

const settingsSchema = z.object({ money_enabled: z.boolean({ message: 'money_enabled 는 true/false 여야 합니다.' }) });

const deleteSchema = z.object({ password: z.string({ message: '비밀번호를 입력해 주세요.' }).min(1).max(128) });

export async function buildMe(userId: string) {
  const today = todayKst(clock.now());
  const row = await queryOne<{ id: string; email: string; nickname: string; created_at: Date; money_enabled: boolean }>(
    pool,
    `SELECT id, email, nickname, created_at, money_enabled FROM users WHERE id = $1 AND deleted_at IS NULL`,
    [userId],
  );
  if (!row) throw unauthorized();
  const { money_enabled, ...user } = row;
  const settings = { money_enabled };
  const profile = await getProfile(pool, userId);
  if (!profile) return { user, settings, profile: null, metrics: null, today };
  const latest = await getLatestWeight(pool, userId, today);
  return {
    user,
    settings,
    profile: serializeProfile(profile),
    metrics: computeMetrics(profile, latest, today),
    today,
  };
}

meRouter.get('/', async (req, res) => {
  res.json(await buildMe(getAuth(req).userId));
});

meRouter.put('/profile', async (req, res) => {
  const { userId } = getAuth(req);
  const body = parse(profileSchema, req.body);
  const today = todayKst(clock.now());
  const age = ageOn(body.birth_date, today);
  if (body.birth_date > today || age < 10 || age > 120) {
    throw badRequest('생년월일을 확인해 주세요 (만 10세 ~ 120세).', 'VALIDATION_ERROR', { field: 'birth_date' });
  }
  await withTransaction((db) =>
    upsertProfile(db, userId, body, { recalculateTarget: body.recalculate_target === true, today }),
  );
  res.json(await buildMe(userId));
});

/**
 * PUT /api/me/target — 하루 목표 칼로리 / 주간 감량 칼로리 / (선택) 기초대사량·활동대사량.
 * 사용자가 정한 값을 그대로 저장한다. 권장 범위를 벗어났는지는 코치 추천(POST /api/coach/target-advice)이 알려 준다.
 */
meRouter.put('/target', async (req, res) => {
  const { userId } = getAuth(req);
  const body = parse(targetSchema, req.body);
  const row = await saveTarget(pool, userId, body);
  if (!row) throw badRequest('먼저 프로필을 입력해 주세요.', 'PROFILE_REQUIRED');
  res.json(await buildMe(userId));
});

/** PUT /api/me/settings — 가계부(짠) 공간 사용 여부. 끄더라도 기록은 지워지지 않는다. */
meRouter.put('/settings', async (req, res) => {
  const { userId } = getAuth(req);
  const body = parse(settingsSchema, req.body);
  const row = await queryOne<{ money_enabled: boolean }>(
    pool,
    `UPDATE users SET money_enabled = $2 WHERE id = $1 AND deleted_at IS NULL RETURNING money_enabled`,
    [userId, body.money_enabled],
  );
  if (!row) throw unauthorized();
  res.json({ settings: { money_enabled: row.money_enabled } });
});

/** 목표 탄단지 비율만 수정 */
meRouter.put('/macro-ratio', async (req, res) => {
  const { userId } = getAuth(req);
  const ratio = parse(macroRatio, req.body);
  const row = await queryOne<{ target_kcal: number; target_carbs_pct: number; target_protein_pct: number; target_fat_pct: number }>(
    pool,
    `UPDATE user_profiles SET target_carbs_pct = $2, target_protein_pct = $3, target_fat_pct = $4
      WHERE user_id = $1 RETURNING target_kcal, target_carbs_pct, target_protein_pct, target_fat_pct`,
    [userId, ratio.carbs, ratio.protein, ratio.fat],
  );
  if (!row) throw badRequest('먼저 프로필을 입력해 주세요.', 'PROFILE_REQUIRED');
  res.json({ macro_ratio: ratioOf(row), target_macros_g: macroTargetGrams(row.target_kcal, ratioOf(row)) });
});

/** 회원 탈퇴 (데이터 삭제) */
// 비밀번호를 확인하는 요청이다 → 훔친 access token 으로 비밀번호를 무한히 넣어 보거나, 비싼 해시 계산을 몰아 서버를 느리게 하지 못하게 횟수를 제한한다
meRouter.delete('/', passwordChangeLimiter, async (req, res) => {
  const { userId } = getAuth(req);
  const body = parse(deleteSchema, req.body);
  await deleteAccount(userId, body.password);
  clearRefreshCookie(res);
  res.status(204).end();
});
