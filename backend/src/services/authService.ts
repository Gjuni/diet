import crypto from 'node:crypto';
import { config } from '../config.js';
import { pool, query, queryOne, withTransaction, type Db } from '../db.js';
import { badRequest, conflict, HttpError, unauthorized } from '../lib/errors.js';
import { sendPasswordChangedMail, sendTempPasswordMail } from '../lib/mailer.js';
import {
  dummyVerify,
  generateTempPassword,
  hashPassword,
  needsRehash,
  passwordPolicyError,
  verifyPassword,
  type StoredPassword,
} from '../lib/password.js';
import { clock } from '../lib/time.js';
import { signAccessToken, signPasswordChangeToken, hashRefreshToken } from '../lib/tokens.js';
import { pgRefreshTokenRepo } from '../repositories/pgRefreshTokenRepo.js';
import { seedUserDefaults } from './defaults.js';
import { issueRefreshToken, rotateRefreshToken, type ClientInfo } from './refreshTokens.js';

export interface PublicUser {
  id: string;
  email: string;
  nickname: string;
  created_at: Date;
}

interface UserRow extends PublicUser {
  password_hash: Buffer;
  password_salt: Buffer;
  password_algo: string;
  password_iterations: number;
  token_version: number;
  failed_login_count: number;
  locked_until: Date | null;
  deleted_at: Date | null;
  /** pending = 승인 대기 (추천 코드를 넣기 전) */
  status: 'active' | 'pending';
  approval_code: string | null;
}

interface ResetRow {
  id: string;
  temp_password_hash: Buffer;
  salt: Buffer;
  algo: string;
  iterations: number;
}

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  user: PublicUser;
}

/** 가입 결과: 바로 로그인되거나, 승인 대기 상태로 만들어진다 */
export type SignupResult = { kind: 'session'; session: SessionTokens } | { kind: 'approval_required'; user: PublicUser };

export type LoginResult =
  | { kind: 'session'; session: SessionTokens }
  | { kind: 'password_change_required'; passwordChangeToken: string; user: PublicUser };

export type PasswordChangeAuth =
  | { kind: 'session'; userId: string }
  | { kind: 'reset'; userId: string; resetId: string; tokenVersion: number };

export function normalizeEmail(email: string): string {
  return email.normalize('NFKC').trim().toLowerCase();
}

const toPublic = (u: PublicUser): PublicUser => ({ id: u.id, email: u.email, nickname: u.nickname, created_at: u.created_at });

const storedOf = (u: UserRow): StoredPassword => ({
  hash: u.password_hash,
  salt: u.password_salt,
  algo: u.password_algo,
  iterations: u.password_iterations,
});

const invalidCredentials = () =>
  new HttpError(401, 'INVALID_CREDENTIALS', '이메일 또는 비밀번호가 올바르지 않습니다.');

const approvalRequired = () => new HttpError(403, 'APPROVAL_REQUIRED', '관리자의 승인이 필요해요. 관리자에게 받은 추천 코드를 입력해 주세요.');
const approvalCodeInvalid = () => new HttpError(403, 'APPROVAL_CODE_INVALID', '추천 코드가 맞지 않아요. 관리자에게 받은 코드를 다시 확인해 주세요.');

/** 추천 코드: 헷갈리는 글자(0·O, 1·I)를 뺀 6자. 관리자 화면에 보이고, 관리자가 가입한 사람에게 따로 알려 준다 */
const APPROVAL_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function generateApprovalCode(): string {
  return Array.from({ length: 6 }, () => APPROVAL_ALPHABET[crypto.randomInt(APPROVAL_ALPHABET.length)]).join('');
}

const sameCode = (a: string, b: string) => {
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
};

const accountLocked = (until: Date, now: Date) =>
  new HttpError(
    423,
    'ACCOUNT_LOCKED',
    `로그인에 ${config.login.maxFailures}회 연속 실패해 계정이 잠겼습니다. ${Math.max(
      1,
      Math.ceil((until.getTime() - now.getTime()) / 60000),
    )}분 후 다시 시도해 주세요.`,
    { retry_after_sec: Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 1000)) },
  );

function isUniqueViolation(err: unknown, constraint: string): boolean {
  const e = err as { code?: string; constraint?: string };
  return e?.code === '23505' && e.constraint === constraint;
}

