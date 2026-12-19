import { config } from '../config.js';
import { askFood, foodAiHasRoom, paidModelsNow, type FoodAiDeps } from './foodAi.js';
import {
  FOOD_RESPONSE_SCHEMA,
  fillFromFoodDb,
  fillMissingGrams,
  reapplyListTotal,
  recheckNutrition,
  toPieces,
  validateFoodAnalysis,
  type AnalysisImage,
  type AnalyzedItem,
  type FoodAnalysis,
  type FoodAnalysisRun,
} from './foodAnalysis.js';
import { confirmFoods } from './foodConfirm.js';
import { getFoodDb } from './foodData.js';
import type { FoodDb } from './foodDb.js';
import { GeminiError, loadPrompt, type GeminiResult } from './gemini.js';

/**
 * 식단 사진 분석의 순서 (사진 1~2장 → 음식 목록). DB 와 무관한 순수 실행부다.
 *
 *   1단계  음식 찾기        사진에 실제로 보이는 음식만, 어디에서 얼마나 담긴 것으로 보았는지와 함께 적게 한다 (prompts/food_analysis.md)
 *   2단계  종류와 양 확인   사진을 다시 보고 정말 있는지·그 이름이 맞는지·양은 얼마인지 따로 본다. 없는 음식은 뺀다 (foodConfirm.ts)
 *   3단계  영양값 찾기      확인한 음식의 100g당 값을 식약처 자료에서 찾는다. 브랜드의 근거가 확인된 음식은 그 업체의 값 (fillFromFoodDb)
 *   4단계  다시 견주기      찾은 값이 사진에서 본 종류·영양값과 맞는지 견줘, 맞지 않으면 그대로 쓰지 않는다 (recheckNutrition)
 *
 *  분석에 쓰는 것은 그 사진과 음식 자료뿐이다. 그 사용자가 전에 기록한 음식·양은 쓰지 않는다 (docs/DECISIONS.md 52).
 *  - 키 풀 / 스트리밍 / failover / hedging 은 askFood(유료 모델 → Gemini)가 담당한다.
 *  - 1단계의 답이 스키마·값 범위 검증에 실패하면 다른 모델에게 1회 더 요청하고, 그래도 맞지 않으면 고칠 수 있는 만큼 고쳐 쓴다.
 *  - 2단계는 시간·예산이 모자라거나 실패하면 건너뛴다 (그때는 1단계의 결과가 그대로 3단계로 간다).
 *  - 영양성분을 읽은 항목(표·화면·메뉴 목록)은 2·4단계의 대상이 아니다. 적힌 숫자의 검증은 verifyLabel.ts 가 한다.
 *
 *  무료 Gemini 만 쓸 때: 1단계는 사진 전용 모델을 정해 둔 시간(22초)까지 기다리고, 그동안 기본 모델의 답이 예비로 먼저 온다.
 *  그 예비 답으로 2~4단계를 미리 해 둔다 → 끝내 예비 답을 쓰게 되면(대부분 그렇다) 기다린 시간 안에 이미 끝나 있어서 더 느려지지 않는다.
 */
const USER_INSTRUCTION = '첨부한 사진 속 음식(또는 영양성분)을 분석해, 지정된 JSON 형식으로만 답하세요.';
const USER_INSTRUCTION_TWO =
  '사진이 2장입니다. 같은 끼니의 사진입니다. 첫 번째 사진과 두 번째 사진을 10번 규칙에 따라 함께 분석해, 지정된 JSON 형식으로만 답하세요.';

/** 다시 볼 때 쓰는 추론 수준 (지금보다 한 단계 위. 이미 가장 높으면 다시 보지 않는다) */
const DEEPER_THINKING: Record<string, string | undefined> = { minimal: 'low', low: 'medium', medium: 'high' };

export interface FoodPipelineDeps extends FoodAiDeps {
  deadlineMs?: number;
  /** 음식 자료. null 이면 찾지 않는다 (기본: 설정에 따라 식약처에서 받아 둔 자료) */
  foodDb?: FoodDb | null;
  /** 2단계(사진을 다시 보고 확인)를 할지. 기본: 설정(FOOD_CONFIRM) */
  confirm?: boolean;
  /** 1단계의 답이 정해졌다: 더 기다릴 사진 모델이 없다 ("바로 보기"로 건너뛸 것이 없다) */
  onFirstLook?: () => void;
}

type Usage = Pick<FoodAnalysisRun, 'attempts' | 'tokensIn' | 'tokensOut'>;

