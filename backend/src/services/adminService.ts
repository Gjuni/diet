import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.js';
import { pool, query, queryOne, withTransaction } from '../db.js';
import { apiNotFound, badRequest, notFound } from '../lib/errors.js';
import { parseStoredPassword, verifyPassword, type StoredPassword } from '../lib/password.js';
import { addDays, clock, todayKst } from '../lib/time.js';
import { signAdminToken } from '../lib/tokens.js';
import { verifyTotp } from '../lib/totp.js';
import { closeAccount, purgeUserRecords } from './authService.js';
import { seedUserDefaults } from './defaults.js';
import { paidStatus } from './foodAi.js';
import { keyFingerprint, quotaDayKey } from './geminiKeyPool.js';
import { getLabelVerifier } from './verifyLabel.js';

/**
 * 관리자 (/admin)
 *  - 관리자 계정은 DB 에 없다. 이메일과 비밀번호 해시를 환경변수(ADMIN_EMAIL, ADMIN_PASSWORD_HASH)로만 둔다.
 *  - 로그인에 실패하면(틀린 값, 잠김, 토큰 없음) 없는 주소와 똑같이 404 로 답한다 → 관리자 기능이 있다는 것을 밖에서 알 수 없다.
 *  - ADMIN_TOTP_SECRET 을 넣으면 인증 앱의 6자리 코드도 있어야 한다 (2단계 인증).
 *  - 로그인하면 관리자 전용 토큰(1시간)을 준다. 일반 계정의 토큰과 키가 달라 서로 바꿔 쓸 수 없다.
 *  - 볼 수 있는 것: 가입한 계정(활성 / 승인 대기), 서버 여유 공간·메모리·DB 크기, AI 사용량.
 *  - 할 수 있는 것: 가입 승인(활성으로), 계정 삭제(기록까지 모두), 기록만 지우기.
 */

interface AdminAccount {
  email: string;
  stored: StoredPassword;
  /** 지금 설정의 지문 (비밀번호를 바꾸면 달라져 이전 토큰이 무효가 된다) */
  fingerprint: string;
}

let cached: { key: string; account: AdminAccount | null } | null = null;

/** 설정된 관리자 계정. 이메일이나 해시가 없거나 해시 형식이 틀리면 null → 관리자 기능이 꺼진다 */
export function adminAccount(): AdminAccount | null {
  const { email, passwordHash } = config.admin;
  const key = `${email}\n${passwordHash}`;
  if (cached?.key === key) return cached.account;
  const stored = email && passwordHash ? parseStoredPassword(passwordHash) : null;
  if (email && passwordHash && !stored) console.warn('[admin] ADMIN_PASSWORD_HASH 형식이 올바르지 않아 관리자 기능을 끕니다 (npm run admin:hash 로 다시 만드세요).');
  const account = stored ? { email, stored, fingerprint: crypto.createHash('sha256').update(key).digest('hex').slice(0, 16) } : null;
  cached = { key, account };
  return account;
}

// 로그인 잠금: 같은 접속 IP 에서 연속으로 5번 틀리면 그 IP 만 15분 동안 받지 않는다 (서버를 다시 시작하면 풀린다).
// 서버 전체를 하나로 잠그면 누구든 15분마다 5번 틀려서 관리자가 로그인하지 못하게 만들 수 있다.
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60_000;
const MAX_GUARDS = 1_000;
const guards = new Map<string, { failures: number; lockedUntil: number }>();
/** 마지막으로 받은 인증 코드의 시간 칸 (같은 코드를 다시 쓰지 못하게) */
let lastTotpCounter = 0;

export function __resetAdminGuardForTests() {
  guards.clear();
  lastTotpCounter = 0;
}

function guardOf(ip: string) {
  let g = guards.get(ip);
  if (!g) {
    // 주소를 바꿔 가며 두드려도 표가 끝없이 커지지 않게, 가장 오래된 것부터 버린다
    if (guards.size >= MAX_GUARDS) guards.delete(guards.keys().next().value as string);
    g = { failures: 0, lockedUntil: 0 };
    guards.set(ip, g);
  }
  return g;
}

const sameText = (a: string, b: string) => {
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
};

