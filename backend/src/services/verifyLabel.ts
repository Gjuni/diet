import { config } from '../config.js';
import {
  LABEL_SCHEMA,
  labelImageIndex,
  rawLabelSchema,
  withLabel,
  type AnalysisImage,
  type AnalyzedItem,
  type FoodAnalysis,
  type VerifyStatus,
} from './foodAnalysis.js';
import { GeminiError, generateJson, getKeyPool, loadPrompt, type GeminiDeps } from './gemini.js';
import { cleanBbox, diffReadings, labelRisks, resolveReadings, type RawLabel } from './labelMath.js';

/**
 * 영양성분을 읽은 값의 이중 검증.
 *
 *  같은 모델에게 다시 물으면 같은 답이 나온다. 다른 회사의 모델(OpenRouter 의 무료 모델)이 같은 사진에서
 *  숫자만 따로 읽은 값과 대조하고, 다르면 표 안의 근거 → 확대해서 다시 읽기 → Gemini 재확인 순으로 값을 정한다.
 *  사용자에게는 묻지 않는다. 화면에는 정해진 값만 나간다.
 *
 *  - 검증 모델에는 영양성분만 찍힌 사진(표·화면·목록)과 표 영역만 자른 사진만 보낸다. 음식 사진은 보내지 않는다.
 *  - 검증 모델의 글자 출력은 쓰지 않는다. 숫자만 꺼내 서버가 범위를 확인하고 대조에만 쓴다.
 *  - 요금이 붙지 않게: 모델 ID 는 설정의 한 가지(":free")로 고정하고, 자동 라우팅·대체 모델 목록을 쓰지 않는다.
 *  - 검증 모델이 느리거나 죽어도 분석은 끝난다: 제한 시간(8초)·응답 크기 상한을 두고, 실패하면 그 사진만 검증을 건너뛴다.
 *  - 무료가 끝나면(모델 없음, 유료 전환) 검증 모델을 부르지 않고 Gemini 만으로 확인하는 방식으로 돌아간다.
 */

// -----------------------------------------------------------------------------
// 검증 모델 (OpenRouter, OpenAI 호환 chat/completions)
// -----------------------------------------------------------------------------
const N = { type: ['number', 'null'] } as const;
const COLUMN = {
  type: ['object', 'null'],
  properties: { kcal: N, carbs_g: N, protein_g: N, fat_g: N },
  required: ['kcal', 'carbs_g', 'protein_g', 'fat_g'],
  additionalProperties: false,
} as const;
const CHECK_KEYS = ['sugar_g', 'fiber_g', 'sugar_alcohol_g', 'sat_fat_g', 'trans_fat_g', 'sodium_mg', 'carbs_pct', 'protein_pct', 'fat_pct'] as const;
const VERIFY_JSON_SCHEMA = {
  type: 'object',
  properties: {
    serving_name: { type: ['string', 'null'] },
    serving_grams: N,
    total_grams: N,
    per_serving: COLUMN,
    per_total: COLUMN,
    per_100: COLUMN,
    check: {
      type: ['object', 'null'],
      properties: { basis: { type: ['string', 'null'], enum: ['serving', 'total', '100', null] }, ...Object.fromEntries(CHECK_KEYS.map((k) => [k, N])) },
      required: ['basis', ...CHECK_KEYS],
      additionalProperties: false,
    },
    legible: { type: 'boolean' },
  },
  required: ['serving_name', 'serving_grams', 'total_grams', 'per_serving', 'per_total', 'per_100', 'check', 'legible'],
  additionalProperties: false,
} as const;

/** 검증 모델을 부르지 않게 된 이유 */
type OffReason = 'model_missing' | 'paid' | 'unstable' | 'key_invalid';
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_MODELS_BYTES = 16 * 1024 * 1024;
const UNSTABLE_AFTER = 10;
/** 24시간 성공률로 판정하려면 적어도 이만큼은 불러 봤어야 한다 (하루 몇 건뿐이면 연속 실패 횟수로만 본다) */
const MIN_RATE_SAMPLES = 20;
const PROBE_EVERY_MS = 6 * 3_600_000;
const DAY_MS = 86_400_000;

