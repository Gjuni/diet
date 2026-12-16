import crypto from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { config } from '../config.js';
import { pool, query, queryOne, type Db } from '../db.js';
import { notFound, tooManyRequests } from '../lib/errors.js';
import { addDays, clock, diffDays, todayKst, toKstTime } from '../lib/time.js';
import { pgKeyUsageStore } from '../repositories/pgKeyUsageStore.js';
import { listFixed } from './fixedExpenses.js';
import { aiFailure, aiFailureInfo, type AnalysisImage } from './foodAnalysis.js';
import { GeminiError, type GeminiDeps } from './gemini.js';
import { GeminiKeyPool } from './geminiKeyPool.js';
import { listCategories, type CategoryRow } from './moneyService.js';
import { agreement, isLegible, mergeScans, parseWon, similar, type RawScan, type RowType, type ScanRow } from './moneyScanMath.js';
import { readLedgerPhoto, type CategoryNames } from './moneyScanRead.js';

/**
 * 가계부 사진 읽기: 사진 1장 → 저장할 내역의 초안 (저장은 사용자가 확인한 뒤 POST /api/money/batch).
 *
 *  1) 금액을 읽는 모델(gemini-3.5-flash)과 맞춰 보는 모델 둘이 같은 사진을 동시에 따로 읽는다. 가계부 전용 키만 쓴다.
 *  2) 하나가 먼저 끝나면 그 결과를 미리 보여 준다(checking). 아직 확정이 아니라서 앱은 고치거나 저장하지 못하게 한다.
 *  3) 글자가 또렷하고 둘이 사진 전체를 똑같이 읽었으면 바로 확정한다(done). 늦는 모델은 더 기다리지 않는다.
 *     글자가 흐리면(앱이 픽셀로 잰 값) 둘이 같은 데다 사진 안의 계산까지 맞아야 확정한다. 확정하지 못한 금액은 sure=false 로 나가고, 사용자가 확인해야 저장된다.
 *  4) 기본 모델이 늦거나 하루 한도가 끝났으면 예비 모델이 대신 읽는다.
 *
 * 사진에는 통장 내역이 있다 → 디스크에도 DB 에도 쓰지 않는다. 메모리에만 두고, 다 읽으면 바로 0 으로 지운다.
 * 읽은 내용도 메모리에만 있고 저장하거나 닫으면 버린다 (길어도 15분). 로그에는 장수·시간·성공 여부만 남긴다.
 */

export type ScanStatus = 'reading' | 'checking' | 'done' | 'failed';

export interface ScanRowView {
  type: RowType;
  amount: number | null;
  sure: boolean;
  other: number | null;
  /** 가게·상대방 이름 (고정 지출이면 지출명) */
  title: string | null;
  memo: string | null;
  date: string | null;
  time: string | null;
  day: number | null;
  date_unsure: boolean;
  category_id: number | null;
  /** 처음부터 빼 둔 까닭: 취소된 거래 / 이미 적은 내역 */
  skip: 'canceled' | 'duplicate' | null;
  box: ScanRow['box'];
}

export interface ScanView {
  id: string;
  status: ScanStatus;
  kind: RawScan['kind'] | null;
  rows: ScanRowView[];
  /** 글자가 흐린 사진이다 (금액을 확정하지 않고 사용자에게 묻는다) */
  blurry: boolean;
  error: { code: string; message: string } | null;
}

interface Scan extends ScanView {
  userId: string;
  /** 앱이 잰 번짐의 폭 (사진 높이 = 1000). 재지 않는 이전 버전의 앱이면 null */
  blur: number | null;
  /** 한 줄만 잘라 다시 읽는 중 */
  oneRow: boolean;
  sha: string;
  ctrl: AbortController;
}

/** 다 읽은 내용을 들고 있는 가장 긴 시간 (앱은 시트를 닫거나 저장하면 바로 버리게 한다) */
const KEEP_MS = 15 * 60_000;
const MAX_RUNNING = 3;
const MAX_WAITING = 20;
const MAX_PER_USER = 10;
const NOTHING = { code: 'NO_AMOUNT', message: '사진에서 금액을 찾지 못했어요. 다른 사진을 쓰거나 직접 적어 주세요.' };

