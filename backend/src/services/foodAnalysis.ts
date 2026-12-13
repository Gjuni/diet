import { z } from 'zod';
import { config } from '../config.js';
import { HttpError } from '../lib/errors.js';
import {
  ALCOHOL_G_PER_ML,
  CATEGORIES,
  KCAL_PER_G_ALCOHOL,
  MAX_GRAMS,
  MAX_KCAL_PER_100,
  itemNutrition,
  isValidPer100,
  normalizePer100,
  type Category,
  type MacroTotals,
  type Per100g,
} from '../lib/nutrition.js';
import { getFoodDb, type FoodDb, type FoodDbEntry } from './foodDb.js';
import { GeminiError, generateJson, loadPrompt, type GeminiDeps } from './gemini.js';

// -----------------------------------------------------------------------------
// Gemini responseSchema (구조화 출력)
// -----------------------------------------------------------------------------
/** 영양성분표의 한 열(1봉지당 / 총 내용량당 / 100g당)에 적힌 값 */
const LABEL_COLUMN = {
  type: 'OBJECT',
  nullable: true,
  properties: {
    carbs_g: { type: 'NUMBER', description: '탄수화물 g' },
    protein_g: { type: 'NUMBER', description: '단백질 g' },
    fat_g: { type: 'NUMBER', description: '지방 g' },
    kcal: { type: 'NUMBER', nullable: true, description: '열량 kcal (이 열 기준으로 적혀 있으면)' },
  },
  required: ['carbs_g', 'protein_g', 'fat_g', 'kcal'],
  propertyOrdering: ['kcal', 'carbs_g', 'protein_g', 'fat_g'],
} as const;

export const FOOD_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    is_food: { type: 'BOOLEAN', description: '사진에 음식(또는 음료)이 있으면 true' },
    items: {
      type: 'ARRAY',
      description: '사진 속 음식별 항목. 음식이 아니면 빈 배열',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING', description: '한국어 짧은 일반 명칭, 15자 이내' },
          category: { type: 'STRING', enum: [...CATEGORIES] },
          estimated_grams: { type: 'NUMBER', nullable: true, description: '추정 섭취 중량(g). 추정 불가면 null' },
          grams_confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] },
          per_100g: {
            type: 'OBJECT',
            properties: {
              carbs: { type: 'NUMBER', description: '100g당 탄수화물 g' },
              protein: { type: 'NUMBER', description: '100g당 단백질 g' },
              fat: { type: 'NUMBER', description: '100g당 지방 g' },
            },
            required: ['carbs', 'protein', 'fat'],
            propertyOrdering: ['carbs', 'protein', 'fat'],
          },
          alcohol_abv: { type: 'NUMBER', nullable: true, description: '술이면 알코올 도수(%). 예: 맥주 4.5, 소주 16.5, 와인 13. 술이 아니면 null' },
          note: { type: 'STRING', nullable: true, description: '짧은 메모 (예: 밥 별도)' },
          from_label: { type: 'BOOLEAN', description: '영양성분표에 인쇄된 숫자를 읽은 항목이면 true, 음식을 보고 추정했으면 false' },
          label: {
            type: 'OBJECT',
            nullable: true,
            description: '영양성분표에 적힌 숫자 그대로 (계산하지 않는다). 영양성분표가 아니면 null',
            properties: {
              serving_name: { type: 'STRING', nullable: true, description: '1회 분량의 이름. 예: 1봉지, 1회 제공량, 1개, 1컵' },
              serving_grams: { type: 'NUMBER', nullable: true, description: '1회 분량의 g(또는 ml). 예: 18.5' },
              total_grams: { type: 'NUMBER', nullable: true, description: '총 내용량 g(또는 ml). 예: 74' },
              per_serving: { ...LABEL_COLUMN, description: '"1봉지당 / 1회 제공량당" 열에 적힌 값. 그런 열이 없으면 null' },
              per_total: { ...LABEL_COLUMN, description: '"총 내용량당" 열에 적힌 값. 그런 열이 없으면 null' },
              per_100: { ...LABEL_COLUMN, description: '"100g당 / 100ml당" 열에 적힌 값. 그런 열이 없으면 null' },
            },
            required: ['serving_name', 'serving_grams', 'total_grams', 'per_serving', 'per_total', 'per_100'],
            propertyOrdering: ['serving_name', 'serving_grams', 'total_grams', 'per_serving', 'per_total', 'per_100'],
          },
        },
        required: ['name', 'category', 'estimated_grams', 'grams_confidence', 'per_100g', 'from_label', 'label'],
        // label 을 먼저 쓰게 한다: 표의 숫자를 읽어 적은 다음에 나머지(100g당 값 등)를 채우는 순서가 된다
        propertyOrdering: ['from_label', 'label', 'name', 'category', 'estimated_grams', 'grams_confidence', 'per_100g', 'alcohol_abv', 'note'],
      },
    },
  },
  required: ['is_food', 'items'],
  propertyOrdering: ['is_food', 'items'],
} as const;

