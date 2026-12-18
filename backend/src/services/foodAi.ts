import { config } from '../config.js';
import { pgKeyUsageStore } from '../repositories/pgKeyUsageStore.js';
import { GeminiError, analysisExhausted, generateJson, getKeyPool, type FetchLike, type GeminiDeps, type GeminiRequest, type GeminiResult } from './gemini.js';
import { keyFingerprint, quotaDayKey, type KeyUsageStore } from './geminiKeyPool.js';

/**
 * 음식 분석(이름·열량·탄단지)에만 쓰는 AI 의 순서.
 *
 *   ① ChatGPT (OpenAI)  →  ② Claude (Anthropic)  →  ③ 지금까지의 Gemini (무료 키, generateJson)
 *
 *  - 유료 크레딧으로 쓰는 ①②가 항상 먼저다. 가계부와 코치는 이 파일을 쓰지 않는다 (크레딧을 쓰지 않는다).
 *  - 크레딧을 다 쓰면 그 회사를 건너뛴다. 다시 충전했을 수 있으므로 30분마다 한 번만 확인한다 (거절된 요청에는 요금이 없다).
 *  - 앞의 AI 가 실패하면 바로, 늦으면 hedgeAfterMs 뒤에 다음 AI 에게도 묻고, 먼저 온 답을 쓴다.
 *
 *  보안: 키는 서버의 환경변수에만 있다. 오류 로그에는 상태 코드와 오류의 종류만 남긴다 (키·요청 본문·사진은 남기지 않는다).
 */
export type PaidProvider = 'openai' | 'anthropic';

export interface PaidRoute {
  provider: PaidProvider;
  model: string;
  /** 추론 수준 */
  effort: string;
  apiKey: string;
  /** 키의 지문 (원문은 기록하지 않는다) */
  keyId: string;
  apiBase: string;
}

export interface FoodAiDeps extends GeminiDeps {
  /** 먼저 물을 유료 모델. 생략하면: 키 풀이나 fetch 를 따로 준 요청(테스트)은 없음, 아니면 설정의 모델 */
  paid?: PaidRoute[];
  /** 앞의 AI 가 이만큼 답이 없으면 다음 AI 에게도 묻는다 */
  paidHedgeAfterMs?: number;
}

type PaidErrorKind = 'credit' | 'invalid_key' | 'no_model' | 'rate_limited' | 'other';

/** 크레딧이 없다 / 키가 잘못됐다 / 모델이 없다 → 한동안 부르지 않는다 */
const BLOCK_MS: Record<PaidErrorKind, number> = { credit: 30 * 60_000, invalid_key: 60 * 60_000, no_model: 60 * 60_000, rate_limited: 20_000, other: 0 };
const MAX_OUTPUT_TOKENS = 16_000;
const blocked = new Map<string, { until: number; kind: PaidErrorKind }>();
const routeKey = (r: PaidRoute) => `${r.provider}:${r.keyId}`;
const blockOf = (r: PaidRoute) => {
  const b = blocked.get(routeKey(r));
  return b && b.until > Date.now() ? b : null;
};

let shared: PaidRoute[] | null = null;
export function getPaidRoutes(): PaidRoute[] {
  if (!shared) {
    const { openai, anthropic } = config.foodAi;
    shared = (
      [
        ['openai', openai],
        ['anthropic', anthropic],
      ] as const
    )
      .filter(([, c]) => c.apiKey !== '' && c.model !== 'off')
      .map(([provider, c]) => ({ provider, model: c.model, effort: c.effort, apiKey: c.apiKey, keyId: keyFingerprint(c.apiKey), apiBase: c.apiBase }));
  }
  return shared;
}

/** 이 요청에 쓸 유료 모델 (키 풀이나 fetch 를 따로 준 요청은 없음) */
const paidOf = (deps: FoodAiDeps): PaidRoute[] => deps.paid ?? (deps.pool || deps.fetchImpl ? [] : getPaidRoutes());
/** 지금 쓸 수 있는 유료 모델이 있는가 */
const paidAvailable = (routes: PaidRoute[]): boolean => routes.some((r) => !blockOf(r));

