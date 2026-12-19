import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { pgKeyUsageStore } from '../repositories/pgKeyUsageStore.js';
import { GeminiKeyPool, type KeyLease, type Priority, type QuotaKind } from './geminiKeyPool.js';

/**
 * Gemini 호출 계층 (키 풀 + 스트리밍 + failover + hedging)
 *
 *  1) 키 풀에서 가장 여유 있는 키를 빌린다 (RPM/RPD/동시요청/쿨다운/소진 고려).
 *  2) streamGenerateContent(SSE)로 받는다. 첫 데이터는 firstByteTimeoutMs 까지 기다리고,
 *     데이터가 오기 시작한 뒤에는 stallTimeoutMs 동안 아무것도 안 오면 정체로 판단한다.
 *  3) 끊김/정체/잘림(MAX_TOKENS)/429/5xx/잘못된 키 → 즉시 다른 키로 처음부터 다시 요청(failover).
 *     (Gemini 는 이어받기(resume)를 지원하지 않으므로, 깨진 JSON 을 이어 붙이지 않고 새로 받는다)
 *     잘림이면 다음 시도는 thinking 을 낮추고 출력 한도를 늘린다.
 *  4) 사용자 요청은 hedgeAfterMs 안에 첫 데이터가 없으면 다른 키로 예비 요청을 병렬로 보내고,
 *     먼저 완성된 응답을 채택한 뒤 나머지는 취소한다 (일일 예산이 충분할 때만).
 *  5) 사진 분석은 대체 모델이 있다: 503(모델 혼잡)은 키를 바꿔도 같으므로 다른 모델로 보낸다. 느린 응답의 예비 요청도 다른 모델로.
 *     모든 모델이 혼잡하면 조금씩 쉬어 가며 제한 시간까지 다시 보낸다.
 *  6) 전체 제한 시간(deadline)을 넘기지 않는다.
 *
 *  보안: API 키는 서버에만 있다(x-goog-api-key 헤더). 요청 본문(이미지 base64)과 키 원문은 로그에 남기지 않는다.
 */

export type GeminiErrorCode =
  | 'not_configured'
  | 'quota_exhausted'
  | 'all_keys_busy'
  | 'timeout'
  | 'stalled'
  | 'incomplete'
  | 'truncated'
  | 'rate_limited'
  | 'invalid_key'
  | 'blocked'
  | 'bad_request'
  | 'upstream_error'
  | 'network'
  | 'empty_response'
  | 'invalid_json'
  | 'aborted';

export class GeminiError extends Error {
  readonly code: GeminiErrorCode;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;
  /** 429 의 종류: 일일 한도 / 분당 토큰 / 분당 요청 */
  readonly quotaKind?: QuotaKind;
  /** 400 이 mediaResolution 설정 때문인지 (자동으로 빼고 재시도) */
  readonly mediaResolutionRejected?: boolean;
  /** 실제로 Gemini 에 보낸 HTTP 요청 수 (0 이면 쿼터를 쓰지 않음) */
  attempts = 0;
  keyId?: string;

  constructor(
    code: GeminiErrorCode,
    message: string,
    extra: { httpStatus?: number; retryAfterMs?: number; quotaKind?: QuotaKind; mediaResolutionRejected?: boolean } = {},
  ) {
    super(message);
    this.code = code;
    this.httpStatus = extra.httpStatus;
    this.retryAfterMs = extra.retryAfterMs;
    this.quotaKind = extra.quotaKind;
    this.mediaResolutionRejected = extra.mediaResolutionRejected;
  }
}

/** 다른 키로 다시 보내면 해결될 수 있는 오류 */
const FAILOVER_CODES = new Set<GeminiErrorCode>([
  'rate_limited',
  'invalid_key',
  'upstream_error',
  'network',
  'stalled',
  'incomplete',
  'truncated',
  'empty_response',
  'invalid_json',
]);

const BLOCK_FINISH_REASONS = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY', 'LANGUAGE']);

export type GeminiPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } };

/** 요청을 보낼 길: 모델 하나와, 그 모델의 한도를 세는 키 풀 (무료 한도는 모델마다 따로다) */
export interface GeminiRoute {
  model: string;
  pool: GeminiKeyPool;
}

export interface GeminiRequest {
  /** 토큰 추정 보정용 요청 종류 */
  kind?: 'analyze' | 'weekly' | 'coach';
  /** 이 요청에만 쓸 모델 / 추론 수준 / 출력 한도 (없으면 사진 분석용 기본 설정) */
  model?: string;
  /** 되도록 쓰지 않을 모델 (방금 쓸 수 없는 답을 준 모델 → 다른 모델에게 먼저 묻는다) */
  avoidModel?: string;
  thinkingLevel?: string;
  maxOutputTokens?: number;
  /** 온도 (0 = 같은 입력이면 같은 답). 없으면 모델 기본값 */
  temperature?: number;
  /** 사진을 보는 요청: 사진 전용 모델(config.gemini.photoModel)에 먼저 묻는다 */
  photo?: boolean;
  systemPrompt: string;
  parts: GeminiPart[];
  responseSchema: Record<string, unknown>;
  /** interactive = 사용자 요청(빠르게, hedging), batch = 주간 배치(기다려도 됨, 일일 예산 일부를 남김) */
  priority?: Priority;
  /** 전체 제한 시간 (failover/hedging 포함) */
  deadlineMs?: number;
}

