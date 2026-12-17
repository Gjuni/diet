import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { config } from '../config.js';
import { pool, query, queryOne, type Db } from '../db.js';
import { HttpError, notFound, tooManyRequests } from '../lib/errors.js';
import { clock, todayKst } from '../lib/time.js';
import {
  ANALYSIS_VERSION,
  aiFailure,
  aiFailureInfo,
  runFoodAnalysis,
  slimAiRaw,
  type AnalysisImage,
  type AnalyzedItem,
  type FoodAnalysis,
} from './foodAnalysis.js';
import { loadFoodMemory, withUserGrams } from './foodMemory.js';
import { foodAiConfigured, foodAiExhausted } from './foodAi.js';
import { getKeyPool } from './gemini.js';
import { TempImageStore } from './tempImageStore.js';
import { verifyCloseup, verifyFirstPass, type PendingCloseup, type VerifyTally } from './verifyLabel.js';

/**
 * 사진 분석 작업(job)
 *
 *  접수(사진 1~2장) → 이미지를 작업별 키로 암호화해 서버 임시 디렉터리에 저장 → 워커가 키 풀로 분석
 *  → 영양성분을 읽은 결과는 검증(verifyLabel) → 끝나면(성공/실패/취소/만료 모두) 이미지를 먼저 파기하고, 분석 결과(JSON)만 DB 에 남긴다.
 *
 *  - DB 에는 이미지가 아니라 SHA-256 지문/크기/형식만 저장한다 (같은 사진 재업로드 시 결과 재사용).
 *  - AI 서버가 바쁘거나 끊기면(503·정체·시간 초과·키 대기) 실패로 끝내지 않고, 이미지를 보관한 채 대기열로 되돌려 다시 시도한다
 *    (retryWindowSec 동안). 화면에는 "분석하는 중"이 이어지고 사용자는 다시 올리지 않아도 된다.
 *  - 보관 시간(TTL)이 지나면 어떤 상태든 이미지를 파기하고 작업을 만료시킨다.
 *  - 끝난 작업은 image_purged_at 이 반드시 있어야 한다 (DB CHECK 제약).
 *  - needs_closeup: 읽은 숫자가 갈려서 표 영역을 확대한 사진이 필요하다. 원본은 이때 이미 파기했고, 앱이 자기가 가진 원본에서
 *    그 영역만 잘라 같은 작업에 한 번 올린다(POST …/closeup). 올리지 않으면 1분 뒤 그때까지의 값으로 끝낸다. 하루 한도는 더 쓰지 않는다.
 *  - 분석 결과는 식사로 저장하는 순간 비운다 (저장하지 않은 결과는 일일 정리에서 24시간 뒤).
 */

export type JobStatus = 'queued' | 'processing' | 'needs_closeup' | 'succeeded' | 'failed' | 'canceled' | 'expired';
const FINAL: ReadonlySet<JobStatus> = new Set(['succeeded', 'failed', 'canceled', 'expired']);
/** 기다리던 쪽을 깨우는 상태: 끝났거나, 앱이 확대한 사진을 올릴 차례 */
const SETTLED: ReadonlySet<JobStatus> = new Set([...FINAL, 'needs_closeup']);
/** 잠시 뒤에 다시 하면 될 수 있는 실패 (AI 서버의 혼잡·끊김·느림, 깨진 응답) */
const TRANSIENT: ReadonlySet<string> = new Set([
  'all_keys_busy', 'rate_limited', 'upstream_error', 'network', 'stalled', 'incomplete', 'timeout', 'truncated', 'empty_response', 'invalid_json', 'schema_mismatch',
]);
/** 확대한 사진을 기다리는 시간. 지나면 그때까지의 값으로 끝낸다 */
const CLOSEUP_WAIT_MS = 60_000;

type StoredResult = FoodAnalysis & { model: string; pending?: PendingCloseup | null };