const USER_INSTRUCTION = '첨부한 사진 속 음식(또는 영양성분표)을 분석해, 지정된 JSON 형식으로만 답하세요.';
export const MAX_ITEMS = 10;
const NAME_MAX = 15;

// -----------------------------------------------------------------------------
// 응답 검증 / 정규화
// -----------------------------------------------------------------------------
const rawLabelColumn = z.object({
  carbs_g: z.number(),
  protein_g: z.number(),
  fat_g: z.number(),
  kcal: z.number().nullable().optional(),
});
type RawLabel = NonNullable<z.infer<typeof rawItemSchema>['label']>;

const rawItemSchema = z.object({
  name: z.string(),
  category: z.string(),
  estimated_grams: z.number().nullable(),
  grams_confidence: z.enum(['high', 'medium', 'low']),
  per_100g: z.object({ carbs: z.number(), protein: z.number(), fat: z.number() }),
  alcohol_abv: z.number().nullable().optional(),
  note: z.string().nullable().optional(),
  from_label: z.boolean().nullable().optional(),
  label: z
    .object({
      serving_name: z.string().nullable().optional(),
      serving_grams: z.number().nullable().optional(),
      total_grams: z.number().nullable().optional(),
      per_serving: rawLabelColumn.nullable().optional(),
      per_total: rawLabelColumn.nullable().optional(),
      per_100: rawLabelColumn.nullable().optional(),
    })
    .nullable()
    .optional(),
});
const rawResponseSchema = z.object({ is_food: z.boolean(), items: z.array(rawItemSchema) });

/** 100g당 값을 가져온 자료 (식품의약품안전처 식품영양성분 자료) */
export interface FoodDbRef {
  /** 자료의 음식 이름 */
  name: string;
  /** 자료의 종류: 가정식(분석값) / 외식(분석값) / 외식(재료량으로 계산) / 급식(재료량으로 계산) / 업체가 낸 값 */
  origin: string;
  /** 자료의 1인분 무게(g). 모르면 null */
  serving_g: number | null;
  /** name = 이름이 같아서, similar = 이름이 비슷한 후보 가운데 같은 음식으로 골라서 */
  matched: 'name' | 'similar';
}

export interface AnalyzedItem {
  name: string;
  category: Category;
  estimated_grams: number | null;
  grams_confidence: 'high' | 'medium' | 'low';
  per_100g: Per100g;
  note: string | null;
  /** 영양성분표(제품 뒷면 표)의 숫자를 읽은 항목. false 면 음식 사진을 보고 추정한 값 */
  from_label: boolean;
  /** 표에 적힌 값 그대로 (화면에서 "1봉지 / 총 내용량"을 고르면 이 숫자를 그대로 보여 준다). 표가 아니면 null */
  label: LabelView | null;
  /** 100g당 값을 식약처 자료에서 찾아 넣었으면 그 자료. null 이면 AI 가 추정한 값이다 */
  db: FoodDbRef | null;
  /** estimated_grams 기준 섭취량 (g 이 null 이면 null) */
  nutrition: MacroTotals | null;
  /** 저장 시 meal_items.ai_raw 로 보관할 AI 원본 항목 */
  ai_raw: Record<string, unknown>;
}

/** 영양성분표의 한 열에 적힌 값 */
export interface LabelColumn {
  carbs_g: number;
  protein_g: number;
  fat_g: number;
  kcal: number | null;
}

/** 화면에서 고를 수 있는 분량 하나 (1봉지 / 총 내용량) */
export interface LabelOption {
  kind: 'serving' | 'total';
  /** "1봉지", "1회 제공량", "총 내용량" */
  name: string;
  grams: number;
  /** 이 분량을 고르면 쓸 100g당 값. 표의 그 열에서 계산하므로, 고른 분량의 합계가 표에 적힌 숫자와 같아진다 */
  per_100g: Per100g;
  /** 표에 이 분량 기준으로 적혀 있던 값 그대로. 그런 열이 없으면 null (다른 열에서 환산한 값) */
  printed: LabelColumn | null;
}