export interface GeminiResult {
  text: string;
  model: string;
  tokensIn: number | null;
  tokensOut: number | null;
  keyId: string;
  /** 보낸 HTTP 요청 수 (failover / hedging 포함) */
  attempts: number;
  hedged: boolean;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface GeminiTuning {
  stream: boolean;
  streamThoughts: boolean;
  stallTimeoutMs: number;
  firstByteTimeoutMs: number;
  hedgeAfterMs: number;
  hedgeMinBudgetRatio: number;
  /** 첫째 길(사진 전용 모델)이 아직 답하는 중이면 다른 모델의 답을 들고 이만큼까지 기다린다 (0 = 먼저 온 답을 쓴다) */
  preferFirstMs: number;
  /** 첫째 길이 혼잡(503)하면, 기다리기로 한 시간이 이만큼 넘게 남았을 때 다른 키로 다시 묻는다 (남은 시간이 짧으면 물어도 답을 못 받는다) */
  retryFirstRoomMs: number;
  maxLaunches: number;
  acquireWaitMs: number;
  batchAcquireWaitMs: number;
  maxOutputTokens: number;
  thinkingLevel: string;
  minAttemptMs: number;
  /** 모든 모델이 혼잡할 때 다시 보내기 전에 쉬는 시간 (두 배씩 늘려 4초까지) */
  overloadBackoffMs: number;
}

export interface GeminiDeps {
  fetchImpl?: FetchLike;
  pool?: GeminiKeyPool;
  /** 대체 모델. 생략하면: pool 을 따로 준 요청(코치·테스트)은 없음, 사진 분석은 설정의 대체 모델 */
  fallbacks?: GeminiRoute[];
  /** 사진을 보는 요청이 먼저 가는 길 (기본: 설정의 photoModel) */
  photoRoutes?: GeminiRoute[];
  tuning?: Partial<GeminiTuning>;
  /** 호출자가 취소할 때 (예: 사용자가 분석 작업을 취소) */
  signal?: AbortSignal;
  /** 예비 답(spare)이 준비됐고 사진 전용 모델을 더 기다리는 중이다. 기다리는 동안 그 답으로 할 수 있는 일을 미리 해 둘 수 있다 */
  onSpare?: (spare: GeminiResult) => void;
  /** 더 기다리지 않는다: 예비 답이 있으면(생기면) 바로 그것을 쓴다 */
  hurry?: AbortSignal;
}

// -----------------------------------------------------------------------------
// 입력 토큰 추정 (TPM 예약용). 실제 promptTokenCount 로 요청 종류별 보정 비율을 학습한다.
// Gemini 3 이미지 토큰은 픽셀 크기가 아니라 해상도 레벨로 정해진다.
// -----------------------------------------------------------------------------
const IMAGE_TOKENS: Record<string, number> = {
  MEDIA_RESOLUTION_LOW: 280,
  MEDIA_RESOLUTION_MEDIUM: 560,
  MEDIA_RESOLUTION_HIGH: 1120,
};
const DEFAULT_IMAGE_TOKENS = 1120;
const tokenRatio = new Map<string, number>();
/** 모델이 mediaResolution 설정을 거부하면 이후 요청에서 뺀다 */
let mediaResolutionDisabled = false;

function activeMediaResolution(): string {
  return mediaResolutionDisabled ? '' : config.gemini.mediaResolution.toUpperCase();
}

function rawTokenEstimate(req: GeminiRequest): number {
  let chars = req.systemPrompt.length;
  let images = 0;
  for (const p of req.parts) {
    if ('text' in p) chars += p.text.length;
    else images += 1;
  }
  // 한국어 위주 텍스트: 글자당 약 0.7 토큰으로 보수적으로 잡는다
  const perImage = IMAGE_TOKENS[activeMediaResolution()] ?? DEFAULT_IMAGE_TOKENS;
  return Math.ceil(chars * 0.7) + images * perImage + 32;
}

export function estimateInputTokens(req: GeminiRequest): number {
  const ratio = tokenRatio.get(req.kind ?? 'default') ?? 1;
  return Math.ceil(rawTokenEstimate(req) * ratio);
}

function learnTokenRatio(req: GeminiRequest, actual: number | null) {
  if (!actual || actual <= 0) return;
  const key = req.kind ?? 'default';
  const observed = actual / rawTokenEstimate(req);
  const prev = tokenRatio.get(key);
  // 약간 넉넉하게(×1.1) 잡아 과소 추정으로 429 가 나지 않게
  tokenRatio.set(key, prev === undefined ? observed * 1.1 : prev * 0.8 + observed * 1.1 * 0.2);
}

let sharedPool: GeminiKeyPool | null = null;

/** 서버 전역 키 풀 (사용량은 DB 에 저장해 재시작 후에도 유지) */
export function getKeyPool(): GeminiKeyPool {
  if (!sharedPool) {
    const g = config.gemini;
    sharedPool = new GeminiKeyPool(
      g.apiKeys,
      {
        rpmPerKey: g.rpmPerKey,
        tpmPerKey: g.tpmPerKey,
        rpdPerKey: g.rpdPerKey,
        maxConcurrentPerKey: g.maxConcurrencyPerKey,
        batchReserveRatio: g.batchReserveRatio,
        quotaTimeZone: g.quotaTimeZone,
        maxQueue: g.maxQueue,
      },
      config.isTest ? undefined : pgKeyUsageStore(),
    );
  }
  return sharedPool;
}

let sharedFallbacks: GeminiRoute[] | null = null;
let sharedPhoto: GeminiRoute[] | null = null;

/** 사진을 보는 요청이 먼저 가는 길. 한도가 기본 모델과 따로라서 사용량도 따로 센다 (한도가 찬 키는 초기화될 때까지 건너뛴다) */
function getPhotoRoutes(): GeminiRoute[] {
  if (!sharedPhoto) {
    const g = config.gemini;
    sharedPhoto =
      config.isTest || g.photoModel === 'off' || g.photoModel === g.model
        ? []
        : [{ model: g.photoModel, pool: new GeminiKeyPool(g.apiKeys, { maxConcurrentPerKey: g.maxConcurrencyPerKey, batchReserveRatio: g.batchReserveRatio, quotaTimeZone: g.quotaTimeZone, maxQueue: g.maxQueue }) }];
  }
  return sharedPhoto;
}

/**
 * 사진 분석의 대체 모델들. 키는 기본 모델과 같지만 한도는 모델마다 따로이므로 사용량도 모델마다 센다
 * (대체 모델의 하루 한도가 끝나도 기본 모델은 계속 쓴다). 한도를 몰라서 429 로 배우고, 서버를 다시 켜면 처음부터 센다.
 */
export function getFallbackRoutes(): GeminiRoute[] {
  if (!sharedFallbacks) {
    const g = config.gemini;
    sharedFallbacks = config.isTest
      ? []
      : g.fallbackModels
          .filter((m) => m !== g.model && m !== g.photoModel)
          .map((model) => ({
            model,
            pool: new GeminiKeyPool(g.apiKeys, { maxConcurrentPerKey: g.maxConcurrencyPerKey, batchReserveRatio: g.batchReserveRatio, quotaTimeZone: g.quotaTimeZone, maxQueue: g.maxQueue }),
          }));
  }
  return sharedFallbacks;
}

/** 사진 분석에 쓸 수 있는 모델이 하나도 남지 않았는가 (모든 모델의 모든 키가 오늘 소진/비활성) */
export function analysisExhausted(): boolean {
  return getKeyPool().isExhausted('interactive') && getFallbackRoutes().every((r) => r.pool.isExhausted('interactive'));
}

/** 방금 503 을 준 모델은 잠시 뒤로 미룬다 (막지는 않는다: 다른 모델도 안 되면 다시 쓴다) */
const OVERLOADED_MS = 20_000;
const overloadedUntil = new Map<string, number>();
/** 없어진 모델(404)은 한동안 부르지 않는다 */
const RETIRED_MS = 60 * 60_000;
const retiredUntil = new Map<string, number>();
const within = (m: Map<string, number>, model: string) => (m.get(model) ?? 0) > Date.now();

let sharedCoachPool: GeminiKeyPool | null = null;

/** 코치 전용 키 풀. GEMINI_COACH_API_KEYS 가 비어 있으면 사진 분석용 키 풀을 같이 쓴다. */
export function getCoachKeyPool(): GeminiKeyPool {
  const g = config.gemini;
  if (g.coach.apiKeys.length === 0) return getKeyPool();
  if (!sharedCoachPool) {
    sharedCoachPool = new GeminiKeyPool(
      g.coach.apiKeys,
      {
        rpmPerKey: g.rpmPerKey,
        tpmPerKey: g.tpmPerKey,
        rpdPerKey: g.rpdPerKey,
        maxConcurrentPerKey: g.maxConcurrencyPerKey,
        batchReserveRatio: g.batchReserveRatio,
        quotaTimeZone: g.quotaTimeZone,
        maxQueue: g.maxQueue,
      },
      config.isTest ? undefined : pgKeyUsageStore(),
    );
  }
  return sharedCoachPool;
}

function defaultTuning(pool: GeminiKeyPool, routes: number): GeminiTuning {
  const g = config.gemini;
  return {
    stream: g.stream,
    streamThoughts: g.streamThoughts,
    stallTimeoutMs: g.stallTimeoutMs,
    firstByteTimeoutMs: g.firstByteTimeoutMs,
    hedgeAfterMs: g.hedgeAfterMs,
    hedgeMinBudgetRatio: g.hedgeMinBudgetRatio,
    preferFirstMs: 0,
    retryFirstRoomMs: 10_000,
    maxLaunches: routes > 1 ? 10 : Math.min(6, Math.max(2, pool.size + 2)),
    acquireWaitMs: g.queueWaitMs,
    batchAcquireWaitMs: 120_000,
    maxOutputTokens: g.maxOutputTokens,
    thinkingLevel: g.thinkingLevel,
    minAttemptMs: 2_000,
    overloadBackoffMs: 600,
  };
}

// -----------------------------------------------------------------------------
// 응답 누적 / 완결성 검사
// -----------------------------------------------------------------------------
interface ChunkJson {
  error?: { code?: number; message?: string; status?: string; details?: unknown[] };
  candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> }; finishReason?: string }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
}