export interface VerifierOptions {
  keys: readonly string[];
  model: string;
  mode: 'auto' | 'muse' | 'gemini_only';
  apiBase: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  prompt?: () => string;
}

/** 분석 1건에서 검증 모델을 부른 횟수와 그중 대조할 숫자를 얻지 못한 횟수 (작업에 남겨 관리자 화면에서 센다) */
export interface VerifyTally {
  calls: number;
  failed: number;
}

export interface VerifierStatus {
  /** 키와 무료 모델이 설정되어 있는가 */
  configured: boolean;
  /** muse = 검증 모델로 대조 / gemini_only = Gemini 만으로 확인 */
  mode: 'muse' | 'gemini_only';
  /** VERIFY_MODE 로 고정했는가 */
  fixed: boolean;
  reason: OffReason | null;
  changed_at: string | null;
  model: string;
  /** 모든 키가 오늘 무료 한도를 다 썼으면 다시 쓸 수 있는 시각 */
  paused_until: string | null;
  /** 이 프로세스가 오늘(UTC) 검증 모델을 부른 횟수와 결과 (재시작하면 0 부터. 관리자 화면은 DB 의 기록을 쓴다) */
  today: { calls: number; ok: number; failed: number };
}

async function readCapped(res: Response, maxBytes: number): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** 답이 ```json 울타리에 싸여 오면 벗긴다 */
const jsonText = (s: string): string => {
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  return start >= 0 && end > start ? s.slice(start, end + 1) : s;
};

const hasNumbers = (l: RawLabel | null): l is RawLabel =>
  !!l && [l.per_serving, l.per_total, l.per_100].some((c) => c && [c.kcal, c.carbs_g, c.protein_g, c.fat_g].some((v) => typeof v === 'number'));

export class LabelVerifier {
  private mode: 'muse' | 'gemini_only';
  private reason: OffReason | null = null;
  private changedAt: number | null = null;
  private consecutiveFailures = 0;
  private recent: Array<{ at: number; ok: boolean }> = [];
  private lastProbeAt = 0;
  private readonly keys: Array<{ key: string; skipUntil: number; disabled: boolean }>;
  private counters = { day: -1, calls: 0, ok: 0, failed: 0 };
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly opts: VerifierOptions) {
    this.keys = opts.keys.map((key) => ({ key, skipUntil: 0, disabled: false }));
    this.mode = opts.mode === 'gemini_only' ? 'gemini_only' : 'muse';
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  /** 키가 있고, 요금이 붙지 않는 모델(":free")일 때만 쓴다 */
  get configured(): boolean {
    return this.keys.length > 0 && this.opts.model.endsWith(':free') && this.opts.mode !== 'gemini_only';
  }

  private usableKey(now: number) {
    return this.keys.find((k) => !k.disabled && k.skipUntil <= now) ?? null;
  }

  /** 지금 이 사진을 검증 모델로 읽을 수 있는가 */
  get available(): boolean {
    if (!this.configured) return false;
    const now = this.now();
    if (!this.usableKey(now)) return false;
    if (this.mode === 'muse') return true;
    // 불안정해서 꺼 둔 동안에는 6시간마다 한 건으로 되살아났는지 본다
    return this.reason === 'unstable' && now - this.lastProbeAt >= PROBE_EVERY_MS;
  }

  status(): VerifierStatus {
    this.rollDay();
    const now = this.now();
    const live = this.keys.filter((k) => !k.disabled);
    const paused = this.configured && live.length > 0 && live.every((k) => k.skipUntil > now);
    return {
      configured: this.configured,
      mode: this.configured ? this.mode : 'gemini_only',
      fixed: this.opts.mode !== 'auto',
      reason: this.reason,
      changed_at: this.changedAt === null ? null : new Date(this.changedAt).toISOString(),
      model: this.opts.model,
      paused_until: paused ? new Date(Math.min(...live.map((k) => k.skipUntil))).toISOString() : null,
      today: { calls: this.counters.calls, ok: this.counters.ok, failed: this.counters.failed },
    };
  }

  private rollDay() {
    const day = Math.floor(this.now() / DAY_MS);
    if (this.counters.day !== day) this.counters = { day, calls: 0, ok: 0, failed: 0 };
  }

  private setMode(mode: 'muse' | 'gemini_only', reason: OffReason | null) {
    if (this.opts.mode !== 'auto' || this.mode === mode) return;
    this.mode = mode;
    this.reason = reason;
    this.changedAt = this.now();
    if (mode === 'gemini_only') this.lastProbeAt = this.changedAt; // 되살아났는지는 6시간 뒤부터 본다
    console.warn(mode === 'muse' ? '[verify] 검증 모델로 대조하는 방식으로 돌아갑니다.' : `[verify] 검증 모델을 쓰지 않습니다 (${reason}). Gemini 만으로 확인합니다.`);
  }

  private succeeded() {
    this.counters.ok += 1;
    this.consecutiveFailures = 0;
    this.recent.push({ at: this.now(), ok: true });
    if (this.mode === 'gemini_only' && this.reason === 'unstable') this.setMode('muse', null);
  }

  private failed() {
    this.counters.failed += 1;
    this.consecutiveFailures += 1;
    const now = this.now();
    this.recent.push({ at: now, ok: false });
    this.recent = this.recent.filter((r) => now - r.at <= DAY_MS).slice(-200);
    const ok = this.recent.filter((r) => r.ok).length;
    if (this.consecutiveFailures >= UNSTABLE_AFTER || (this.recent.length >= MIN_RATE_SAMPLES && ok / this.recent.length < 0.5)) this.setMode('gemini_only', 'unstable');
  }

  /** 응답의 상태 코드로 "무료가 끝났는지 / 오늘 한도를 다 썼는지 / 잠깐의 실패인지"를 가른다 */
  private httpFailed(status: number, message: string, key: { skipUntil: number; disabled: boolean }) {
    const now = this.now();
    const dailyLimit = message.includes('free-models-per-day');
    if (status === 404) return this.setMode('gemini_only', 'model_missing');
    if ((status === 402 || status === 429) && dailyLimit) {
      // 무료 하루 한도를 다 썼다 → 다음 날(UTC 00:00)까지 이 키로는 검증을 건너뛴다. 방식은 바꾸지 않는다
      key.skipUntil = (Math.floor(now / DAY_MS) + 1) * DAY_MS;
      return;
    }
    if (status === 402) return this.setMode('gemini_only', 'paid'); // 크레딧이 필요하다 = 무료가 아니다
    if (status === 401 || status === 403) {
      key.disabled = true;
      if (this.keys.every((k) => k.disabled)) this.setMode('gemini_only', 'key_invalid');
      return;
    }
    this.failed();
  }

  /**
   * 사진 한 장에서 영양성분의 숫자만 읽는다. 쓸 수 없거나 실패하면 null (그 사진은 검증을 건너뛴다).
   * 오류 로그에는 상태 코드와 메시지만 남긴다 (키·요청 헤더·사진은 남기지 않는다).
   */
  async read(image: AnalysisImage, opts: { timeoutMs?: number; signal?: AbortSignal; tally?: VerifyTally } = {}): Promise<RawLabel | null> {
    if (!this.available) return null;
    /** 대조할 숫자를 얻지 못했다 (한도 거절·키 오류, 답은 왔지만 숫자를 하나도 읽지 못한 것도 센다) */
    const missed = () => {
      if (opts.tally) opts.tally.failed += 1;
      return null;
    };
    const now = this.now();
    const key = this.usableKey(now)!;
    if (this.mode === 'gemini_only') this.lastProbeAt = now;
    this.rollDay();
    this.counters.calls += 1;
    if (opts.tally) opts.tally.calls += 1;
    const timeout = AbortSignal.timeout(Math.max(1_000, Math.min(this.opts.timeoutMs, opts.timeoutMs ?? this.opts.timeoutMs)));
    try {
      const res = await this.fetchImpl(`${this.opts.apiBase}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.opts.model, // 고정. 대체 모델 목록(models)·자동 라우팅을 쓰지 않는다
          temperature: 0,
          // 추론을 먼저 하는 모델이라 답(JSON)까지 쓰려면 출력 한도가 넉넉해야 한다 (700 으로는 추론만 하다 끊겼다). 추론 내용은 받지 않는다
          max_tokens: 4000,
          reasoning: { effort: 'low', exclude: true },
          messages: [
            { role: 'system', content: (this.opts.prompt ?? (() => loadPrompt('label_verify')))() },
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Read the nutrition numbers in this image. JSON only.' },
                { type: 'image_url', image_url: { url: `data:${image.mimeType};base64,${image.data.toString('base64')}` } },
              ],
            },
          ],
          response_format: { type: 'json_schema', json_schema: { name: 'nutrition_label', strict: true, schema: VERIFY_JSON_SCHEMA } },
        }),
        signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
      });
      const text = await readCapped(res, MAX_RESPONSE_BYTES);
      if (text === null) {
        this.failed();
        return missed();
      }
      let body: { error?: { code?: number; message?: string }; choices?: Array<{ message?: { content?: unknown } }> } = {};
      try {
        body = JSON.parse(text) as typeof body;
      } catch {
        // 아래에서 형식 오류로 처리한다
      }
      const errStatus = !res.ok ? res.status : typeof body.error?.code === 'number' ? body.error.code : 0;
      if (errStatus) {
        const message = String(body.error?.message ?? '').slice(0, 200);
        console.warn(`[verify] 검증 모델 응답 ${errStatus}: ${message}`);
        this.httpFailed(errStatus, message, key);
        return missed();
      }
      const content = body.choices?.[0]?.message?.content;
      const parsed = rawLabelSchema.safeParse(typeof content === 'string' ? JSON.parse(jsonText(content)) : content);
      if (!parsed.success || !parsed.data) {
        this.failed();
        return missed();
      }
      this.succeeded();
      const label = parsed.data as RawLabel;
      return hasNumbers(label) ? label : missed();
    } catch (err) {
      if (opts.signal?.aborted) return null; // 사용자가 취소했다: 실패로 세지 않는다
      console.warn(`[verify] 검증 모델 호출 실패: ${err instanceof Error ? err.name : 'error'}`);
      this.failed();
      return missed();
    }
  }

  /** 하루 한 번: 모델 목록에서 그 모델이 아직 있고 무료인지 확인한다 */
  async checkFree(): Promise<void> {
    if (!this.configured || this.opts.mode !== 'auto') return;
    try {
      const res = await this.fetchImpl(`${this.opts.apiBase}/models`, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) return;
      const text = await readCapped(res, MAX_MODELS_BYTES);
      if (!text) return;
      const list = (JSON.parse(text) as { data?: Array<{ id?: string; pricing?: { prompt?: string; completion?: string } }> }).data ?? [];
      if (list.length === 0) return;
      const model = list.find((m) => m.id === this.opts.model);
      const free = !!model && Number(model.pricing?.prompt ?? 1) === 0 && Number(model.pricing?.completion ?? 1) === 0;
      if (!model) this.setMode('gemini_only', 'model_missing');
      else if (!free) this.setMode('gemini_only', 'paid');
      else if (this.mode === 'gemini_only' && (this.reason === 'model_missing' || this.reason === 'paid')) this.setMode('muse', null);
    } catch {
      // 목록을 못 받으면 지금 방식을 유지한다
    }
  }
}