interface JobRow {
  id: string;
  user_id: string;
  status: JobStatus;
  image_mime: string;
  image_count: number;
  result: StoredResult | null;
  error_code: string | null;
  error_message: string | null;
  attempts: number;
  expires_at: Date;
}

const COLUMNS = `id, user_id, status, image_mime, image_count, result, error_code, error_message, attempts, expires_at`;

/** 클라이언트에 보내는 항목: AI 원본과 검증 기록은 서버에만 둔다 */
type PublicItem = Omit<AnalyzedItem, 'ai_raw' | 'verify' | 'compared'>;

export interface JobView {
  id: string;
  status: JobStatus;
  /** 대기열 순번 (1 = 다음 차례). 처리 중이거나 다른 서버가 맡은 작업이면 null */
  queue_position: number | null;
  result: { is_food: boolean; image_types: FoodAnalysis['image_types']; model: string; items: PublicItem[] } | null;
  /** 예비 답이 준비됐다: 사진 전용 모델을 더 기다리지 않고 바로 볼 수 있다 */
  skippable: boolean;
  /** needs_closeup 일 때: 몇 번째 사진(0 부터)의 어느 영역([왼쪽, 위, 오른쪽, 아래], 0~1)을 잘라 올릴지 */
  closeup: { image: number; bbox: [number, number, number, number] } | null;
  error: { code: string; message: string; manual_entry_suggested: true } | null;
}

interface FinishPatch {
  status: Exclude<JobStatus, 'queued' | 'processing' | 'needs_closeup'>;
  result?: StoredResult | null;
  errorCode?: string | null;
  attempts?: number;
  model?: string | null;
  keyId?: string | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
  latencyMs?: number | null;
}

const verifyOf = (r: StoredResult | null | undefined): string | null => r?.items.find((i) => i.from_label && i.verify)?.verify ?? null;
/** 영양성분을 읽은 항목을 모두 검증 모델과 대조했으면 model, 하나라도 서버 검산만 했으면 server */
const verifyByOf = (r: StoredResult | null | undefined): 'model' | 'server' | null => {
  const labels = r?.items.filter((i) => i.from_label && i.verify) ?? [];
  return labels.length === 0 ? null : labels.every((i) => i.compared) ? 'model' : 'server';
};

export class AnalysisJobService {
  readonly store: TempImageStore;
  private readonly queue: string[] = [];
  private readonly running = new Map<string, AbortController>();
  private readonly events = new EventEmitter();
  /** 작업별 사진 형식 (사진마다 다를 수 있다. DB 에는 첫 장의 형식만 남긴다) */
  private readonly mimes = new Map<string, string[]>();
  /** 작업별로 다시 시도한 횟수 */
  private readonly retries = new Map<string, number>();
  /** 분석하는 중인 작업: 예비 답이 준비됐는지, 그리고 그 답으로 끝내게 하는 신호 */
  private readonly spares = new Map<string, { ready: boolean; hurry: AbortController }>();
  private sweepTimer?: ReturnType<typeof setInterval>;

  constructor() {
    this.store = new TempImageStore(config.analysis.tmpDir || undefined);
    this.events.setMaxListeners(0);
  }

  private get concurrency(): number {
    if (config.analysis.workerConcurrency > 0) return config.analysis.workerConcurrency;
    const keys = getKeyPool().size;
    return Math.min(12, Math.max(2, keys * config.gemini.maxConcurrencyPerKey));
  }

  private get ttlMs(): number {
    return config.analysis.imageTtlSec * 1000;
  }