class ResponseAccumulator {
  text = '';
  finishReason: string | null = null;
  usage: ChunkJson['usageMetadata'] | null = null;

  constructor(private readonly onProgress: () => void) {}

  push(chunk: ChunkJson) {
    if (chunk.error) throw errorFromBody(chunk.error, chunk.error.code ?? 500, null);
    if (chunk.promptFeedback?.blockReason) {
      throw new GeminiError('blocked', `blocked: ${chunk.promptFeedback.blockReason}`);
    }
    const cand = chunk.candidates?.[0];
    for (const p of cand?.content?.parts ?? []) {
      // 추론 요약(thought)은 답변에 넣지 않는다 (받았다는 것 자체가 진행 신호다)
      if (!p.thought && typeof p.text === 'string') this.text += p.text;
    }
    if (cand?.finishReason) this.finishReason = cand.finishReason;
    if (chunk.usageMetadata) this.usage = chunk.usageMetadata;
    this.onProgress();
  }

  finish(): { text: string; tokensIn: number | null; tokensOut: number | null } {
    const fr = this.finishReason;
    if (!fr) throw new GeminiError('incomplete', 'stream ended without finishReason');
    if (fr === 'MAX_TOKENS') throw new GeminiError('truncated', 'response truncated (MAX_TOKENS)');
    if (BLOCK_FINISH_REASONS.has(fr)) throw new GeminiError('blocked', `finishReason=${fr}`);
    if (fr !== 'STOP') throw new GeminiError('incomplete', `finishReason=${fr}`);
    if (!this.text.trim()) throw new GeminiError('empty_response', 'empty response');
    try {
      JSON.parse(this.text); // JSON 모드인데 파싱이 안 되면 중간에 깨진 응답
    } catch {
      throw new GeminiError('invalid_json', 'response text is not valid JSON');
    }
    const u = this.usage;
    return {
      text: this.text,
      tokensIn: u?.promptTokenCount ?? null,
      tokensOut: u ? (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) : null,
    };
  }
}

