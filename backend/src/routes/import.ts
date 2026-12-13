import express, { Router } from 'express';
import { withTransaction } from '../db.js';
import { clock, todayKst } from '../lib/time.js';
import { getAuth, requireAuth } from '../middleware/auth.js';
import { importLimiter } from '../middleware/rateLimits.js';
import { importJjanfit } from '../services/importService.js';

export const importRouter = Router();
importRouter.use(requireAuth);

/** 이 경로만 요청 본문을 2MB 까지 받는다. 로그인(requireAuth)과 요청 제한(importLimiter)을 통과한 뒤에 읽는다. */
export const IMPORT_BODY_LIMIT = '2mb';

/**
 * POST /api/import/jjanfit — 브라우저 localStorage 의 `jjanfit.v2` JSON 을 그대로 받아
 * 가계부·운동·체중으로 변환해 저장한다. 전부 한 트랜잭션: 중간에 실패하면 아무것도 남지 않는다.
 */
importRouter.post('/jjanfit', importLimiter, express.json({ limit: IMPORT_BODY_LIMIT }), async (req, res) => {
  const { userId } = getAuth(req);
  const result = await withTransaction((db) => importJjanfit(db, userId, req.body, todayKst(clock.now())));
  res.json(result);
});