  // ---------------------------------------------------------------------------
  // 접수
  // ---------------------------------------------------------------------------
  async submit(userId: string, images: AnalysisImage[]): Promise<JobView> {
    if (images.length < 1 || images.length > config.maxUploadImages) throw new HttpError(400, 'IMAGE_REQUIRED', '분석할 사진을 첨부해 주세요.');
    const shas = images.map((img) => crypto.createHash('sha256').update(img.data).digest('hex'));
    // 1장이면 그 사진의 지문 그대로, 2장이면 두 지문을 이어 붙인 것의 지문
    const sha = shas.length === 1 ? shas[0]! : crypto.createHash('sha256').update(shas.join(':')).digest('hex');
    const now = clock.now();

    // 같은 사진을 최근에 올렸으면 기존 작업을 그대로 돌려준다 (AI 호출/쿼터 절약).
    // 식사로 저장해 결과를 비운 작업, 프롬프트·후처리가 바뀌기 전의 작업은 건너뛴다.
    const dup = await queryOne<JobRow>(
      pool,
      `SELECT ${COLUMNS} FROM food_analysis_jobs
        WHERE user_id = $1 AND image_sha256 = $2 AND created_at > $3 AND prompt_version = $4
          AND (status IN ('queued', 'processing', 'needs_closeup') OR (status = 'succeeded' AND result IS NOT NULL))
        ORDER BY created_at DESC LIMIT 1`,
      [userId, sha, new Date(now.getTime() - config.analysis.dedupWindowSec * 1000), ANALYSIS_VERSION],
    );
    if (dup) return this.view(dup);

    if (!foodAiConfigured()) throw aiFailure('not_configured');
    if (foodAiExhausted()) throw aiFailure('quota_exhausted');

    const counts = await queryOne<{ pending: number; today: number }>(
      pool,
      `SELECT count(*) FILTER (WHERE status IN ('queued', 'processing', 'needs_closeup')) AS pending,
              count(*) FILTER (WHERE local_date = $2 AND (status IN ('queued', 'processing') OR attempts > 0)) AS today
         FROM food_analysis_jobs WHERE user_id = $1 AND created_at > $3`,
      [userId, todayKst(now), new Date(now.getTime() - 2 * 86_400_000)],
    );
    if ((counts?.pending ?? 0) >= config.analysis.maxPendingPerUser) {
      throw tooManyRequests('분석 중인 사진이 있어요. 끝난 뒤 다시 시도해 주세요.', 'ANALYSIS_PENDING_LIMIT');
    }
    if ((counts?.today ?? 0) >= config.analyzeDailyLimit) {
      throw tooManyRequests(
        `AI 사진 분석은 하루 ${config.analyzeDailyLimit}회까지 사용할 수 있어요. 오늘은 직접 입력으로 기록해 주세요.`,
        'AI_DAILY_LIMIT',
        { manual_entry_suggested: true, limit: config.analyzeDailyLimit },
      );
    }
    if (this.queue.length >= config.gemini.maxQueue) throw aiFailure('all_keys_busy');

    const id = crypto.randomUUID();
    try {
      for (const [i, img] of images.entries()) await this.store.put(id, img.data, i); // 암호화 임시 저장
      this.mimes.set(id, images.map((img) => img.mimeType));
      const row = await queryOne<JobRow>(
        pool,
        `INSERT INTO food_analysis_jobs (id, user_id, local_date, status, image_sha256, image_bytes, image_mime, image_count, prompt_version, expires_at, created_at)
         VALUES ($1, $2, $3, 'queued', $4, $5, $6, $7, $8, $9, $10) RETURNING ${COLUMNS}`,
        [
          id,
          userId,
          todayKst(now),
          sha,
          images.reduce((s, img) => s + img.data.length, 0),
          images[0]!.mimeType,
          images.length,
          ANALYSIS_VERSION,
          new Date(now.getTime() + this.ttlMs),
          now,
        ],
      );
      this.enqueue(id);
      return this.view(row!);
    } catch (err) {
      await this.purgeImages(id);
      throw err;
    }
  }

  private async purgeImages(id: string) {
    this.mimes.delete(id);
    this.retries.delete(id);
    await this.store.purge(id);
  }