function parseRetryDelay(details: unknown[], header: string | null): number | undefined {
  for (const d of details) {
    const v = (d as { retryDelay?: unknown })?.retryDelay;
    if (typeof v === 'string') {
      const s = Number.parseFloat(v);
      if (Number.isFinite(s)) return Math.ceil(s * 1000);
    }
  }
  if (header && /^\d+$/.test(header)) return Number(header) * 1000;
  return undefined;
}

function errorFromBody(
  err: { message?: string; status?: string; details?: unknown[] },
  status: number,
  retryAfterHeader: string | null,
): GeminiError {
  const details = Array.isArray(err.details) ? err.details : [];
  const message = String(err.message ?? '').slice(0, 200);
  if (status === 429 || err.status === 'RESOURCE_EXHAUSTED') {
    const quotaIds = details.flatMap((d) => {
      const vs = (d as { violations?: Array<{ quotaId?: string; quotaMetric?: string }> })?.violations;
      return Array.isArray(vs) ? vs.map((v) => `${v.quotaId ?? ''} ${v.quotaMetric ?? ''}`) : [];
    });
    // 예) GenerateRequestsPerDayPerProjectPerModel-FreeTier / GenerateContentInputTokensPerModelPerMinute-FreeTier
    const quotaKind: QuotaKind = quotaIds.some((q) => /per\s*day|PerDay/i.test(q))
      ? 'daily'
      : quotaIds.some((q) => /token/i.test(q))
        ? 'tpm'
        : 'rpm';
    return new GeminiError('rate_limited', `429 quota exceeded (${quotaKind})`, {
      httpStatus: 429,
      quotaKind,
      retryAfterMs: parseRetryDelay(details, retryAfterHeader),
    });
  }
  const reasons = details.map((d) => (d as { reason?: string })?.reason).filter(Boolean);
  if (status === 401 || status === 403 || reasons.includes('API_KEY_INVALID') || /api key not valid/i.test(message)) {
    return new GeminiError('invalid_key', `auth error ${status}`, { httpStatus: status });
  }
  if (status === 400 || status === 404) {
    return new GeminiError('bad_request', `${status}: ${message}`, {
      httpStatus: status,
      mediaResolutionRejected: status === 400 && /media_?resolution/i.test(message),
    });
  }
  return new GeminiError('upstream_error', `upstream ${status}`, { httpStatus: status });
}

async function errorFromResponse(res: Response): Promise<GeminiError> {
  let body: { error?: ChunkJson['error'] } | null = null;
  try {
    body = (await res.json()) as { error?: ChunkJson['error'] };
  } catch {
    // 본문 없음
  }
  return errorFromBody(body?.error ?? {}, res.status, res.headers.get('retry-after'));
}

// -----------------------------------------------------------------------------
// 단일 시도 (키 1개로 HTTP 요청 1번)
// -----------------------------------------------------------------------------
interface AttemptMode {
  thinkingLevel: string;
  maxOutputTokens: number;
}