// -----------------------------------------------------------------------------
// 모델: 하나의 전용 키를 쓰지만 무료 한도는 모델마다 따로다 → 풀도 모델마다 둔다
// -----------------------------------------------------------------------------
const pools = new Map<string, GeminiKeyPool>();
function poolOf(model: string): GeminiKeyPool {
  const g = config.gemini;
  let p = pools.get(model);
  if (!p) {
    // 기본 모델의 하루 사용량은 DB 에 남긴다 (재시작해도 이미 다 쓴 키를 다시 두드리지 않는다. 관리자 화면에도 보인다)
    const store = model === g.money.model && !config.isTest ? pgKeyUsageStore() : undefined;
    p = new GeminiKeyPool(g.money.apiKeys, { maxConcurrentPerKey: g.maxConcurrencyPerKey, quotaTimeZone: g.quotaTimeZone, maxQueue: g.maxQueue }, store);
    pools.set(model, p);
  }
  return p;
}

export interface Timing {
  /** 이만큼 지나도 끝나지 않았으면 예비 모델을 부른다 (기본 모델이나 대조 모델이 실패했거나 대조끼리 다르면 바로) */
  spareAfterMs: number;
  /** 금액과 날짜는 확정됐는데 이름이나 시각이 다르면, 이만큼까지는 나은 모델의 답을 기다린다 */
  namesMs: number;
  /** 이만큼 지나도 기본 모델이 답하지 않고 다른 모델 둘이 읽었으면 그 둘로 끝낸다 */
  giveUpMainMs: number;
  /** 하나만 읽었으면 이만큼에서 끝낸다 (확인되지 않은 금액은 사용자가 확인한다) */
  soloMs: number;
  /** 기본 모델이 답한 뒤 대조할 답을 더 기다리는 시간 */
  graceMs: number;
  totalMs: number;
}
const timing = (): Timing => ({ spareAfterMs: 3_000, namesMs: 10_000, giveUpMainMs: 20_000, soloMs: 30_000, graceMs: 8_000, totalMs: config.gemini.money.timeoutMs });

/** 한 줄만 다시 읽을 때: 사용자가 늘 확인하므로 빠른 모델 하나의 답이면 되고, 곧 오는 답이 있으면 함께 보여 준다 */
const rowTiming = (): Timing => ({ spareAfterMs: 60_000, namesMs: 60_000, giveUpMainMs: 3_000, soloMs: 3_000, graceMs: 1_500, totalMs: 18_000 });

export interface Reading {
  main: RawScan | null;
  check: RawScan | null;
  mainModel: string | null;
  attempts: number;
  tokensIn: number;
  tokensOut: number;
  keyId: string | null;
  errorCode: string | null;
}

/** 두 답이 사진 전체에서 같은지 (moneyScanMath 의 agreement). 판단할 수 없으면 null */
export type Judge = (a: RawScan, b: RawScan) => 'same' | 'money' | null;
const rankOf = (v: ReturnType<Judge>) => (v === 'same' ? 2 : v === 'money' ? 1 : 0);

export interface ScanModels {
  main: string;
  /** 기본 모델이 늦거나 실패했을 때 대신 읽는 모델 */
  spare: string | null;
  /** 같은 사진을 따로 읽어 맞춰 보는 빠른 모델들 */
  checks: string[];
}

/**
 * 사진 1장을 모델 여럿이 따로 읽는다. 기본 → 예비 → 대조의 순서로 앞에 있는 모델의 답을 기준(main)으로, 다른 모델의 답을 대조(check)로 돌려준다.
 *  - 기본 모델과 대조 모델들을 함께 부른다. 기본 모델이 답하면 대조 하나와 맞춰 보고 끝낸다.
 *  - 기본 모델은 7초에서 1분 넘게까지 걸린다 → 먼저 끝난 둘이 사진 전체를 똑같이 읽었으면(judge) 더 기다리지 않는다.
 *  - 예비 모델은 기본 모델이 늦거나 대조 모델이 실패했을 때 그 자리를 대신한다.
 * onFirst: 하나가 먼저 끝났을 때 (미리 보기)
 */
