import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** backend/ 디렉터리 (src/config.ts 와 dist/config.js 양쪽에서 동일하게 계산된다) */
export const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

if (!process.env.SKIP_DOTENV) {
  try {
    process.loadEnvFile(path.join(BACKEND_ROOT, '.env'));
  } catch {
    // .env 가 없으면 실제 환경변수만 사용한다.
  }
}

function str(name: string, fallback = ''): string {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

function int(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`환경변수 ${name} 는 정수여야 합니다: ${v}`);
  return n;
}

/** 0~2 사이의 소수 (AI 온도 같은 값) */
function unitFloat(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 2) throw new Error(`환경변수 ${name} 는 0~2 사이의 숫자여야 합니다.`);
  return n;
}

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

const nodeEnv = str('NODE_ENV', 'development');
const isProduction = nodeEnv === 'production';

function jwtSecret(): string {
  const v = str('JWT_SECRET');
  // 예시 파일(.env.example)의 값은 저장소에 공개돼 있다 → 그대로 쓰면 누구나 로그인 토큰을 만들 수 있다
  if (isProduction && /change-me/i.test(v)) {
    throw new Error('JWT_SECRET 이 예시 값 그대로입니다. 무작위 값으로 바꿔 주세요 (production).');
  }
  if (v.length >= 32) return v;
  if (isProduction) {
    throw new Error('JWT_SECRET 은 32자 이상이어야 합니다 (production).');
  }
  console.warn('[config] JWT_SECRET 이 없거나 짧아 임시 키를 생성합니다. 서버 재시작 시 로그인이 풀립니다.');
  return crypto.randomBytes(48).toString('base64url');
}

function float(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`환경변수 ${name} 는 숫자여야 합니다: ${v}`);
  return n;
}

