import { Router } from 'express';
import { withTransaction } from '../db.js';
import { clock, todayKst } from '../lib/time.js';
import { getAuth, requireAuth } from '../middleware/auth.js';
import { importLimiter } from '../middleware/rateLimits.js';
import { importJjanfit } from '../services/importService.js';

export const importRouter = Router();
importRouter.use(requireAuth);

/** 이 경로만 요청 본문을 2MB 까지 받는다 (app.ts 에서 전역 200kb 파서보다 먼저 등록). */
export const IMPORT_BODY_LIMIT = '2mb';

/**
 * POST /api/import/jjanfit — 브라우저 localStorage 의 `jjanfit.v2` JSON 을 그대로 받아
 * 가계부·운동·체중으로 변환해 저장한다. 전부 한 트랜잭션: 중간에 실패하면 아무것도 남지 않는다.
 */
importRouter.post('/jjanfit', importLimiter, async (req, res) => {
  const { userId } = getAuth(req);
  const result = await withTransaction((db) => importJjanfit(db, userId, req.body, todayKst(clock.now())));
  res.json(result);
});