export async function readWithModels(
  models: ScanModels,
  read: (model: string, opts: { deadlineMs: number; signal: AbortSignal; senior: boolean }) => Promise<{ scan: RawScan | null; run: { attempts: number; tokensIn: number | null; tokensOut: number | null; keyId: string } }>,
  opts: { signal?: AbortSignal; onFirst?: (scan: RawScan) => void; judge?: Judge; timing?: Timing } = {},
): Promise<Reading> {
  const t = opts.timing ?? timing();
  const judge: Judge = opts.judge ?? (() => null);
  const startedAt = Date.now();
  const left = () => startedAt + t.totalMs - Date.now();
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  const one = (model: string) => ({ model, started: false, settled: false, scan: null as RawScan | null });
  type One = ReturnType<typeof one>;
  const main = one(models.main);
  const spare = models.spare ? one(models.spare) : null;
  const checks = models.checks.map(one);
  const others = [...(spare ? [spare] : []), ...checks];
  const out = { attempts: 0, tokensIn: 0, tokensOut: 0, keyId: null as string | null, errorCode: null as string | null };
  let wake = () => {};
  let first = true;
  let mainDoneAt = Number.POSITIVE_INFINITY;

  const start = (s: One) => {
    s.started = true;
    read(s.model, { deadlineMs: left(), signal: stop.signal, senior: s === main || s === spare })
      .then(({ scan, run }) => {
        s.scan = scan;
        out.attempts += run.attempts;
        out.tokensIn += run.tokensIn ?? 0;
        out.tokensOut += run.tokensOut ?? 0;
        if (s === main || out.keyId === null) out.keyId = run.keyId;
        if (!scan) out.errorCode = 'invalid_json';
        else if (s !== main && first && !main.settled && scan.kind !== 'none') {
          first = false;
          opts.onFirst?.(scan);
        }
      })
      .catch((err: unknown) => {
        if (err instanceof GeminiError) {
          out.attempts += err.attempts;
          if (err.code !== 'aborted') out.errorCode = err.code;
        } else out.errorCode = 'internal';
      })
      .finally(() => {
        s.settled = true;
        if (s === main) mainDoneAt = Date.now();
        wake();
      });
  };

  /** 기본 모델 없이 끝낼 수 있는가: 예비와 대조 하나, 또는 대조끼리 */
  const early = (): ReturnType<Judge> => {
    const done = checks.flatMap((c) => c.scan ?? []);
    const found = spare?.scan ? done.map((c) => judge(spare.scan!, c)) : done.length >= 2 ? [judge(done[0]!, done[1]!)] : [];
    return found.sort((x, y) => rankOf(y) - rankOf(x))[0] ?? null;
  };

  try {
    start(main);
    for (const c of checks) start(c);
    for (;;) {
      if (opts.signal?.aborted) throw new GeminiError('aborted', 'aborted by caller');
      const ok = others.filter((c) => c.scan).length;
      const elapsed = Date.now() - startedAt;
      const verdict = early();
      if (verdict === 'same' || (verdict === 'money' && elapsed >= t.namesMs)) break;
      // 기본 모델이 답했는데 대조할 답이 이미 있으면 예비를 부를 까닭이 없다
      const trouble = (main.settled && !main.scan) || checks.some((c) => c.settled && !c.scan) || (checks.length > 1 && checks.every((c) => c.scan) && verdict === null);
      if (spare && !spare.started && !(main.scan && ok > 0) && (elapsed >= t.spareAfterMs || trouble)) {
        start(spare);
        continue;
      }
      const restSettled = others.every((c) => c.settled);
      if (main.scan && (ok > 0 || restSettled || Date.now() >= mainDoneAt + t.graceMs)) break;
      if (main.settled && restSettled) break;
      if ((ok >= 2 && elapsed >= t.giveUpMainMs) || (ok >= 1 && elapsed >= t.soloMs) || left() <= 0) break;
      const until = [left(), t.spareAfterMs - elapsed, t.namesMs - elapsed, t.giveUpMainMs - elapsed, t.soloMs - elapsed, ...(main.settled ? [mainDoneAt + t.graceMs - Date.now()] : [])].filter((ms) => ms > 0);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(1, Math.min(...until)));
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
        opts.signal?.addEventListener('abort', wake, { once: true });
      });
    }
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    stop.abort(); // 남은 요청은 취소한다
  }
  const done = [main, ...others].filter((s): s is One & { scan: RawScan } => s.scan !== null);
  // 앞의 모델이 "돈의 기록이 없다"고 해도 다른 모델이 읽었으면 그것을 쓴다 (대조가 없으므로 모두 사용자가 확인한다)
  const useful = done.filter((d) => d.scan.kind !== 'none' && d.scan.rows.length > 0);
  const [base, ...rest] = useful.length > 0 ? useful : done;
  // 가장 잘 맞는 답과 맞춰 본다. 대조 모델 둘뿐인데 서로 다르면 다른 그대로 둔다 (다른 금액 가운데 사용자가 고른다)
  const check = useful.length > 1 && base ? [...rest].sort((x, y) => rankOf(judge(base.scan, y.scan)) - rankOf(judge(base.scan, x.scan)))[0]! : null;
  return { main: base?.scan ?? null, check: check?.scan ?? null, mainModel: base?.model ?? null, ...out };
}