export interface LabelView {
  options: LabelOption[];
  /** 표에 "100g당" 열이 따로 있으면 그 값 */
  per_100: LabelColumn | null;
  /** 표의 숫자끼리 맞는지 (열량 ≈ 탄×4 + 단×4 + 지×9, 1회 분량 × 개수 ≈ 총 내용량). false 면 확인이 필요하다 */
  consistent: boolean;
}

const r1 = (v: number) => Math.round((v + Number.EPSILON) * 10) / 10;
type RawColumn = NonNullable<RawLabel['per_serving']>;
const okColumn = (c: RawLabel['per_serving']): c is RawColumn =>
  !!c && [c.carbs_g, c.protein_g, c.fat_g].every((v) => Number.isFinite(v) && v >= 0) && c.carbs_g + c.protein_g + c.fat_g > 0;
const okGrams = (g: number | null | undefined): g is number => typeof g === 'number' && Number.isFinite(g) && g > 0 && g <= MAX_GRAMS;
const viewColumn = (c: RawColumn): LabelColumn => ({
  carbs_g: r1(c.carbs_g),
  protein_g: r1(c.protein_g),
  fat_g: r1(c.fat_g),
  kcal: typeof c.kcal === 'number' && Number.isFinite(c.kcal) && c.kcal >= 0 ? r1(c.kcal) : null,
});

/**
 * 표의 한 열 → 100g당 값. 기준량보다 영양소가 뚜렷이 많으면(표의 반올림 여유를 넘으면) 잘못 읽은 열이다 → null.
 * 표기 열량이 있고 탄단지와 어긋나지 않으면 100g당 열량도 함께 낸다 → 그 분량의 kcal 이 표에 적힌 값과 같아진다.
 */
function columnPer100(c: LabelColumn, basisGrams: number): Per100g | null {
  const kcal = c.kcal !== null && kcalMatches(c) ? (c.kcal / basisGrams) * 100 : null;
  const p = normalizePer100({
    carbs: (c.carbs_g / basisGrams) * 100,
    protein: (c.protein_g / basisGrams) * 100,
    fat: (c.fat_g / basisGrams) * 100,
    kcal: kcal !== null && kcal <= MAX_KCAL_PER_100 ? kcal : null,
  });
  return isValidPer100(p) ? p : null;
}

/**
 * 술: 알코올의 열량(1g = 7kcal)은 탄·단·지에 들어 있지 않다. 도수(%)로 100g당 열량을 따로 계산한다.
 *   100ml 의 알코올 = 도수 × 0.789 g  →  kcal = 탄×4 + 단×4 + 지×9 + 알코올 g × 7
 * 도수가 없거나 말이 안 되면(0 이하, 70% 초과, 영양소와 합쳐 100g 초과) null.
 */
export function alcoholKcalPer100(per100: Per100g, abv: number | null | undefined): number | null {
  if (typeof abv !== 'number' || !Number.isFinite(abv) || abv <= 0 || abv > 70) return null;
  const alcoholG = abv * ALCOHOL_G_PER_ML;
  if (per100.carbs + per100.protein + per100.fat + alcoholG > 100) return null;
  const kcal = per100.carbs * 4 + per100.protein * 4 + per100.fat * 9 + alcoholG * KCAL_PER_G_ALCOHOL;
  return kcal <= MAX_KCAL_PER_100 ? Math.round(kcal * 10) / 10 : null;
}

/** 표기 열량과 탄단지로 계산한 열량이 맞는가 (표의 반올림, 식이섬유·당알코올 때문에 조금은 다르다) */
function kcalMatches(c: LabelColumn): boolean {
  if (c.kcal === null) return true;
  const computed = c.carbs_g * 4 + c.protein_g * 4 + c.fat_g * 9;
  return Math.abs(computed - c.kcal) <= Math.max(15, c.kcal * 0.2);
}