let shared: LabelVerifier | null = null;
export function getLabelVerifier(): LabelVerifier {
  shared ??= new LabelVerifier({
    keys: config.verify.apiKeys,
    model: config.verify.model,
    mode: config.verify.mode,
    apiBase: config.verify.apiBase,
    timeoutMs: config.verify.timeoutMs,
  });
  return shared;
}

// -----------------------------------------------------------------------------
// 검증 순서
// -----------------------------------------------------------------------------
/** 확대한 사진을 기다리는 동안 작업에 남겨 두는 것 (클라이언트로는 위치만 보낸다) */
export interface PendingCloseup {
  /** 결과의 몇 번째 항목인가 */
  item: number;
  /** 영양성분이 있는 사진 (0 부터) */
  image: number;
  bbox: [number, number, number, number];
  /** Gemini 가 처음 읽은 값 (근거로 갈린 칸은 이미 반영되어 있다) */
  first: RawLabel;
  /** 검증 모델이 같은 사진에서 읽은 값. 없으면 Gemini 만으로 확인하는 경우다 */
  other: RawLabel | null;
  /** 두 값이 다른데 근거로 갈리지 않은 칸 */
  undecided: string[];
  /** 처음 읽은 값 전체를 믿기 어렵다 (표가 사진의 아주 작은 부분이거나 글자가 흐리다) → 확대한 사진에서 읽은 값을 기준으로 삼는다 */
  distrust?: boolean;
  /** 이 표를 정한 뒤에 이어서 확대한 사진을 받을 표 (서로 다른 제품의 표 2장) */
  next?: PendingCloseup[];
}