// -----------------------------------------------------------------------------
// 읽은 줄 → 앱에 보낼 줄 (카테고리 · 메모 · 이미 적은 것인지)
// -----------------------------------------------------------------------------
const clip = (s: string, n: number) => [...s.replace(/\s+/g, ' ').trim()].slice(0, n).join('').trim();

/** 메모: 가게 이름 · 산 것 (여럿이면 "외 N") */
export function memoOf(r: Pick<ScanRow, 'title' | 'goods' | 'goods_count'>): string | null {
  const title = r.title ? clip(r.title, 60) : '';
  const firstGood = r.goods.map((g) => clip(g, 30)).find(Boolean);
  const more = Math.max(r.goods_count ?? 0, r.goods.length) - 1;
  const goods = firstGood ? `${firstGood}${more > 0 ? ` 외 ${more}` : ''}` : '';
  return clip([title, goods].filter(Boolean).join(' · '), 100) || null;
}

interface PastRecord {
  id: number;
  kind: 'income' | 'expense';
  amount: number;
  memo: string | null;
  local_date: string;
  occurred_at: Date;
  category_id: number;
  fixed_id: number | null;
  usable: boolean;
}

const headOf = (memo: string | null) => memo?.split(' · ')[0] ?? null;
const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** 이미 적은 내역인가: 같은 날·같은 금액이면서 이름이 비슷하거나 시각이 가깝다. 고정 지출에서 나온 기록은 실제로 빠져나간 날이 며칠 다를 수 있다 */
export function isSameRecord(row: Pick<ScanRow, 'type' | 'amount' | 'date' | 'time' | 'title'>, past: Pick<PastRecord, 'kind' | 'amount' | 'memo' | 'local_date' | 'occurred_at' | 'fixed_id'>): boolean {
  // 금액이 가려져 읽지 못한 줄: 같은 날 같은 시각에 이름이 비슷하면 같은 것이다
  if (row.amount === null) return row.type === past.kind && row.date === past.local_date && row.time !== null && minutes(row.time) === minutes(toKstTime(past.occurred_at)) && similar(row.title, headOf(past.memo)) >= 0.4;
  if (row.type !== past.kind || row.amount !== past.amount || !row.date) return false;
  const alike = similar(row.title, headOf(past.memo)) >= 0.4;
  if (past.local_date !== row.date) return past.fixed_id !== null && alike && Math.abs(diffDays(past.local_date, row.date)) <= 3;
  if (alike || past.memo === null) return true;
  return row.time !== null && Math.abs(minutes(row.time) - minutes(toKstTime(past.occurred_at))) <= 10;
}