export async function adminLogin(email: string, password: string, ip: string | null, code?: string): Promise<{ token: string; expires_in: number }> {
  const admin = adminAccount();
  if (!admin) throw apiNotFound();
  const now = clock.now().getTime();
  const guard = guardOf(ip ?? '');
  // 잠겨 있을 때도, 틀렸을 때도 답은 같다 (없는 주소와 같은 404)
  if (now < guard.lockedUntil) throw apiNotFound();
  // 이메일이 틀려도 비밀번호 계산은 한다 → 걸리는 시간으로 이메일이 맞는지 알 수 없다
  const emailOk = sameText(email.trim().toLowerCase(), admin.email);
  const passwordOk = await verifyPassword(password, admin.stored);
  const counter = config.admin.totpSecret ? verifyTotp(config.admin.totpSecret, code ?? '', now) : null;
  const codeOk = !config.admin.totpSecret || (counter !== null && counter > lastTotpCounter);
  if (!emailOk || !passwordOk || !codeOk) {
    guard.failures += 1;
    if (guard.failures >= MAX_FAILURES) {
      guard.failures = 0;
      guard.lockedUntil = now + LOCK_MS;
      console.warn('[admin] 로그인 연속 실패 → 그 접속 IP 를 15분 잠금');
    }
    throw apiNotFound();
  }
  guards.delete(ip ?? '');
  if (counter !== null) lastTotpCounter = counter;
  console.info('[admin] 로그인');
  return { token: signAdminToken(admin.fingerprint), expires_in: config.admin.sessionTtlSec };
}

// -----------------------------------------------------------------------------
// 계정
// -----------------------------------------------------------------------------
export interface AdminUserRow {
  id: string;
  email: string;
  nickname: string;
  created_at: Date;
  /** active = 활성, pending = 승인 대기 (관리자가 활성으로 바꿔야 로그인할 수 있다) */
  status: 'active' | 'pending';
  locked_until: Date | null;
  has_profile: boolean;
  meals: number;
  workout_sessions: number;
  money_records: number;
  /** 마지막으로 기록한 날 (식사·운동·가계부·체중 중 가장 늦은 날) */
  last_record_date: string | null;
  /** 마지막으로 접속한 때 (로그인 유지 토큰을 마지막으로 쓴 때) */
  last_seen_at: Date | null;
  ai_today: number;
  ai_total: number;
}

export async function listUsers(): Promise<AdminUserRow[]> {
  return query<AdminUserRow>(
    pool,
    `SELECT u.id, u.email, u.nickname, u.created_at, u.status,
            (SELECT max(f.locked_until) FROM login_failures f WHERE f.user_id = u.id AND f.locked_until > now()) AS locked_until,
            (p.user_id IS NOT NULL) AS has_profile,
            (SELECT count(*)::int FROM meals m WHERE m.user_id = u.id) AS meals,
            (SELECT count(*)::int FROM workout_sessions w WHERE w.user_id = u.id) AS workout_sessions,
            (SELECT count(*)::int FROM money.records r WHERE r.user_id = u.id) AS money_records,
            (SELECT max(d) FROM (
               SELECT max(local_date) AS d FROM meals WHERE user_id = u.id
               UNION ALL SELECT max(local_date) FROM workout_sessions WHERE user_id = u.id
               UNION ALL SELECT max(local_date) FROM money.records WHERE user_id = u.id
               UNION ALL SELECT max(local_date) FROM daily_logs WHERE user_id = u.id
             ) x) AS last_record_date,
            (SELECT max(coalesce(t.last_used_at, t.created_at)) FROM refresh_tokens t WHERE t.user_id = u.id) AS last_seen_at,
            (SELECT count(*)::int FROM ai_usage_logs a WHERE a.user_id = u.id AND a.local_date = $1) AS ai_today,
            (SELECT count(*)::int FROM ai_usage_logs a WHERE a.user_id = u.id) AS ai_total
       FROM users u
       LEFT JOIN user_profiles p ON p.user_id = u.id
      WHERE u.deleted_at IS NULL
      ORDER BY (u.status = 'pending') DESC, u.created_at DESC`,
    [todayKst(clock.now())],
  );
}

async function assertUserExists(userId: string): Promise<void> {
  const row = await queryOne<{ id: string }>(pool, `SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL`, [userId]);
  if (!row) throw notFound('계정을 찾을 수 없습니다.');
}

/** 승인: 승인 대기 계정을 활성으로 바꾼다. 그 뒤로 그 사람은 로그인할 수 있다 */
export async function approveUser(userId: string): Promise<void> {
  await assertUserExists(userId);
  await withTransaction(async (db) => {
    const approved = await queryOne(db, `UPDATE users SET status = 'active', approved_at = $2 WHERE id = $1 AND status = 'pending' RETURNING id`, [userId, clock.now()]);
    // 가계부·운동 기본 카테고리는 승인할 때 만든다 (승인 대기 계정에는 아무것도 만들어 두지 않는다)
    if (approved) await seedUserDefaults(db, userId);
  });
  console.info(`[admin] 가입 승인 user=${userId}`);
}

