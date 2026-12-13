import { EventEmitter } from 'node:events';
import { z } from 'zod';
import { config } from '../config.js';
import { pool, query, queryOne } from '../db.js';
import { macroTargetGrams, minTargetKcal, type GoalType, type Sex } from '../lib/nutrition.js';
import { clock, toKstTime, todayKst, weekStartOf } from '../lib/time.js';
import { coachSystemPrompt, GeminiError, generateJson, getCoachKeyPool, type GeminiDeps } from './gemini.js';
import { collectFacts, GUIDELINE_FACTS, ungroundedNumbers, withFacts, type Facts, type Unit } from './grounding.js';
import { COACH_COLUMNS, MEAL_FLAGS, mealCoachView, type CoachColumns, type MealCoachView, type MealFlag } from './mealCoachView.js';
import { dayTotals, loadMealsForDate, type DayTotalsRow } from './mealService.js';
import { energyOf, getLatestWeight, getProfile, ratioOf, type Energy, type ProfileRow } from './profileService.js';
import { buildWeeklyInput } from './weeklyAdjustment.js';

/**
 * 코치 (AI)
 *
 *  사진 분석과 다른 키 풀(GEMINI_COACH_API_KEYS)·다른 모델 설정(추론 수준 high)으로 도는 "전담 다이어트·운동 코치".
 *   1) 목표 칼로리 추천   — 사용자가 목표를 직접 정할 때 아래에 보여 주는 추천값과 의견 (화면에서 기다린다)
 *   2) 식단 피드백        — 끼니를 저장하면 뒤에서 살펴보고, 다음 끼니에 조절할 점이 있을 때만 한마디 남긴다
 *   3) 운동 정리          — 운동 종료를 누르면 소모 칼로리를 추정하고 한마디로 정리한다 (볼륨·세트는 기록에서 계산)
 *   4) 주간 조정          — weeklyAdjustment.ts 가 같은 코치 설정으로 호출한다
 *
 *  AI 가 내놓은 숫자는 그대로 믿지 않는다: 추천값은 서버가 안전한 범위로 다시 자르고, 사용자 값의 위험도는
 *  서버 규칙과 AI 판단 중 더 엄격한 쪽을 쓴다. AI 를 못 쓰면 공식으로 계산한 추천을 보여 준다.
 */

// -----------------------------------------------------------------------------
// 실행 환경 (테스트에서는 꺼 두고, 필요한 테스트만 가짜 fetch 를 넣어 켠다)
// -----------------------------------------------------------------------------
interface CoachRuntime {
  enabled: boolean;
  deps?: GeminiDeps;
  /** 끼니를 연달아 고칠 때 마지막 것만 살펴보도록 잠깐 기다리는 시간 */
  mealDebounceMs: number;
}
const runtime: CoachRuntime = { enabled: !config.isTest, mealDebounceMs: 1_500 };

export function __setCoachRuntimeForTests(patch: Partial<CoachRuntime>) {
  Object.assign(runtime, patch);
  adviceCache.clear();
}

const coachPool = () => runtime.deps?.pool ?? getCoachKeyPool();
const coachUsable = () => runtime.enabled && coachPool().size > 0;

type CoachKind = 'coach_target' | 'coach_meal' | 'coach_workout';

async function usedToday(userId: string, kind: CoachKind): Promise<number> {
  const row = await queryOne<{ n: number }>(
    pool,
    `SELECT count(*)::int AS n FROM ai_usage_logs WHERE user_id = $1 AND kind = $2 AND local_date = $3`,
    [userId, kind, todayKst(clock.now())],
  );
  return row?.n ?? 0;
}