  // ---------------------------------------------------------------------------
  // 조회 / 대기 / 취소
  // ---------------------------------------------------------------------------
  private view(r: JobRow): JobView {
    const pos = this.queue.indexOf(r.id);
    const failure = r.status === 'failed' || r.status === 'expired' ? aiFailureInfo(r.error_code) : null;
    const pending = r.status === 'needs_closeup' ? (r.result?.pending ?? null) : null;
    return {
      id: r.id,
      status: r.status,
      queue_position: r.status === 'queued' && pos >= 0 ? pos + 1 : null,
      result:
        r.status === 'succeeded' && r.result
          ? {
              is_food: r.result.is_food,
              image_types: r.result.image_types,
              model: r.result.model,
              items: r.result.items.map(({ ai_raw: _raw, verify: _verify, compared: _compared, ...rest }) => rest),
            }
          : null,
      skippable: r.status === 'processing' && this.spares.get(r.id)?.ready === true,
      closeup: pending ? { image: pending.image, bbox: pending.bbox } : null,
      error: failure
        ? { code: failure.code, message: r.error_message ?? failure.message, manual_entry_suggested: true }
        : null,
    };
  }

  private async load(userId: string, jobId: string): Promise<JobRow> {
    const row = await queryOne<JobRow>(pool, `SELECT ${COLUMNS} FROM food_analysis_jobs WHERE id = $1 AND user_id = $2`, [
      jobId,
      userId,
    ]);
    if (!row) throw notFound('분석 작업을 찾을 수 없습니다.');
    return row;
  }

  async get(userId: string, jobId: string): Promise<JobView> {
    return this.view(await this.load(userId, jobId));
  }