/** 지우는 요청에는 대상 계정의 이메일을 함께 적는다: 다른 계정을 잘못 지우는 실수와, 토큰만으로 아무 계정이나 지우는 일을 줄인다 */
async function assertTargetEmail(userId: string, email: string): Promise<void> {
  const row = await queryOne<{ email: string }>(pool, `SELECT email FROM users WHERE id = $1 AND deleted_at IS NULL`, [userId]);
  if (!row) throw notFound('계정을 찾을 수 없습니다.');
  if (row.email !== email.normalize('NFKC').trim().toLowerCase()) throw badRequest('대상 계정의 이메일이 맞지 않습니다.', 'EMAIL_MISMATCH');
}

/** 계정 삭제: 그 계정의 기록을 모두 지우고 계정을 닫는다. 되돌릴 수 없다 */
export async function deleteUser(userId: string, email: string): Promise<void> {
  await assertTargetEmail(userId, email);
  await withTransaction((db) => closeAccount(db, userId));
  console.info(`[admin] 계정 삭제 user=${userId}`);
}

/** 기록만 지우기: 계정·프로필(목표 칼로리 등)은 남기고 식사·운동·가계부·체중 기록을 모두 지운다. 기본 카테고리는 다시 만든다 */
export async function resetUserRecords(userId: string, email: string): Promise<void> {
  await assertTargetEmail(userId, email);
  await withTransaction(async (db) => {
    await purgeUserRecords(db, userId);
    await seedUserDefaults(db, userId);
  });
  console.info(`[admin] 기록 삭제 user=${userId}`);
}

// -----------------------------------------------------------------------------
// 서버 · DB · AI 사용량
// -----------------------------------------------------------------------------
const startedAt = Date.now();

/** 쓸 수 있는 메모리. 리눅스의 "free" 는 캐시를 뺀 값이라 실제보다 훨씬 작게 보인다 → MemAvailable 을 쓴다 */
function availableMemory(): number {
  try {
    const m = /^MemAvailable:\s+(\d+)\s*kB/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    if (m) return Number(m[1]) * 1024;
  } catch {
    // 리눅스가 아니면 없다
  }
  return os.freemem();
}

async function diskOf(dir: string): Promise<{ total_bytes: number; free_bytes: number } | null> {
  try {
    const root = path.parse(path.resolve(dir)).root || '/';
    const s = await fs.promises.statfs(root);
    return { total_bytes: s.blocks * s.bsize, free_bytes: s.bavail * s.bsize };
  } catch {
    return null;
  }
}

/** 실패해도(권한, 내장 개발용 DB) 화면 전체가 깨지지 않게 null 로 돌려준다 */
async function tryQuery<T extends object>(sql: string, params: unknown[] = []): Promise<T[] | null> {
  try {
    return await query<T>(pool, sql, params);
  } catch {
    return null;
  }
}

const KIND_LABEL: Record<string, string> = {
  analyze: '사진 분석',
  weekly: '주간 조정',
  coach_target: '목표 추천',
  coach_meal: '끼니 피드백',
  coach_workout: '운동 정리',
  money_scan: '가계부 사진',
};