/** 코치에게 한 가지 일을 시킨다. 응답이 형식에 맞지 않으면 한 번 더 묻고, 그래도 안 되면 null. */
async function askCoach<T>(opts: {
  userId: string;
  kind: CoachKind;
  task: CoachKind;
  instruction: string;
  payload: unknown;
  responseSchema: Record<string, unknown>;
  validate: (raw: unknown) => T | null;
  priority: 'interactive' | 'batch';
  deadlineMs: number;
}): Promise<T | null> {
  const c = config.gemini.coach;
  const started = Date.now();
  let value: T | null = null;
  let errorCode: string | null = null;
  let attempts = 0;
  let tokensIn: number | null = null;
  let tokensOut: number | null = null;
  let keyId: string | null = null;
  // 높은 추론은 서버가 혼잡하면(503) 자주 거절된다 (2026-12 측정: 낮은 추론은 그때도 응답했다).
  // 한 번 거절되면 낮은 추론으로 다시 묻는다 — 답은 똑같이 검증(범위 자르기·숫자 근거 확인)을 거친다.
  let thinkingLevel = c.thinkingLevel;

  for (let i = 0; i < 2 && value === null; i++) {
    const remaining = opts.deadlineMs - (Date.now() - started);
    if (remaining < 3_000) {
      errorCode ??= 'timeout';
      break;
    }
    try {
      const r = await generateJson(
        {
          kind: 'coach',
          priority: opts.priority,
          deadlineMs: remaining,
          model: c.model,
          thinkingLevel,
          maxOutputTokens: c.maxOutputTokens,
          temperature: c.temperature,
          systemPrompt: coachSystemPrompt(opts.task),
          parts: [{ text: `${opts.instruction}\n\n${JSON.stringify(opts.payload)}` }],
          responseSchema: opts.responseSchema,
        },
        { ...runtime.deps, pool: coachPool() },
      );
      attempts += r.attempts;
      tokensIn = (tokensIn ?? 0) + (r.tokensIn ?? 0);
      tokensOut = (tokensOut ?? 0) + (r.tokensOut ?? 0);
      keyId = r.keyId;
      value = opts.validate(JSON.parse(r.text));
      errorCode = value === null ? 'schema_mismatch' : null;
    } catch (err) {
      if (!(err instanceof GeminiError)) throw err;
      attempts += err.attempts;
      errorCode = err.code;
      keyId = err.keyId ?? keyId;
      if (err.code === 'upstream_error' && i === 0 && thinkingLevel !== 'low') {
        thinkingLevel = 'low';
        continue;
      }
      break;
    }
  }

  if (attempts > 0) {
    await query(
      pool,
      `INSERT INTO ai_usage_logs (user_id, kind, model, api_key_id, local_date, tokens_in, tokens_out, latency_ms, attempts, success, error_code)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [opts.userId, opts.kind, c.model, keyId, todayKst(clock.now()), tokensIn, tokensOut, Date.now() - started, Math.min(10, attempts), value !== null, errorCode],
    ).catch((err: Error) => console.error('[coach] usage log 실패:', err.message));
  }
  if (value === null && errorCode) console.warn(`[coach] ${opts.kind} 실패 code=${errorCode}`);
  return value;
}

/**
 * 코치가 쓴 문장의 숫자가 근거 있는 값인지 확인한다. 근거 없는 숫자가 있으면 false → 그 답은 버린다(askCoach 가 한 번 더 시킨다).
 * facts = 코치에게 보낸 입력의 숫자 + 서버가 확정한 값(범위로 자른 추천값 등).
 */
export function grounded(kind: CoachKind, text: string, facts: Facts, units?: readonly Unit[]): boolean {
  const bad = ungroundedNumbers(text, facts, units);
  if (bad.length > 0) console.warn(`[coach] ${kind} 근거 없는 숫자: ${bad.map((b) => b.text).join(', ')}`);
  return bad.length === 0;
}

// =============================================================================
// 1) 목표 칼로리 추천
// =============================================================================
export type AdviceLevel = 'ok' | 'caution' | 'danger';
const LEVEL_RANK: Record<AdviceLevel, number> = { ok: 0, caution: 1, danger: 2 };
const worse = (a: AdviceLevel, b: AdviceLevel): AdviceLevel => (LEVEL_RANK[a] >= LEVEL_RANK[b] ? a : b);

export interface TargetProposal {
  target_kcal: number;
  weekly_reduction_kcal: number;
  bmr_kcal: number | null;
  tdee_kcal: number | null;
}

export interface TargetAdvice {
  recommended_kcal: number;
  recommended_weekly_reduction_kcal: number;
  /** 사용자가 적은 값에 대한 평가 */
  level: AdviceLevel;
  message: string;
  /** ai = 코치가 쓴 추천, rule = AI 를 쓸 수 없어 공식으로 계산한 추천 */
  source: 'ai' | 'rule';
  basis: { bmr_kcal: number; tdee_kcal: number; bmr_source: 'input' | 'formula'; tdee_source: 'input' | 'formula'; min_target_kcal: number };
}

export const MAX_RECOMMENDED_WEEKLY_REDUCTION = 100;
const round10 = (v: number) => Math.round(v / 10) * 10;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const fmt = (v: number) => Math.round(v).toLocaleString('ko-KR');

interface AdviceContext {
  sex: Sex;
  goal: GoalType;
  bmr: number;
  tdee: number;
}

/** 공식만으로 계산한 무난한 목표: 감량은 활동대사량의 20% 적자(300~500kcal), 증량 +300, 유지 그대로 */
export function baselineTarget(ctx: AdviceContext): { target_kcal: number; weekly_reduction_kcal: number; floor: number; deficit: number } {
  const floor = minTargetKcal(ctx.sex, ctx.bmr);
  const deficit = ctx.goal === 'lose' ? clamp(Math.round(ctx.tdee * 0.2), 300, 500) : ctx.goal === 'gain' ? -300 : 0;
  // 매주 줄이는 것은 기본으로 권하지 않는다 (감량이 멈췄을 때만 내린다)
  return { target_kcal: clamp(round10(ctx.tdee - deficit), floor, 6000), weekly_reduction_kcal: 0, floor, deficit };
}

/** 계획대로 매주 줄이면 몇 주 뒤에 최소값에 닿는지 */
export function weeksToFloor(target: number, weekly: number, floor: number): number | null {
  if (weekly <= 0) return null;
  return Math.max(0, Math.ceil((target - floor) / weekly));
}

/** 사용자가 적은 값의 위험도 (서버 규칙). AI 의 평가보다 느슨해지지 않게 하는 기준이다. */
export function proposalLevel(p: Pick<TargetProposal, 'target_kcal' | 'weekly_reduction_kcal'>, ctx: AdviceContext): AdviceLevel {
  const floor = minTargetKcal(ctx.sex, ctx.bmr);
  if (p.target_kcal < floor) return 'danger';
  const toFloor = weeksToFloor(p.target_kcal, p.weekly_reduction_kcal, floor);
  if (ctx.goal === 'lose') {
    if (ctx.tdee - p.target_kcal > ctx.tdee * 0.25) return 'caution';
    if (p.target_kcal >= ctx.tdee) return 'caution';
  } else if (p.weekly_reduction_kcal > 0) {
    return 'caution';
  }
  if (p.weekly_reduction_kcal > MAX_RECOMMENDED_WEEKLY_REDUCTION) return 'caution';
  if (toFloor !== null && toFloor < 4) return 'caution';
  return 'ok';
}

/** AI 없이 만드는 안내문 */
export function ruleMessage(p: Pick<TargetProposal, 'target_kcal' | 'weekly_reduction_kcal'>, ctx: AdviceContext): string {
  const b = baselineTarget(ctx);
  const out: string[] = [];
  if (ctx.goal === 'lose') {
    out.push(`활동대사량 ${fmt(ctx.tdee)}kcal 에서 ${fmt(ctx.tdee - b.target_kcal)}kcal 를 뺀 하루 ${fmt(b.target_kcal)}kcal 를 권해요.`);
  } else if (ctx.goal === 'gain') {
    out.push(`활동대사량 ${fmt(ctx.tdee)}kcal 에 300kcal 를 더한 하루 ${fmt(b.target_kcal)}kcal 를 권해요.`);
  } else {
    out.push(`활동대사량과 같은 하루 ${fmt(b.target_kcal)}kcal 를 권해요.`);
  }
  if (p.target_kcal < b.floor) {
    out.push(`적어 주신 ${fmt(p.target_kcal)}kcal 는 최소 권장(${fmt(b.floor)}kcal)보다 낮아서 근손실과 요요 위험이 커요.`);
  } else if (ctx.goal === 'lose' && ctx.tdee - p.target_kcal > ctx.tdee * 0.25) {
    out.push(`적어 주신 값은 적자가 하루 ${fmt(ctx.tdee - p.target_kcal)}kcal 로 큰 편이라 오래 이어 가기 어려울 수 있어요.`);
  } else if (ctx.goal === 'lose' && p.target_kcal >= ctx.tdee) {
    out.push('적어 주신 값은 활동대사량보다 많아서 감량이 되기 어려워요.');
  }
  if (p.weekly_reduction_kcal > 0) {
    const w = weeksToFloor(p.target_kcal, p.weekly_reduction_kcal, b.floor);
    out.push(
      ctx.goal !== 'lose'
        ? '유지·증량 목표라면 주간 감량은 0 으로 두는 것이 좋아요.'
        : w !== null && w < 4
          ? `매주 ${fmt(p.weekly_reduction_kcal)}kcal 씩 줄이면 ${w}주 만에 최소 권장에 닿아요. 감량이 멈췄을 때만 조금씩 내리는 쪽을 권해요.`
          : '주간 감량은 감량이 2주 넘게 멈췄을 때 조금씩 쓰는 것이 좋아요.',
    );
  } else if (ctx.goal === 'lose') {
    out.push('칼로리는 감량이 2주 넘게 멈췄을 때 50~100kcal 씩 내리면 충분해요.');
  }
  return out.join(' ');
}

const TARGET_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    recommended_kcal: { type: 'INTEGER', description: '코치가 권하는 하루 목표 칼로리 (10 단위)' },
    recommended_weekly_reduction_kcal: { type: 'INTEGER', description: '코치가 권하는 주간 감량 폭 (0~100, 10 단위)' },
    level: { type: 'STRING', enum: ['ok', 'caution', 'danger'], description: '사용자가 적은 값에 대한 평가' },
    message: { type: 'STRING', description: '사용자에게 보여 줄 한국어 2~4문장, 220자 이내' },
  },
  required: ['recommended_kcal', 'recommended_weekly_reduction_kcal', 'level', 'message'],
  propertyOrdering: ['recommended_kcal', 'recommended_weekly_reduction_kcal', 'level', 'message'],
};

const aiTargetSchema = z.object({
  recommended_kcal: z.number().finite(),
  recommended_weekly_reduction_kcal: z.number().finite(),
  level: z.enum(['ok', 'caution', 'danger']),
  message: z.string().trim().min(1).max(600),
});

/** AI 의 추천값을 안전한 범위로 다시 자른다 */
export function sanitizeAdvice(
  ai: z.infer<typeof aiTargetSchema>,
  p: Pick<TargetProposal, 'target_kcal' | 'weekly_reduction_kcal'>,
  ctx: AdviceContext,
): Pick<TargetAdvice, 'recommended_kcal' | 'recommended_weekly_reduction_kcal' | 'level' | 'message'> {
  const floor = minTargetKcal(ctx.sex, ctx.bmr);
  const kcal = clamp(round10(ai.recommended_kcal), Math.ceil(floor / 10) * 10, 6000);
  let weekly = clamp(round10(ai.recommended_weekly_reduction_kcal), 0, MAX_RECOMMENDED_WEEKLY_REDUCTION);
  if (ctx.goal !== 'lose' || kcal - floor < 200) weekly = 0;
  return {
    recommended_kcal: kcal,
    recommended_weekly_reduction_kcal: weekly,
    level: worse(proposalLevel(p, ctx), ai.level),
    message: ai.message.replace(/\s+/g, ' ').trim().slice(0, 400),
  };
}

const adviceCache = new Map<string, { at: number; advice: TargetAdvice }>();
const ADVICE_CACHE_MS = 30 * 60_000;

/**
 * 목표 칼로리 추천. proposal 은 아직 저장하지 않은 화면의 값이다.
 * 프로필이 없으면 null.
 */
export async function targetAdvice(userId: string, proposal: TargetProposal): Promise<TargetAdvice | null> {
  const profile = await getProfile(pool, userId);
  if (!profile) return null;
  const today = todayKst(clock.now());
  const weight = await getLatestWeight(pool, userId, today);
  const energy = energyOf({ ...profile, bmr_kcal_input: proposal.bmr_kcal, tdee_kcal_input: proposal.tdee_kcal }, weight, today);
  const ctx: AdviceContext = { sex: profile.sex, goal: profile.goal_type, bmr: energy.bmr, tdee: energy.tdee };
  const base = baselineTarget(ctx);
  const basis: TargetAdvice['basis'] = {
    bmr_kcal: Math.round(energy.bmr),
    tdee_kcal: Math.round(energy.tdee),
    bmr_source: energy.bmrSource,
    tdee_source: energy.tdeeSource,
    min_target_kcal: base.floor,
  };
  const fallback: TargetAdvice = {
    recommended_kcal: base.target_kcal,
    recommended_weekly_reduction_kcal: base.weekly_reduction_kcal,
    level: proposalLevel(proposal, ctx),
    message: ruleMessage(proposal, ctx),
    source: 'rule',
    basis,
  };

  if (!coachUsable()) return fallback;

  const cacheKey = `${userId}|${today}|${weight ?? ''}|${profile.goal_type}|${JSON.stringify(proposal)}`;
  const hit = adviceCache.get(cacheKey);
  if (hit && Date.now() - hit.at < ADVICE_CACHE_MS) return hit.advice;
  if ((await usedToday(userId, 'coach_target')) >= config.gemini.coach.targetAdviceDailyLimit) return fallback;

  const payload = await targetPayload(userId, profile, weight, energy, proposal, base, today);
  const inputFacts = collectFacts(payload);
  const ai = await askCoach({
    userId,
    kind: 'coach_target',
    task: 'coach_target',
    instruction: '다음은 이 사용자의 정보와, 사용자가 지금 적어 둔 목표입니다. 규칙에 따라 추천값과 의견을 주세요.',
    payload,
    responseSchema: TARGET_RESPONSE_SCHEMA,
    validate: (raw) => {
      const r = aiTargetSchema.safeParse(raw);
      if (!r.success) return null;
      // 문장의 숫자는 입력, 서버가 범위로 자른 추천값, 그 둘의 차이 중 하나여야 한다
      const s = sanitizeAdvice(r.data, proposal, ctx);
      return grounded('coach_target', s.message, withFacts(inputFacts, adviceFacts(s, proposal, energy), GUIDELINE_FACTS)) ? r.data : null;
    },
    priority: 'interactive',
    deadlineMs: config.gemini.coach.timeoutMs,
  });
  if (!ai) return fallback;

  const advice: TargetAdvice = { ...sanitizeAdvice(ai, proposal, ctx), source: 'ai', basis };
  adviceCache.set(cacheKey, { at: Date.now(), advice });
  if (adviceCache.size > 300) adviceCache.delete(adviceCache.keys().next().value!);
  return advice;
}

/** 추천 문장에 나올 수 있는 값: 확정된 추천값과, 그 값·사용자가 적은 값·대사량 사이의 차이(kcal)와 비율(%) */
function adviceFacts(
  s: Pick<TargetAdvice, 'recommended_kcal' | 'recommended_weekly_reduction_kcal'>,
  p: Pick<TargetProposal, 'target_kcal' | 'weekly_reduction_kcal'>,
  energy: Energy,
): Partial<Facts> {
  const tdee = Math.round(energy.tdee);
  const bmr = Math.round(energy.bmr);
  const kcal = [s.recommended_kcal, s.recommended_weekly_reduction_kcal, s.recommended_kcal - p.target_kcal, tdee - bmr];
  const pct: number[] = [];
  for (const k of [s.recommended_kcal, p.target_kcal]) {
    kcal.push(tdee - k, k - bmr);
    if (tdee > 0) pct.push(((tdee - k) / tdee) * 100);
  }
  return { kcal, '%': pct };
}

async function targetPayload(
  userId: string,
  profile: ProfileRow,
  weight: number | null,
  energy: Energy,
  proposal: TargetProposal,
  base: ReturnType<typeof baselineTarget>,
  today: string,
) {
  // 최근 2주 요약 (이번 주 월요일 직전 14일, 주간 조정과 같은 기간). 기록이 없으면 값이 null 로 온다.
  const recent = await buildWeeklyInput(pool, userId, weekStartOf(today));
  return {
    profile: {
      sex: profile.sex,
      age: recent?.profile.age,
      height_cm: profile.height_cm,
      current_weight_kg: weight ?? profile.start_weight_kg,
      start_weight_kg: profile.start_weight_kg,
      goal_weight_kg: profile.goal_weight_kg,
      goal_type: profile.goal_type,
      activity_level: profile.activity_level,
    },
    energy: {
      bmr_kcal: Math.round(energy.bmr),
      bmr_source: energy.bmrSource,
      tdee_kcal: Math.round(energy.tdee),
      tdee_source: energy.tdeeSource,
      min_target_kcal: base.floor,
    },
    proposal: {
      target_kcal: proposal.target_kcal,
      weekly_reduction_kcal: proposal.weekly_reduction_kcal,
      weeks_to_floor: weeksToFloor(proposal.target_kcal, proposal.weekly_reduction_kcal, base.floor),
      // 계산은 서버가 한다 (코치가 직접 빼거나 나누지 않게)
      deficit_kcal: Math.round(energy.tdee) - proposal.target_kcal,
      deficit_pct: energy.tdee > 0 ? Math.round(((energy.tdee - proposal.target_kcal) / energy.tdee) * 100) : null,
    },
    baseline: { target_kcal: base.target_kcal, weekly_reduction_kcal: base.weekly_reduction_kcal, deficit_kcal: base.deficit },
    recent: recent ? { weekly_summary: recent.weekly_summary, stalled_weeks: recent.stalled_weeks } : null,
  };
}

// =============================================================================
// 2) 식단 피드백
// =============================================================================
const MEAL_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    level: { type: 'STRING', enum: ['ok', 'adjust'] },
    flags: { type: 'ARRAY', items: { type: 'STRING', enum: [...MEAL_FLAGS] } },
    fiber_g_estimate: { type: 'NUMBER', nullable: true, description: '음식 이름과 양으로 추정한 이 끼니의 식이섬유 g' },
    note: { type: 'STRING', description: 'adjust 일 때 보여 줄 한국어 한두 문장, 70자 이내. ok 면 빈 문자열' },
  },
  required: ['level', 'flags', 'fiber_g_estimate', 'note'],
  propertyOrdering: ['level', 'flags', 'fiber_g_estimate', 'note'],
};

const aiMealSchema = z.object({
  level: z.enum(['ok', 'adjust']),
  flags: z.array(z.string()).max(10),
  fiber_g_estimate: z.number().nullable().optional(),
  note: z.string().max(600),
});

export interface MealFeedback {
  level: 'ok' | 'adjust';
  flags: MealFlag[];
  note: string | null;
}

/** 숫자로 정해지는 기준(coach_meal.md 와 같은 기준)을 서버가 계산한다 — 코치가 직접 나누고 비교하지 않게 */
export function mealChecks(
  meal: { carbs_g: number; protein_g: number; fat_g: number; kcal: number },
  day: { kcal: number },
  targets: { kcal: number; carbs_g: number; protein_g: number; fat_g: number },
  slot: string,
) {
  const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : 0);
  const share = {
    kcal_of_day_target_pct: pct(meal.kcal, targets.kcal),
    carbs_of_day_target_pct: pct(meal.carbs_g, targets.carbs_g),
    protein_of_day_target_pct: pct(meal.protein_g, targets.protein_g),
    fat_of_day_target_pct: pct(meal.fat_g, targets.fat_g),
    carbs_of_meal_kcal_pct: pct(meal.carbs_g * 4, meal.kcal),
    day_kcal_of_target_pct: pct(day.kcal, targets.kcal),
  };
  return {
    ...share,
    carbs_high: share.carbs_of_day_target_pct >= 45 || share.carbs_of_meal_kcal_pct >= 65,
    fat_high: share.fat_of_day_target_pct >= 50,
    kcal_high: share.kcal_of_day_target_pct >= 50 || day.kcal > targets.kcal,
    protein_under_15g: slot !== 'snack' && meal.protein_g < 15,
  };
}

/** 코치의 판단이 서버가 계산한 기준과 어긋나지 않는가 (탄수화물·지방·칼로리 과다는 숫자로 정해진다) */
export function mealFlagsConsistent(flags: readonly string[], checks: ReturnType<typeof mealChecks>): boolean {
  return (['carbs_high', 'fat_high', 'kcal_high'] as const).every((f) => !flags.includes(f) || checks[f]);
}

export function sanitizeMealFeedback(ai: z.infer<typeof aiMealSchema>): MealFeedback {
  const flags = [...new Set(ai.flags)].filter((f): f is MealFlag => (MEAL_FLAGS as readonly string[]).includes(f));
  const note = ai.note.replace(/\s+/g, ' ').trim().slice(0, 140);
  // 조절할 점이 있다면서 문구나 이유가 없으면 보여 줄 것이 없다 → ok 로 본다
  if (ai.level !== 'adjust' || !note || flags.length === 0) return { level: 'ok', flags: [], note: null };
  return { level: 'adjust', flags, note };
}

interface MealForCoach {
  id: string;
  user_id: string;
  local_date: string;
  meal_slot: string;
  eaten_at: Date;
}

/**
 * 끼니 피드백을 뒤에서 만든다. 요청은 끼니별로 마지막 것만 처리하고(연달아 고칠 때), 한 번에 2개까지만 돌린다.
 * 결과는 meals.coach_* 에 남고, 화면은 GET /api/meals/:id/coach?wait= 로 끝나기를 기다렸다가 다시 불러온다.
 */
export class MealCoachService {
  private readonly events = new EventEmitter();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly seq = new Map<string, number>();
  private readonly waiting: Array<() => void> = [];
  private running = 0;

  constructor() {
    this.events.setMaxListeners(0);
  }

  /**
   * 끼니가 새로 생기거나 음식이 바뀌었을 때 부른다. 살펴볼 수 있으면 "만드는 중"으로 표시하고 뒤에서 시작한다.
   * 코치를 쓸 수 없으면 이전 문구만 지운다(바뀐 끼니에 옛 문구가 남지 않게).
   */
  async request(userId: string, mealId: string): Promise<MealCoachView | null> {
    const usable = coachUsable();
    const now = clock.now();
    const row = await queryOne<CoachColumns>(
      pool,
      `UPDATE meals SET coach_status = $3, coach_level = NULL, coach_note = NULL, coach_flags = NULL, coach_at = $4
        WHERE id = $1 AND user_id = $2
        RETURNING ${COACH_COLUMNS}`,
      [mealId, userId, usable ? 'pending' : null, usable ? now : null],
    );
    if (!row || !usable) return null;

    const n = (this.seq.get(mealId) ?? 0) + 1;
    this.seq.set(mealId, n);
    clearTimeout(this.timers.get(mealId));
    const timer = setTimeout(() => {
      this.timers.delete(mealId);
      void this.run(userId, mealId, n).catch((err: Error) => console.error(`[coach] meal=${mealId} 처리 오류:`, err.message));
    }, runtime.mealDebounceMs);
    timer.unref();
    this.timers.set(mealId, timer);
    return mealCoachView(row, now);
  }

  async get(userId: string, mealId: string): Promise<MealCoachView | null | undefined> {
    const row = await queryOne<CoachColumns>(
      pool,
      `SELECT ${COACH_COLUMNS} FROM meals WHERE id = $1 AND user_id = $2`,
      [mealId, userId],
    );
    return row ? mealCoachView(row) : undefined;
  }

  /** long-poll: 피드백이 끝나거나 waitMs 가 지날 때까지 기다린다. 끼니가 없으면 undefined */
  async waitFor(userId: string, mealId: string, waitMs: number): Promise<MealCoachView | null | undefined> {
    const first = await this.get(userId, mealId);
    if (first?.status !== 'pending' || waitMs <= 0) return first;
    await new Promise<void>((resolve) => {
      const onDone = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.events.removeListener(mealId, onDone);
        resolve();
      }, waitMs);
      this.events.once(mealId, onDone);
    });
    return this.get(userId, mealId);
  }

  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running >= 2) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.running += 1;
    try {
      return await fn();
    } finally {
      this.running -= 1;
      this.waiting.shift()?.();
    }
  }

  private async finish(userId: string, mealId: string, n: number, status: 'done' | 'failed' | null, fb: MealFeedback | null) {
    // 그 사이에 끼니가 또 바뀌었으면(새 요청이 있으면) 이 결과는 버린다
    if (this.seq.get(mealId) === n) {
      // 소유자 조건을 쿼리에도 둔다: 앞에서 확인했더라도, 이 함수만 따로 불려도 남의 끼니를 건드리지 못하게
      await query(
        pool,
        `UPDATE meals SET coach_status = $2, coach_level = $3, coach_note = $4, coach_flags = $5, coach_at = $6
          WHERE id = $1 AND user_id = $7`,
        [mealId, status, fb?.level ?? null, fb?.note ?? null, fb ? JSON.stringify(fb.flags) : null, status ? clock.now() : null, userId],
      );
      this.seq.delete(mealId);
    }
    this.events.emit(mealId);
  }

  private async run(userId: string, mealId: string, n: number): Promise<void> {
    await this.slot(async () => {
      if (this.seq.get(mealId) !== n) return;
      try {
        const meal = await queryOne<MealForCoach>(
          pool,
          `SELECT id, user_id, local_date, meal_slot, eaten_at FROM meals WHERE id = $1 AND user_id = $2`,
          [mealId, userId],
        );
        const profile = meal ? await getProfile(pool, userId) : null;
        if (!meal || !profile) return await this.finish(userId, mealId, n, null, null);

        const meals = await loadMealsForDate(pool, userId, meal.local_date);
        const mine = meals.find((m) => m.id === mealId);
        const counted = mine?.items.filter((it) => it.grams !== null) ?? [];
        // 먹은 양을 아는 음식이 하나도 없으면 살펴볼 것이 없다
        if (!mine || counted.length === 0) return await this.finish(userId, mealId, n, null, null);
        if ((await usedToday(userId, 'coach_meal')) >= config.gemini.coach.mealFeedbackDailyLimit) {
          return await this.finish(userId, mealId, n, null, null);
        }

        const sum = (items: typeof counted) =>
          items.reduce(
            (a, it) => ({
              carbs_g: a.carbs_g + (it.carbs_g ?? 0),
              protein_g: a.protein_g + (it.protein_g ?? 0),
              fat_g: a.fat_g + (it.fat_g ?? 0),
              kcal: a.kcal + (it.kcal ?? 0),
            }),
            { carbs_g: 0, protein_g: 0, fat_g: 0, kcal: 0 },
          );
        const r1 = (v: number) => Math.round(v * 10) / 10;
        const totals = sum(counted);
        const targets = { kcal: profile.target_kcal, ...macroTargetGrams(profile.target_kcal, ratioOf(profile)) };

        const day: DayTotalsRow = await dayTotals(pool, userId, meal.local_date);
        const weight = await getLatestWeight(pool, userId, todayKst(clock.now()));
        const checks = mealChecks(totals, day, targets, meal.meal_slot);
        const payload = {
            profile: { sex: profile.sex, current_weight_kg: weight ?? profile.start_weight_kg, goal_type: profile.goal_type },
            targets,
            meal: {
              slot: meal.meal_slot,
              time: toKstTime(meal.eaten_at).slice(0, 5),
              items: mine.items.map((it) => ({
                name: it.name,
                category: it.category,
                grams: it.grams,
                carbs_g: it.carbs_g,
                protein_g: it.protein_g,
                fat_g: it.fat_g,
                kcal: it.kcal,
              })),
              totals: { carbs_g: r1(totals.carbs_g), protein_g: r1(totals.protein_g), fat_g: r1(totals.fat_g), kcal: r1(totals.kcal) },
              items_missing_grams: mine.items.length - counted.length,
              // 기준에 쓰는 비율과 판정은 서버가 계산해 준다
              checks,
            },
            day: {
              meal_count: day.meal_count,
              totals: { carbs_g: day.carbs_g, protein_g: day.protein_g, fat_g: day.fat_g, kcal: day.kcal },
              remaining: {
                kcal: r1(targets.kcal - day.kcal),
                carbs_g: r1(targets.carbs_g - day.carbs_g),
                protein_g: r1(targets.protein_g - day.protein_g),
                fat_g: r1(targets.fat_g - day.fat_g),
              },
            },
            other_meals: meals
              .filter((m) => m.id !== mealId)
              .map((m) => {
                const t = sum(m.items.filter((it) => it.grams !== null));
                return {
                  slot: m.meal_slot,
                  time: m.time_kst,
                  items: m.items.map((it) => it.name),
                  kcal: r1(t.kcal),
                  carbs_g: r1(t.carbs_g),
                  protein_g: r1(t.protein_g),
                  fat_g: r1(t.fat_g),
                };
              }),
        };
        const facts = collectFacts(payload);
        const ai = await askCoach({
          userId,
          kind: 'coach_meal',
          task: 'coach_meal',
          instruction: '다음은 사용자가 방금 기록한 끼니와 그날의 합계입니다. 규칙에 따라 살펴보세요.',
          payload,
          responseSchema: MEAL_RESPONSE_SCHEMA,
          validate: (raw) => {
            const r = aiMealSchema.safeParse(raw);
            if (!r.success) return null;
            // 숫자로 정해지는 판정이 서버 계산과 어긋나거나, 문장에 입력에 없는 숫자를 썼으면 버린다
            if (!mealFlagsConsistent(r.data.flags, checks)) {
              console.warn(`[coach] coach_meal 판정이 계산과 다름: ${r.data.flags.join(',')}`);
              return null;
            }
            return grounded('coach_meal', r.data.note, withFacts(facts, { g: [r.data.fiber_g_estimate ?? 0] })) ? r.data : null;
          },
          priority: 'batch',
          deadlineMs: config.gemini.coach.backgroundTimeoutMs,
        });
        const fb = ai ? sanitizeMealFeedback(ai) : null;
        await this.finish(userId, mealId, n, fb ? 'done' : 'failed', fb);
      } catch (err) {
        await this.finish(userId, mealId, n, 'failed', null).catch(() => undefined);
        throw err;
      }
    });
  }

  /** 아직 시작하지 않은 요청의 타이머를 지운다 (서버 종료 / 테스트 정리) */
  stop() {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}

let sharedMealCoach: MealCoachService | null = null;
export function getMealCoach(): MealCoachService {
  sharedMealCoach ??= new MealCoachService();
  return sharedMealCoach;
}

// =============================================================================
// 3) 운동 정리 (운동 종료를 눌렀을 때)
// =============================================================================
export type WorkoutIntensity = 'light' | 'moderate' | 'vigorous';

export interface WorkoutCoachResult {
  kcal: number;
  intensity: WorkoutIntensity;
  note: string;
}

const WORKOUT_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    kcal: { type: 'INTEGER', description: '소모 칼로리 추정치' },
    intensity: { type: 'STRING', enum: ['light', 'moderate', 'vigorous'] },
    note: { type: 'STRING', description: '사용자에게 보여 줄 한국어 한두 문장, 90자 이내' },
  },
  required: ['kcal', 'intensity', 'note'],
  propertyOrdering: ['kcal', 'intensity', 'note'],
};

const aiWorkoutSchema = z.object({
  kcal: z.number().finite(),
  intensity: z.enum(['light', 'moderate', 'vigorous']),
  note: z.string().trim().min(1).max(600),
});

/** 운동 기록에서 바로 나오는 값: 종목별 세트 수, 시간으로 적은 세트의 분 */
function workoutDerivedFacts(record: Record<string, unknown>): Partial<Facts> {
  const sets: number[] = [];
  const minutes: number[] = [];
  for (const ex of Array.isArray(record.exercises) ? (record.exercises as Array<{ sets?: unknown }>) : []) {
    const list = Array.isArray(ex.sets) ? (ex.sets as Array<{ duration_sec?: unknown }>) : [];
    sets.push(list.length);
    const sec = list.reduce((a, x) => a + (typeof x.duration_sec === 'number' ? x.duration_sec : 0), 0);
    if (sec > 0) minutes.push(sec / 60);
    for (const x of list) if (typeof x.duration_sec === 'number') minutes.push(x.duration_sec / 60);
  }
  return { 세트: sets, 분: minutes };
}

/** AI 가 정한 소모 칼로리를 공식 값의 0.6~1.6배 안으로 자른다 (10kcal 단위) */
export function clampWorkoutKcal(aiKcal: number, ruleKcal: number): number {
  const lo = Math.round((ruleKcal * 0.6) / 10) * 10;
  const hi = Math.round((ruleKcal * 1.6) / 10) * 10;
  return clamp(round10(aiKcal), lo, hi);
}

/**
 * 코치에게 오늘 운동의 소모 칼로리와 한마디를 묻는다. 쓸 수 없으면 null (호출한 쪽이 공식 값을 쓴다).
 * 총 볼륨과 세트 수는 여기서 정하지 않는다 — 기록에서 계산한 값을 payload 로 넘길 뿐이다.
 */
export async function workoutCoach(userId: string, payload: unknown, ruleKcal: number): Promise<WorkoutCoachResult | null> {
  if (!coachUsable()) return null;
  if ((await usedToday(userId, 'coach_workout')) >= config.gemini.coach.workoutSummaryDailyLimit) return null;
  const ai = await askCoach({
    userId,
    kind: 'coach_workout',
    task: 'coach_workout',
    instruction: '다음은 사용자가 방금 끝낸 운동입니다. 규칙에 따라 소모 칼로리를 추정하고 정리하세요.',
    payload,
    responseSchema: WORKOUT_RESPONSE_SCHEMA,
    validate: (raw) => {
      const r = aiWorkoutSchema.safeParse(raw);
      if (!r.success) return null;
      // 문장의 숫자는 기록(세트·볼륨·시간)이나 화면에 보여 줄 소모 칼로리(범위로 자른 값)여야 한다.
      // 공식 값(rule)은 화면에 보이는 값과 다를 수 있으므로 사실로 치지 않는다.
      const { rule: _rule, ...record } = (payload ?? {}) as Record<string, unknown>;
      const facts = withFacts(collectFacts(record), { kcal: [clampWorkoutKcal(r.data.kcal, ruleKcal)] }, workoutDerivedFacts(record));
      return grounded('coach_workout', r.data.note, facts, ['kcal', 'kg', '%', '세트', '분']) ? r.data : null;
    },
    priority: 'interactive',
    deadlineMs: config.gemini.coach.timeoutMs,
  });
  if (!ai) return null;
  return { kcal: clampWorkoutKcal(ai.kcal, ruleKcal), intensity: ai.intensity, note: ai.note.replace(/\s+/g, ' ').trim().slice(0, 200) };
}