function requestBody(req: GeminiRequest, mode: AttemptMode, t: GeminiTuning) {
  return {
    systemInstruction: { parts: [{ text: req.systemPrompt }] },
    contents: [{ role: 'user', parts: req.parts }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: req.responseSchema,
      maxOutputTokens: mode.maxOutputTokens,
      ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
      ...(activeMediaResolution() ? { mediaResolution: activeMediaResolution() } : {}),
      thinkingConfig: {
        thinkingLevel: mode.thinkingLevel.toUpperCase(),
        ...(t.stream && t.streamThoughts ? { includeThoughts: true } : {}),
      },
    },
  };
}

async function runOnce(
  apiKey: string,
  req: GeminiRequest,
  mode: AttemptMode,
  t: GeminiTuning,
  fetchImpl: FetchLike,
  deadlineAt: number,
  parentSignal: AbortSignal,
  onProgress: () => void,
) {
  const ctrl = new AbortController();
  let reason: 'stalled' | 'timeout' | 'aborted' | null = null;
  const abort = (r: 'stalled' | 'timeout' | 'aborted') => {
    if (!reason) {
      reason = r;
      ctrl.abort();
    }
  };
  const onParentAbort = () => abort('aborted');
  if (parentSignal.aborted) abort('aborted');
  parentSignal.addEventListener('abort', onParentAbort, { once: true });

  const deadlineTimer = setTimeout(() => abort('timeout'), Math.max(1, deadlineAt - Date.now()));
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  // 첫 데이터까지는 길게 기다린다: 응답 헤더조차 답이 다 만들어진 뒤에 오는 경우가 많다 (추론 요약을 켜도 같다).
  // 여기서 stallTimeoutMs 로 끊으면 20초 걸리는 정상 요청을 15초에 버리고 다시 20초를 기다리게 된다.
  let firstWait = Math.max(t.stallTimeoutMs, t.firstByteTimeoutMs);
  const bump = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => abort('stalled'), firstWait);
  };
  bump();
  const progress = () => {
    firstWait = t.stallTimeoutMs;
    bump();
    onProgress();
  };

  const { apiBase } = config.gemini;
  const model = req.model ?? config.gemini.model;
  const url = t.stream
    ? `${apiBase}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`
    : `${apiBase}/models/${encodeURIComponent(model)}:generateContent`;

  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(requestBody(req, mode, t)),
      signal: ctrl.signal,
    });
    if (!res.ok) throw await errorFromResponse(res);

    const acc = new ResponseAccumulator(progress);
    const ctype = res.headers.get('content-type') ?? '';
    if (!t.stream || !res.body || ctype.includes('application/json')) {
      acc.push((await res.json()) as ChunkJson);
    } else {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      const handleEvent = (evt: string) => {
        const data = evt
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\n');
        if (!data || data === '[DONE]') return;
        let json: ChunkJson;
        try {
          json = JSON.parse(data) as ChunkJson;
        } catch {
          throw new GeminiError('invalid_json', 'broken SSE chunk');
        }
        acc.push(json);
      };
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bump(); // 바이트가 들어오면 정체 타이머 연장 (keep-alive 포함)
        buf += decoder.decode(value, { stream: true });
        for (let m = /\r?\n\r?\n/.exec(buf); m; m = /\r?\n\r?\n/.exec(buf)) {
          const evt = buf.slice(0, m.index);
          buf = buf.slice(m.index + m[0].length);
          handleEvent(evt);
        }
      }
      buf += decoder.decode();
      if (buf.trim()) handleEvent(buf);
    }
    return acc.finish();
  } catch (err) {
    if (reason === 'stalled') throw new GeminiError('stalled', 'no data (stalled)');
    if (reason === 'timeout') throw new GeminiError('timeout', 'deadline exceeded');
    if (reason === 'aborted') throw new GeminiError('aborted', 'aborted');
    if (err instanceof GeminiError) throw err;
    throw new GeminiError('network', `network error: ${(err as Error)?.name ?? 'unknown'}`);
  } finally {
    clearTimeout(deadlineTimer);
    clearTimeout(stallTimer);
    parentSignal.removeEventListener('abort', onParentAbort);
  }
}

type AttemptOutcome =
  | { ok: true; result: Omit<GeminiResult, 'attempts' | 'hedged'> }
  | { ok: false; error: GeminiError };

interface Running {
  done: Promise<AttemptOutcome>;
  progressed: () => boolean;
  label: string;
  /** 몇 번째 모델로 보냈는지 */
  route: number;
}

