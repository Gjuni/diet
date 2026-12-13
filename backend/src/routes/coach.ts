import { Router } from 'express';
import { badRequest } from '../lib/errors.js';
import { parse } from '../lib/validate.js';
import { getAuth, requireAuth } from '../middleware/auth.js';
import { coachLimiter } from '../middleware/rateLimits.js';
import { targetAdvice } from '../services/coach.js';
import { targetSchema } from './me.js';

export const coachRouter = Router();
coachRouter.use(requireAuth);

/**
 * POST /api/coach/target-advice — 목표 칼로리 화면 아래에 보여 줄 코치의 추천.
 *   본문은 PUT /api/me/target 과 같다(아직 저장하지 않은 화면의 값). 아무것도 저장하지 않는다.
 *   AI 를 쓸 수 없으면 공식으로 계산한 추천(source = rule)을 돌려준다.
 */
coachRouter.post('/target-advice', coachLimiter, async (req, res) => {
  const { userId } = getAuth(req);
  const body = parse(targetSchema, req.body);
  const advice = await targetAdvice(userId, body);
  if (!advice) throw badRequest('먼저 프로필을 입력해 주세요.', 'PROFILE_REQUIRED');
  res.json({ advice });
});