const splitKeys = (raw: string): string[] => [...new Set(raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];

/** GEMINI_API_KEYS(쉼표/줄바꿈 구분) + GEMINI_API_KEY(단일, 하위 호환) → 중복 제거 */
function geminiKeys(): string[] {
  return splitKeys([str('GEMINI_API_KEYS'), str('GEMINI_API_KEY')].join(','));
}

function trustProxy(): boolean | number | string {
  const v = str('TRUST_PROXY', 'loopback');
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

export const config = {
  nodeEnv,
  isProduction,
  isTest: nodeEnv === 'test',
  port: int('PORT', 4000),
  /**
   * 서버가 듣는 주소. 운영에서는 같은 서버의 Nginx 만 접속하므로 127.0.0.1 이 기본이다
   * (방화벽이 잘못 열려도 4000 번으로 직접 들어와 X-Forwarded-For 를 속여 요청 제한을 피하지 못한다).
   * 개발에서는 비워 두어 모든 주소에서 듣는다.
   */
  listenHost: str('LISTEN_HOST', isProduction ? '127.0.0.1' : ''),

  databaseUrl: str('DATABASE_URL', 'postgres://jjanfit_app:jjanfit@127.0.0.1:5432/jjanfit'),
  pgPoolMax: int('PG_POOL_MAX', 10),

  jwtSecret: jwtSecret(),
  accessTokenTtlSec: int('ACCESS_TOKEN_TTL_SEC', 15 * 60),
  /**
   * 가입 승인. true 면 새 계정은 "승인 대기"로 만들어지고, 관리자 화면에 보이는 추천 코드를 넣어야 로그인된다.
   * (서버 메모리가 작아 쓰는 사람을 관리자가 정한다)
   */
  signupRequiresApproval: bool('SIGNUP_REQUIRES_APPROVAL', true),
  /**
   * 관리자(/admin). 일반 계정과 별개이고 DB 에 없다 — 이메일과 비밀번호 해시를 환경변수로만 둔다.
   * 둘 중 하나라도 비어 있으면 관리자 기능은 꺼진다(관리자 API 가 404).
   * 해시 만들기: `npm run admin:hash`  (비밀번호 자체는 적지 않는다)
   */
  admin: {
    email: str('ADMIN_EMAIL').trim().toLowerCase(),
    passwordHash: str('ADMIN_PASSWORD_HASH').trim(),
    /** 관리자 로그인 유지 시간. 화면을 새로 고치면 다시 로그인한다(토큰을 저장하지 않는다) */
    sessionTtlSec: int('ADMIN_SESSION_TTL_SEC', 60 * 60),
  },
  refreshTokenTtlDays: int('REFRESH_TOKEN_TTL_DAYS', 30),
  /** 한 번 로그인한 세션(기기)을 갱신으로 이어 갈 수 있는 최대 기간. 지나면 다시 로그인해야 한다 */
  refreshSessionMaxDays: int('REFRESH_SESSION_MAX_DAYS', 90),
  passwordChangeTokenTtlSec: int('PASSWORD_CHANGE_TOKEN_TTL_SEC', 10 * 60),
  /** PBKDF2 반복 횟수. 600,000 미만으로는 내려가지 않는다. 올리면 다음 로그인 때 자동 재해시. */
  passwordIterations: Math.max(600_000, int('PASSWORD_ITERATIONS', 600_000)),

  cookieSecure: bool('COOKIE_SECURE', true),
  corsOrigins: str('CORS_ORIGIN')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  trustProxy: trustProxy(),

  gemini: {
    /** 키 풀 (여러 개면 rotation / failover). 로그에는 키 원문 대신 지문만 남긴다. */
    apiKeys: geminiKeys(),
    /**
     * 사진 1장을 몇 초 안에 읽어야 하므로 가벼운 모델 + 낮은 추론이 기본값이다.
     * (2026-12 측정: flash-lite 1.4~3.8초, flash 계열 21~48초에 503 이 섞여 30초 제한을 넘겼다)
     */
    model: str('GEMINI_MODEL', 'gemini-3.5-flash-lite'),
    thinkingLevel: str('GEMINI_THINKING_LEVEL', 'low'),
    /**
     * 음식 사진의 100g당 영양값을 식약처 자료(data/foods.json)에서 찾아 넣을지. false 면 AI 추정값만 쓴다.
     */
    foodDbLookup: bool('FOOD_DB_LOOKUP', true),
    /**
     * 사진 분석의 온도. 0 = 같은 사진이면 같은 답: 영양성분표는 적힌 숫자를 그대로 읽어야 하므로 무작위성을 없앤다.
     * (사진이 표인지 음식인지는 보내기 전에 알 수 없어서 사진 분석 전체에 적용한다)
     */
    temperature: unitFloat('GEMINI_TEMPERATURE', 0),
    /** 사진 분석 1건의 전체 제한 시간 (failover/hedging 포함) */
    timeoutMs: int('GEMINI_TIMEOUT_MS', 30_000),
    /** 주간 조정(배치) 1명당 제한 시간 */
    batchTimeoutMs: int('GEMINI_BATCH_TIMEOUT_MS', 90_000),
    apiBase: str('GEMINI_API_BASE', 'https://generativelanguage.googleapis.com/v1beta'),
    maxOutputTokens: int('GEMINI_MAX_OUTPUT_TOKENS', 8192),
    /**
     * 이미지 해상도 레벨: MEDIA_RESOLUTION_LOW(280토큰) / MEDIUM(560) / HIGH(1120). 비우면 모델 기본값(1120).
     * TPM 이 병목이면 MEDIUM 으로 이미지 토큰을 절반으로 줄일 수 있다. 모델이 거부하면 자동으로 빼고 재시도한다.
     */
    mediaResolution: str('GEMINI_MEDIA_RESOLUTION'),

    /** 스트리밍(SSE)으로 받아 끊김/정체를 감지한다 */
    stream: bool('GEMINI_STREAM', true),
    /** 추론 요약(thought summary)도 스트리밍 받아 "추론 중" heartbeat 로 사용 */
    streamThoughts: bool('GEMINI_STREAM_THOUGHTS', true),
    /** 이 시간 동안 스트림에 아무 데이터가 없으면 정체로 보고 다른 키로 재시도 */
    stallTimeoutMs: int('GEMINI_STALL_TIMEOUT_MS', 15_000),
    /**
     * 첫 데이터가 올 때까지 기다리는 시간. Gemini 는 답을 다 만든 뒤에야 첫 바이트를 보내는 일이 많아서,
     * 여기서 일찍 끊으면 느리지만 멀쩡한 요청을 버리고 처음부터 다시 기다리게 된다. 느린 첫 응답은 hedging 으로 대비한다.
     */
    firstByteTimeoutMs: int('GEMINI_FIRST_BYTE_TIMEOUT_MS', 25_000),
    /** 첫 응답이 이 시간 안에 없으면 다른 키로 병렬 요청(hedging). 0 = 끔 */
    hedgeAfterMs: int('GEMINI_HEDGE_AFTER_MS', 5_000),
    /** 키 풀 전체의 남은 일일 예산이 이 비율 이상일 때만 hedging (RPD 를 알 때) */
    hedgeMinBudgetRatio: float('GEMINI_HEDGE_MIN_BUDGET_RATIO', 0.5),
    /**
     * 키당 한도 (AI Studio > Rate limits 에서 모델별 값을 확인해 넣으면 429 없이 선제적으로 분산한다).
     * 0 = 모름 → 429 응답으로 한도를 학습한다.
     */
    rpmPerKey: int('GEMINI_RPM_PER_KEY', 0),
    tpmPerKey: int('GEMINI_TPM_PER_KEY', 0),
    rpdPerKey: int('GEMINI_RPD_PER_KEY', 0),
    maxConcurrencyPerKey: int('GEMINI_MAX_CONCURRENCY_PER_KEY', 4),
    /** 모든 키가 바쁠 때 사용자 요청이 대기열에서 기다리는 최대 시간 (전체 제한 시간 안에서) */
    queueWaitMs: int('GEMINI_QUEUE_WAIT_MS', 12_000),
    /** 대기열 최대 길이 (초과 시 즉시 "잠시 후 다시" 응답 → 대기 중인 이미지 버퍼로 메모리가 차지 않게) */
    maxQueue: int('GEMINI_MAX_QUEUE', 100),
    /** 배치(주간 조정)는 키별 일일 한도의 이 비율을 사용자 요청용으로 남겨둔다 */
    batchReserveRatio: float('GEMINI_BATCH_RESERVE_RATIO', 0.2),
    /** 무료 티어 일일 쿼터 리셋 기준 타임존 (Google: 태평양 시간 자정) */
    quotaTimeZone: str('GEMINI_QUOTA_TZ', 'America/Los_Angeles'),

    /**
     * 코치: 목표 칼로리 추천, 식단 피드백, 주간 조정. 사진 분석과 키를 따로 쓴다
     * (코치가 한도를 다 써도 사진 분석은 멈추지 않고, 그 반대도 같다). 키가 없으면 사진 분석용 키 풀을 같이 쓴다.
     */
    coach: {
      apiKeys: splitKeys(str('GEMINI_COACH_API_KEYS')),
      /** 2026-12 측정(추론 high): flash-lite 약 4초 / 3.8-flash 42초 / 3.5·3.6-flash 2분 넘게 무응답 / pro 는 무료 한도 없음 */
      model: str('GEMINI_COACH_MODEL', 'gemini-3.5-flash-lite'),
      thinkingLevel: str('GEMINI_COACH_THINKING_LEVEL', 'high'),
      /** 코치(추천·피드백·주간 조정)의 온도. 낮을수록 입력에 없는 말을 덜 지어낸다 */
      temperature: unitFloat('GEMINI_COACH_TEMPERATURE', 0.2),
      maxOutputTokens: int('GEMINI_COACH_MAX_OUTPUT_TOKENS', 8192),
      /** 화면에서 기다리는 요청(목표 추천)의 제한 시간 */
      timeoutMs: int('GEMINI_COACH_TIMEOUT_MS', 25_000),
      /** 저장 뒤에 따로 도는 요청(식단 피드백)의 제한 시간 */
      backgroundTimeoutMs: int('GEMINI_COACH_BACKGROUND_TIMEOUT_MS', 45_000),
      /** 사용자당 하루 목표 추천 횟수 (넘으면 공식으로 계산한 추천만 보여 준다) */
      targetAdviceDailyLimit: int('COACH_TARGET_ADVICE_DAILY_LIMIT', 30),
      /** 사용자당 하루 식단 피드백 횟수 */
      mealFeedbackDailyLimit: int('COACH_MEAL_FEEDBACK_DAILY_LIMIT', 40),
      /** 사용자당 하루 운동 정리 횟수 (넘으면 공식으로 계산한 값만 쓴다) */
      workoutSummaryDailyLimit: int('COACH_WORKOUT_SUMMARY_DAILY_LIMIT', 10),
    },
  },
  analyzeDailyLimit: int('ANALYZE_DAILY_LIMIT', 50),
  maxUploadBytes: 10 * 1024 * 1024,

  /** 사진 분석 작업 (이미지는 분석하는 동안만 서버에 암호화해 임시 저장하고, 끝나면 즉시 파기) */
  analysis: {
    /** 임시 이미지 최대 보관 시간. 이 안에 분석되지 않으면 작업을 만료시키고 이미지를 파기한다. */
    imageTtlSec: int('ANALYSIS_IMAGE_TTL_SEC', 300),
    /** 임시 저장 디렉터리 (비우면 OS 임시 디렉터리 아래 diet-analysis) */
    tmpDir: str('ANALYSIS_TMP_DIR'),
    /** 동시에 분석할 작업 수 (0 = 키 개수 × 키당 동시 요청 수, 최대 12) */
    workerConcurrency: int('ANALYSIS_WORKER_CONCURRENCY', 0),
    /** 사용자당 동시에 진행 중일 수 있는 분석 작업 수 */
    maxPendingPerUser: int('ANALYSIS_MAX_PENDING_PER_USER', 3),
    /** 같은 사진을 다시 올리면 이 시간 안의 기존 결과를 재사용 (AI 호출 절약) */
    dedupWindowSec: int('ANALYSIS_DEDUP_WINDOW_SEC', 600),
  },

  mail: {
    transport: str('MAIL_TRANSPORT', 'smtp') as 'smtp' | 'console',
    host: str('SMTP_HOST'),
    port: int('SMTP_PORT', 587),
    secure: bool('SMTP_SECURE', false),
    user: str('SMTP_USER'),
    pass: str('SMTP_PASS'),
    from: str('MAIL_FROM', '짠핏 <no-reply@example.com>'),
  },
  appBaseUrl: str('APP_BASE_URL', 'http://localhost:5173'),

  enableScheduler: bool('ENABLE_SCHEDULER', true),
  promptsDir: str('PROMPTS_DIR', path.join(BACKEND_ROOT, 'prompts')),

  login: { maxFailures: 5, lockMinutes: 15 },
  passwordReset: { ttlMinutes: 30, maxPerHour: 3 },
} as const;