export async function toViews(db: Db, userId: string, rows: ScanRow[], cats: CategoryRow[], today: string): Promise<ScanRowView[]> {
  if (rows.length === 0) return [];
  const [past, fixed] = await Promise.all([
    query<PastRecord>(
      db,
      `SELECT r.id, r.kind, r.amount, r.memo, r.local_date, r.occurred_at, r.category_id, r.fixed_id, (c.deleted_at IS NULL AND NOT c.is_fixed) AS usable
         FROM money.records r JOIN money.categories c ON c.id = r.category_id
        WHERE r.user_id = $1 AND r.local_date >= $2
        ORDER BY r.occurred_at DESC, r.id DESC LIMIT 2000`,
      [userId, [addDays(today, -365), ...rows.flatMap((r) => (r.date ? [addDays(r.date, -3)] : []))].sort()[0]],
    ),
    rows.some((r) => r.type === 'fixed') ? listFixed(db, userId) : Promise.resolve([]),
  ]);
  const used = new Set<number>();
  return rows.map((r) => {
    let duplicate = false;
    /** 금액이 가려져 못 읽었는데 이미 적은 내역이면 그 기록의 금액을 보여 준다 */
    let amount = r.amount;
    if (r.type === 'fixed') duplicate = fixed.some((f) => similar(f.name, r.title) >= 0.7);
    else if (!r.canceled) {
      const twin = past.find((p) => !used.has(p.id) && isSameRecord(r, p));
      if (twin) {
        used.add(twin.id);
        duplicate = true;
        amount ??= twin.amount;
      }
    }
    // 카테고리: 전에 같은 가게를 적을 때 고른 것이 먼저, 없으면 AI 가 목록에서 고른 것
    const own = r.type === 'fixed' || !r.title ? undefined : past.find((p) => p.kind === r.type && p.usable && similar(headOf(p.memo), r.title) >= 0.8);
    const named = cats.find((c) => c.kind === r.type && !c.is_fixed && c.name === r.category);
    return {
      type: r.type,
      amount,
      sure: r.sure,
      other: r.other,
      title: r.title ? clip(r.title, r.type === 'fixed' ? 20 : 60) : null,
      memo: r.type === 'fixed' ? null : memoOf(r),
      date: r.date,
      time: r.time,
      day: r.day,
      date_unsure: r.date_unsure,
      category_id: r.type === 'fixed' ? null : (own?.category_id ?? named?.id ?? null),
      skip: r.canceled ? 'canceled' : duplicate ? 'duplicate' : null,
      box: r.box,
    };
  });
}

// -----------------------------------------------------------------------------
// 작업
// -----------------------------------------------------------------------------
const FINAL = new Set<ScanStatus>(['done', 'failed']);