function assertPasswordPolicy(password: string) {
  const msg = passwordPolicyError(password);
  if (msg) throw badRequest(msg, 'WEAK_PASSWORD');
}

async function createSession(db: Db, user: UserRow, client: ClientInfo): Promise<SessionTokens> {
  // 로그인 상태를 만드는 곳은 여기 하나다 → 승인 대기 계정은 어떤 길로도 들어올 수 없다
  if (user.status !== 'active') throw approvalRequired();
  const { token } = await issueRefreshToken(
    pgRefreshTokenRepo(db),
    user.id,
    client,
    clock.now(),
    config.refreshTokenTtlDays,
    undefined,
    { maxFamilyDays: config.refreshSessionMaxDays },
  );
  return {
    accessToken: signAccessToken({ userId: user.id, tokenVersion: user.token_version }),
    refreshToken: token,
    user: toPublic(user),
  };
}

/** 로그에 남길 오류 문구에서 이메일 주소를 가린다 (메일 서버의 오류 문구에는 받는 사람 주소가 들어 있곤 한다) */
const maskEmails = (message: string) => message.replace(/[^\s@<>"']+@[^\s@<>"']+/g, '<email>');

// -----------------------------------------------------------------------------
// 회원가입
// -----------------------------------------------------------------------------
export async function signup(
  input: { email: string; password: string; nickname: string },
  client: ClientInfo,
): Promise<SignupResult> {
  const email = normalizeEmail(input.email);
  assertPasswordPolicy(input.password);
  const pw = await hashPassword(input.password, config.passwordIterations);
  // 승인이 필요하면 "승인 대기"로 만들고 추천 코드를 붙여 둔다 (코드는 관리자 화면에서만 보인다)
  const pending = config.signupRequiresApproval;
  try {
    return await withTransaction(async (db): Promise<SignupResult> => {
      const user = await queryOne<UserRow>(
        db,
        `INSERT INTO users (email, password_hash, password_salt, password_algo, password_iterations, nickname, status, approval_code)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [email, pw.hash, pw.salt, pw.algo, pw.iterations, input.nickname.trim(), pending ? 'pending' : 'active', pending ? generateApprovalCode() : null],
      );
      // 가계부·운동 기본 카테고리 (가입과 같은 트랜잭션)
      await seedUserDefaults(db, user!.id);
      if (pending) return { kind: 'approval_required', user: toPublic(user!) };
      return { kind: 'session', session: await createSession(db, user!, client) };
    });
  } catch (err) {
    if (isUniqueViolation(err, 'users_email_key')) throw conflict('이미 가입된 이메일입니다.', 'EMAIL_TAKEN');
    throw err;
  }
}

// -----------------------------------------------------------------------------
// 로그인 (5회 연속 실패 시 15분 잠금)
// -----------------------------------------------------------------------------
export async function login(input: { email: string; password: string; approvalCode?: string }, client: ClientInfo): Promise<LoginResult> {
  const email = normalizeEmail(input.email);
  const now = clock.now();
  const user = await queryOne<UserRow>(pool, `SELECT * FROM users WHERE email = $1 AND deleted_at IS NULL`, [email]);
  if (!user) {
    await dummyVerify(config.passwordIterations);
    throw invalidCredentials();
  }

  // 시도 횟수를 "먼저" 원자적으로 올린다 → 병렬 요청으로 잠금을 우회할 수 없다.
  const attempt = await queryOne<{ failed_login_count: number }>(
    pool,
    `UPDATE users SET failed_login_count = failed_login_count + 1
      WHERE id = $1 AND (locked_until IS NULL OR locked_until <= $2)
      RETURNING failed_login_count`,
    [user.id, now],
  );
  const clearFailures = (db: Db) =>
    query(db, `UPDATE users SET failed_login_count = 0, locked_until = NULL WHERE id = $1`, [user.id]);

  /**
   * 메일로 받은 임시 비밀번호(30분, 1회용)가 맞으면 비밀번호 변경 전용 토큰을 준다.
   * 계정이 잠겨 있어도 받는다: 남이 틀린 비밀번호를 계속 넣어 잠가 두더라도, 주인은 메일로 받은 임시 비밀번호로
   * 들어와 잠금을 풀 수 있어야 한다. 임시 비밀번호는 무작위 14자라 잠금 없이도 맞힐 수 없다.
   */
  const tryTempPassword = async (): Promise<LoginResult | null> => {
    const reset = await queryOne<ResetRow>(
      pool,
      `SELECT id, temp_password_hash, salt, algo, iterations FROM password_resets
        WHERE user_id = $1 AND used_at IS NULL AND invalidated_at IS NULL AND expires_at > $2
        ORDER BY created_at DESC LIMIT 1`,
      [user.id, now],
    );
    if (!reset) return null;
    const ok = await verifyPassword(input.password, { hash: reset.temp_password_hash, salt: reset.salt, algo: reset.algo, iterations: reset.iterations });
    if (!ok) return null;
    await clearFailures(pool);
    return {
      kind: 'password_change_required',
      passwordChangeToken: signPasswordChangeToken({ userId: user.id, tokenVersion: user.token_version, resetId: reset.id }),
      user: toPublic(user),
    };
  };

  if (!attempt) {
    const viaTemp = await tryTempPassword();
    if (viaTemp) return viaTemp;
    throw accountLocked(user.locked_until ?? now, now);
  }

  const lockAccount = async () => {
    const until = new Date(now.getTime() + config.login.lockMinutes * 60_000);
    await query(pool, `UPDATE users SET failed_login_count = 0, locked_until = $2 WHERE id = $1`, [user.id, until]);
    return accountLocked(until, now);
  };
  if (attempt.failed_login_count > config.login.maxFailures) {
    const viaTemp = await tryTempPassword();
    if (viaTemp) return viaTemp;
    throw await lockAccount();
  }

  // 1) 기존 비밀번호
  if (await verifyPassword(input.password, storedOf(user))) {
    // 승인 대기 계정: 관리자에게 받은 추천 코드가 맞아야 들어온다
    let approve = false;
    if (user.status === 'pending') {
      const code = input.approvalCode?.trim().toUpperCase() ?? '';
      if (!code) {
        await clearFailures(pool); // 비밀번호는 맞았다 → 실패로 세지 않는다
        throw approvalRequired();
      }
      if (!user.approval_code || !sameCode(code, user.approval_code)) {
        // 틀린 코드는 실패한 로그인으로 센다 (위에서 이미 올렸다) → 여러 번 틀리면 계정이 잠긴다
        if (attempt.failed_login_count >= config.login.maxFailures) throw await lockAccount();
        throw approvalCodeInvalid();
      }
      approve = true;
    }
    const session = await withTransaction(async (db) => {
      await clearFailures(db);
      if (approve) {
        await query(db, `UPDATE users SET status = 'active', approval_code = NULL, approved_at = $2 WHERE id = $1`, [user.id, now]);
        user.status = 'active';
      }
      if (needsRehash(storedOf(user), config.passwordIterations)) {
        const pw = await hashPassword(input.password, config.passwordIterations);
        await query(
          db,
          `UPDATE users SET password_hash = $2, password_salt = $3, password_algo = $4, password_iterations = $5
            WHERE id = $1`,
          [user.id, pw.hash, pw.salt, pw.algo, pw.iterations],
        );
      }
      // 기존 비밀번호로 로그인했다면 아직 쓰지 않은 임시 비밀번호는 더 이상 필요 없다.
      await query(
        db,
        `UPDATE password_resets SET invalidated_at = $2
          WHERE user_id = $1 AND used_at IS NULL AND invalidated_at IS NULL`,
        [user.id, now],
      );
      return createSession(db, user, client);
    });
    return { kind: 'session', session };
  }

  // 2) 임시 비밀번호 (기존 비밀번호와 별개로 유효, 30분, 1회용)
  const viaTemp = await tryTempPassword();
  if (viaTemp) return viaTemp;

  if (attempt.failed_login_count >= config.login.maxFailures) throw await lockAccount();
  throw invalidCredentials();
}

// -----------------------------------------------------------------------------
// Refresh (rotation + 재사용 탐지)
// -----------------------------------------------------------------------------
export async function refreshSession(presented: string | undefined, client: ClientInfo): Promise<SessionTokens> {
  const expired = () => unauthorized('로그인이 만료되었습니다. 다시 로그인해 주세요.', 'REFRESH_INVALID');
  if (!presented) throw expired();
  const now = clock.now();

  const outcome = await withTransaction(async (db) => {
    const result = await rotateRefreshToken(pgRefreshTokenRepo(db), presented, client, now, config.refreshTokenTtlDays, config.refreshSessionMaxDays);
    if (result.status !== 'rotated') return { result, session: null };
    const user = await queryOne<UserRow>(db, `SELECT * FROM users WHERE id = $1`, [result.record.userId]);
    // 탈퇴한 계정: 트랜잭션을 롤백하고 거부
    if (!user || user.deleted_at) throw expired();
    const session: SessionTokens = {
      accessToken: signAccessToken({ userId: user.id, tokenVersion: user.token_version }),
      refreshToken: result.token,
      user: toPublic(user),
    };
    return { result, session };
  });

  if (outcome.result.status === 'reuse_detected') {
    console.warn(
      `[auth] refresh token 재사용 탐지 → family 폐기 user=${outcome.result.userId} family=${outcome.result.familyId} revoked=${outcome.result.revokedCount}`,
    );
    // 훔친 쪽이 이미 받아 둔 access token(15분)도 바로 못 쓰게 한다.
    // 다른 기기는 영향이 없다: refresh 는 tokenVersion 과 무관하게 새 access token 을 받는다.
    await query(pool, `UPDATE users SET token_version = token_version + 1 WHERE id = $1`, [outcome.result.userId]);
    throw unauthorized('보안을 위해 로그인이 해제되었습니다. 다시 로그인해 주세요.', 'REFRESH_REUSED');
  }
  if (!outcome.session) throw expired();
  return outcome.session;
}

// -----------------------------------------------------------------------------
// 로그아웃
// -----------------------------------------------------------------------------
export async function logout(presented: string | undefined): Promise<void> {
  if (!presented) return;
  await query(
    pool,
    `UPDATE refresh_tokens SET revoked_at = $2, revoked_reason = 'logout'
      WHERE family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = $1)
        AND revoked_at IS NULL`,
    [hashRefreshToken(presented), clock.now()],
  );
}

/** 모든 기기 로그아웃: refresh token 전부 폐기 + tokenVersion 증가(발급된 access token 즉시 무효) */
export async function logoutAll(userId: string): Promise<void> {
  await withTransaction(async (db) => {
    await pgRefreshTokenRepo(db).revokeAllForUser(userId, 'logout_all', clock.now());
    await query(db, `UPDATE users SET token_version = token_version + 1 WHERE id = $1`, [userId]);
  });
}

// -----------------------------------------------------------------------------
// 비밀번호 초기화 (이메일 임시 비밀번호)
// -----------------------------------------------------------------------------

/**
 * 계정 존재 여부와 관계없이 즉시 같은 응답을 주기 위해 실제 처리는 백그라운드로 돌린다.
 * (DB 조회 / PBKDF2 / 메일 발송 시간 차이로 계정 존재 여부가 드러나지 않게)
 */
export function requestPasswordReset(rawEmail: string, ip: string | null): void {
  const email = normalizeEmail(rawEmail);
  void processPasswordReset(email, ip).catch((err: Error) => {
    console.error('[auth] 임시 비밀번호 처리 실패:', maskEmails(err.message));
  });
}

export async function processPasswordReset(email: string, ip: string | null): Promise<'sent' | 'no_user' | 'rate_limited'> {
  const user = await queryOne<{ id: string; email: string; nickname: string }>(
    pool,
    `SELECT id, email, nickname FROM users WHERE email = $1 AND deleted_at IS NULL`,
    [email],
  );
  if (!user) return 'no_user';

  const now = clock.now();
  const hourAgo = new Date(now.getTime() - 60 * 60_000);
  // 한도를 넘은 요청은 비싼 해시 계산 전에 걸러 낸다 (아래 트랜잭션 안에서 한 번 더 확인한다)
  const already = await queryOne<{ n: number }>(pool, `SELECT count(*) AS n FROM password_resets WHERE user_id = $1 AND created_at > $2`, [user.id, hourAgo]);
  if ((already?.n ?? 0) >= config.passwordReset.maxPerHour) {
    console.info('[auth] 임시 비밀번호 요청 한도 초과 (이메일당 1시간 3회)');
    return 'rate_limited';
  }
  const tempPassword = generateTempPassword(14);
  const pw = await hashPassword(tempPassword, config.passwordIterations);

  const created = await withTransaction(async (db) => {
    // 같은 사용자에 대한 동시 요청 직렬화
    await query(db, `SELECT id FROM users WHERE id = $1 FOR UPDATE`, [user.id]);
    const recent = await queryOne<{ n: number }>(
      db,
      `SELECT count(*) AS n FROM password_resets WHERE user_id = $1 AND created_at > $2`,
      [user.id, hourAgo],
    );
    if ((recent?.n ?? 0) >= config.passwordReset.maxPerHour) return false;

    // 새로 발급하면 이전 임시 비밀번호는 무효
    await query(
      db,
      `UPDATE password_resets SET invalidated_at = $2
        WHERE user_id = $1 AND used_at IS NULL AND invalidated_at IS NULL`,
      [user.id, now],
    );
    await query(
      db,
      `INSERT INTO password_resets (user_id, temp_password_hash, salt, algo, iterations, expires_at, request_ip, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::inet, $8)`,
      [
        user.id,
        pw.hash,
        pw.salt,
        pw.algo,
        pw.iterations,
        new Date(now.getTime() + config.passwordReset.ttlMinutes * 60_000),
        ip,
        now,
      ],
    );
    return true;
  });

  if (!created) {
    console.info('[auth] 임시 비밀번호 요청 한도 초과 (이메일당 1시간 3회)');
    return 'rate_limited';
  }
  await sendTempPasswordMail(user.email, user.nickname, tempPassword, config.passwordReset.ttlMinutes);
  return 'sent';
}

// -----------------------------------------------------------------------------
// 비밀번호 변경 (임시 비밀번호 로그인 후 / 로그인 상태에서 일반 변경)
// -----------------------------------------------------------------------------
export async function changePassword(
  auth: PasswordChangeAuth,
  input: { currentPassword?: string; newPassword: string },
  client: ClientInfo,
): Promise<SessionTokens> {
  assertPasswordPolicy(input.newPassword);
  const now = clock.now();
  const user = await queryOne<UserRow>(pool, `SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL`, [auth.userId]);
  if (!user) throw unauthorized();

  if (auth.kind === 'session') {
    if (!input.currentPassword) throw badRequest('현재 비밀번호를 입력해 주세요.');
    if (!(await verifyPassword(input.currentPassword, storedOf(user)))) {
      throw new HttpError(400, 'INVALID_CURRENT_PASSWORD', '현재 비밀번호가 올바르지 않습니다.');
    }
  } else if (user.token_version !== auth.tokenVersion) {
    throw unauthorized('비밀번호 변경 시간이 만료되었습니다. 다시 로그인해 주세요.', 'PASSWORD_CHANGE_TOKEN_INVALID');
  }

  const pw = await hashPassword(input.newPassword, config.passwordIterations);
  const session = await withTransaction(async (db) => {
    if (auth.kind === 'reset') {
      const used = await queryOne(
        db,
        `UPDATE password_resets SET used_at = $3
          WHERE id = $1 AND user_id = $2 AND used_at IS NULL AND invalidated_at IS NULL
          RETURNING id`,
        [auth.resetId, user.id, now],
      );
      if (!used) {
        throw unauthorized(
          '임시 비밀번호가 이미 사용되었거나 무효화되었습니다. 다시 요청해 주세요.',
          'PASSWORD_CHANGE_TOKEN_INVALID',
        );
      }
    }
    await query(
      db,
      `UPDATE password_resets SET invalidated_at = $2
        WHERE user_id = $1 AND used_at IS NULL AND invalidated_at IS NULL`,
      [user.id, now],
    );
    const updated = await queryOne<UserRow>(
      db,
      `UPDATE users
          SET password_hash = $2, password_salt = $3, password_algo = $4, password_iterations = $5,
              token_version = token_version + 1, failed_login_count = 0, locked_until = NULL
        WHERE id = $1 RETURNING *`,
      [user.id, pw.hash, pw.salt, pw.algo, pw.iterations],
    );
    // 기존 refresh token 전부 폐기 → 이 요청 기기에만 새 세션 발급
    await pgRefreshTokenRepo(db).revokeAllForUser(user.id, 'password_changed', now);
    return createSession(db, updated!, client);
  });

  void sendPasswordChangedMail(user.email, user.nickname).catch((err: Error) => {
    console.error('[auth] 비밀번호 변경 알림 메일 실패:', maskEmails(err.message));
  });
  return session;
}

// -----------------------------------------------------------------------------
// 회원 탈퇴 (데이터 삭제)
//  - 개인 기록(식사/체중/운동/가계부/프로필/조정 이력/AI 로그/토큰)은 모두 삭제한다.
//  - users 행은 deleted_at 표시 + 이메일/닉네임/비밀번호를 무작위 값으로 덮어써 개인정보를 남기지 않는다.
// -----------------------------------------------------------------------------
export async function deleteAccount(userId: string, password: string): Promise<void> {
  const user = await queryOne<UserRow>(pool, `SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL`, [userId]);
  if (!user) throw unauthorized();
  if (!(await verifyPassword(password, storedOf(user)))) {
    throw new HttpError(400, 'INVALID_CURRENT_PASSWORD', '비밀번호가 올바르지 않습니다.');
  }
  await withTransaction((db) => closeAccount(db, userId));
}

/** 계정의 기록을 모두 지운다 (식사·운동·가계부·체중·주간 조정·AI 사용 기록·가져오기 이력). 계정과 프로필은 건드리지 않는다 */
export async function purgeUserRecords(db: Db, userId: string): Promise<void> {
  await query(db, `DELETE FROM meals WHERE user_id = $1`, [userId]);
  // 가계부·운동: 참조하는 쪽(기록 → 종목/카테고리)부터 지운다. 세트는 세션과 함께 지워진다(CASCADE).
  await query(db, `DELETE FROM money.records WHERE user_id = $1`, [userId]);
  await query(db, `DELETE FROM money.categories WHERE user_id = $1`, [userId]);
  await query(db, `DELETE FROM workout_sessions WHERE user_id = $1`, [userId]);
  await query(db, `DELETE FROM workout_timers WHERE user_id = $1`, [userId]);
  await query(db, `DELETE FROM workout_summaries WHERE user_id = $1`, [userId]);
  await query(db, `DELETE FROM exercises WHERE user_id = $1`, [userId]);
  await query(db, `DELETE FROM workout_categories WHERE user_id = $1`, [userId]);
  await query(db, `DELETE FROM legacy_imports WHERE user_id = $1`, [userId]);
  await query(db, `DELETE FROM daily_logs WHERE user_id = $1`, [userId]);
  await query(db, `DELETE FROM weekly_calorie_adjustments WHERE user_id = $1`, [userId]);
  await query(db, `DELETE FROM ai_usage_logs WHERE user_id = $1`, [userId]);
  await query(db, `DELETE FROM food_analysis_jobs WHERE user_id = $1`, [userId]);
}

/**
 * 계정을 닫는다: 기록을 모두 지우고, 프로필·로그인 정보를 지우고, 계정 줄은 누구인지 알 수 없게 바꿔 남긴다
 * (이메일은 다시 가입할 수 있게 비워진다). 모든 기기에서 바로 로그아웃된다.
 */
export async function closeAccount(db: Db, userId: string): Promise<void> {
  await purgeUserRecords(db, userId);
  await query(db, `DELETE FROM user_profiles WHERE user_id = $1`, [userId]);
  await query(db, `DELETE FROM password_resets WHERE user_id = $1`, [userId]);
  await query(db, `DELETE FROM refresh_tokens WHERE user_id = $1`, [userId]);
  await query(
    db,
    `UPDATE users
        SET email = 'deleted+' || id::text || '@deleted.invalid',
            nickname = '탈퇴한 사용자',
            password_hash = $2, password_salt = $3,
            token_version = token_version + 1,
            failed_login_count = 0, locked_until = NULL,
            money_enabled = true,
            deleted_at = $4
      WHERE id = $1`,
    [userId, crypto.randomBytes(32), crypto.randomBytes(16), clock.now()],
  );
}