/**
 * 영양성분표에서 읽은 숫자로 100g당 값과 고를 수 있는 분량을 "서버가" 계산한다 (AI 의 계산을 믿지 않는다).
 *  - 분량마다 표의 그 열로 100g당 값을 만든다 → "1봉지"를 고르면 표의 1봉지당 숫자가, "총 내용량"을 고르면
 *    총 내용량당 숫자가 그대로 나온다. 그 열이 없으면 100g당 열 → 다른 열 순으로 환산한다.
 *  - 기본 분량은 1회 분량(1봉지), 없으면 총 내용량.
 *  - 읽은 숫자를 서로 대조한다: 열량 ≈ 탄×4 + 단×4 + 지×9, 1회 분량 × 개수 ≈ 총 내용량.
 *    맞지 않으면 잘못 읽었을 수 있으므로 consistent = false (화면에서 확인을 부탁한다).
 *  쓸 수 있는 숫자가 없으면 null.
 */
export function resolveLabel(raw: RawLabel | null | undefined): { per100: Per100g; grams: number | null; view: LabelView } | null {
  if (!raw) return null;
  const servingG = okGrams(raw.serving_grams) ? raw.serving_grams : null;
  const totalG = okGrams(raw.total_grams) ? raw.total_grams : null;
  const serving = okColumn(raw.per_serving) && servingG ? viewColumn(raw.per_serving) : null;
  const total = okColumn(raw.per_total) && totalG ? viewColumn(raw.per_total) : null;
  const hundred = okColumn(raw.per_100) ? viewColumn(raw.per_100) : null;

  const servingP = serving ? columnPer100(serving, servingG!) : null;
  const totalP = total ? columnPer100(total, totalG!) : null;
  const hundredP = hundred ? columnPer100(hundred, 100) : null;
  // 그 분량의 열이 없을 때 쓸 값: 100g당 열(환산이 필요 없다) → 기준량이 큰 열(반올림 오차가 작다)
  const fallback = hundredP ?? totalP ?? servingP;
  if (!fallback) return null;

  const options: LabelOption[] = [];
  if (servingG) {
    const name = raw.serving_name?.replace(/\s+/g, ' ').trim().slice(0, 12) || '1회 제공량';
    options.push({ kind: 'serving', name, grams: r1(servingG), per_100g: servingP ?? fallback, printed: servingP ? serving : null });
  }
  if (totalG && (!servingG || Math.abs(totalG - servingG) > 0.05)) {
    options.push({ kind: 'total', name: '총 내용량', grams: r1(totalG), per_100g: totalP ?? fallback, printed: totalP ? total : null });
  }

  // 읽은 숫자끼리 대조
  let consistent = [serving, total, hundred].every((c) => !c || kcalMatches(c));
  if ((serving && !servingP) || (total && !totalP) || (hundred && !hundredP)) consistent = false;
  if (serving && total) {
    const n = totalG! / servingG!;
    const tol = 0.6 * n + 1; // 1회 분량의 반올림(±0.5g)이 개수만큼 쌓인다
    for (const k of ['carbs_g', 'protein_g', 'fat_g'] as const) if (Math.abs(serving[k] * n - total[k]) > tol) consistent = false;
  }

  return {
    per100: options[0]?.per_100g ?? fallback,
    grams: options[0]?.grams ?? null,
    view: { options, per_100: hundredP ? hundred : null, consistent },
  };
}

export interface FoodAnalysis {
  is_food: boolean;
  items: AnalyzedItem[];
}

export type ValidationResult = { ok: true; value: FoodAnalysis } | { ok: false; reason: string };

function shortName(name: string): string {
  const chars = Array.from(name.replace(/\s+/g, ' ').trim());
  return chars.slice(0, NAME_MAX).join('').trim();
}

/**
 * 스키마 + 값 범위 검증.
 *  - 실패(=재시도 대상): 구조 불일치, 음수, 100g당 탄+단+지 > 100, 빈 이름
 *  - 정규화: 이름 15자 자르기, 모르는 카테고리 → 기타, g 이 0/비현실적이면 null + low, 0.1 단위 반올림
 */