  /** long-poll: 작업이 끝나거나(또는 확대한 사진을 올릴 차례가 되거나) waitMs 가 지날 때까지 기다렸다가 상태를 돌려준다 */
  async waitFor(userId: string, jobId: string, waitMs: number): Promise<JobView> {
    const first = await this.get(userId, jobId);
    if (SETTLED.has(first.status) || waitMs <= 0) return first;
    await new Promise<void>((resolve) => {
      const onDone = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.events.removeListener(jobId, onDone);
        resolve();
      }, waitMs);
      this.events.once(jobId, onDone);
    });
    return this.get(userId, jobId);
  }

  /** 더 기다리지 않고 준비된 예비 답으로 끝낸다. 준비된 것이 없거나 이미 끝났으면 아무 일도 하지 않는다 */
  async skipWait(userId: string, jobId: string): Promise<JobView> {
    const row = await this.load(userId, jobId);
    this.spares.get(jobId)?.hurry.abort();
    return this.view(row);
  }

  async cancel(userId: string, jobId: string): Promise<JobView> {
    const row = await this.load(userId, jobId);
    if (FINAL.has(row.status)) return this.view(row);
    this.running.get(jobId)?.abort();
    this.removeFromQueue(jobId);
    await this.finish(jobId, { status: 'canceled', errorCode: 'canceled' });
    return this.get(userId, jobId);
  }

  // ---------------------------------------------------------------------------
  // 워커
  // ---------------------------------------------------------------------------
  private enqueue(id: string, front = false) {
    if (this.queue.includes(id) || this.running.has(id)) return;
    if (front) this.queue.unshift(id);
    else this.queue.push(id);
    this.pump();
  }

  private removeFromQueue(id: string) {
    const i = this.queue.indexOf(id);
    if (i >= 0) this.queue.splice(i, 1);
  }

  private pump() {
    while (this.running.size < this.concurrency && this.queue.length > 0) {
      const id = this.queue.shift()!;
      const ctrl = new AbortController();
      this.running.set(id, ctrl);
      void this.process(id, ctrl)
        .catch((err: Error) => console.error(`[analysis] job=${id} 처리 오류:`, err.message))
        .finally(() => {
          this.running.delete(id);
          this.pump();
        });
    }
  }

  private async process(id: string, ctrl: AbortController) {
    const now = clock.now();
    const job = await queryOne<JobRow>(
      pool,
      `UPDATE food_analysis_jobs SET status = 'processing', started_at = coalesce(started_at, $2)
        WHERE id = $1 AND status = 'queued' RETURNING ${COLUMNS}`,
      [id, now],
    );
    if (!job) {
      await this.purgeImages(id); // 취소/만료된 작업
      return;
    }
    if (job.expires_at.getTime() <= now.getTime()) {
      await this.finish(id, { status: 'expired', errorCode: 'expired' });
      return;
    }

    const images: AnalysisImage[] = [];
    try {
      const mimes = this.mimes.get(id) ?? [];
      for (let i = 0; i < job.image_count; i++) {
        const data = await this.store.read(id, i);
        if (data) images.push({ data, mimeType: mimes[i] ?? job.image_mime });
      }
      if (images.length !== job.image_count) {
        await this.finish(id, { status: 'failed', errorCode: 'image_missing' });
        return;
      }
      const deadlineAt = Date.now() + Math.min(config.gemini.timeoutMs, job.expires_at.getTime() - Date.now());
      // 이 사용자가 전에 정확히 알게 된 음식 (기록에서 찾는다. 없거나 실패하면 빈 목록)
      const memory = await loadFoodMemory(pool, job.user_id);
      const spare = { ready: false, hurry: new AbortController() };
      this.spares.set(id, spare);
      const run = await runFoodAnalysis(images, {
        signal: ctrl.signal,
        deadlineMs: deadlineAt - Date.now(),
        memory: memory.foods,
        hurry: spare.hurry.signal,
        onSpare: () => {
          spare.ready = true;
          this.events.emit(id); // 기다리던 앱에 "바로 볼 수 있다"고 알린다
        },
      }).finally(() => this.spares.delete(id));

      if (ctrl.signal.aborted) {
        await this.finish(id, { status: 'canceled', errorCode: 'canceled', attempts: run.attempts });
        return;
      }

      // 일시적인 장애면: 이미지를 보관한 채 대기열로 되돌려 조금 뒤 다시 한다 (1.5초, 3초, 6초 … 10초 간격)
      const tried = this.retries.get(id) ?? 0;
      const delay = Math.min(10_000, 1_500 * 2 ** tried);
      const retryUntil = job.expires_at.getTime() - this.ttlMs + Math.min(config.analysis.retryWindowSec * 1000, this.ttlMs - 20_000);
      if (!run.result && TRANSIENT.has(run.errorCode ?? '') && clock.now().getTime() + delay < retryUntil) {
        const back = await queryOne(
          pool,
          `UPDATE food_analysis_jobs SET status = 'queued', attempts = attempts + $2 WHERE id = $1 AND status = 'processing' RETURNING id`,
          [id, run.attempts],
        );
        if (!back) return; // 그 사이 취소되거나 만료됐다
        this.retries.set(id, tried + 1);
        console.info(`[analysis] job=${id} ${run.errorCode} → ${delay / 1000}초 뒤 다시 시도 (${tried + 1}번째)`);
        setTimeout(() => this.enqueue(id, true), delay).unref();
        return;
      }

      const usage = {
        attempts: run.attempts,
        model: run.model,
        keyId: run.keyId,
        tokensIn: run.tokensIn,
        tokensOut: run.tokensOut,
      };
      if (!run.result) {
        await this.finish(id, { status: 'failed', errorCode: run.errorCode, ...usage, latencyMs: run.latencyMs });
        return;
      }

      // 영양성분을 읽은 결과는 값이 정해진 뒤에 화면에 내보낸다 (먼저 보여 주고 나중에 바꾸지 않는다)
      const tally: VerifyTally = { calls: 0, failed: 0 };
      const checked = await verifyFirstPass(run.result, images, { signal: ctrl.signal, remainingMs: deadlineAt - Date.now(), tally });
      await this.logVerifyCalls(id, tally);
      if (ctrl.signal.aborted) {
        await this.finish(id, { status: 'canceled', errorCode: 'canceled', attempts: run.attempts });
        return;
      }
      const items = withUserGrams(checked.items, memory.grams);
      const result: StoredResult = { ...run.result, items };
      const latencyMs = Date.now() - now.getTime();
      if (checked.pending) await this.askCloseup(id, { ...result, pending: checked.pending }, { ...usage, latencyMs });
      else await this.finish(id, { status: 'succeeded', result, ...usage, latencyMs });
    } catch (err) {
      await this.finish(id, { status: 'failed', errorCode: 'internal' });
      throw err;
    } finally {
      for (const img of images) img.data.fill(0); // 복호화한 사본도 즉시 지운다
    }
  }

  /** 확대한 사진을 기다린다: 원본은 지금 파기하고, 그때까지의 결과를 작업에 남긴다 */
  private async askCloseup(id: string, result: StoredResult, u: Omit<FinishPatch, 'status' | 'result'>, phase: 'first' | 'closeup' = 'first') {
    await this.purgeImages(id);
    const now = clock.now();
    const row = await queryOne<JobRow>(
      pool,
      `UPDATE food_analysis_jobs
          SET status = 'needs_closeup', result = $2, attempts = attempts + $3, model = coalesce($4, model), api_key_id = coalesce($5, api_key_id),
              tokens_in = coalesce($6, tokens_in), tokens_out = coalesce($7, tokens_out), latency_ms = coalesce($8, latency_ms),
              image_purged_at = coalesce(image_purged_at, $9), expires_at = $10, verify = $11, verify_by = $12
        WHERE id = $1 AND status = 'processing' RETURNING ${COLUMNS}`,
      [id, JSON.stringify(result), u.attempts ?? 0, u.model ?? null, u.keyId ?? null, u.tokensIn ?? null, u.tokensOut ?? null, u.latencyMs ?? null, now, new Date(now.getTime() + CLOSEUP_WAIT_MS), verifyOf(result), verifyByOf(result)],
    );
    if (row && (phase === 'first' ? row.attempts > 0 : (u.attempts ?? 0) > 0)) {
      await this.logUsage(row.user_id, { status: 'succeeded', ...u, attempts: phase === 'first' ? row.attempts : u.attempts });
    }
    this.events.emit(id);
  }

  /**
   * 확대한 사진을 받아 값을 정하고 작업을 끝낸다. 표 하나에 한 번만 받는다 (본인 작업이고 needs_closeup 일 때만).
   * 서로 다른 제품의 표 2장을 올렸고 둘 다 확대가 필요하면, 첫 표를 정한 뒤 두 번째 표의 사진을 이어서 요청한다.
   * 사진을 디스크에 쓰지 않고 이 요청 안에서 읽은 뒤 버린다. image 가 없으면 그때까지의 값으로 끝낸다.
   */
  async closeup(userId: string, jobId: string, image: AnalysisImage | null): Promise<JobView> {
    const now = clock.now();
    const job = await queryOne<JobRow>(
      pool,
      `UPDATE food_analysis_jobs SET status = 'processing', expires_at = $3
        WHERE id = $1 AND user_id = $2 AND status = 'needs_closeup' RETURNING ${COLUMNS}`,
      [jobId, userId, new Date(now.getTime() + config.verify.closeupTimeoutMs + 30_000)],
    );
    if (!job) {
      const current = await this.load(userId, jobId); // 없는 작업·남의 작업이면 404
      if (FINAL.has(current.status)) return this.view(current);
      throw new HttpError(409, 'CLOSEUP_NOT_EXPECTED', '지금은 사진을 더 받을 수 없습니다.');
    }
    const ctrl = new AbortController();
    this.running.set(jobId, ctrl);
    const started = Date.now();
    try {
      const { pending, ...result } = job.result!;
      let items = result.items;
      let attempts = 0;
      const target = pending ? items[pending.item] : undefined;
      if (image && pending && target) {
        const tally: VerifyTally = { calls: 0, failed: 0 };
        const r = await verifyCloseup(target, pending, image, { signal: ctrl.signal, remainingMs: config.verify.closeupTimeoutMs, tally });
        await this.logVerifyCalls(jobId, tally);
        items = items.map((it, i) => (i === pending.item ? r.item : it));
        attempts = r.attempts;
      }
      const [next, ...rest] = pending?.next ?? [];
      if (ctrl.signal.aborted) await this.finish(jobId, { status: 'canceled', errorCode: 'canceled', attempts });
      else if (next) await this.askCloseup(jobId, { ...result, items, pending: { ...next, next: rest } }, { attempts }, 'closeup');
      else await this.finish(jobId, { status: 'succeeded', result: { ...result, items }, attempts, latencyMs: Date.now() - started }, 'closeup');
    } catch (err) {
      await this.finish(jobId, { status: 'failed', errorCode: 'internal' });
      throw err;
    } finally {
      this.running.delete(jobId);
    }
    return this.get(userId, jobId);
  }

  private async logUsage(userId: string, p: FinishPatch) {
    const now = clock.now();
    await query(
      pool,
      `INSERT INTO ai_usage_logs (user_id, kind, model, api_key_id, local_date, tokens_in, tokens_out, latency_ms, attempts, success, error_code)
       VALUES ($1, 'analyze', $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        userId,
        p.model ?? config.gemini.model,
        p.keyId ?? null,
        todayKst(now),
        p.tokensIn ?? null,
        p.tokensOut ?? null,
        p.latencyMs ?? null,
        Math.min(10, p.attempts ?? 0),
        p.status === 'succeeded',
        p.status === 'succeeded' ? null : (p.errorCode ?? null),
      ],
    ).catch((err: Error) => console.error('[analysis] usage log 실패:', err.message));
  }

  /** 검증 모델을 부른 횟수를 작업에 더한다 (그 사이 취소된 작업이어도 부른 것은 부른 것이다) */
  private async logVerifyCalls(id: string, t: VerifyTally) {
    if (t.calls === 0) return;
    await query(pool, `UPDATE food_analysis_jobs SET verify_calls = verify_calls + $2, verify_failed = verify_failed + $3 WHERE id = $1`, [id, t.calls, t.failed]).catch(
      (err: Error) => console.error('[analysis] 검증 모델 호출 기록 실패:', err.message),
    );
  }

  /**
   * 작업 종료: ① 이미지 파기 → ② 결과만 저장 (image_purged_at 기록) → ③ 사용량 기록 / 대기자 깨우기.
   * phase = closeup 이면 1차 분석의 사용량은 이미 기록했으므로, 다시 읽느라 Gemini 를 더 불렀을 때만 기록한다.
   */
  private async finish(id: string, p: FinishPatch, phase: 'first' | 'closeup' = 'first') {
    await this.purgeImages(id);
    const message = p.status === 'succeeded' || p.status === 'canceled' ? null : aiFailureInfo(p.errorCode ?? null).message;
    const now = clock.now();
    const result = p.status === 'succeeded' && p.result ? p.result : null;
    const row = await queryOne<JobRow>(
      pool,
      `UPDATE food_analysis_jobs
          SET status = $2, result = $3, error_code = $4, error_message = $5,
              attempts = attempts + $6, model = coalesce($7, model), api_key_id = coalesce($8, api_key_id),
              tokens_in = coalesce($9, tokens_in), tokens_out = coalesce($10, tokens_out), latency_ms = coalesce($11, latency_ms),
              finished_at = $12, image_purged_at = coalesce(image_purged_at, $12), verify = $13, verify_by = $14
        WHERE id = $1 AND status IN ('queued', 'processing', 'needs_closeup')
        RETURNING ${COLUMNS}`,
      [
        id,
        p.status,
        result ? JSON.stringify(result) : null,
        p.status === 'succeeded' ? null : (p.errorCode ?? null),
        message,
        p.attempts ?? 0,
        p.model ?? null,
        p.keyId ?? null,
        p.tokensIn ?? null,
        p.tokensOut ?? null,
        p.latencyMs ?? null,
        now,
        verifyOf(result),
        verifyByOf(result),
      ],
    );
    if (row && (phase === 'first' ? row.attempts > 0 : (p.attempts ?? 0) > 0)) {
      await this.logUsage(row.user_id, { ...p, attempts: phase === 'first' ? row.attempts : p.attempts });
    }
    this.events.emit(id);
  }

  // ---------------------------------------------------------------------------
  // 식사로 저장할 때
  // ---------------------------------------------------------------------------
  /**
   * 저장하는 식사에 붙일 AI 원본을 작업 결과에서 꺼낸다 (본인 작업이고 성공한 작업만).
   * 클라이언트가 보낸 값은 쓰지 않는다: 항목이 분석 결과의 몇 번째인지(analysis_index)만 받는다.
   */
  async aiRawForSave(userId: string, jobId: string): Promise<(index: number | null | undefined) => Record<string, unknown> | null> {
    const row = await queryOne<{ result: StoredResult | null }>(
      pool,
      `SELECT result FROM food_analysis_jobs WHERE id = $1 AND user_id = $2 AND status = 'succeeded'`,
      [jobId, userId],
    );
    if (!row) throw new HttpError(400, 'INVALID_ANALYSIS_JOB', '분석 결과를 찾을 수 없습니다.');
    const items = row.result?.items ?? [];
    return (index) => {
      const item = typeof index === 'number' ? items[index] : undefined;
      return item ? slimAiRaw(item) : null;
    };
  }

  /** 식사로 저장된 작업: 분석 결과를 비우고, 혹시 남아 있는 임시 사진을 지운다 (사용량 집계에 쓰는 행은 남긴다) */
  async markSaved(db: Db, userId: string, jobId: string): Promise<void> {
    await query(db, `UPDATE food_analysis_jobs SET result = NULL WHERE id = $1 AND user_id = $2 AND status = 'succeeded'`, [jobId, userId]);
    if (this.store.has(jobId) || this.mimes.has(jobId)) await this.purgeImages(jobId);
  }

  // ---------------------------------------------------------------------------
  // 수명 주기 / 정리
  // ---------------------------------------------------------------------------
  /** TTL 이 지난 작업 만료 + 로컬 임시 이미지 강제 파기 */
  async sweep(): Promise<void> {
    const now = clock.now();
    // 확대한 사진이 오지 않은 작업: 그때까지의 값으로 끝낸다
    const waited = await query<{ id: string }>(
      pool,
      `UPDATE food_analysis_jobs SET status = 'succeeded', result = result - 'pending', finished_at = $1
        WHERE status = 'needs_closeup' AND expires_at < $1 RETURNING id`,
      [now],
    );
    for (const { id } of waited) this.events.emit(id);
    const expired = await query<{ id: string }>(
      pool,
      `UPDATE food_analysis_jobs
          SET status = 'expired', result = NULL, error_code = 'expired', error_message = $2, finished_at = $1, image_purged_at = coalesce(image_purged_at, $1)
        WHERE status IN ('queued', 'processing') AND expires_at < $1
        RETURNING id`,
      [now, aiFailureInfo('expired').message],
    );
    for (const { id } of expired) {
      this.running.get(id)?.abort();
      this.removeFromQueue(id);
      await this.purgeImages(id);
      this.events.emit(id);
    }
    // DB 상태와 무관하게 TTL(+여유 30초)을 넘긴 로컬 이미지는 무조건 파기
    for (const id of await this.store.purgeOlderThan(this.ttlMs + 30_000)) this.mimes.delete(id);
  }

  async start(): Promise<void> {
    const removed = await this.store.sweepOrphans(this.ttlMs);
    if (removed > 0) console.info(`[analysis] 이전 프로세스의 임시 이미지 ${removed}개 정리`);
    this.sweepTimer = setInterval(() => {
      this.sweep().catch((err: Error) => console.error('[analysis] sweep 실패:', err.message));
    }, 15_000);
    this.sweepTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const c of this.running.values()) c.abort();
    this.mimes.clear();
    await this.store.purgeAll();
  }
}

let shared: AnalysisJobService | null = null;
export function getAnalysisJobs(): AnalysisJobService {
  shared ??= new AnalysisJobService();
  return shared;
}