export async function overview() {
  const now = clock.now();
  const today = todayKst(now);
  const weekAgo = addDays(today, -6);

  const [disk, dbSize, tables, counts, users, byKind, daily, errors, topUsers, keyRows, verifyRows, verifyCalls] = await Promise.all([
    diskOf(process.cwd()),
    tryQuery<{ bytes: number }>(`SELECT pg_database_size(current_database()) AS bytes`),
    tryQuery<{ name: string; bytes: number }>(
      `SELECT c.relname AS name, pg_total_relation_size(c.oid) AS bytes
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'r' AND n.nspname IN ('public', 'money')
        ORDER BY 2 DESC LIMIT 6`,
    ),
    queryOne<{ meals: number; meal_items: number; workout_sessions: number; money_records: number; daily_logs: number }>(
      pool,
      `SELECT (SELECT count(*)::int FROM meals) AS meals,
              (SELECT count(*)::int FROM meal_items) AS meal_items,
              (SELECT count(*)::int FROM workout_sessions) AS workout_sessions,
              (SELECT count(*)::int FROM money.records) AS money_records,
              (SELECT count(*)::int FROM daily_logs) AS daily_logs`,
    ),
    queryOne<{ total: number; pending: number; new_7d: number; closed: number }>(
      pool,
      `SELECT count(*) FILTER (WHERE deleted_at IS NULL)::int AS total,
              count(*) FILTER (WHERE deleted_at IS NULL AND status = 'pending')::int AS pending,
              count(*) FILTER (WHERE deleted_at IS NULL AND created_at >= $1::timestamptz - interval '7 days')::int AS new_7d,
              count(*) FILTER (WHERE deleted_at IS NOT NULL)::int AS closed
         FROM users`,
      [now],
    ),
    query<{ kind: string; requests: number; succeeded: number; tokens_in: number; tokens_out: number; avg_latency_ms: number | null }>(
      pool,
      `SELECT kind, count(*)::int AS requests, count(*) FILTER (WHERE success)::int AS succeeded,
              coalesce(sum(tokens_in), 0)::int AS tokens_in, coalesce(sum(tokens_out), 0)::int AS tokens_out,
              round(avg(latency_ms))::int AS avg_latency_ms
         FROM ai_usage_logs WHERE local_date = $1 GROUP BY kind ORDER BY 2 DESC`,
      [today],
    ),
    query<{ date: string; requests: number }>(
      pool,
      `SELECT local_date AS date, count(*)::int AS requests
         FROM ai_usage_logs WHERE local_date BETWEEN $1 AND $2 GROUP BY local_date ORDER BY local_date`,
      [weekAgo, today],
    ),
    query<{ at: Date; kind: string; error_code: string | null }>(
      pool,
      `SELECT created_at AS at, kind, error_code FROM ai_usage_logs WHERE NOT success ORDER BY created_at DESC LIMIT 8`,
    ),
    query<{ email: string; requests: number }>(
      pool,
      `SELECT u.email, count(*)::int AS requests
         FROM ai_usage_logs a JOIN users u ON u.id = a.user_id
        WHERE a.local_date = $1 GROUP BY u.email ORDER BY 2 DESC LIMIT 5`,
      [today],
    ),
    query<{ key_id: string; requests: number; successes: number; rate_limited: number; failures: number; daily_exhausted_at: Date | null }>(
      pool,
      `SELECT key_id, requests, successes, rate_limited, failures, daily_exhausted_at
         FROM gemini_key_usage WHERE usage_date = $1`,
      [quotaDayKey(now.getTime(), config.gemini.quotaTimeZone)],
    ),
    // 영양성분을 읽은 분석이 어떻게 확정됐는지 (오늘). verify_by 가 없는 것은 그것을 기록하기 전의 분석이다
    query<{ verify: string; verify_by: 'model' | 'server' | null; n: number }>(
      pool,
      `SELECT verify, verify_by, count(*)::int AS n FROM food_analysis_jobs
        WHERE local_date = $1 AND status = 'succeeded' AND verify IS NOT NULL GROUP BY verify, verify_by`,
      [today],
    ),
    // 오늘 검증 모델을 부른 횟수: 작업마다 남긴 기록을 더한다 (서버를 다시 시작해도 남는다)
    queryOne<{ calls: number; failed: number }>(
      pool,
      `SELECT coalesce(sum(verify_calls), 0)::int AS calls, coalesce(sum(verify_failed), 0)::int AS failed FROM food_analysis_jobs WHERE local_date = $1`,
      [today],
    ),
  ]);
  const verifier = getLabelVerifier().status();
  const verifiedBy = (by: 'model' | 'server' | null) => {
    const rows = verifyRows.filter((r) => r.verify_by === by);
    const n = (...kinds: string[]) => rows.filter((r) => kinds.includes(r.verify)).reduce((s, r) => s + r.n, 0);
    return {
      total: rows.reduce((s, r) => s + r.n, 0),
      ok: n('ok'),
      by_evidence: n('resolved_by_evidence'),
      by_closeup: n('resolved_by_closeup', 'resolved_by_gemini'),
      unresolved: n('unresolved'),
    };
  };

  // 키는 지문(앞 12자리)으로만 기록돼 있다 → 설정의 몇 번째 키인지 맞춰 이름을 붙인다. 키 자체는 내보내지 않는다
  const pools: Array<[string, string[]]> = [
    ['사진 분석', config.gemini.apiKeys],
    ['코치', config.gemini.coach.apiKeys],
    ['가계부', config.gemini.money.apiKeys],
  ];
  const geminiKeys = pools.flatMap(([label, list]) =>
    list.map((k, i) => {
      const row = keyRows.find((r) => r.key_id === keyFingerprint(k));
      return {
        name: `${label} 키 ${i + 1}`,
        requests: row?.requests ?? 0,
        successes: row?.successes ?? 0,
        rate_limited: row?.rate_limited ?? 0,
        failures: row?.failures ?? 0,
        /** 오늘 무료 한도를 다 쓴 키 */
        exhausted: Boolean(row?.daily_exhausted_at),
      };
    }),
  );

  // 음식 분석의 유료 모델: 같은 표에 지문으로 기록된다. 크레딧이 없거나 키가 잘못돼 건너뛰는 중이면 그 이유를 함께 보여 준다
  const PAID_NAME = { openai: '음식 ChatGPT', anthropic: '음식 Claude' } as const;
  const PAID_NOTE: Record<string, string> = { credit: '크레딧 없음', invalid_key: '키 오류', no_model: '모델 없음', rate_limited: '잠시 쉼' };
  const keys = [
    ...paidStatus().map((p) => {
      const row = keyRows.find((r) => r.key_id === p.keyId);
      return {
        name: `${PAID_NAME[p.provider]} (${p.model})`,
        requests: row?.requests ?? 0,
        successes: row?.successes ?? 0,
        rate_limited: row?.rate_limited ?? 0,
        failures: row?.failures ?? 0,
        exhausted: false,
        note: p.blocked ? (PAID_NOTE[p.blocked] ?? null) : null,
      };
    }),
    ...geminiKeys,
  ];

  const days: Array<{ date: string; requests: number }> = [];
  for (let d = weekAgo; d <= today; d = addDays(d, 1)) days.push(daily.find((x) => x.date === d) ?? { date: d, requests: 0 });

  return {
    generated_at: now,
    server: {
      env: config.nodeEnv,
      node: process.version,
      cpu_count: os.cpus().length,
      load_avg: os.loadavg().map((v) => Math.round(v * 100) / 100),
      /** 서버(운영체제)가 켜진 뒤 지난 시간 / 백엔드가 시작된 뒤 지난 시간 */
      uptime_sec: Math.round(os.uptime()),
      app_uptime_sec: Math.round((Date.now() - startedAt) / 1000),
      memory: { total_bytes: os.totalmem(), available_bytes: availableMemory(), app_bytes: process.memoryUsage().rss },
      disk,
    },
    db: {
      size_bytes: dbSize?.[0]?.bytes ?? null,
      largest_tables: tables ?? [],
      counts: counts ?? { meals: 0, meal_items: 0, workout_sessions: 0, money_records: 0, daily_logs: 0 },
    },
    users: {
      ...(users ?? { total: 0, pending: 0, new_7d: 0, closed: 0 }),
      signup_requires_approval: config.signupRequiresApproval,
      /** 승인 대기 계정이 상한에 닿아 가입을 받지 않는 중 */
      signup_paused: config.signupRequiresApproval && (users?.pending ?? 0) >= config.signupPendingLimit,
    },
    ai: {
      /** 사용자 한 명이 하루에 쓸 수 있는 횟수 */
      limits_per_user: {
        analyze: config.analyzeDailyLimit,
        coach_target: config.gemini.coach.targetAdviceDailyLimit,
        coach_meal: config.gemini.coach.mealFeedbackDailyLimit,
        coach_workout: config.gemini.coach.workoutSummaryDailyLimit,
        money_scan: config.gemini.money.dailyLimit,
      },
      by_kind_today: byKind.map(({ succeeded, ...k }) => ({ ...k, label: KIND_LABEL[k.kind] ?? k.kind, failed: k.requests - succeeded })),
      last_7_days: days,
      keys,
      recent_failures: errors.map((e) => ({ at: e.at, label: KIND_LABEL[e.kind] ?? e.kind, error_code: e.error_code })),
      top_users_today: topUsers,
      /**
       * 영양성분 검증: 지금 방식(model = 다른 모델로 대조, gemini_only = Gemini 만으로)과 검증 모델, 오늘 부른 횟수,
       * 오늘의 표 사진을 "검증 모델과 대조한 것 / 서버 검산만 한 것(메뉴 목록 등)"으로 나눈 확정 방식
       */
      label_verify: {
        configured: verifier.configured,
        mode: verifier.mode,
        fixed: verifier.fixed,
        reason: verifier.reason,
        changed_at: verifier.changed_at,
        model: verifier.model,
        paused_until: verifier.paused_until,
        calls_today: verifyCalls ?? { calls: 0, failed: 0 },
        labels_today: { compared: verifiedBy('model'), server_only: verifiedBy('server'), unrecorded: verifiedBy(null).total },
      },
    },
  };
}