export function validateFoodAnalysis(raw: unknown): ValidationResult {
  const parsed = rawResponseSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'schema' };
  const data = parsed.data;
  if (!data.is_food) return { ok: true, value: { is_food: false, items: [] } };

  const items: AnalyzedItem[] = [];
  for (const it of data.items.slice(0, MAX_ITEMS)) {
    // 영양성분표: 표에 적힌 숫자로 서버가 100g당 값과 기본 먹은 양을 계산한다
    const label = it.from_label === true ? resolveLabel(it.label) : null;
    if (label) {
      const name = shortName(it.name) || '영양성분표 식품';
      const grams = label.grams === null ? null : Math.round(label.grams * 10) / 10;
      items.push({
        name,
        category: (CATEGORIES as readonly string[]).includes(it.category) ? (it.category as Category) : '기타',
        estimated_grams: grams,
        grams_confidence: grams === null || !label.view.consistent ? 'low' : 'high',
        per_100g: label.per100,
        note: (label.view.consistent ? it.note?.trim().slice(0, 200) : '표의 숫자가 서로 맞지 않아요. 표와 비교해 확인해 주세요.') || null,
        from_label: true,
        label: label.view,
        db: null,
        nutrition: itemNutrition(grams, label.per100),
        ai_raw: it as unknown as Record<string, unknown>,
      });
      continue;
    }
    const { carbs, protein, fat } = it.per_100g;
    if ([carbs, protein, fat].some((v) => !Number.isFinite(v) || v < 0)) return { ok: false, reason: 'negative_macro' };
    if (carbs + protein + fat > 100 + 1e-9) return { ok: false, reason: 'macro_sum_over_100' };
    if (it.estimated_grams !== null && (!Number.isFinite(it.estimated_grams) || it.estimated_grams < 0)) {
      return { ok: false, reason: 'negative_grams' };
    }
    const name = shortName(it.name);
    if (!name) return { ok: false, reason: 'empty_name' };

    let grams = it.estimated_grams === null ? null : Math.round(it.estimated_grams * 10) / 10;
    if (grams !== null && (grams <= 0 || grams > MAX_GRAMS)) grams = null;
    const macros = normalizePer100(it.per_100g);
    const alcoholKcal = alcoholKcalPer100(macros, it.alcohol_abv);
    const per100: Per100g = alcoholKcal === null ? macros : { ...macros, kcal: alcoholKcal };
    const noteText = [it.note?.trim(), alcoholKcal === null ? null : `알코올 ${Math.round(it.alcohol_abv! * 10) / 10}% 의 열량 포함`].filter(Boolean).join(' · ');
    items.push({
      name,
      category: (CATEGORIES as readonly string[]).includes(it.category) ? (it.category as Category) : '기타',
      estimated_grams: grams,
      grams_confidence: grams === null ? 'low' : it.grams_confidence,
      per_100g: per100,
      note: noteText.slice(0, 200) || null,
      from_label: it.from_label === true,
      label: null,
      db: null,
      nutrition: itemNutrition(grams, per100),
      ai_raw: it as unknown as Record<string, unknown>,
    });
  }
  return { ok: true, value: { is_food: true, items } };
}

// -----------------------------------------------------------------------------
// 실패 응답 (사용자 친화 메시지 + 수동 입력 안내)
// -----------------------------------------------------------------------------
export interface AiFailureInfo {
  status: number;
  code: string;
  message: string;
}

export function aiFailureInfo(code: string | null): AiFailureInfo {
  switch (code) {
    case 'not_configured':
      return { status: 503, code: 'AI_UNAVAILABLE', message: '지금은 AI 분석을 사용할 수 없어요. 직접 입력으로 기록해 주세요.' };
    case 'timeout':
      return { status: 504, code: 'AI_TIMEOUT', message: '분석이 제한 시간 안에 끝나지 않았어요. 다시 시도하거나 직접 입력해 주세요.' };
    case 'quota_exhausted':
      return {
        status: 503,
        code: 'AI_QUOTA_EXHAUSTED',
        message: '오늘 사용할 수 있는 AI 분석량을 모두 사용했어요. 직접 입력으로 기록해 주세요.',
      };
    case 'all_keys_busy':
    case 'rate_limited':
      return { status: 503, code: 'AI_BUSY', message: '지금 분석 요청이 많아요. 잠시 후 다시 시도하거나 직접 입력해 주세요.' };
    case 'expired':
      return { status: 503, code: 'AI_EXPIRED', message: '대기 시간이 길어져 분석을 취소했어요. 다시 시도해 주세요.' };
    case 'blocked':
      return { status: 422, code: 'AI_BLOCKED', message: '이 사진은 분석할 수 없어요. 다른 사진을 쓰거나 직접 입력해 주세요.' };
    case 'stalled':
    case 'incomplete':
    case 'network':
    case 'upstream_error':
    case 'invalid_key':
      return { status: 502, code: 'AI_UNSTABLE', message: 'AI 응답이 원활하지 않았어요. 다시 시도하거나 직접 입력해 주세요.' };
    default:
      return { status: 502, code: 'AI_INVALID_RESPONSE', message: '사진을 제대로 분석하지 못했어요. 다시 찍어 보거나 직접 입력해 주세요.' };
  }
}