/** 음식을 분석할 수 있는 키가 하나라도 있는가 / 오늘 쓸 수 있는 것이 하나도 남지 않았는가 */
export const foodAiConfigured = (): boolean => getPaidRoutes().length > 0 || getKeyPool().size > 0;
export const foodAiExhausted = (): boolean => !paidAvailable(getPaidRoutes()) && analysisExhausted();
/** 꼭 필요하지는 않은 요청(다시 보기)을 해도 되는가: 유료 모델이 있거나, Gemini 의 하루 예산이 넉넉하다 */
export const foodAiHasRoom = (deps: FoodAiDeps): boolean => paidAvailable(paidOf(deps)) || (deps.pool ?? getKeyPool()).hasBudget(config.verify.minBudgetRatio);

/** 관리자 화면용: 유료 모델과 지금 상태 (키는 지문만) */
export function paidStatus(): Array<{ provider: PaidProvider; model: string; keyId: string; blocked: PaidErrorKind | null }> {
  return getPaidRoutes().map((r) => ({ provider: r.provider, model: r.model, keyId: r.keyId, blocked: blockOf(r)?.kind ?? null }));
}

let usage: KeyUsageStore | null = null;
/** 키마다 하루 사용량을 Gemini 키와 같은 표에 남긴다 (관리자 화면이 함께 보여 준다) */
function recordUsage(r: PaidRoute, ok: boolean, rateLimited: boolean, tokensIn: number | null, tokensOut: number | null) {
  if (config.isTest) return;
  usage ??= pgKeyUsageStore();
  usage.record(r.keyId, quotaDayKey(Date.now(), config.gemini.quotaTimeZone), {
    requests: 1,
    ...(ok ? { successes: 1 } : rateLimited ? { rateLimited: 1 } : { failures: 1 }),
    tokensIn: tokensIn ?? 0,
    tokensOut: tokensOut ?? 0,
  });
}

// -----------------------------------------------------------------------------
// 요청 형식: Gemini 요청을 각 회사의 형식으로 옮긴다 (지시문·사진·스키마는 같다)
// -----------------------------------------------------------------------------
interface GeminiSchema {
  type: string;
  description?: string;
  nullable?: boolean;
  enum?: readonly string[];
  items?: GeminiSchema;
  properties?: Record<string, GeminiSchema>;
  propertyOrdering?: readonly string[];
}

/** Gemini 의 responseSchema → 표준 JSON 스키마. 모든 칸을 필수로 두고(비우려면 null), 정해 둔 칸만 받는다 */
export function toJsonSchema(s: GeminiSchema): Record<string, unknown> {
  const type = s.type.toLowerCase();
  const out: Record<string, unknown> = { type: s.nullable ? [type, 'null'] : type };
  if (s.description) out.description = s.description;
  if (s.enum) out.enum = s.nullable ? [...s.enum, null] : [...s.enum];
  if (s.items) out.items = toJsonSchema(s.items);
  if (s.properties) {
    const keys = [...(s.propertyOrdering ?? Object.keys(s.properties))];
    out.properties = Object.fromEntries(keys.map((k) => [k, toJsonSchema(s.properties![k]!)]));
    out.required = keys;
    out.additionalProperties = false;
  }
  return out;
}

const schemaCache = new WeakMap<object, Record<string, unknown>>();
function jsonSchemaOf(req: GeminiRequest): Record<string, unknown> {
  let s = schemaCache.get(req.responseSchema);
  if (!s) schemaCache.set(req.responseSchema, (s = toJsonSchema(req.responseSchema as unknown as GeminiSchema)));
  return s;
}

const openaiContent = (parts: GeminiRequest['parts']) =>
  parts.map((p) =>
    'text' in p ? { type: 'input_text', text: p.text } : { type: 'input_image', image_url: `data:${p.inlineData.mimeType};base64,${p.inlineData.data}`, detail: 'high' },
  );
