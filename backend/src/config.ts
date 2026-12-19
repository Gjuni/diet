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
   * 가입 승인. true 면 새 계정은 "승인 대기"로 만들어지고, 관리자가 관리자 화면에서 활성으로 바꿔야 로그인된다.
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
    /** 2단계 인증(TOTP)의 비밀 키 (base32). 넣으면 관리자 로그인에 인증 앱의 6자리 코드도 있어야 한다. `npm run admin:totp` 로 만든다 */
    totpSecret: str('ADMIN_TOTP_SECRET').replace(/\s+/g, ''),
  },
  /** 승인 대기 계정이 이만큼 쌓이면 가입을 잠시 받지 않는다 (아무 주소로나 계정을 계속 만드는 것을 막는다) */
  signupPendingLimit: int('SIGNUP_PENDING_LIMIT', 200),
  /** 이 날 수가 지나도록 승인되지 않은 계정은 일일 정리에서 지운다 */
  pendingAccountDays: int('SIGNUP_PENDING_DAYS', 7),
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
     * 음식 사진을 보는 요청에만 먼저 쓰는 모델. Lite 보다 이름을 잘 맞히지만 무료 한도가 키(프로젝트) 하나에 하루 20번이다
     * → 글자만 보내는 요청(자료 맞추기)과 코치에는 쓰지 않는다. 모든 키의 한도가 찼거나 혼잡(503)하면 기본 모델(Lite)이 이어받는다. off 면 쓰지 않는다.
     */
    photoModel: str('GEMINI_PHOTO_MODEL', 'gemini-3.8-flash'),
    /** 음식 사진을 보는 요청의 추론 수준 (모든 모델). 글자만 보내는 짧은 요청은 위의 thinkingLevel 을 쓴다 */
    photoThinkingLevel: str('GEMINI_PHOTO_THINKING_LEVEL', 'medium'),
    /**
     * 사진 전용 모델의 답을 기다리는 시간. 그동안 기본 모델도 예비로 답을 준비해 둔다(hedgeAfterMs 뒤에 시작).
     * 이 안에 오면 사진 전용 모델의 답을 쓰고, 지나면 준비해 둔 답을 바로 쓴다. 사용자는 준비된 답을 "바로 보기"로 먼저 볼 수도 있다.
     * (2026-12-16 측정, 3.8-flash medium: 16번 중 5번이 16~27초에 답했다. 나머지는 503 이거나 40초가 넘었다)
     */
    photoWaitMs: int('GEMINI_PHOTO_WAIT_MS', 22_000),
    /**
     * 사진 분석의 대체 모델 (쉼표 구분, 앞에서부터). 기본 모델이 "사용자가 몰려 있다"(503)고 하거나 느리면 같은 요청을 이 모델로 보낸다.
     * 무료 한도는 모델마다 따로라서 기본 모델의 한도를 쓰지 않는다. (2026-12-16 측정: 3.5-flash-lite 는 12번 중 2번이 503)
     */
    fallbackModels: splitKeys(str('GEMINI_FALLBACK_MODELS', 'gemini-3.1-flash-lite,gemini-3.6-flash')),
    /**
     * 음식 사진의 100g당 영양값을 식약처 자료(services/foodData.ts)에서 찾아 넣을지. false 면 AI 추정값만 쓴다.
     */
    foodDbLookup: bool('FOOD_DB_LOOKUP', true),
    /**
     * 사진 분석의 온도. 0 = 같은 사진이면 같은 답: 영양성분표는 적힌 숫자를 그대로 읽어야 하므로 무작위성을 없앤다.
     * (사진이 표인지 음식인지는 보내기 전에 알 수 없어서 사진 분석 전체에 적용한다)
     */
    temperature: unitFloat('GEMINI_TEMPERATURE', 0),
    /** 사진 분석 1건의 전체 제한 시간 (failover/hedging 포함) */
    timeoutMs: int('GEMINI_TIMEOUT_MS', 45_000),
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

    /**
     * 가계부 사진 읽기 (영수증, 통장·카드 내역, 고정 지출 메모). 가계부 전용 키를 쓴다 — 음식 분석·코치와 한도를 나누지 않는다.
     * 키가 없으면 이 기능만 꺼진다 (다른 키를 빌려 쓰지 않는다). 온도는 코드에서 0 으로 고정한다.
     */
    money: {
      apiKeys: splitKeys(str('GEMINI_MONEY_API_KEYS')),
      /** 금액을 읽는 모델 */
      model: str('GEMINI_MONEY_MODEL', 'gemini-3.5-flash'),
      /**
       * 같은 사진을 따로 읽어 금액을 맞춰 보는 빠른 모델 (쉼표 구분. 한도는 모델마다 따로다).
       * 글자가 또렷하고 둘이 똑같이 읽었으면 기본 모델을 더 기다리지 않는다.
       */
      checkModels: splitKeys(str('GEMINI_MONEY_CHECK_MODELS', 'gemini-3.5-flash-lite,gemini-3.1-flash-lite')),
      /** 기본 모델이 늦거나 하루 한도(무료 키 하나에 20번)를 다 썼을 때 대신 읽는 모델. off = 쓰지 않는다 */
      spareModel: str('GEMINI_MONEY_SPARE_MODEL', 'gemini-3-flash-preview'),
      thinkingLevel: str('GEMINI_MONEY_THINKING_LEVEL', 'medium'),
      maxOutputTokens: int('GEMINI_MONEY_MAX_OUTPUT_TOKENS', 16_384),
      /** 사진 1장의 전체 제한 시간 */
      timeoutMs: int('GEMINI_MONEY_TIMEOUT_MS', 60_000),
      /** 사용자당 하루에 읽을 수 있는 사진 수 */
      dailyLimit: int('MONEY_SCAN_DAILY_LIMIT', 30),
    },
  },
  /**
   * 음식 분석(이름·열량·탄단지)에만 쓰는 유료 모델 (services/foodAi.ts). 가계부와 코치는 쓰지 않는다.
   * 앞에서부터 묻고, 크레딧을 다 쓰거나 실패하면 위의 Gemini(사진 전용 모델 → 기본 모델)로 이어진다. 키를 비우면 그 회사를 건너뛴다.
   */
  foodAi: {
    openai: {
      apiKey: str('FOOD_OPENAI_API_KEY').trim(),
      model: str('FOOD_OPENAI_MODEL', 'gpt-6-sol'),
      effort: str('FOOD_OPENAI_EFFORT', 'medium'),
      apiBase: str('OPENAI_API_BASE', 'https://api.openai.com/v1'),
    },
    anthropic: {
      apiKey: str('FOOD_ANTHROPIC_API_KEY').trim(),
      model: str('FOOD_ANTHROPIC_MODEL', 'claude-sonnet-5-5'),
      effort: str('FOOD_ANTHROPIC_EFFORT', 'medium'),
      apiBase: str('ANTHROPIC_API_BASE', 'https://api.anthropic.com/v1'),
    },
    /** 앞의 AI 가 이만큼 답이 없으면 다음 AI 에게도 묻고 먼저 온 답을 쓴다. 0 = 실패했을 때만 넘어간다 */
    hedgeAfterMs: int('FOOD_AI_HEDGE_AFTER_MS', 15_000),
    /**
     * 사진에서 찾은 음식을 한 번 더 확인할지 (services/foodConfirm.ts): 사진을 다시 보고 정말 있는지, 무엇인지, 얼마인지 따로 본다.
     * false 면 처음 본 결과를 그대로 쓴다.
     */
    confirm: bool('FOOD_CONFIRM', true),
  },
  /**
   * 음식 영양성분 자료: 식품의약품안전처 식품영양성분DB API (공공데이터포털, services/mfdsApi.ts).
   * 저장소에 자료 파일을 두지 않고 서버가 받아 온다. 키가 없으면 자료 없이 AI 추정값만 쓴다.
   */
  foodData: {
    apiKey: str('MFDS_FOOD_API_KEY').trim(),
    apiBase: str('MFDS_FOOD_API_BASE', 'https://apis.data.go.kr/1471000/FoodNtrCpntDbInfo03'),
    /** 한 번의 요청을 기다리는 시간 (보통 1~11초 걸린다) */
    timeoutMs: int('MFDS_FOOD_TIMEOUT_MS', 30_000),
    /** 받아 둔 자료가 이만큼 지나면 다시 받는다 */
    refreshDays: int('FOOD_DATA_REFRESH_DAYS', 7),
    /** 받아 둔 자료를 두는 파일 (서버를 다시 켜도 바로 쓰게. git 에 올리지 않는다) */
    cacheFile: str('FOOD_DATA_CACHE', path.join(BACKEND_ROOT, 'data', 'cache', 'food-data.json')),
  },
  analyzeDailyLimit: int('ANALYZE_DAILY_LIMIT', 50),
  /** 이름으로 영양값 찾기: 사용자당 하루에 받아 둔 자료 밖(AI 의 어림, 식약처 API)에서 찾을 수 있는 횟수 (전에 기록한 음식, 받아 둔 자료에 있는 음식은 세지 않는다) */
  foodLookupDailyLimit: int('FOOD_LOOKUP_DAILY_LIMIT', 30),
  /**
   * 사진 1장의 최대 크기. 앱이 올리기 전에 줄이므로 보통 300~600KB 다.
   * 분석 1건이 쓰는 메모리는 사진 크기의 4~5배라서(업로드 버퍼 + 암호화 사본 + 복호화 사본 + base64),
   * 앱을 거치지 않은 큰 요청이 겹쳐도 서버 메모리(1GB)를 넘지 않게 낮게 잡는다.
   */
  maxUploadBytes: 2 * 1024 * 1024,
  /** 분석 1건에 올릴 수 있는 사진 수 (앨범에서 고를 때. 촬영은 1장) */
  maxUploadImages: 2,

  /**
   * 영양성분을 읽은 결과의 이중 검증 (다른 회사의 모델이 같은 사진에서 숫자만 다시 읽어 대조한다).
   * 키는 서버 환경변수에만 둔다. 요청·오류 로그에 키와 요청 헤더를 남기지 않는다.
   */
  verify: {
    /** OpenRouter 키 (쉼표 구분. 하루 한도를 다 쓴 키는 다음 날까지 건너뛴다) */
    apiKeys: splitKeys([str('OPENROUTER_API_KEYS'), str('OPENROUTER_API_KEY')].join(',')),
    /** auto = 쓸 수 있으면 검증 모델로 대조하고 못 쓰게 되면 Gemini 만으로 / model = 항상 검증 모델 (예전 이름 muse 도 받는다) / gemini_only = 검증 모델을 부르지 않는다 */
    mode: str('VERIFY_MODE', 'auto').replace(/^muse$/, 'model') as 'auto' | 'model' | 'gemini_only',
    /** 검증 모델. 요금이 붙지 않게 ":free" 로 끝나는 모델만 받는다 (아니면 검증 모델을 쓰지 않는다) */
    model: str('VERIFY_MODEL', 'nvidia/nemotron-3.5-super-vl:free'),
    /** 검증 요청 1건의 제한 시간 */
    timeoutMs: int('VERIFY_TIMEOUT_MS', 8_000),
    /** Gemini 의 남은 하루 예산이 이 비율 이상일 때만 다시 읽기(추가 호출)를 한다. 새 사진의 1차 분석이 항상 먼저다 */
    minBudgetRatio: float('VERIFY_MIN_BUDGET_RATIO', 0.3),
    apiBase: str('OPENROUTER_API_BASE', 'https://openrouter.ai/api/v1'),
    /** 확대한 사진을 받아 다시 읽는 단계 전체의 제한 시간 */
    closeupTimeoutMs: int('VERIFY_CLOSEUP_TIMEOUT_MS', 20_000),
  },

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
    /**
     * AI 서버의 일시적인 장애(혼잡·끊김·시간 초과)면 이 시간 동안은 실패로 끝내지 않고 사진을 든 채 다시 시도한다.
     * 화면에는 "분석하는 중"이 이어진다. 이미지 보관 시간(imageTtlSec)보다 짧아야 한다.
     */
    retryWindowSec: int('ANALYSIS_RETRY_WINDOW_SEC', 150),
    /** 같은 사진을 다시 올리면 이 시간 안의 기존 결과를 재사용 (AI 호출 절약) */
    dedupWindowSec: int('ANALYSIS_DEDUP_WINDOW_SEC', 600),
    /** 저장하지 않은 분석 결과를 지우기까지의 시간 (식사로 저장하면 그 순간 지운다) */
    resultTtlHours: int('ANALYSIS_RESULT_TTL_HOURS', 24),
    /** 음식에 붙여 둔 AI 원본(이름·먹은 양·읽은 숫자)을 지우기까지의 날 수 */
    aiRawDays: int('ANALYSIS_AI_RAW_DAYS', 30),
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