export interface VerifyDeps extends GeminiDeps {
  verifier?: LabelVerifier;
  /** 검증 모델을 부른 횟수를 여기에 더한다 */
  tally?: VerifyTally;
}

/** 영양성분만 찍힌 사진인가 (검증 모델에 보내도 되는 사진) */
const LABEL_ONLY = new Set(['label', 'nutrition_screen', 'menu_kcal']);
const rawLabelOf = (item: AnalyzedItem): RawLabel | null => (item.ai_raw.label ?? null) as RawLabel | null;

const get = (l: RawLabel, field: string): number | null => {
  if (!field.includes('.')) return ((l as Record<string, unknown>)[field] as number | null | undefined) ?? null;
  const [c, k] = field.split('.') as ['per_serving', 'kcal'];
  return l[c]?.[k] ?? null;
};
const set = (l: RawLabel, field: string, value: number | null): RawLabel => {
  if (!field.includes('.')) return { ...l, [field]: value };
  const [c, k] = field.split('.') as ['per_serving', 'kcal'];
  return { ...l, [c]: { ...(l[c] ?? {}), [k]: value } };
};
const same = (a: number | null, b: number | null) => (a === null || b === null ? a === b : Math.abs(a - b) < 0.051);

/**
 * 1차 분석 직후: 영양성분을 읽은 항목을 확인한다 (사진 한 장에 표가 하나일 때. 서로 다른 제품의 표 2장이면 각각).
 *  ① 검증 모델이 같은 사진에서 읽은 값과 같으면 통과
 *  ② 다르면 표 안의 근거(% 기준치, 열 사이 대조, 열량 식, 상하 관계)에 더 맞는 값을 고른다
 *  ③ 근거로 갈리지 않거나, 검증 모델 없이 잘못 읽었을 신호가 있으면 → 표 영역을 확대한 사진을 받는다 (pending)
 * 메뉴 목록처럼 한 사진에서 항목이 여러 개 나온 결과는 합계 검산(validateFoodAnalysis)만 한다.
 */