/** Claude 는 사진을 글보다 먼저 준다 */
const anthropicContent = (parts: GeminiRequest['parts']) => [
  ...parts.filter((p) => 'inlineData' in p).map((p) => ({ type: 'image', source: { type: 'base64', media_type: p.inlineData.mimeType, data: p.inlineData.data } })),
  ...parts.filter((p) => 'text' in p).map((p) => ({ type: 'text', text: p.text })),
];

function openaiRequest(r: PaidRoute, req: GeminiRequest) {
  return {
    url: `${r.apiBase}/responses`,
    headers: { authorization: `Bearer ${r.apiKey}` },
    body: {
      model: r.model,
      // 요청과 답을 OpenAI 쪽에 남겨 두지 않는다
      store: false,
      reasoning: { effort: r.effort },
      max_output_tokens: MAX_OUTPUT_TOKENS,
      instructions: req.systemPrompt,
      input: [
        {
          role: 'user',
          content: openaiContent(req.parts),
        },
      ],
      text: { format: { type: 'json_schema', name: 'answer', strict: true, schema: jsonSchemaOf(req) } },
    },
  };
}

function anthropicRequest(r: PaidRoute, req: GeminiRequest) {
  // 음식 분석의 스키마는 칸이 많아 강제 형식(output_config.format)으로 보내면 거절된다("compiled grammar is too large")
  // → 스키마를 지시문에 적고, 답은 다른 모델의 답과 똑같이 서버가 검증한다
  const system = `${req.systemPrompt}\n\n## 답의 형식 (JSON 스키마)\n아래 스키마에 맞는 JSON 하나만 답합니다. 설명이나 코드 울타리를 붙이지 않습니다.\n${JSON.stringify(jsonSchemaOf(req))}`;
  return {
    url: `${r.apiBase}/messages`,
    headers: { 'x-api-key': r.apiKey, 'anthropic-version': '2023-06-01' },
    body: {
      model: r.model,
      max_tokens: MAX_OUTPUT_TOKENS,
      output_config: { effort: r.effort },
      // 지시문은 늘 같다 → 5분 안에 이어지는 요청은 이 부분의 값이 1/20 이 된다
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      messages: [
        {
          role: 'user',
          content: anthropicContent(req.parts),
        },
      ],
    },
  };
}

// -----------------------------------------------------------------------------
// 답 읽기
// -----------------------------------------------------------------------------
interface OpenaiBody {
  status?: string;
  incomplete_details?: { reason?: string } | null;
  output?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: ErrorBody | null;
}
interface AnthropicBody {
  stop_reason?: string;
  content?: Array<{ type?: string; text?: string }>;
  usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number };
  error?: ErrorBody | null;
}
interface ErrorBody {
  type?: string;
  code?: string | null;
  message?: string;
  details?: { error_code?: string } | null;
}

/** 코드 울타리나 앞뒤의 말이 붙어 왔으면 JSON 만 남긴다 */
const onlyJson = (s: string): string => {
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  return a >= 0 && b > a ? s.slice(a, b + 1) : s;
};

interface Answer {
  text: string;
  tokensIn: number | null;
  tokensOut: number | null;
}

function checkedJson(text: string): string {
  const json = onlyJson(text);
  if (!json.trim()) throw new GeminiError('empty_response', 'empty response');
  try {
    JSON.parse(json);
  } catch {
    throw new GeminiError('invalid_json', 'response text is not valid JSON');
  }
  return json;
}

function readOpenai(b: OpenaiBody): Answer {
  if (b.status === 'incomplete') {
    throw b.incomplete_details?.reason === 'content_filter' ? new GeminiError('blocked', 'content filter') : new GeminiError('truncated', 'response truncated');
  }
  const parts = (b.output ?? []).flatMap((o) => o.content ?? []);
  if (parts.some((p) => p.type === 'refusal')) throw new GeminiError('blocked', 'refusal');
  const text = parts.filter((p) => p.type === 'output_text').map((p) => p.text ?? '').join('');
  return { text: checkedJson(text), tokensIn: b.usage?.input_tokens ?? null, tokensOut: b.usage?.output_tokens ?? null };
}