export function aiFailure(code: string | null): HttpError {
  const f = aiFailureInfo(code);
  return new HttpError(f.status, f.code, f.message, { manual_entry_suggested: true });
}

export interface FoodAnalysisRun {
  result: (FoodAnalysis & { model: string }) | null;
  errorCode: string | null;
  /** Gemini 에 보낸 HTTP 요청 수 (failover / hedging / 검증 재시도 포함) */
  attempts: number;
  tokensIn: number | null;
  tokensOut: number | null;
  latencyMs: number;
  keyId: string | null;
  model: string;
}

/**
 * 음식 사진(또는 영양성분표 사진) 1장 분석 (DB 와 무관한 순수 실행부).
 *  - 키 풀 / 스트리밍 / failover / hedging 은 generateJson 이 담당
 *  - 응답 JSON 이 스키마·값 범위 검증에 실패하면 1회 더 요청 (그래도 실패하면 수동 입력 안내)
 */
// -----------------------------------------------------------------------------
// 음식 사진: 100g당 값을 식약처 자료에서 찾아 넣는다
// -----------------------------------------------------------------------------
const MATCH_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    picks: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          i: { type: 'INTEGER', description: '항목 번호' },
          k: { type: 'INTEGER', nullable: true, description: '같은 음식인 후보의 번호. 없으면 null' },
        },
        required: ['i', 'k'],
        propertyOrdering: ['i', 'k'],
      },
    },
  },
  required: ['picks'],
} as const;

const matchSchema = z.object({ picks: z.array(z.object({ i: z.number().int(), k: z.number().int().nullable() })) });

/** 자료의 값을 항목에 넣는다. 먹은 양(g)은 그대로 둔다 — 사진을 보고 추정한 값이다 */
export function withFoodDb(item: AnalyzedItem, entry: FoodDbEntry, matched: FoodDbRef['matched']): AnalyzedItem {
  const per100 = normalizePer100({ carbs: entry.carbs, protein: entry.protein, fat: entry.fat, kcal: entry.kcal });
  if (!isValidPer100(per100)) return item;
  return {
    ...item,
    per_100g: per100,
    // 술의 열량을 따로 더했다는 메모는 자료의 열량을 쓰면 맞지 않는다
    note: item.note?.replace(/(?:^| · )알코올 [\d.]+% 의 열량 포함$/, '') || null,
    db: { name: entry.name, origin: entry.origin, serving_g: entry.serving_g, matched },
    nutrition: itemNutrition(item.estimated_grams, per100),
    // 저장할 때 함께 남긴다: AI 가 추정한 원래 값(ai_raw)과, 어느 자료의 값을 썼는지
    ai_raw: { ...item.ai_raw, food_db: { name: entry.name, origin: entry.origin, matched } },
  };
}

/**
 * 음식 항목마다 자료에서 같은 음식을 찾는다.
 *  ① 이름이 같으면(띄어쓰기·낱말 순서·표기 차이는 무시) 바로 쓴다.
 *  ② 같은 이름이 없으면 비슷한 이름의 후보를 뽑아, 같은 음식이 있는지 AI 에게 고르게 한다 (글자만 보내는 가벼운 요청 한 번).
 *     AI 는 후보 번호만 답한다 — 영양값은 자료에서 오므로 지어낼 수 없다. 고르지 못하면 AI 추정값을 그대로 둔다.
 * 영양성분표에서 읽은 항목은 건드리지 않는다.
 */