export async function verifyFirstPass(
  analysis: FoodAnalysis,
  images: AnalysisImage[],
  deps: VerifyDeps & { remainingMs: number },
): Promise<{ items: AnalyzedItem[]; pending: PendingCloseup | null }> {
  const items = [...analysis.items];
  const labelled = items.map((it, i) => (it.from_label && rawLabelOf(it) ? i : -1)).filter((i) => i >= 0);
  const imageOf = (i: number) => labelImageIndex(items[i]!, images.length);
  // 그 사진에서 나온 표가 하나뿐인 항목만 (메뉴 목록은 한 사진에 여러 줄이다)
  const single = labelled.filter((i) => labelled.filter((j) => imageOf(j) === imageOf(i)).length === 1);
  const checked = await Promise.all(single.map((i) => verifyOne(analysis, items[i]!, i, imageOf(i), images, deps)));
  const pending: PendingCloseup[] = [];
  checked.forEach((r, k) => {
    items[single[k]!] = r.item;
    if (r.pending) pending.push(r.pending);
  });
  const [head, ...rest] = pending;
  return { items, pending: head ? (rest.length > 0 ? { ...head, next: rest } : head) : null };
}

/** 표 하나의 확인 (verifyFirstPass 의 ① ② ③) */
async function verifyOne(
  analysis: FoodAnalysis,
  item: AnalyzedItem,
  index: number,
  imageIndex: number,
  images: AnalysisImage[],
  deps: VerifyDeps & { remainingMs: number },
): Promise<{ item: AnalyzedItem; pending: PendingCloseup | null }> {
  const first = rawLabelOf(item)!;
  const image = images[imageIndex];
  const bbox = cleanBbox(first.bbox);
  const verifier = deps.verifier ?? getLabelVerifier();
  const pool = deps.pool ?? getKeyPool();
  const labelOnly = LABEL_ONLY.has(analysis.image_types[imageIndex] ?? analysis.image_types[0] ?? 'food');

  const other =
    image && labelOnly && verifier.available && deps.remainingMs > 3_000
      ? await verifier.read(image, { timeoutMs: deps.remainingMs - 500, signal: deps.signal, tally: deps.tally })
      : null;

  const risks = labelRisks(first);
  // 표가 아주 작거나 흐리면 두 모델이 똑같이 읽지 않는 한 그 값 전체를 믿지 않는다 (숫자끼리 맞게 지어낸 값일 수 있다)
  const distrust = risks.includes('small_area') || risks.includes('not_legible');

  if (other) {
    const r = resolveReadings(first, other);
    const compared = true;
    if (diffReadings(first, other).length === 0) return { item: { ...item, verify: 'ok', compared }, pending: null };
    if (r.undecided.length === 0 && !(distrust && bbox)) return { item: { ...withLabel(item, r.label, 'resolved_by_evidence'), compared }, pending: null };
    const undecided = r.undecided.map((d) => d.field);
    return { item: { ...withLabel(item, r.label, 'unresolved'), compared }, pending: bbox ? { item: index, image: imageIndex, bbox, first: r.label, other, undecided, distrust } : null };
  }

  // 검증 모델을 쓰지 못한 사진: 서버 검산에서 신호가 있을 때만 확대해서 다시 읽는다
  if (risks.length === 0) return { item: { ...item, verify: 'ok' }, pending: null };
  const canReread = verifier.available || pool.hasBudget(config.verify.minBudgetRatio);
  return { item: { ...item, verify: 'unresolved' }, pending: bbox && canReread ? { item: index, image: imageIndex, bbox, first, other: null, undecided: [], distrust } : null };
}