export class MoneyScanService {
  private readonly scans = new Map<string, Scan>();
  private readonly events = new EventEmitter();
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly deps: { gemini?: GeminiDeps; models?: ScanModels; poolOf?: (model: string) => GeminiKeyPool; timing?: Timing } = {}) {
    this.events.setMaxListeners(0);
  }

  private get models(): ScanModels {
    if (this.deps.models) return this.deps.models;
    const m = config.gemini.money;
    const checks = [...new Set(m.checkModels)].filter((c) => c !== m.model);
    return { main: m.model, spare: m.spareModel === 'off' || m.spareModel === m.model || checks.includes(m.spareModel) ? null : m.spareModel, checks };
  }

  private view(s: Scan): ScanView {
    return { id: s.id, status: s.status, kind: s.kind, rows: s.rows, blurry: s.blurry, error: s.error };
  }

  private own(userId: string, id: string): Scan {
    const s = this.scans.get(id);
    if (!s || s.userId !== userId) throw notFound('사진을 읽은 결과가 없어요. 사진을 다시 올려 주세요.');
    return s;
  }

  private drop(id: string) {
    const s = this.scans.get(id);
    s?.ctrl.abort();
    this.scans.delete(id);
    this.events.emit(id);
  }

  async submit(userId: string, image: AnalysisImage, opts: { fixedHint: boolean; blur: number | null; oneRow?: boolean }): Promise<ScanView> {
    const { fixedHint, blur, oneRow = false } = opts;
    const poolFor = this.deps.poolOf ?? poolOf;
    const { main, spare, checks } = this.models;
    if (poolFor(main).size === 0) throw aiFailure('not_configured');
    const sha = crypto.createHash('sha256').update(image.data).update(fixedHint ? 'f' : '').digest('hex');
    // 응답만 끊겨 앱이 같은 사진을 다시 보냈다 → 하던 작업을 그대로 돌려준다
    const mine = [...this.scans.values()].filter((s) => s.userId === userId);
    const same = mine.find((s) => s.sha === sha && s.status !== 'failed');
    if (same) return this.view(same);
    const busy = mine.filter((s) => !FINAL.has(s.status)).length;
    if (busy >= MAX_PER_USER || this.waiting.length >= MAX_WAITING) throw aiFailure('all_keys_busy');
    const used = await queryOne<{ n: number }>(pool, `SELECT count(*)::int AS n FROM ai_usage_logs WHERE user_id = $1 AND kind = 'money_scan' AND local_date = $2`, [userId, todayKst(clock.now())]);
    // 이미 받은 사진의 가려진 줄을 다시 읽는 것은 막지 않는다
    if (!oneRow && (used?.n ?? 0) + busy >= config.gemini.money.dailyLimit) {
      throw tooManyRequests(`가계부 사진은 하루 ${config.gemini.money.dailyLimit}장까지 읽을 수 있어요. 오늘은 직접 적어 주세요.`, 'AI_DAILY_LIMIT');
    }
    if ([main, ...(spare ? [spare] : []), ...checks].every((m) => poolFor(m).isExhausted('interactive'))) throw aiFailure('quota_exhausted');

    const s: Scan = { id: crypto.randomUUID(), userId, sha, blur, oneRow, status: 'reading', kind: null, rows: [], blurry: false, error: null, ctrl: new AbortController() };
    this.scans.set(s.id, s);
    const photo: AnalysisImage = { mimeType: image.mimeType, data: Buffer.from(image.data) }; // 업로드 버퍼는 요청이 끝나면 지워진다
    void this.run(s, photo, fixedHint).finally(() => photo.data.fill(0));
    return this.view(s);
  }

  private async slot(): Promise<void> {
    if (this.running >= MAX_RUNNING) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.running += 1;
  }

  private async run(s: Scan, photo: AnalysisImage, fixedHint: boolean) {
    await this.slot();
    const startedAt = Date.now();
    const poolFor = this.deps.poolOf ?? poolOf;
    let r: Reading | null = null;
    let code: string | null = null;
    try {
      if (s.ctrl.signal.aborted) return;
      const today = todayKst(clock.now());
      const cats = await listCategories(pool, s.userId);
      const of = (kind: CategoryRow['kind']) => cats.filter((c) => c.kind === kind && !c.is_fixed).map((c) => c.name);
      const names: CategoryNames = { income: of('income'), expense: of('expense') };
      const legible = (...reads: RawScan[]) => isLegible(s.blur, reads);
      const all = this.models;
      r = await readWithModels(
        s.oneRow && all.checks.length > 0 ? { main: all.checks[0]!, spare: null, checks: all.checks.slice(1) } : all,
        (model, o) =>
          readLedgerPhoto(photo, { model, pool: poolFor(model), names, deadlineMs: o.deadlineMs, fixedHint, oneRow: s.oneRow }, {
            ...this.deps.gemini,
            signal: o.signal,
            // 기본·예비 모델: 답이 늦다고 끊고 다시 보내면 하루 20번뿐인 한도만 준다 → 기다리고, 늦으면 다른 모델이 대신한다.
            // 대조 모델: 붐빈다(503)고 하면 잠깐 쉬고 여러 번 다시 묻는다 (한도가 넉넉하다)
            tuning: { hedgeAfterMs: 0, ...(o.senior && !s.oneRow ? { firstByteTimeoutMs: o.deadlineMs, stallTimeoutMs: o.deadlineMs, maxLaunches: 3, acquireWaitMs: 2_000 } : { maxLaunches: 6 }), ...this.deps.gemini?.tuning },
          }).then((got) => {
            // 한 줄만 다시 읽을 때는 금액이 답이다. 못 읽었다는 답이면 답으로 치지 않고 다른 모델을 마저 기다린다
            const unread = s.oneRow && !got.scan?.rows.some((r) => parseWon(r.amount_text) !== null);
            return unread ? { ...got, scan: null } : got;
          }),
        {
          signal: s.ctrl.signal,
          timing: this.deps.timing ?? (s.oneRow ? rowTiming() : undefined),
          // 또렷한지 재지 않은 사진(이전 버전의 앱)은 기본 모델을 기다린다
          judge: (a, b) => (s.blur === null ? null : agreement(a, b, today, legible(a, b))),
          onFirst: (scan) => {
            void toViews(pool, s.userId, mergeScans(scan, null, today), cats, today)
              .then((rows) => {
                if (s.status !== 'reading' || rows.length === 0) return;
                Object.assign(s, { status: 'checking', kind: scan.kind, rows });
                this.events.emit(s.id);
              })
              .catch(() => undefined);
          },
        },
      );
      if (!r.main) {
        code = r.errorCode ?? 'timeout';
        const f = aiFailureInfo(code);
        s.error = { code: f.code, message: f.message.replace('분석량', '사진 읽기').replace('직접 입력으로 기록해', '직접 적어').replace('직접 입력해', '직접 적어') };
      } else {
        const clear = r.check ? legible(r.main, r.check) : legible(r.main);
        const rows = await toViews(pool, s.userId, mergeScans(r.main, r.check, today, clear), cats, today);
        if (rows.length === 0) s.error = NOTHING;
        else Object.assign(s, { kind: r.main.kind, rows, blurry: clear === false });
      }
    } catch (err) {
      if (s.ctrl.signal.aborted) return;
      code = 'internal';
      s.error = { code: 'INTERNAL', message: '사진을 읽지 못했어요. 다시 시도해 주세요.' };
      console.error('[money-scan] 실패:', err instanceof Error ? err.name : 'error');
    } finally {
      this.running -= 1;
      this.waiting.shift()?.();
      if (s.error) Object.assign(s, { status: 'failed', rows: [] });
      else if (!s.ctrl.signal.aborted) s.status = 'done';
      setTimeout(() => this.drop(s.id), KEEP_MS).unref();
      this.events.emit(s.id);
      if (r && r.attempts > 0) await this.logUsage(s.userId, r, Date.now() - startedAt, code);
    }
  }

  private async logUsage(userId: string, r: Reading, latencyMs: number, code: string | null) {
    await query(
      pool,
      `INSERT INTO ai_usage_logs (user_id, kind, model, api_key_id, local_date, tokens_in, tokens_out, latency_ms, attempts, success, error_code)
       VALUES ($1, 'money_scan', $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [userId, r.mainModel ?? this.models.main, r.keyId, todayKst(clock.now()), r.tokensIn, r.tokensOut, latencyMs, Math.min(10, r.attempts), r.main !== null, code],
    ).catch((err: Error) => console.error('[money-scan] usage log 실패:', err.message));
  }

  /** 상태가 seen 과 달라질 때까지 기다린다 (길어도 ms) */
  async wait(userId: string, id: string, seen: ScanStatus, ms: number): Promise<ScanView> {
    const s = this.own(userId, id);
    if (ms > 0 && s.status === seen && !FINAL.has(s.status)) await once(this.events, id, { signal: AbortSignal.timeout(ms) }).catch(() => undefined);
    return this.view(this.own(userId, id));
  }

  /** 그만 읽는다 / 다 썼다: 읽은 내용을 바로 버린다 */
  discard(userId: string, id: string): void {
    const s = this.scans.get(id);
    if (s?.userId === userId) this.drop(id);
  }

  stop(): void {
    for (const id of [...this.scans.keys()]) this.drop(id);
  }
}

let shared: MoneyScanService | null = null;
export const getMoneyScans = (): MoneyScanService => (shared ??= new MoneyScanService());
export function __setMoneyScansForTests(s: MoneyScanService | null): void {
  shared?.stop();
  shared = s;
}

// -----------------------------------------------------------------------------
// 한 번에 저장할 때: 같은 묶음을 두 번 저장하지 않는다 (저장은 됐는데 응답만 끊겨 앱이 다시 보낸 경우)
// -----------------------------------------------------------------------------
const batches = new Map<string, { at: number; result: Promise<unknown> }>();
const BATCH_KEEP_MS = 60 * 60_000;
export async function onlyOnce<T>(userId: string, batchId: string, work: () => Promise<T>): Promise<T> {
  const now = Date.now();
  for (const [k, b] of batches) if (now - b.at > BATCH_KEEP_MS) batches.delete(k);
  const key = `${userId}:${batchId}`;
  const known = batches.get(key);
  if (known) return known.result as Promise<T>;
  const result = work();
  batches.set(key, { at: now, result });
  try {
    return await result;
  } catch (err) {
    batches.delete(key); // 저장하지 못했으면 다시 보낼 수 있다
    throw err;
  }
}