function readAnthropic(b: AnthropicBody): Answer {
  if (b.stop_reason === 'refusal') throw new GeminiError('blocked', 'refusal');
  if (b.stop_reason === 'max_tokens' || b.stop_reason === 'pause_turn') throw new GeminiError('truncated', 'response truncated');
  const text = (b.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('');
  const u = b.usage;
  return {
    text: checkedJson(text),
    tokensIn: u ? (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) : null,
    tokensOut: u?.output_tokens ?? null,
  };
}

/** 크레딧·지출 한도가 끝났다는 오류인가 (분당 한도에 걸린 429 와 가른다) */
const OPENAI_CREDIT = /^(credit_balance_exhausted|insufficient_quota|billing_\w+|(organization|project|api_key)_spend_limit_exceeded|organization_usage_limit_exceeded)$/;

export function paidErrorKind(provider: PaidProvider, status: number, e: ErrorBody | null | undefined): PaidErrorKind {
  const credit =
    provider === 'openai'
      ? OPENAI_CREDIT.test(e?.code ?? '') || OPENAI_CREDIT.test(e?.type ?? '')
      : e?.type === 'billing_error' || e?.details?.error_code === 'enforced_spend_limit_reached' || /credit balance is too low/i.test(e?.message ?? '');
  if (status === 402 || credit) return 'credit';
  if (status === 401 || status === 403) return 'invalid_key';
  if (status === 404) return 'no_model';
  if (status === 429) return 'rate_limited';
  return 'other';
}

interface HttpRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

async function callPaid(r: PaidRoute, { url, headers, body }: HttpRequest, fetchImpl: FetchLike, timeoutMs: number, signal: AbortSignal): Promise<Omit<GeminiResult, 'attempts' | 'hedged'>> {
  const timeout = AbortSignal.timeout(Math.max(1, timeoutMs));
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, timeout]),
    });
    const json = (await res.json().catch((err: Error) => {
      if (signal.aborted || timeout.aborted) throw err;
      return {};
    })) as OpenaiBody & AnthropicBody;
    if (!res.ok) {
      const kind = paidErrorKind(r.provider, res.status, json.error);
      const retryAfter = Number(res.headers.get('retry-after'));
      const ms = kind === 'rate_limited' && retryAfter > 0 ? Math.min(retryAfter * 1000, 5 * 60_000) : BLOCK_MS[kind];
      // 검색 도구만 쓸 수 없는 것(403, 404)일 수 있다 → 그 일로 사진 분석까지 멈추지 않는다
      const searchOnly = 'tools' in body && (res.status === 403 || kind === 'no_model');
      if (ms > 0 && !searchOnly) blocked.set(routeKey(r), { until: Date.now() + ms, kind });
      const code = kind === 'credit' ? 'quota_exhausted' : kind === 'invalid_key' ? 'invalid_key' : kind === 'rate_limited' ? 'rate_limited' : res.status >= 500 ? 'upstream_error' : 'bad_request';
      console.warn(`[food-ai] ${r.model} 실패 status=${res.status} ${json.error?.code ?? json.error?.type ?? ''}${kind === 'credit' ? ' → 크레딧이 없어 다음 AI 로 넘어갑니다 (30분 뒤 다시 확인)' : ''}`);
      throw new GeminiError(code, `${r.provider} ${res.status}`, { httpStatus: res.status });
    }
    const answer = r.provider === 'openai' ? readOpenai(json) : readAnthropic(json);
    blocked.delete(routeKey(r));
    recordUsage(r, true, false, answer.tokensIn, answer.tokensOut);
    return { ...answer, model: r.model, keyId: r.keyId };
  } catch (err) {
    let e: GeminiError;
    if (signal.aborted) e = new GeminiError('aborted', 'aborted');
    else if (err instanceof GeminiError) e = err;
    else if (timeout.aborted) e = new GeminiError('timeout', 'deadline exceeded');
    else e = new GeminiError('network', `network error: ${(err as Error)?.name ?? 'unknown'}`);
    e.keyId = r.keyId;
    if (e.code !== 'aborted') {
      recordUsage(r, false, e.code === 'rate_limited' || e.code === 'quota_exhausted', null, null);
      if (e.httpStatus === undefined) console.warn(`[food-ai] ${r.model} 실패 code=${e.code}`);
    }
    throw e;
  }
}