const FIELD_NAMES: Record<string, string> = {
  serving_grams: '1회 제공량의 g',
  total_grams: '총 내용량의 g',
  per_serving: '"1회 제공량당(1봉지당·1개당)" 열',
  per_total: '"총 내용량당" 열',
  per_100: '"100g당" 열',
  kcal: '열량(kcal)',
  carbs_g: '탄수화물(g)',
  protein_g: '단백질(g)',
  fat_g: '지방(g)',
};
const describe = (field: string) => field.split('.').map((p) => FIELD_NAMES[p] ?? p).join('의 ');

/** 확대한 사진으로 Gemini 에게 그 칸만 다시 묻는다. 남은 하루 예산이 적으면 하지 않는다 */
async function geminiRecheck(
  closeup: AnalysisImage,
  fields: string[],
  deps: VerifyDeps,
  deadlineMs: number,
  run: { attempts: number },
): Promise<RawLabel | null> {
  const pool = deps.pool ?? getKeyPool();
  if (deadlineMs < 3_000 || !pool.hasBudget(config.verify.minBudgetRatio)) return null;
  try {
    const r = await generateJson(
      {
        kind: 'analyze',
        priority: 'interactive',
        deadlineMs,
        temperature: 0,
        systemPrompt: loadPrompt('label_recheck'),
        parts: [
          { text: fields.length > 0 ? `다시 읽을 칸: ${fields.map(describe).join(' / ')}` : '다시 읽을 칸: 기준량(g), 그리고 모든 열의 열량·탄수화물·단백질·지방' },
          { inlineData: { mimeType: closeup.mimeType, data: closeup.data.toString('base64') } },
        ],
        responseSchema: { ...LABEL_SCHEMA, nullable: false } as unknown as Record<string, unknown>,
      },
      deps,
    );
    run.attempts += r.attempts;
    const parsed = rawLabelSchema.safeParse(JSON.parse(r.text));
    return parsed.success && hasNumbers(parsed.data as RawLabel) ? (parsed.data as RawLabel) : null;
  } catch (err) {
    if (err instanceof GeminiError) run.attempts += err.attempts;
    else if (!(err instanceof SyntaxError)) throw err;
    return null;
  }
}