export async function fillFromFoodDb(
  items: AnalyzedItem[],
  db: FoodDb,
  deps: GeminiDeps,
  remainingMs: number,
  run: Pick<FoodAnalysisRun, 'attempts' | 'tokensIn' | 'tokensOut'>,
): Promise<AnalyzedItem[]> {
  const out = [...items];
  const pending: Array<{ i: number; candidates: FoodDbEntry[] }> = [];
  out.forEach((item, i) => {
    if (item.from_label) return;
    const exact = db.findExact(item.name);
    if (exact) {
      out[i] = withFoodDb(item, exact, 'name');
      return;
    }
    const candidates = db.candidates(item.name, 6);
    if (candidates.length > 0) pending.push({ i, candidates });
  });
  if (pending.length === 0 || remainingMs < 3_500) return out;

  try {
    const r = await generateJson(
      {
        kind: 'analyze',
        priority: 'interactive',
        deadlineMs: Math.min(remainingMs - 500, 8_000),
        temperature: 0,
        systemPrompt: loadPrompt('food_match'),
        parts: [
          {
            text: JSON.stringify({
              items: pending.map((p) => ({
                i: p.i,
                name: out[p.i]!.name,
                category: out[p.i]!.category,
                note: out[p.i]!.note,
                candidates: p.candidates.map((c, k) => ({ k, name: c.name, group: c.group })),
              })),
            }),
          },
        ],
        responseSchema: MATCH_RESPONSE_SCHEMA as unknown as Record<string, unknown>,
      },
      deps,
    );
    run.attempts += r.attempts;
    run.tokensIn = (run.tokensIn ?? 0) + (r.tokensIn ?? 0);
    run.tokensOut = (run.tokensOut ?? 0) + (r.tokensOut ?? 0);
    const parsed = matchSchema.safeParse(JSON.parse(r.text));
    if (!parsed.success) return out;
    for (const pick of parsed.data.picks) {
      const p = pending.find((x) => x.i === pick.i);
      const entry = p && pick.k !== null ? p.candidates[pick.k] : undefined;
      if (p && entry) out[p.i] = withFoodDb(out[p.i]!, entry, 'similar');
    }
  } catch (err) {
    // 맞추기에 실패해도 분석 결과는 그대로 쓴다 (AI 추정값)
    if (err instanceof GeminiError) run.attempts += err.attempts;
    else if (!(err instanceof SyntaxError)) throw err;
  }
  return out;
}

export async function runFoodAnalysis(
  image: Buffer,
  mimeType: string,
  deps: GeminiDeps & { deadlineMs?: number; /** 음식 자료. null 이면 찾지 않는다 (기본: 설정에 따라 data/foods.json) */ foodDb?: FoodDb | null } = {},
): Promise<FoodAnalysisRun> {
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
  const data = image.toString('base64');
  const started = Date.now();
  const deadlineAt = started + (deps.deadlineMs ?? config.gemini.timeoutMs);

  for (let i = 0; i < 2 && !run.result; i++) {
    const remaining = deadlineAt - Date.now();
    if (remaining < (deps.tuning?.minAttemptMs ?? 2_000) + 500) {
      run.errorCode ??= 'timeout';
      break;
    }
    try {
      const r = await generateJson(
        {
          kind: 'analyze',
          priority: 'interactive',
          deadlineMs: remaining,
          temperature: config.gemini.temperature,
          systemPrompt,
          parts: [{ text: USER_INSTRUCTION }, { inlineData: { mimeType, data } }],
          responseSchema: FOOD_RESPONSE_SCHEMA as unknown as Record<string, unknown>,
        },
        deps,
      );
      run.attempts += r.attempts;
      run.tokensIn = (run.tokensIn ?? 0) + (r.tokensIn ?? 0);
      run.tokensOut = (run.tokensOut ?? 0) + (r.tokensOut ?? 0);
      run.keyId = r.keyId;

      const v = validateFoodAnalysis(JSON.parse(r.text));
      if (v.ok) {
        // 음식 사진이면 100g당 값을 AI 의 기억 대신 식약처 자료에서 찾아 넣는다 (못 찾은 음식은 AI 추정값 그대로)
        const foodDb = deps.foodDb === undefined ? (config.gemini.foodDbLookup ? getFoodDb() : null) : deps.foodDb;
        const items = foodDb ? await fillFromFoodDb(v.value.items, foodDb, deps, deadlineAt - Date.now(), run) : v.value.items;
        run.result = { ...v.value, items, model: r.model };
        run.errorCode = null;
      } else {
        run.errorCode = 'schema_mismatch';
        console.warn(`[ai] 분석 결과 검증 실패 (${v.reason}) → ${i === 0 ? '재시도' : '수동 입력 안내'}`);
      }
    } catch (err) {
      if (!(err instanceof GeminiError)) throw err;
      run.attempts += err.attempts;
      run.errorCode = err.code;
      run.keyId = err.keyId ?? run.keyId;
      break; // 키 문제/끊김은 generateJson 안에서 이미 다른 키로 재시도했다
    }
  }
  run.latencyMs = Date.now() - started;
  return run;
}