// -----------------------------------------------------------------------------
// 공개 API
// -----------------------------------------------------------------------------
/** 조금 뒤에 다시 하면 될 수 있는 실패 */
const PASSING: ReadonlySet<string> = new Set(['upstream_error', 'network', 'timeout', 'rate_limited', 'truncated', 'empty_response', 'invalid_json']);

/** 음식 분석의 요청 하나를 순서대로 묻는다. 답의 형식과 오류는 generateJson 과 같다 */
export async function askFood(req: GeminiRequest, deps: FoodAiDeps = {}): Promise<GeminiResult> {
  const all = paidOf(deps);
  // 방금 쓸 수 없는 답을 준 모델은 뒤로 미룬다
  const routes = all.filter((r) => !blockOf(r) && r.model !== req.avoidModel);
  if (routes.length === 0) return generateJson(req, deps);
  if (deps.signal?.aborted) throw new GeminiError('aborted', 'aborted by caller');

  const fetchImpl = deps.fetchImpl ?? fetch;
  const deadlineAt = Date.now() + (req.deadlineMs ?? config.gemini.timeoutMs);
  const hedgeAfterMs = deps.paidHedgeAfterMs ?? config.foodAi.hedgeAfterMs;
  const others = new AbortController();
  const signal = deps.signal ? AbortSignal.any([deps.signal, others.signal]) : others.signal;
  /** 물을 차례: 유료 모델들 → 지금까지의 Gemini */
  const lanes: Array<() => Promise<GeminiResult>> = [
    ...routes.map((r) => async () => ({ ...(await callPaid(r, r.provider === 'openai' ? openaiRequest(r, req) : anthropicRequest(r, req), fetchImpl, deadlineAt - Date.now(), signal)), attempts: 1, hedged: false })),
    () => generateJson({ ...req, deadlineMs: Math.max(1, deadlineAt - Date.now()) }, { ...deps, signal }),
  ];

  type Outcome = { lane: number; result?: GeminiResult; error?: GeminiError };
  const running = new Map<number, Promise<Outcome>>();
  const errors: Array<{ lane: number; error: GeminiError }> = [];
  let next = 0;
  let attempts = 0;
  const start = () => {
    const lane = next++;
    running.set(
      lane,
      lanes[lane]!().then(
        (result) => ({ lane, result }),
        (err: unknown) => ({ lane, error: err instanceof GeminiError ? err : new GeminiError('network', 'unexpected error') }),
      ),
    );
  };

  try {
    start();
    while (running.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<null>((resolve) => {
        if (next < lanes.length && hedgeAfterMs > 0) timer = setTimeout(() => resolve(null), hedgeAfterMs);
      });
      const done = await Promise.race([...running.values(), late]);
      clearTimeout(timer);
      if (!done) {
        console.info('[food-ai] 답이 늦어 다음 AI 에게도 묻습니다.');
        start();
        continue;
      }
      running.delete(done.lane);
      if (done.result) {
        attempts += done.result.attempts + running.size; // 함께 묻던 요청도 보낸 것은 보낸 것이다
        return { ...done.result, attempts, hedged: done.result.hedged || running.size > 0 };
      }
      attempts += done.lane < routes.length ? 1 : done.error!.attempts;
      if (deps.signal?.aborted) break;
      errors.push({ lane: done.lane, error: done.error! });
      // 실패했으면 기다리지 않고 바로 다음 AI 에게 묻는다
      if (running.size === 0 && next < lanes.length) start();
    }
    if (deps.signal?.aborted) throw Object.assign(new GeminiError('aborted', 'aborted by caller'), { attempts });
    // 모두 실패: 마지막 AI(Gemini)의 오류. 다만 유료 모델이 잠깐 안 된 것이면 그 오류로 알린다 → 작업이 조금 뒤 다시 시도된다
    const last = errors.find((e) => e.lane === lanes.length - 1)?.error ?? errors.at(-1)!.error;
    const passing = errors.find((e) => e.lane < routes.length && PASSING.has(e.error.code))?.error;
    throw Object.assign(passing && !PASSING.has(last.code) ? passing : last, { attempts });
  } finally {
    others.abort(); // 남은(진) 요청 취소
  }
}