/**
 * 확대한 사진을 받은 뒤: 값을 정한다. 어떤 경우에도 값을 채운다 (빈칸이나 확인 요청은 없다).
 *  - 두 후보(Gemini 1차 / 검증 모델)가 있을 때: 확대한 사진에서 읽은 값이 어느 한쪽과 같으면 그 값.
 *    검증 모델이 먼저 읽고, 그래도 갈리지 않는 칸만 Gemini 에게 묻는다. 끝내 갈리지 않으면 확대한 사진에서 읽은 값, 그것도 없으면 Gemini 1차 값.
 *  - 후보가 하나일 때(Gemini 만으로 확인), 또는 처음 읽은 값 전체를 믿기 어려울 때(표가 아주 작았다):
 *    확대한 사진에서 읽은 값을 기준으로 삼는다. 처음 읽은 값은 표 안의 근거에 뚜렷이 더 맞는 칸에서만 남는다.
 */
export async function verifyCloseup(
  item: AnalyzedItem,
  pending: PendingCloseup,
  closeup: AnalysisImage,
  deps: VerifyDeps & { remainingMs: number },
): Promise<{ item: AnalyzedItem; attempts: number }> {
  const verifier = deps.verifier ?? getLabelVerifier();
  const run = { attempts: 0 };
  const deadlineAt = Date.now() + deps.remainingMs;
  const left = () => deadlineAt - Date.now();
  const byVerifier = verifier.available && left() > 3_000 ? await verifier.read(closeup, { timeoutMs: left() - 500, signal: deps.signal, tally: deps.tally }) : null;
  const compared = item.compared === true || byVerifier !== null;

  if (!pending.other || pending.distrust) {
    const again = byVerifier ?? (await geminiRecheck(closeup, [], deps, left() - 500, run));
    if (!again) return { item: { ...item, verify: 'unresolved' }, attempts: run.attempts };
    const changed = diffReadings(pending.first, again).length > 0;
    // 기준은 확대한 사진에서 읽은 값(검산용 값도 그쪽 것만). 같은 점수면 그 값을 두고, 확대한 사진에서 못 읽은 칸만 처음 값으로 채운다
    const r = resolveReadings(again, pending.first, false);
    let label: RawLabel = { ...r.label, serving_name: again.serving_name ?? pending.first.serving_name };
    for (const d of r.undecided) if (d.a === null) label = set(label, d.field, d.b);
    const status: VerifyStatus = !changed ? 'ok' : byVerifier ? 'resolved_by_closeup' : 'resolved_by_gemini';
    return { item: { ...withLabel(item, label, status), compared }, attempts: run.attempts };
  }

  let label = pending.first;
  let remaining = [...pending.undecided];
  let status: VerifyStatus = 'unresolved';
  const settle = (reading: RawLabel | null): string[] =>
    remaining.filter((field) => {
      const c = reading ? get(reading, field) : null;
      if (c === null) return true;
      if (same(c, get(pending.first, field))) return false;
      if (same(c, get(pending.other!, field))) {
        label = set(label, field, get(pending.other!, field));
        return false;
      }
      return true;
    });

  remaining = settle(byVerifier);
  if (remaining.length === 0) status = 'resolved_by_closeup';
  let byGemini: RawLabel | null = null;
  if (remaining.length > 0) {
    byGemini = await geminiRecheck(closeup, remaining, deps, left() - 500, run);
    remaining = settle(byGemini);
    if (remaining.length === 0) status = 'resolved_by_gemini';
  }
  // 끝내 갈리지 않은 칸: 확대한 사진에서 읽은 값 → 없으면 Gemini 1차 값 그대로
  for (const field of remaining) {
    const c = (byVerifier ? get(byVerifier, field) : null) ?? (byGemini ? get(byGemini, field) : null);
    if (c !== null) label = set(label, field, c);
  }
  return { item: { ...withLabel(item, label, status), compared }, attempts: run.attempts };
}