export async function runFoodAnalysis(images: AnalysisImage[], deps: FoodPipelineDeps = {}): Promise<FoodAnalysisRun> {
  const { model } = config.gemini;
  const run: FoodAnalysisRun = {
    result: null,
    errorCode: null,
    attempts: 0,
    tokensIn: null,
    tokensOut: null,
    latencyMs: 0,
    keyId: null,
    model,
  };

  const systemPrompt = loadPrompt('food_analysis');
  const parts = [
    { text: images.length > 1 ? USER_INSTRUCTION_TWO : USER_INSTRUCTION },
    ...images.slice(0, 2).map((img) => ({ inlineData: { mimeType: img.mimeType, data: img.data.toString('base64') } })),
  ];
  const started = Date.now();
  const deadlineAt = started + (deps.deadlineMs ?? config.gemini.timeoutMs);
  /** 아무것도 찾지 못한 사진을 한 번 더 살펴봤는지 (한 단계 더 깊이 추론하게 해서 한 번만) */
  let lookedAgain = false;
  const deeper = DEEPER_THINKING[config.gemini.photoThinkingLevel.toLowerCase()];
  /** 쓸 수는 있지만 더 나은 답을 찾아보려고 미뤄 둔 답: 아무것도 없다는 답, 규칙에 맞지 않는 답. 다시 보는 데 실패하면 이것을 쓴다 */
  let spare: { value: FoodAnalysis; model: string } | null = null;
  let lastModel: string | undefined;

  /** 1단계의 답(value)을 2 → 3 → 4단계로 넘겨 항목을 정한다. 보낸 요청은 usage 에 더한다. ai = 이 단계들의 요청에 쓸 설정(취소 신호 포함) */
  const settle = async (value: FoodAnalysis, usedModel: string, usage: Usage, ai: FoodAiDeps = deps): Promise<AnalyzedItem[]> => {
    const foodDb = deps.foodDb === undefined ? (config.gemini.foodDbLookup ? getFoodDb() : null) : deps.foodDb;
    const found = value.items.map((item) => ({ ...item, ai_raw: { ...item.ai_raw, model: usedModel } }));
    // 2단계: 사진을 다시 보고 정말 있는지, 무엇인지, 얼마인지 확인한다
    const sure = (deps.confirm ?? config.foodAi.confirm) ? await confirmFoods(images, found, ai, { remainingMs: deadlineAt - Date.now(), firstModel: usedModel, run: usage, imageTypes: value.image_types }) : found;
    // 3단계: 100g당 값을 AI 의 기억 대신 식약처 자료에서 찾아 넣는다 (못 찾은 음식은 사진에서 본 값을 보정해 쓴다)
    const filled = foodDb ? await fillFromFoodDb(sure, foodDb, ai, deadlineAt - Date.now(), usage) : sure.map(fillMissingGrams);
    // 4단계: 찾은 값이 사진에서 본 것과 맞는지 다시 견준다
    const items = recheckNutrition(sure, filled);
    reapplyListTotal(items);
    return items.map(toPieces);
  };

  /** 예비 답으로 미리 해 둔 2~4단계. 끝내 그 답을 쓰게 되면 이 결과를 그대로 쓰고, 사진 전용 모델의 답이 오면 버린다(하던 요청도 그만둔다) */
  const early: { now: { text: string; items: Promise<AnalyzedItem[] | null>; stop: AbortController } | null } = { now: null };
  const earlyUse: Usage = { attempts: 0, tokensIn: null, tokensOut: null };
  /** 1단계의 답이 정해졌는가. 정해진 뒤에는 "바로 볼 수 있다"고 알리지 않는다 (그때는 눌러도 달라지는 것이 없다) */
  let decided = false;
  const onSpare = (answer: GeminiResult) => {
    // 유료 모델이 함께 답하는 중이면 미리 하지 않는다: 버려질 수 있는 일에 크레딧을 쓰지 않는다 (유료 모델의 답이 오면 그 답으로 한다)
    if (paidModelsNow(deps).length > 0) return void deps.onSpare?.(answer);
    let value: FoodAnalysis | null = null;
    try {
      const v = validateFoodAnalysis(JSON.parse(answer.text));
      value = v.ok && v.value.items.length > 0 ? v.value : null;
    } catch {
      // 쓸 수 없는 예비 답이면 미리 하지 않는다
    }
    early.now?.stop.abort();
    const stop = new AbortController();
    const ai = { ...deps, signal: deps.signal ? AbortSignal.any([deps.signal, stop.signal]) : stop.signal };
    const items = value ? settle(value, answer.model, earlyUse, ai).catch(() => null) : Promise.resolve(null);
    early.now = { text: answer.text, items, stop };
    // "바로 볼 수 있다"는 미리 해 둔 결과가 준비된 뒤에 알린다 → 그때 누르면 바로 끝난다.
    // 그 사이에 1단계의 답이 정해졌거나 다른 예비 답으로 바뀌었으면 알리지 않는다 (그만두게 한 일도 여기로 온다)
    void items.then(() => {
      if (!decided && early.now?.items === items) deps.onSpare?.(answer);
    });
  };

  /** 1단계의 답이 정해졌다 → 결과를 낸다. 그 답으로 미리 해 둔 것이 있으면 그것을 쓴다 */
  const finish = async (value: FoodAnalysis, usedModel: string, answerText?: string) => {
    decided = true;
    deps.onFirstLook?.();
    const done = early.now;
    const mine = !!done && done.text === answerText;
    if (done && !mine) done.stop.abort();
    const ready = done && mine ? await done.items : null;
    run.result = { ...value, items: ready ?? (await settle(value, usedModel, run)), model: usedModel };
    run.errorCode = null;
  };

  for (let i = 0; i < 2 && !run.result; i++) {
    const remaining = deadlineAt - Date.now();
    if (remaining < (deps.tuning?.minAttemptMs ?? 2_000) + 500) {
      run.errorCode ??= 'timeout';
      break;
    }
    try {
      // 1단계: 사진에서 음식을 찾는다 (또는 영양성분의 숫자를 읽는다)
      const r = await askFood(
        {
          kind: 'analyze',
          photo: true,
          priority: 'interactive',
          deadlineMs: remaining,
          temperature: config.gemini.temperature,
          // 같은 사진을 같은 설정으로 다시 보내면 같은 답이 나온다 → 다시 볼 때는 한 단계 더 깊이 추론하게 한다
          ...(lookedAgain && deeper ? { thinkingLevel: deeper } : {}),
          ...(lastModel ? { avoidModel: lastModel } : {}),
          systemPrompt,
          parts,
          responseSchema: FOOD_RESPONSE_SCHEMA as unknown as Record<string, unknown>,
        },
        { ...deps, onSpare },
      );
      run.attempts += r.attempts;
      run.tokensIn = (run.tokensIn ?? 0) + (r.tokensIn ?? 0);
      run.tokensOut = (run.tokensOut ?? 0) + (r.tokensOut ?? 0);
      run.keyId = r.keyId;
      run.model = r.model;
      lastModel = r.model;

      const answer: unknown = JSON.parse(r.text);
      let v = validateFoodAnalysis(answer);
      if (!v.ok) {
        console.warn(`[ai] 분석 결과 검증 실패 (${v.reason}) ${r.model} → ${i === 0 ? '다른 모델로 재시도' : '고쳐서 사용'}`);
        const fixed = validateFoodAnalysis(answer, { repair: true });
        if (i === 0) {
          if (fixed.ok) spare = { value: fixed.value, model: r.model };
        } else if (fixed.ok) v = fixed;
      }
      // AI 가 아무것도 찾지 못했다(적은 항목이 0개): 어려운 사진일 수 있다 → 시간과 하루 예산이 남아 있으면 한 번만 더 본다.
      // (자국뿐이라 서버가 뺀 것은 "못 찾은" 것이 아니다: 다시 보지 않는다)
      const listed = (answer as { items?: unknown } | null)?.items;
      if (v.ok && v.value.items.length === 0 && Array.isArray(listed) && listed.length === 0 && deeper && !lookedAgain && i === 0 && deadlineAt - Date.now() > 10_000 && foodAiHasRoom(deps)) {
        lookedAgain = true;
        spare = { value: v.value, model: r.model };
        continue;
      }
      if (v.ok) await finish(v.value, r.model, r.text);
      else run.errorCode = 'schema_mismatch';
    } catch (err) {
      if (!(err instanceof GeminiError)) throw err;
      run.attempts += err.attempts;
      run.errorCode = err.code;
      run.keyId = err.keyId ?? run.keyId;
      break; // 키 문제/끊김은 askFood 안에서 이미 다른 키·다른 모델로 재시도했다
    }
  }
  // 다시 보려다 실패했으면(시간 초과·혼잡) 미뤄 둔 답을 쓴다. 취소한 작업은 그대로 끝낸다
  if (!run.result && spare && run.errorCode !== 'aborted') await finish(spare.value, spare.model);
  // 미리 해 둔 일이 쓰이지 않았으면 그만두게 하고, 그 요청들이 끝난(취소된) 뒤에 센다: 미리 해 두느라 보낸 요청도 보낸 것이다
  if (early.now) {
    early.now.stop.abort();
    await early.now.items;
  }
  run.attempts += earlyUse.attempts;
  if (earlyUse.tokensIn !== null) run.tokensIn = (run.tokensIn ?? 0) + earlyUse.tokensIn;
  if (earlyUse.tokensOut !== null) run.tokensOut = (run.tokensOut ?? 0) + earlyUse.tokensOut;
  run.latencyMs = Date.now() - started;
  return run;
}