function startAttempt(
  lease: KeyLease,
  route: number,
  req: GeminiRequest,
  mode: AttemptMode,
  t: GeminiTuning,
  fetchImpl: FetchLike,
  deadlineAt: number,
  parentSignal: AbortSignal,
): Running {
  const model = req.model ?? config.gemini.model;
  let progressed = false;
  const started = Date.now();
  const done = runOnce(lease.apiKey, req, mode, t, fetchImpl, deadlineAt, parentSignal, () => {
    progressed = true;
  }).then(
    (r): AttemptOutcome => {
      const latencyMs = Date.now() - started;
      lease.release({ kind: 'success', latencyMs, tokensIn: r.tokensIn, tokensOut: r.tokensOut });
      overloadedUntil.delete(model);
      return {
        ok: true,
        result: { text: r.text, model, tokensIn: r.tokensIn, tokensOut: r.tokensOut, keyId: lease.keyId },
      };
    },
    (e: unknown): AttemptOutcome => {
      const err = e instanceof GeminiError ? e : new GeminiError('network', 'unexpected error');
      err.keyId = lease.keyId;
      if (err.code === 'aborted') {
        lease.release({ kind: 'aborted' });
      } else {
        // 5xx 와 정체는 모델 쪽 사정이다 → 키에 벌점을 주지 않고, 그 모델을 잠시 뒤로 미룬다
        const modelBusy = err.code === 'stalled' || (err.code === 'upstream_error' && (err.httpStatus ?? 0) >= 500);
        if (modelBusy) overloadedUntil.set(model, Date.now() + OVERLOADED_MS);
        lease.release({ kind: 'error', error: modelBusy ? { code: 'overloaded' } : err });
        console.warn(`[gemini] ${model} ${lease.label} 실패 code=${err.code}${err.httpStatus ? ` status=${err.httpStatus}` : ''}`);
      }
      return { ok: false, error: err };
    },
  );
  return { done, progressed: () => progressed, label: lease.label, route };
}