// -----------------------------------------------------------------------------
// 웹에서 찾기: 파는 음식의 공식 영양값 (officialFacts.ts)
// -----------------------------------------------------------------------------
export interface WebQuery {
  systemPrompt: string;
  /** 사진과 글 */
  parts: GeminiRequest['parts'];
  /** Gemini 형식의 스키마 (칸이 적어 두 회사 모두 강제 형식으로 보낸다) */
  schema: Record<string, unknown>;
  /** 검색 도구를 쓸 수 있는 횟수의 상한 (검색 1번에 약 $0.01) */
  maxSearches: number;
  deadlineMs: number;
}

function webRequest(r: PaidRoute, q: WebQuery): HttpRequest {
  const schema = toJsonSchema(q.schema as unknown as GeminiSchema);
  const where = { type: 'approximate', country: 'KR' };
  if (r.provider === 'openai') {
    return {
      url: `${r.apiBase}/responses`,
      headers: { authorization: `Bearer ${r.apiKey}` },
      body: {
        model: r.model,
        store: false,
        reasoning: { effort: r.effort },
        max_output_tokens: MAX_OUTPUT_TOKENS,
        instructions: q.systemPrompt,
        input: [{ role: 'user', content: openaiContent(q.parts) }],
        tools: [{ type: 'web_search', search_context_size: 'low', user_location: where }],
        max_tool_calls: q.maxSearches,
        text: { format: { type: 'json_schema', name: 'answer', strict: true, schema } },
      },
    };
  }
  return {
    url: `${r.apiBase}/messages`,
    headers: { 'x-api-key': r.apiKey, 'anthropic-version': '2023-06-01' },
    body: {
      model: r.model,
      max_tokens: MAX_OUTPUT_TOKENS,
      output_config: { effort: r.effort, format: { type: 'json_schema', schema } },
      system: q.systemPrompt,
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: q.maxSearches, user_location: where }],
      messages: [{ role: 'user', content: anthropicContent(q.parts) }],
    },
  };
}

/** 웹에서 찾을 수 있는가 (검색 도구는 유료 모델에만 있다) */
export const canSearchWeb = (deps: FoodAiDeps): boolean => paidAvailable(paidOf(deps));

/**
 * 웹을 검색해 답하게 한다. 순서는 음식 분석과 같다(ChatGPT → Claude). 앞의 AI 가 실패했을 때만 다음 AI 에게 묻는다
 * (검색한 글까지 읽느라 한 번에 $0.05~0.2 가 든다 → 늦다고 둘에게 함께 묻지 않는다). 모두 실패하면 오류를 던진다.
 */
export async function askWeb(q: WebQuery, deps: FoodAiDeps): Promise<GeminiResult> {
  const deadlineAt = Date.now() + q.deadlineMs;
  const signal = deps.signal ?? new AbortController().signal;
  let last = new GeminiError('not_configured', 'no web search route');
  let attempts = 0;
  for (const r of paidOf(deps).filter((x) => !blockOf(x))) {
    const left = deadlineAt - Date.now();
    if (signal.aborted || (attempts > 0 && left < 6_000)) break;
    attempts += 1;
    try {
      return { ...(await callPaid(r, webRequest(r, q), deps.fetchImpl ?? fetch, left, signal)), attempts, hedged: false };
    } catch (err) {
      last = err as GeminiError;
    }
  }
  throw Object.assign(last, { attempts });
}

/** 테스트용: 모듈 전역 상태 초기화 */
export function __resetFoodAiForTests() {
  blocked.clear();
  shared = null;
}
