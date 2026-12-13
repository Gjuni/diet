import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { notFound, unauthorized } from '../lib/errors.js';
import { TokenError, verifyAdminToken } from '../lib/tokens.js';
import { parse, parseUuidParam } from '../lib/validate.js';
import { adminLoginLimiter } from '../middleware/rateLimits.js';
import { adminAccount, adminLogin, approveUser, deleteUser, listUsers, overview, resetUserRecords } from '../services/adminService.js';

/**
 * 관리자 API (/api/admin)
 *  - 관리자 계정이 설정돼 있지 않으면 전부 404 (기능이 있다는 것도 드러내지 않는다).
 *  - 로그인 말고는 관리자 토큰(Authorization: Bearer)이 있어야 한다. 쿠키를 쓰지 않으므로 다른 사이트가 대신 부를 수 없다.
 */
export const adminRouter = Router();

adminRouter.use((_req, _res, next) => {
  if (!adminAccount()) throw notFound();
  next();
});

const loginSchema = z.object({
  email: z.string({ message: '이메일을 입력해 주세요.' }).min(1).max(254),
  password: z.string({ message: '비밀번호를 입력해 주세요.' }).min(1).max(200),
});

adminRouter.post('/login', adminLoginLimiter, async (req, res) => {
  const body = parse(loginSchema, req.body);
  res.json(await adminLogin(body.email, body.password));
});

function requireAdmin(req: Request, _res: Response, next: NextFunction) {
  const m = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') ?? '');
  if (!m) throw unauthorized('관리자 로그인이 필요합니다.');
  try {
    verifyAdminToken(m[1]!, adminAccount()!.fingerprint);
  } catch (err) {
    if (err instanceof TokenError && err.expired) throw unauthorized('관리자 로그인이 만료되었습니다.', 'TOKEN_EXPIRED');
    throw unauthorized('관리자 로그인이 필요합니다.', 'TOKEN_INVALID');
  }
  next();
}
adminRouter.use(requireAdmin);

/** GET /api/admin/overview — 서버 여유 공간·메모리, DB 크기, 계정 수, AI 사용량 */
adminRouter.get('/overview', async (_req, res) => {
  res.json(await overview());
});

/** GET /api/admin/users — 가입한 계정 (최근 가입 순) */
adminRouter.get('/users', async (_req, res) => {
  res.json({ users: await listUsers() });
});

/** POST /api/admin/users/:id/approve — 승인 대기 계정을 활성으로 (그 뒤로 로그인할 수 있다) */
adminRouter.post('/users/:id/approve', async (req, res) => {
  await approveUser(parseUuidParam(req.params.id));
  res.json({ approved: true });
});

/** DELETE /api/admin/users/:id — 계정 삭제. 그 계정의 기록을 모두 지운다 (되돌릴 수 없다) */
adminRouter.delete('/users/:id', async (req, res) => {
  await deleteUser(parseUuidParam(req.params.id));
  res.json({ deleted: true });
});

/** POST /api/admin/users/:id/reset-records — 계정은 남기고 기록만 모두 지운다 */
adminRouter.post('/users/:id/reset-records', async (req, res) => {
  await resetUserRecords(parseUuidParam(req.params.id));
  res.json({ reset: true });
});