// -----------------------------------------------------------------------------
// 공개 API
// -----------------------------------------------------------------------------
export async function generateJson(req: GeminiRequest, deps: GeminiDeps = {}): Promise<GeminiResult> {
  const pool = deps.pool ?? getKeyPool();
  // 갈 수 있는 길: (사진이면 사진 전용 모델 →) 기본 모델 → 대체 모델들. 모델을 정해 둔 요청(코치)과 키 풀을 따로 준 요청에는 대체 모델이 없다
  const routes: GeminiRoute[] = [
    ...(req.photo ? (deps.photoRoutes ?? (deps.pool || req.model ? [] : getPhotoRoutes())) : []),
    { model: req.model ?? config.gemini.model, pool },
    ...(deps.fallbacks ?? (deps.pool || req.model ? [] : getFallbackRoutes())),
  ];
  const photoFirst = !!req.photo && routes[0]!.model !== (req.model ?? config.gemini.model);
  const t: GeminiTuning = {
    ...defaultTuning(pool, routes.length),
    // 사진 전용 모델은 첫 글자까지 20초 넘게 걸리는 일이 흔하다 → 그 전에 끊지 않는다 (늦으면 예비로 준비한 답을 쓴다)
    ...(photoFirst ? { preferFirstMs: config.gemini.photoWaitMs, firstByteTimeoutMs: Math.max(config.gemini.firstByteTimeoutMs, config.gemini.photoWaitMs + 5_000) } : {}),
    ...deps.tuning,
  };
  const fetchImpl = deps.fetchImpl ?? fetch;
  if (pool.size === 0) throw new GeminiError('not_configured', 'no Gemini API key configured');

  const priority = req.priority ?? 'interactive';
  const startedAt = Date.now();
  const deadlineAt =
    startedAt + (req.deadlineMs ?? (priority === 'batch' ? config.gemini.batchTimeoutMs : config.gemini.timeoutMs));
  /** 길마다: 이 요청에서 쓴 키, 보낸 횟수, 이 요청에는 더 쓰지 않을지 (차단·거절된 모델) */
  const used = routes.map(() => ({ tried: new Set<string>(), launches: 0, closed: false }));
  const running = new Set<Running>();
  const parent = new AbortController();
  const onCallerAbort = () => parent.abort();
  if (deps.signal?.aborted) throw new GeminiError('aborted', 'aborted by caller');
  deps.signal?.addEventListener('abort', onCallerAbort, { once: true });
  let mode: AttemptMode = {
    thinkingLevel: req.thinkingLevel ?? (req.photo ? config.gemini.photoThinkingLevel : t.thinkingLevel),
    maxOutputTokens: req.maxOutputTokens ?? t.maxOutputTokens,
  };
  let launches = 0;
  let hedges = 0;
  const maxHedges = Math.max(1, routes.length - 1);
  /** 이어서 몇 번 "모델이 바쁘다"를 받았는지 */
  let overloads = 0;
  let lastError: GeminiError | null = null;
  /** 예비 요청이 먼저 준 답: 사진 전용 모델의 답을 기다리는 동안 들고 있는다 */
  let spare: GeminiResult | null = null;
  const firstRunning = () => [...running].some((r) => r.route === 0);

  /** 지금 보낼 만한 길 (나은 것부터): 없어지지 않았고 → 이미 기다리는 중이 아니고 → 덜 바쁘고 → 피하라고 하지 않았고 → 덜 써 봤고 → 앞의 것 */
  const openRoutes = (): number[] => {
    const inFlight = new Set([...running].map((r) => r.route));
    const score = (i: number) => {
      const { model } = routes[i]!;
      // 먼저 쓰기로 한 사진 전용 모델은 방금 붐볐어도 처음 한 번은 먼저 묻는다 (예비 답이 곧 준비된다)
      const busy = within(overloadedUntil, model) && !(photoFirst && i === 0 && used[0]!.launches === 0);
      return [within(retiredUntil, model) ? 1 : 0, inFlight.has(i) ? 1 : 0, busy ? 1 : 0, model === req.avoidModel ? 1 : 0, used[i]!.launches, i];
    };
    return routes
      .map((_, i) => i)
      .filter((i) => !used[i]!.closed)
      .map((i) => [i, score(i)] as const)
      .sort(([, x], [, y]) => {
        for (let k = 0; k < x.length; k++) if (x[k] !== y[k]) return x[k]! - y[k]!;
        return 0;
      })
      .map(([i]) => i);
  };

  const launch = async (waitMs: number, hedge = false, only?: number): Promise<boolean> => {
    if (launches >= t.maxLaunches || parent.signal.aborted) return false;
    if (deadlineAt - Date.now() < t.minAttemptMs) return false;
    const open = openRoutes().filter((i) => only === undefined || i === only);
    const lease = async (i: number, wait: number) => {
      const l = await routes[i]!.pool.acquire({ priority, avoid: used[i]!.tried, tokens: estimateInputTokens(req), waitMs: wait });
      return l ? { i, l } : null;
    };
    let got: { i: number; l: KeyLease } | null = null;
    for (const i of open) {
      // 같은 모델로 보내는 예비 요청은 쓰지 않은 키가 있고 하루 예산이 충분할 때만
      const same = [...running].some((r) => r.route === i);
      if (hedge && !routes[i]!.pool.canHedge(same ? used[i]!.tried : new Set(), i === 0 ? t.hedgeMinBudgetRatio : 0, estimateInputTokens(req))) continue;
      got = await lease(i, 0);
      if (got) break;
    }
    // 바로 쓸 키가 어느 모델에도 없으면, 쓸 수 있는 첫 모델의 대기열에서 기다린다
    if (!got && !hedge) {
      const first = open.find((i) => !routes[i]!.pool.isExhausted(priority));
      const wait = Math.max(0, Math.min(waitMs, deadlineAt - Date.now() - t.minAttemptMs));
      if (first !== undefined && wait > 0) got = await lease(first, wait);
    }
    if (!got) return false;
    if (parent.signal.aborted) {
      got.l.release({ kind: 'aborted' });
      return false;
    }
    const { i, l } = got;
    used[i]!.tried.add(l.keyId);
    used[i]!.launches += 1;
    launches += 1;
    running.add(startAttempt(l, i, { ...req, model: routes[i]!.model }, { ...mode }, t, fetchImpl, deadlineAt, parent.signal));
    return true;
  };

  const allExhausted = () => routes.every((r) => r.pool.isExhausted(priority));
  const finalError = (): GeminiError => {
    let e = lastError;
    if (!e || (e.code === 'rate_limited' && allExhausted())) {
      e = allExhausted()
        ? new GeminiError('quota_exhausted', 'all API keys exhausted for today')
        : (e ?? new GeminiError('all_keys_busy', 'no API key available right now'));
    }
    e.attempts = launches;
    return e;
  };

  const waitForKey = () => (priority === 'batch' ? t.batchAcquireWaitMs : t.acquireWaitMs);
  /** 취소되면 바로 깨는 잠깐의 쉼 */
  const rest = (ms: number) =>
    new Promise<void>((resolve) => {
      if (ms <= 0 || parent.signal.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        parent.signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      parent.signal.addEventListener('abort', done, { once: true });
    });

  try {
    if (!(await launch(waitForKey()))) throw finalError();

    while (running.size > 0) {
      type Ev = { kind: 'done'; r: Running; o: AttemptOutcome } | { kind: 'hedge' } | { kind: 'waited' };
      const events: Array<Promise<Ev>> = [...running].map((r) => r.done.then((o): Ev => ({ kind: 'done', r, o })));
      let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
      if (spare) {
        events.push(
          new Promise<Ev>((resolve) => {
            const wait = deps.hurry?.aborted ? 0 : Math.max(0, startedAt + t.preferFirstMs - Date.now());
            hedgeTimer = setTimeout(() => resolve({ kind: 'waited' }), wait);
            deps.hurry?.addEventListener('abort', () => resolve({ kind: 'waited' }), { once: true });
          }),
        );
      } else if (hedges < maxHedges && priority === 'interactive' && t.hedgeAfterMs > 0 && launches < t.maxLaunches) {
        events.push(
          new Promise<Ev>((resolve) => {
            hedgeTimer = setTimeout(() => resolve({ kind: 'hedge' }), Math.max(0, startedAt + t.hedgeAfterMs * (hedges + 1) - Date.now()));
          }),
        );
      }
      const ev = await Promise.race(events);
      clearTimeout(hedgeTimer);

      if (ev.kind === 'waited') return { ...spare!, attempts: launches };
      if (ev.kind === 'hedge') {
        hedges += 1;
        // 첫 데이터조차 없는 느린 요청뿐이면 예비 요청을 보낸다 (다른 모델이 있으면 다른 모델로)
        const waiting = [...running];
        if (waiting.every((r) => !r.progressed()) && (await launch(0, true))) {
          console.info(`[gemini] ${waiting.map((r) => `${routes[r.route]!.model} ${r.label}`).join(', ')} 응답 지연 → 병렬 요청(hedge)`);
        }
        continue;
      }

      running.delete(ev.r);
      if (ev.o.ok) {
        learnTokenRatio(req, ev.o.result.tokensIn);
        const result = { ...ev.o.result, attempts: launches, hedged: hedges > 0 && launches > 1 };
        if (ev.r.route === 0 || !firstRunning() || Date.now() >= startedAt + t.preferFirstMs) return result;
        if (!spare) {
          spare = result;
          deps.onSpare?.(result);
        }
        continue;
      }
      // 사진 전용 모델이 혼잡하다: 예비 답을 준비시키면서, 기다리기로 한 시간 안에서는 다른 키로 다시 묻는다
      if (t.preferFirstMs > 0 && ev.r.route === 0 && ev.o.error.code === 'upstream_error' && startedAt + t.preferFirstMs - Date.now() > t.retryFirstRoomMs) {
        lastError = ev.o.error;
        if (!spare && running.size === 0) await launch(0);
        const again = !firstRunning() && (await launch(0, false, 0));
        if (again || running.size > 0) continue;
      }
      // 답을 이미 하나 들고 있다: 기다리던 사진 전용 모델이 실패했으면 그 답으로 끝낸다 (새로 묻지 않는다)
      if (spare && ev.o.error.code !== 'aborted') {
        if (firstRunning()) continue;
        return { ...spare, attempts: launches };
      }
      const err = ev.o.error;
      if (err.code === 'aborted') {
        if (parent.signal.aborted && running.size === 0) {
          err.attempts = launches;
          throw err; // 호출자가 취소
        }
        continue;
      }
      lastError = err;
      if (err.code === 'truncated') {
        // 잘림: 다음 시도는 추론을 줄이고 출력 한도를 늘린다
        mode = { thinkingLevel: 'low', maxOutputTokens: Math.min(mode.maxOutputTokens * 2, 65_536) };
      }
      if (err.mediaResolutionRejected && !mediaResolutionDisabled) {
        // 모델이 mediaResolution 을 지원하지 않음 → 끄고 바로 다시 요청
        mediaResolutionDisabled = true;
        console.warn('[gemini] 모델이 mediaResolution 설정을 거부해 기본 해상도로 전환합니다.');
        if (running.size === 0 && (await launch(0))) continue;
      }
      if (!FAILOVER_CODES.has(err.code)) {
        // 차단/잘못된 요청/없는 모델: 같은 모델에는 다시 보내도 소용없다 → 다른 모델이 있으면 그 모델에 묻는다
        if (err.httpStatus === 404) retiredUntil.set(routes[ev.r.route]!.model, Date.now() + RETIRED_MS);
        used[ev.r.route]!.closed = true;
        const elsewhere = err.code !== 'timeout' && (running.size > 0 || openRoutes().length > 0);
        if (!elsewhere) {
          err.attempts = launches;
          throw err;
        }
      }
      overloads = err.code === 'upstream_error' || err.code === 'stalled' ? overloads + 1 : 0;
      if (running.size === 0) {
        // failover: 다른 모델 / 다른 키로 즉시 재요청 (같은 키는 가능한 한 피한다).
        // 모델마다 한 번씩(모델이 하나면 두 번) 바쁘다고 했으면 조금씩 쉬어 가며 다시 보낸다
        const free = Math.max(2, routes.length);
        if (overloads >= free) await rest(Math.min(4_000, t.overloadBackoffMs * 2 ** (overloads - free), Math.max(0, deadlineAt - Date.now() - t.minAttemptMs)));
        const wait = priority === 'batch' ? Math.min(t.batchAcquireWaitMs, (err.retryAfterMs ?? 0) + 1_000) : t.acquireWaitMs;
        if (!(await launch(wait))) break;
      }
    }
    if (parent.signal.aborted) {
      const e = new GeminiError('aborted', 'aborted by caller');
      e.attempts = launches;
      throw e;
    }
    throw finalError();
  } finally {
    deps.signal?.removeEventListener('abort', onCallerAbort);
    parent.abort(); // 남은(진) 요청 취소
  }
}

/** 테스트용: 모듈 전역 상태 초기화 */
export function __resetGeminiStateForTests() {
  tokenRatio.clear();
  mediaResolutionDisabled = false;
  sharedPool = null;
  sharedCoachPool = null;
  sharedFallbacks = null;
  sharedPhoto = null;
  overloadedUntil.clear();
  retiredUntil.clear();
}

const promptCache = new Map<string, string>();

export type PromptName = 'food_analysis' | 'food_match' | 'brand_match' | 'food_estimate' | 'food_confirm' | 'label_verify' | 'label_recheck' | 'weekly_adjustment' | 'coach_persona' | 'coach_target' | 'coach_meal' | 'coach_workout' | 'money_scan';

/** 코치의 시스템 프롬프트 = 전담 코치의 성격·원칙(coach_persona) + 그때 할 일 */
export function coachSystemPrompt(task: 'coach_target' | 'coach_meal' | 'coach_workout' | 'weekly_adjustment'): string {
  return `${loadPrompt('coach_persona')}

${loadPrompt(task)}`;
}

/** prompts/<name>.md 를 읽는다 (시스템 프롬프트는 용도별로 파일을 분리) */
export function loadPrompt(name: PromptName): string {
  let p = promptCache.get(name);
  if (!p) {
    p = fs.readFileSync(path.join(config.promptsDir, `${name}.md`), 'utf8');
    promptCache.set(name, p);
  }
  return p;
}
