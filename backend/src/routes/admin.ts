import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { apiNotFound, unauthorized } from '../lib/errors.js';
import { clientInfo } from '../lib/http.js';
import { TokenError, verifyAdminToken } from '../lib/tokens.js';
import { parse, parseUuidParam } from '../lib/validate.js';
import { adminLoginLimiter } from '../middleware/rateLimits.js';
import { adminAccount, adminLogin, approveUser, deleteUser, listUsers, overview, resetUserRecords } from '../services/adminService.js';

/**
 * 관리자 API (/api/admin)
 *  - 관리자 계정이 설정돼 있지 않으면 전부 404 (기능이 있다는 것도 드러내지 않는다).
 *  - 설정돼 있어도, 로그인하지 않은 요청과 틀린 로그인에는 없는 주소와 똑같이 404 로 답한다.
 *    (만료된 토큰만 401: 올바른 서명이 있는 토큰이므로 로그인했던 관리자다 → 화면이 다시 로그인하라고 알릴 수 있다)
 *  - 로그인 말고는 관리자 토큰(Authorization: Bearer)이 있어야 한다. 쿠키를 쓰지 않으므로 다른 사이트가 대신 부를 수 없다.
 */
export const adminRouter = Router();

adminRouter.use((_req, _res, next) => {
  if (!adminAccount()) throw apiNotFound();
  next();
});

const loginSchema = z.object({
  email: z.string({ message: '이메일을 입력해 주세요.' }).min(1).max(254),
  password: z.string({ message: '비밀번호를 입력해 주세요.' }).min(1).max(200),
  /** 인증 앱의 6자리 코드 (2단계 인증을 켰을 때) */
  code: z.string().max(12).optional(),
});
/** 지우는 요청: 대상 계정의 이메일을 함께 적는다 */
const targetSchema = z.object({ email: z.string({ message: '대상 계정의 이메일을 적어 주세요.' }).min(1).max(254) });

adminRouter.post('/login', adminLoginLimiter, async (req, res) => {
  const body = parse(loginSchema, req.body);
  res.json(await adminLogin(body.email, body.password, clientInfo(req).ip, body.code));
});

function requireAdmin(req: Request, _res: Response, next: NextFunction) {
  const m = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') ?? '');
  if (!m) throw apiNotFound();
  try {
    verifyAdminToken(m[1]!, adminAccount()!.fingerprint);
  } catch (err) {
    if (err instanceof TokenError && err.expired) throw unauthorized('관리자 로그인이 만료되었습니다.', 'TOKEN_EXPIRED');
    throw apiNotFound();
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
  await deleteUser(parseUuidParam(req.params.id), parse(targetSchema, req.body).email);
  res.json({ deleted: true });
});

/** POST /api/admin/users/:id/reset-records — 계정은 남기고 기록만 모두 지운다 */
adminRouter.post('/users/:id/reset-records', async (req, res) => {
  await resetUserRecords(parseUuidParam(req.params.id), parse(targetSchema, req.body).email);
  res.json({ reset: true });
});
