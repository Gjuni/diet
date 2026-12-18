import { z } from 'zod';
import { config } from '../config.js';
import { HttpError } from '../lib/errors.js';
import {
  ALCOHOL_G_PER_ML,
  CATEGORIES,
  KCAL_PER_G_ALCOHOL,
  MAX_GRAMS,
  MAX_KCAL_PER_100,
  MAX_MACRO_SUM_PER_100,
  MAX_SERVINGS,
  itemNutrition,
  isValidPer100,
  normalizePer100,
  normalizePerServing,
  round1,
  servingNutrition,
  type Category,
  type MacroTotals,
  type Per100g,
  type PerServing,
} from '../lib/nutrition.js';
import { MFDS_SOURCE_URL, type BrandMenu, type BrandMenus } from './brandMenus.js';
import { getFoodDb } from './foodData.js';
import type { FoodDb, FoodDbEntry } from './foodDb.js';
import { biasFamily, meanOf, unbias, type Macros } from './dishBias.js';
import { cleanVisible, memoryPrompt, recallFoods, type MemoryFood } from './foodMemory.js';
import { askFood, foodAiHasRoom, type FoodAiDeps } from './foodAi.js';
import { completeMacros, searchFacts, type FactAsk, type WebFood } from './officialFacts.js';
import { GeminiError, loadPrompt } from './gemini.js';
import { categoryRatio, cleanBbox, fitToTotals, labelRisks, macroKcal, resolveLabel, type LabelView, type RawLabel } from './labelMath.js';

export { resolveLabel } from './labelMath.js';
export type { LabelOption, LabelView } from './labelMath.js';

// -----------------------------------------------------------------------------
// Gemini responseSchema (구조화 출력)
//   숫자가 강제되는 칸을 두지 않는다: 표에 없거나 읽을 수 없는 값은 null 로 답할 수 있어야 지어내지 않는다.
// -----------------------------------------------------------------------------
const num = (description: string) => ({ type: 'NUMBER', nullable: true, description }) as const;

/** 영양성분의 한 열(1회 제공량당 / 총 내용량당 / 100g당)에 적힌 값. 표에 없는 칸은 null */
const LABEL_COLUMN = {
  type: 'OBJECT',
  nullable: true,
  properties: {
    kcal: num('열량 kcal (이 열 기준). 없으면 null'),
    carbs_g: num('탄수화물 g. 없으면 null'),
    protein_g: num('단백질 g. 없으면 null'),
    fat_g: num('지방 g. 없으면 null'),
  },
  required: ['kcal', 'carbs_g', 'protein_g', 'fat_g'],
  propertyOrdering: ['kcal', 'carbs_g', 'protein_g', 'fat_g'],
} as const;

const CHECK_KEYS = ['sugar_g', 'fiber_g', 'sugar_alcohol_g', 'sat_fat_g', 'trans_fat_g', 'sodium_mg', 'carbs_pct', 'protein_pct', 'fat_pct'] as const;

export const LABEL_SCHEMA = {
  type: 'OBJECT',
  nullable: true,
  description: '영양성분에 적힌 숫자 그대로 (계산하지 않는다). 영양성분을 읽은 항목이 아니면 null',
  properties: {
    serving_name: { type: 'STRING', nullable: true, description: '기준 분량의 이름. 예: 1봉지, 1회 제공량, 1개, 1컵. 적혀 있지 않으면 null' },
    serving_grams: num('기준 분량의 g(또는 ml). 적혀 있지 않으면 null (짐작하지 않는다)'),
    total_grams: num('총 내용량 g(또는 ml). 적혀 있지 않으면 null'),
    per_serving: { ...LABEL_COLUMN, description: '"1봉지당 / 1회 제공량당" 열, 또는 기준 없이 적힌 값. 없으면 null' },
    per_total: { ...LABEL_COLUMN, description: '"총 내용량당" 열. 없으면 null' },
    per_100: { ...LABEL_COLUMN, description: '"100g당 / 100ml당" 열. 없으면 null' },
    check: {
      type: 'OBJECT',
      nullable: true,
      description: '검산용으로 함께 읽는 값 (basis 열 기준). 표에 없으면 각 칸 null',
      properties: {
        basis: { type: 'STRING', enum: ['serving', 'total', '100'], description: '아래 값들이 어느 열의 것인지' },
        sugar_g: num('당류 g'),
        fiber_g: num('식이섬유 g'),
        sugar_alcohol_g: num('당알코올·에리스리톨·알룰로스 g'),
        sat_fat_g: num('포화지방 g'),
        trans_fat_g: num('트랜스지방 g'),
        sodium_mg: num('나트륨 mg'),
        carbs_pct: num('탄수화물 옆의 % (1일 영양성분 기준치)'),
        protein_pct: num('단백질 옆의 %'),
        fat_pct: num('지방 옆의 %'),
      },
      required: ['basis', ...CHECK_KEYS],
      propertyOrdering: ['basis', ...CHECK_KEYS],
    },
    legible: { type: 'BOOLEAN', description: '숫자를 모두 또렷이 읽었으면 true. 하나라도 확신이 없으면 false' },
    bbox: { type: 'ARRAY', nullable: true, items: { type: 'NUMBER' }, description: '영양성분 영역 [왼쪽, 위, 오른쪽, 아래], 사진 대비 0~1' },
    image: { type: 'INTEGER', nullable: true, description: '사진이 2장일 때 영양성분이 있는 사진의 번호 (1 또는 2)' },
  },
  required: ['serving_name', 'serving_grams', 'total_grams', 'per_serving', 'per_total', 'per_100', 'check', 'legible', 'bbox'],
  propertyOrdering: ['serving_name', 'serving_grams', 'total_grams', 'per_serving', 'per_total', 'per_100', 'check', 'legible', 'bbox', 'image'],
} as const;

/** 개수로 세어 먹는 음식의 단위 (햄버거 1개, 피자 1조각, 김밥 1줄). 먹은 양을 g 대신 이 단위의 개수로 적는다 */
export const PIECE_UNITS = ['개', '조각', '장', '줄', '마리', '대', '꼬치'] as const;

const IMAGE_TYPES = ['food', 'label', 'nutrition_screen', 'menu_kcal', 'mixed', 'none'] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];

export const FOOD_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    image_type: { type: 'STRING', enum: [...IMAGE_TYPES], description: '사진의 종류 (2장이면 첫 번째 사진)' },
    image_types: { type: 'ARRAY', nullable: true, items: { type: 'STRING', enum: [...IMAGE_TYPES] }, description: '사진이 2장일 때만: 두 사진의 종류' },
    is_food: { type: 'BOOLEAN', description: '음식이나 영양성분이 있으면 true' },
    list_total_kcal: num('메뉴별 칼로리 목록의 "총 칼로리" 줄. 없으면 null'),
    list_total: { ...LABEL_COLUMN, description: '사진이 2장이고 영양소 상세(세트 합계) 화면이 있을 때만: 그 합계. 없으면 null' },
    items: {
      type: 'ARRAY',
      description: '음식별 항목. 음식이 아니면 빈 배열',
      items: {
        type: 'OBJECT',
        properties: {
          from_label: { type: 'BOOLEAN', description: '영양성분에 적힌 숫자를 읽은 항목이면 true, 음식을 보고 추정했으면 false' },
          label: LABEL_SCHEMA,
          name: { type: 'STRING', description: '한국어 이름, 15자 이내. 재료·조리법을 나타내는 말은 남긴다' },
          generic_name: { type: 'STRING', nullable: true, description: '음식 자료에서 찾을 때 쓰는 흔한 이름. 영양성분만 읽은 항목이면 null' },
          brand: { type: 'STRING', nullable: true, description: '포장·로고·컵·쟁반·글자로 알 수 있는 프랜차이즈나 제조사의 한국어 이름. 근거가 없으면 null' },
          menu: { type: 'STRING', nullable: true, description: '그 브랜드에서 부르는 정식 메뉴(제품) 이름과 크기. brand 가 null 이면 null' },
          category: { type: 'STRING', enum: [...CATEGORIES] },
          count: num('개수로 세어 먹는 음식의 개수. 아니면 null'),
          unit: { type: 'STRING', nullable: true, enum: [...PIECE_UNITS], description: '개수로 세어 먹는 음식을 세는 단위. 아니면 null' },
          grams_each: num('1개(조각·장·줄)의 무게 g. 아니면 null'),
          estimated_grams: num('먹은 양 g (음식 사진). 영양성분만 읽은 항목이면 null'),
          grams_confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] },
          reference: { type: 'STRING', nullable: true, description: '크기의 기준으로 삼은 물체. 없으면 null' },
          per_100g: {
            type: 'OBJECT',
            nullable: true,
            description: '음식을 보고 추정한 100g당 값. 영양성분에 탄·단·지가 적혀 있는 항목이면 null',
            properties: {
              carbs: { type: 'NUMBER', description: '100g당 탄수화물 g' },
              protein: { type: 'NUMBER', description: '100g당 단백질 g' },
              fat: { type: 'NUMBER', description: '100g당 지방 g' },
            },
            required: ['carbs', 'protein', 'fat'],
            propertyOrdering: ['carbs', 'protein', 'fat'],
          },
          alcohol_abv: num('술이면 알코올 도수(%). 술이 아니거나 영양성분표를 읽었으면 null'),
          note: { type: 'STRING', nullable: true, description: '짧은 메모 (예: 밥 별도)' },
          source_image: { type: 'INTEGER', nullable: true, description: '사진이 2장일 때 이 항목을 정한 사진의 번호' },
          // 맨 마지막에 쓰게 한다: 앞에 두었더니 메뉴 목록과 짝짓는 일(10번 규칙)을 덜 했다
          visible: { type: 'ARRAY', nullable: true, items: { type: 'STRING' }, description: '음식 사진에서 눈에 보이는 주재료·고명과 국물의 색, 5개까지 낱말로. 음식 사진이 아니면 null' },
        },
        required: ['from_label', 'label', 'name', 'generic_name', 'category', 'count', 'unit', 'grams_each', 'estimated_grams', 'grams_confidence', 'reference', 'per_100g'],
        // label 을 먼저 쓰게 한다: 숫자를 읽어 적은 다음에 나머지를 채우는 순서가 된다
        propertyOrdering: [
          'from_label', 'label', 'name', 'generic_name', 'brand', 'menu', 'category', 'count', 'unit', 'grams_each', 'estimated_grams', 'grams_confidence', 'reference',
          'per_100g', 'alcohol_abv', 'note', 'source_image', 'visible',
        ],
      },
    },
  },
  required: ['image_type', 'is_food', 'list_total_kcal', 'items'],
  // 사진의 종류를 먼저 쓰게 한다 → 그 뒤의 칸을 그 종류의 규칙으로 채운다
  propertyOrdering: ['image_type', 'image_types', 'is_food', 'list_total_kcal', 'list_total', 'items'],
} as const;

/** 기억한 음식이 있을 때만 쓰는 칸(mine)을 더한 스키마. 없는 사용자의 요청은 그대로다 */
const ITEM_SCHEMA = FOOD_RESPONSE_SCHEMA.properties.items.items;
const FOOD_RESPONSE_SCHEMA_WITH_MEMORY = {
  ...FOOD_RESPONSE_SCHEMA,
  properties: {
    ...FOOD_RESPONSE_SCHEMA.properties,
    items: {
      ...FOOD_RESPONSE_SCHEMA.properties.items,
      items: {
        ...ITEM_SCHEMA,
        properties: { ...ITEM_SCHEMA.properties, mine: { type: 'INTEGER', nullable: true, description: '전에 먹은 음식 목록에 같은 메뉴가 있으면 그 번호. 없거나 확실하지 않으면 null' } },
        required: [...ITEM_SCHEMA.required, 'mine'],
        propertyOrdering: [...ITEM_SCHEMA.propertyOrdering, 'mine'],
      },
    },
  },
};

const USER_INSTRUCTION = '첨부한 사진 속 음식(또는 영양성분)을 분석해, 지정된 JSON 형식으로만 답하세요.';
const USER_INSTRUCTION_TWO =
  '사진이 2장입니다. 같은 끼니의 사진입니다. 첫 번째 사진과 두 번째 사진을 10번 규칙에 따라 함께 분석해, 지정된 JSON 형식으로만 답하세요.';
export const MAX_ITEMS = 10;
const NAME_MAX = 15;
/** 저장소에 남는 프롬프트·후처리의 판. 같은 사진의 이전 결과를 돌려줄 때, 판이 다르면 새로 분석한다 */
export const ANALYSIS_VERSION = 7;

// -----------------------------------------------------------------------------
// 응답 검증 / 정규화
// -----------------------------------------------------------------------------
const n = z.number().nullable().optional();
const rawColumnSchema = z.object({ kcal: n, carbs_g: n, protein_g: n, fat_g: n }).nullable().optional();
export const rawLabelSchema = z
  .object({
    serving_name: z.string().nullable().optional(),
    serving_grams: n,
    total_grams: n,
    per_serving: rawColumnSchema,
    per_total: rawColumnSchema,
    per_100: rawColumnSchema,
    check: z
      .object({
        basis: z.enum(['serving', 'total', '100']).nullable().optional(),
        sugar_g: n, fiber_g: n, sugar_alcohol_g: n, sat_fat_g: n, trans_fat_g: n, sodium_mg: n, carbs_pct: n, protein_pct: n, fat_pct: n,
      })
      .nullable()
      .optional(),
    legible: z.boolean().nullable().optional(),
    bbox: z.array(z.number()).nullable().optional(),
    image: n,
  })
  .nullable()
  .optional();

const rawItemSchema = z.object({
  name: z.string(),
  generic_name: z.string().nullable().optional(),
  brand: z.string().nullable().optional().catch(null),
  menu: z.string().nullable().optional().catch(null),
  visible: z.array(z.string()).nullable().optional().catch(null),
  mine: z.number().nullable().optional().catch(null),
  category: z.string(),
  count: n,
  unit: z.string().nullable().optional().catch(null),
  grams_each: n,
  estimated_grams: n,
  grams_confidence: z.enum(['high', 'medium', 'low']).nullable().optional(),
  reference: z.string().nullable().optional(),
  per_100g: z.object({ carbs: z.number(), protein: z.number(), fat: z.number() }).nullable().optional(),
  alcohol_abv: n,
  note: z.string().nullable().optional(),
  from_label: z.boolean().nullable().optional(),
  label: rawLabelSchema,
  source_image: n,
});
type RawItem = z.infer<typeof rawItemSchema>;
const rawResponseSchema = z.object({
  image_type: z.string().nullable().optional(),
  image_types: z.array(z.string()).nullable().optional(),
  is_food: z.boolean(),
  list_total_kcal: n,
  list_total: rawColumnSchema,
  items: z.array(rawItemSchema),
});

/** 100g당 값을 가져온 자료 (식품의약품안전처 식품영양성분 자료) */
export interface FoodDbRef {
  /** 자료의 음식 이름 */
  name: string;
  /** 자료의 종류: 가정식(분석값) / 외식(분석값) / 외식(재료량으로 계산) / 급식(재료량으로 계산) / 업체가 낸 값 */
  origin: string;
  /** 자료의 1인분 무게(g). 모르면 null */
  serving_g: number | null;
  /**
   * name = 이름이 같아서, similar = 이름이 비슷한 후보 가운데 같은 음식으로 골라서,
   * closest = 같은 음식은 없어서 주재료·조리법이 가장 가까운 음식으로 (열량만 적힌 줄: 탄·단·지의 비율만 쓴다)
   */
  matched: 'name' | 'similar' | 'closest';
}

/** 열량만 적힌 줄의 탄·단·지 비율을 어디서 가져왔는지 (자료 → AI 의 추정 → 종류별 일반 비율 순으로 찾는다) */
export type RatioSource = 'db' | 'db_closest' | 'ai' | 'category';

/** 영양성분을 읽은 항목이 어떻게 확정됐는지 (관리자 화면용. 사용자에게는 보여 주지 않는다) */
export type VerifyStatus = 'ok' | 'resolved_by_evidence' | 'resolved_by_closeup' | 'resolved_by_gemini' | 'unresolved';
/** 서버 검산만으로 본 처음 상태: 잘못 읽었을 신호가 없으면 ok */
const firstVerify = (label: unknown): VerifyStatus => (label && labelRisks(label as RawLabel).length > 0 ? 'unresolved' : 'ok');

export interface AnalyzedItem {
  name: string;
  category: Category;
  /** 먹은 양의 단위. g = estimated_grams × per_100g, serving = serving.count × serving.per (g 이 없는 영양성분, 개수로 세는 음식) */
  amount_unit: 'g' | 'serving';
  estimated_grams: number | null;
  grams_confidence: 'high' | 'medium' | 'low';
  per_100g: Per100g;
  /** 제공량 단위일 때: 제공량의 이름("1회 제공량", "1개", "1조각", "1인분"), 먹은 개수(기본 1), 제공량 1개의 값. grams = 사진에서 본 1개의 무게(모르면 없음) */
  serving: { name: string; count: number; per: PerServing; grams?: number } | null;
  /** 탄·단·지가 추정값이다 (열량만 적힌 화면: 표기 열량을 그 음식의 일반적인 비율로 나눴다) */
  macros_estimated: boolean;
  note: string | null;
  /** 영양성분에 적힌 숫자를 읽은 항목. false 면 음식 사진을 보고 추정한 값 */
  from_label: boolean;
  /** 고를 수 있는 분량 (1봉지 / 총 내용량 / 1회 제공량 …). 영양성분을 읽은 항목이 아니면 null */
  label: LabelView | null;
  /** 100g당 값(또는 탄·단·지의 비율)을 식약처 자료에서 찾아 넣었으면 그 자료. null 이면 AI 가 추정한 값이다 */
  db: FoodDbRef | null;
  /** 웹에서 찾은 값을 쓴 항목이면 그 메뉴. official = 업체나 식약처의 공식 값 (아니면 영양정보 사이트의 값) */
  official?: { brand: string | null; menu: string; official: boolean } | null;
  /** 기본 먹은 양 기준 섭취량 */
  nutrition: MacroTotals | null;
  verify: VerifyStatus | null;
  /** 검증 모델이 읽은 값과 대조했다 (없으면 서버 검산만 했다) */
  compared?: boolean;
  /** AI 가 답한 원본 항목 (서버가 다시 계산하거나 저장할 때 쓴다. 클라이언트로는 보내지 않는다) */
  ai_raw: Record<string, unknown>;
}

export interface FoodAnalysis {
  is_food: boolean;
  /** 사진의 종류 (2장이면 사진마다) */
  image_types: ImageType[];
  items: AnalyzedItem[];
}

export type ValidationResult = { ok: true; value: FoodAnalysis } | { ok: false; reason: string };

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const okGrams = (g: unknown): g is number => fin(g) && g > 0 && g <= MAX_GRAMS;
const categoryOf = (c: string): Category => ((CATEGORIES as readonly string[]).includes(c) ? (c as Category) : '기타');

function shortName(name: string): string {
  const chars = Array.from(name.replace(/\s+/g, ' ').trim());
  return chars.slice(0, NAME_MAX).join('').trim();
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

/** 그 값을 g 단위로 담으려면 적어도 몇 g 이어야 하는가 (100g당 탄+단+지 ≤ 105, 열량 ≤ 950) */
function minGramsFor(per: PerServing): number {
  const byMacros = ((per.carbs + per.protein + per.fat) / MAX_MACRO_SUM_PER_100) * 100;
  const byKcal = (((per.kcal ?? 0) as number) / MAX_KCAL_PER_100) * 100;
  return Math.ceil(Math.max(byMacros, byKcal, 1) * 10) / 10 + 0.1;
}

const rawLabelOf = (item: AnalyzedItem): RawLabel | null => ((item.ai_raw.label ?? null) as RawLabel | null);
const hasFoodPhoto = (item: AnalyzedItem): boolean => item.ai_raw.food_photo === true;
const rawPer100Of = (it: RawItem): Per100g | null => {
  const p = it.per_100g;
  if (!p || [p.carbs, p.protein, p.fat].some((v) => !fin(v) || v < 0) || p.carbs + p.protein + p.fat > 100 + 1e-9) return null;
  // 0 · 0 · 0 은 비율이 아니다 (열량을 나눌 수 없다)
  return macroKcal(p) > 0 ? normalizePer100(p) : null;
};

/** 열량을 아는 음식의 먹은 양(g) = 열량 ÷ 100g당 열량 × 100. 100g당 값을 모르거나 말이 안 되는 양이면 null */
function gramsFromKcal(kcal: number | null | undefined, per100: Per100g | null): number | null {
  const density = per100 ? (per100.kcal ?? macroKcal(per100)) : 0;
  if (!fin(kcal) || kcal <= 0 || density <= 0) return null;
  const grams = round1((kcal / density) * 100);
  return grams >= 5 && grams <= 1_500 ? grams : null;
}

/**
 * 영양성분을 읽은 항목 → 화면에 보일 항목.
 *  - 적힌 숫자로 서버가 계산한다. AI 가 적은 100g당 값·먹은 양은 쓰지 않는다
 *    (예외: 열량만 적힌 줄은 AI 가 적은 그 음식의 100g당 값을 "비율"로만 쓴다. 음식 자료에서 찾으면 그 비율로 바꾼다).
 *  - 표에 g 이 있으면 g 단위, 없으면 제공량 단위("1회 제공량 × 1").
 *  - 음식 사진이 함께 있어(foodPhoto) 먹은 양(g)을 추정할 수 있으면 그 g 로 기록하고, 값은 적힌 숫자를 그 g 에 맞춰 환산한다.
 *    영양성분만 찍은 사진에서는 AI 가 적은 먹은 양을 쓰지 않는다 (무게를 짐작한 값이다).
 * ratio: 탄·단·지를 나눌 비율. null 이면 AI 가 적은 값.
 */
function labelItem(it: RawItem, ratio: Per100g | null, base: Pick<AnalyzedItem, 'db' | 'verify'>, foodPhoto: boolean, given?: RatioSource): AnalyzedItem | null {
  // 열량만 적힌 줄의 탄·단·지 비율: 음식 자료(ratio) → AI 의 추정 → 그 종류의 일반 비율. 열량이 있는데 탄·단·지가 0 인 값은 만들지 않는다
  const own = rawPer100Of(it);
  const resolved = resolveLabel(it.label, ratio ?? own, categoryRatio(categoryOf(it.category)));
  if (!resolved) return null;
  const ratioFrom: RatioSource | null = !resolved.needsRatio ? null : ratio ? (given ?? 'db') : own ? 'ai' : 'category';
  const first = resolved.view.options[0]!;
  const common = {
    name: shortName(it.name) || '영양성분표 식품',
    category: categoryOf(it.category),
    note: it.note?.trim().slice(0, 200) || null,
    from_label: true,
    macros_estimated: resolved.view.macros_estimated,
    ...base,
    ai_raw: { ...(it as unknown as Record<string, unknown>), ...(foodPhoto ? { food_photo: true } : {}), ...(ratioFrom ? { ratio_from: ratioFrom } : {}) },
  };
  const seen = !foodPhoto ? null : okGrams(it.count) && okGrams(it.grams_each) ? it.count * it.grams_each : okGrams(it.estimated_grams) ? it.estimated_grams : null;
  // 음식 사진에 있는 음식이면 먹은 양(g)을 비워 두지 않는다: AI 가 적지 않았으면 적힌 열량 ÷ 100g당 열량으로 어림한다.
  // (사진과 관계없는 제품의 표는 사진에서 온 항목이 아니다 → 표의 제공량 그대로 둔다)
  const inPhoto = foodPhoto && (it.generic_name?.trim() || (fin(it.source_image) && fin(it.label?.image) && it.source_image !== it.label.image));
  const foodGrams = seen ?? (inPhoto ? gramsFromKcal(first.per.kcal, ratio ?? own) ?? DEFAULT_SERVING_G[categoryOf(it.category)] : null);

  // 표에 g 이 없는데 음식 사진으로 먹은 양을 알 수 있다 → g 로 기록 (값은 적힌 숫자와 같게)
  if (first.grams === null && foodGrams !== null && foodGrams <= MAX_GRAMS) {
    const grams = round1(Math.max(foodGrams, minGramsFor(first.per)));
    const per100 = normalizePer100({
      carbs: (first.per.carbs / grams) * 100,
      protein: (first.per.protein / grams) * 100,
      fat: (first.per.fat / grams) * 100,
      kcal: first.per.kcal === null || first.per.kcal === undefined ? null : (first.per.kcal / grams) * 100,
    });
    if (isValidPer100(per100)) {
      return {
        ...common,
        amount_unit: 'g',
        estimated_grams: grams,
        grams_confidence: seen === null || grams > foodGrams + 0.05 ? 'low' : (it.grams_confidence ?? 'medium'),
        per_100g: per100,
        serving: null,
        label: null,
        nutrition: itemNutrition(grams, per100),
      };
    }
  }
  if (first.grams !== null && first.per_100g) {
    return {
      ...common,
      amount_unit: 'g',
      estimated_grams: first.grams,
      grams_confidence: 'high',
      per_100g: first.per_100g,
      serving: null,
      label: resolved.view,
      nutrition: itemNutrition(first.grams, first.per_100g),
    };
  }
  return {
    ...common,
    amount_unit: 'serving',
    estimated_grams: null,
    grams_confidence: 'high',
    per_100g: { carbs: 0, protein: 0, fat: 0 },
    serving: { name: first.name, count: 1, per: first.per },
    label: resolved.view,
    nutrition: servingNutrition(1, first.per),
  };
}

/** 개수로 세어 먹는 음식이면 그 단위와 개수. 아니면 null */
export function pieceOf(item: Pick<AnalyzedItem, 'ai_raw'>): { unit: string; count: number } | null {
  const { unit, count, grams_each } = item.ai_raw as { unit?: unknown; count?: unknown; grams_each?: unknown };
  if (!(PIECE_UNITS as readonly unknown[]).includes(unit) || !fin(count) || !okGrams(grams_each)) return null;
  const n = round1(count);
  return n > 0 && n <= MAX_SERVINGS ? { unit: unit as string, count: n } : null;
}

/**
 * 개수로 세어 먹는 음식: 먹은 양을 "360g" 대신 "3조각"으로, 영양값을 100g당 대신 1개(1조각)의 값으로 바꾼다.
 * 1개의 값 = 100g당 값 × 1개의 무게. 분석이 모두 끝난 뒤에 한 번만 한다 (자료 찾기와 보정은 100g당 값으로 한다).
 * 영양성분을 읽은 음식은 개수를 곱해도 적힌 열량이 그대로일 때만 바꾼다.
 */
export function toPieces(item: AnalyzedItem): AnalyzedItem {
  const piece = pieceOf(item);
  if (!piece || item.amount_unit !== 'g' || item.label || item.estimated_grams === null || !item.nutrition) return item;
  const { unit, count } = piece;
  const grams = item.estimated_grams / count;
  const p = item.per_100g;
  const of = (v: number) => (v * grams) / 100;
  const known = p.kcal !== null && p.kcal !== undefined;
  const per = normalizePerServing({ carbs: of(p.carbs), protein: of(p.protein), fat: of(p.fat), ...(known ? { kcal: item.from_label ? item.nutrition.kcal / count : of(p.kcal!) } : {}) });
  const nutrition = servingNutrition(count, per);
  if (item.from_label && Math.round(nutrition.kcal) !== Math.round(item.nutrition.kcal)) return item;
  return { ...item, amount_unit: 'serving', estimated_grams: null, serving: { name: `1${unit}`, count, per, grams: round1(grams) }, nutrition };
}

/** 먹은 양을 전혀 알 수 없을 때 쓰는 1인분 (음식 자료에도 없고 AI 도 적지 않았을 때) */
const DEFAULT_SERVING_G: Record<Category, number> = {
  한식: 300, 중식: 350, 일식: 300, 양식: 300, 분식: 300, 아시안: 350, 패스트푸드: 200, '샐러드/건강식': 200, '디저트/간식': 80, 음료: 250, 기타: 150,
};

/** 규칙에 맞지 않는 응답을 고칠 수 있는 만큼 고친다 (validateFoodAnalysis 의 repair) */
function repaired(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { items?: unknown }).items)) return raw;
  const items = (raw as { items: unknown[] }).items.flatMap((x) => {
    const it = rawItemSchema.safeParse(x);
    if (!it.success || !shortName(it.data.name)) return [];
    const { per_100g: per, estimated_grams: grams, ...rest } = it.data;
    if (!per && !(rest.from_label && rest.label)) return [];
    let fixed = per ?? null;
    if (per) {
      const m = { carbs: Math.max(0, per.carbs), protein: Math.max(0, per.protein), fat: Math.max(0, per.fat) };
      const sum = m.carbs + m.protein + m.fat;
      const f = sum > 100 ? 100 / sum : 1;
      // 0.1 단위로 내린다 → 반올림으로 다시 100 을 넘지 않는다
      const cut = (v: number) => Math.floor(v * f * 10 + 1e-9) / 10;
      fixed = f < 1 ? { carbs: cut(m.carbs), protein: cut(m.protein), fat: cut(m.fat) } : m;
    }
    return [{ ...rest, per_100g: fixed, estimated_grams: fin(grams) && grams > 0 ? grams : null }];
  });
  const is_food = (raw as { is_food?: unknown }).is_food === false && items.length === 0 ? false : true;
  return items.length === 0 && is_food ? null : { ...raw, is_food, items };
}

/**
 * 스키마 + 값 범위 검증.
 *  - 실패(= 다시 시킨다): 구조 불일치, 음식 항목의 100g당 값이 음수이거나 탄+단+지 > 100, 빈 이름
 *  - 정규화: 이름 15자, 모르는 카테고리 → 기타, 0.1 단위 반올림, 개수 × 1개 무게, 영양성분은 적힌 숫자로 서버가 계산
 *
 * repair: 다시 시켜도 규칙에 맞지 않을 때. 한 항목의 실수로 전체를 버리지 않고, 고칠 수 있는 것은 고치고 쓸 수 없는 항목만 뺀다
 * (탄+단+지 > 100 → 비율을 지켜 100 으로 줄임, 음수 → 0, 이름·영양값이 없는 항목 → 뺌). 남는 항목이 없으면 실패다.
 */
export function validateFoodAnalysis(raw: unknown, opts: { repair?: boolean } = {}): ValidationResult {
  const parsed = rawResponseSchema.safeParse(opts.repair ? repaired(raw) : raw);
  if (!parsed.success) return { ok: false, reason: 'schema' };
  const data = parsed.data;
  const asType = (t: string | null | undefined): ImageType =>
    (IMAGE_TYPES as readonly string[]).includes(t ?? '') ? (t as ImageType) : data.is_food ? 'food' : 'none';
  const imageTypes = data.image_types?.length ? data.image_types.slice(0, 2).map(asType) : [asType(data.image_type)];
  if (!data.is_food) return { ok: true, value: { is_food: false, image_types: imageTypes, items: [] } };
  // 음식이 찍힌 사진이 있는가: 있으면 영양성분을 읽은 항목의 먹은 양을 사진에서 추정할 수 있다
  const foodPhoto = imageTypes.some((t) => t === 'food' || t === 'mixed');

  const items: AnalyzedItem[] = [];
  for (const it of data.items.slice(0, MAX_ITEMS)) {
    if (it.from_label === true) {
      const item = labelItem(it, null, { db: null, verify: firstVerify(it.label) }, foodPhoto);
      if (item) {
        items.push(item);
        continue;
      }
      // 쓸 숫자가 없는 표: AI 가 적은 추정값이 있으면 음식으로 다루고, 없으면 그 항목은 버린다
      if (!it.per_100g) continue;
    }
    if (!it.per_100g) return { ok: false, reason: 'missing_per_100g' };
    const { carbs, protein, fat } = it.per_100g;
    if ([carbs, protein, fat].some((v) => !Number.isFinite(v) || v < 0)) return { ok: false, reason: 'negative_macro' };
    if (carbs + protein + fat > 100 + 1e-9) return { ok: false, reason: 'macro_sum_over_100' };
    if (fin(it.estimated_grams) && it.estimated_grams < 0) return { ok: false, reason: 'negative_grams' };
    const name = shortName(it.name);
    if (!name) return { ok: false, reason: 'empty_name' };

    // 개수로 센 음식은 개수 × 1개의 무게가 덩어리 추정보다 정확하다
    const counted = okGrams(it.count) && okGrams(it.grams_each) ? it.count * it.grams_each : null;
    let grams: number | null = counted ?? (fin(it.estimated_grams) ? it.estimated_grams : null);
    grams = grams !== null && grams > 0 && grams <= MAX_GRAMS ? Math.round(grams * 10) / 10 : null;
    const macros = normalizePer100(it.per_100g);
    const alcoholKcal = alcoholKcalPer100(macros, it.alcohol_abv);
    const per100: Per100g = alcoholKcal === null ? macros : { ...macros, kcal: alcoholKcal };
    const noteText = [it.note?.trim(), alcoholKcal === null ? null : `알코올 ${Math.round(it.alcohol_abv! * 10) / 10}% 의 열량 포함`].filter(Boolean).join(' · ');
    // 크기의 기준이 없었으면 모델의 자기 평가와 상관없이 낮게 본다
    const confidence = grams === null || !it.reference?.trim() ? 'low' : (it.grams_confidence ?? 'low');
    items.push({
      name,
      category: categoryOf(it.category),
      amount_unit: 'g',
      estimated_grams: grams,
      grams_confidence: confidence,
      per_100g: per100,
      serving: null,
      macros_estimated: false,
      note: noteText.slice(0, 200) || null,
      from_label: false,
      label: null,
      db: null,
      nutrition: itemNutrition(grams, per100),
      verify: null,
      ai_raw: it as unknown as Record<string, unknown>,
    });
  }
  const value: FoodAnalysis = { is_food: items.length > 0, image_types: imageTypes, items };
  applyListTotal(value, data.list_total ?? null);
  // 메뉴 목록의 "총 칼로리" 줄은 검산용이다: 줄마다 읽은 열량의 합과 같아야 한다.
  // 음식 사진과 함께 올렸으면 사진에 있는 줄만 골랐으므로 합계와 다른 것이 정상이다.
  const listed = items.filter((i) => i.from_label);
  if (!foodPhoto && fin(data.list_total_kcal) && listed.length > 1 && listed.length === items.length) {
    const sum = listed.reduce((s, i) => s + (i.nutrition?.kcal ?? 0), 0);
    const ok = Math.abs(sum - data.list_total_kcal) <= Math.max(1, listed.length * 0.5);
    for (const i of listed) i.verify = ok ? 'ok' : 'unresolved';
  }
  return { ok: true, value };
}

/**
 * 메뉴 목록(줄마다 열량만) + 영양소 상세(세트의 탄·단·지 합계) 2장: 합계를 항목들에 나눠 담는다.
 * 항목마다 추정한 탄·단·지의 몫대로 나누므로, 항목을 모두 더하면 화면에 적힌 합계가 된다.
 * 항목의 열량 합이 상세 화면의 열량과 맞을 때만 한다 (다른 세트의 화면이면 섞지 않는다).
 */
function applyListTotal(a: FoodAnalysis, total: z.infer<typeof rawColumnSchema>): void {
  // 목록에는 줄마다 열량만 있다. 모델이 합계를 줄마다 나눠 적어 왔더라도(계산한 값이다) 여기서 다시 나눈다 → 더하면 적힌 합계와 같다
  const targets = a.items.filter((i) => i.from_label && i.amount_unit === 'serving' && i.serving);
  if (!total || targets.length < 2 || targets.length !== a.items.length) return;
  if (![total.carbs_g, total.protein_g, total.fat_g].every((v) => fin(v) && v >= 0)) return;
  const kcalSum = targets.reduce((s, i) => s + (i.serving!.per.kcal ?? 0), 0);
  if (fin(total.kcal) && Math.abs(kcalSum - total.kcal) > Math.max(3, total.kcal * 0.02)) return;
  // 두 가지를 함께 맞춘다: 탄·단·지마다 더하면 적힌 합계, 줄마다 4·탄 + 4·단 + 9·지 = 그 줄의 열량
  const fitted = fitToTotals(
    targets.map((i) => ({ kcal: i.serving!.per.kcal ?? 0, prior: i.serving!.per })),
    { carbs: total.carbs_g as number, protein: total.protein_g as number, fat: total.fat_g as number },
  );
  targets.forEach((i, idx) => {
    i.serving!.per = { ...i.serving!.per, ...fitted[idx]! };
  });
  for (const i of targets) {
    i.nutrition = servingNutrition(i.serving!.count, i.serving!.per);
    // 음식마다의 몫은 추정이다 (적힌 것은 합계뿐)
    i.macros_estimated = true;
    if (i.label) i.label = { macros_estimated: true, options: i.label.options.map((o, idx) => (idx === 0 ? { ...o, per: i.serving!.per } : o)) };
    i.ai_raw = { ...i.ai_raw, list_total: total };
  }
}

/**
 * 음식 자료를 찾은 뒤에 합계를 한 번 더 맞춘다: 자료에서 찾은 음식은 탄·단·지의 비율이 바뀌었으므로,
 * 그 비율을 몫으로 삼아 다시 나눈다 (자료의 비율이 반영되면서도 더하면 적힌 합계와 같다).
 */
function reapplyListTotal(items: AnalyzedItem[]): void {
  const total = items[0]?.ai_raw.list_total as z.infer<typeof rawColumnSchema> | undefined;
  if (total) applyListTotal({ is_food: true, image_types: [], items }, total);
}

/** 저장할 때 음식에 붙여 두는 AI 원본: 이름·먹은 양·읽은 숫자·자료·검증 상태만 (그 밖의 것은 남기지 않는다) */
export function slimAiRaw(item: AnalyzedItem): Record<string, unknown> {
  const raw = item.ai_raw as { name?: unknown; estimated_grams?: unknown; label?: unknown; food_db?: unknown; visible?: unknown; remembered?: unknown; official?: unknown };
  const shown = item.serving?.per ?? item.per_100g;
  return {
    name: typeof raw.name === 'string' ? raw.name.slice(0, 40) : item.name,
    estimated_grams: fin(raw.estimated_grams) ? raw.estimated_grams : null,
    label: raw.label ?? null,
    food_db: raw.food_db ?? null,
    verify: item.verify,
    // 다음에 같은 음식을 알아볼 때 쓴다 (foodMemory): 보이던 재료, 화면에 보여 준 값(사용자가 고쳤는지 견준다)
    visible: cleanVisible(raw.visible),
    shown: { carbs: shown.carbs, protein: shown.protein, fat: shown.fat, kcal: shown.kcal ?? null },
    ...(typeof raw.remembered === 'string' ? { remembered: raw.remembered } : {}),
    ...(raw.official ? { official: raw.official } : {}),
  };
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

// -----------------------------------------------------------------------------
// 음식 자료(식약처)에서 찾아 넣는다: 음식 사진의 100g당 값, 열량만 적힌 줄의 탄·단·지 비율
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
          k: { type: 'INTEGER', nullable: true, description: '같은 음식(need 가 closest 면 가장 가까운 음식)인 후보의 번호. 없으면 null' },
          est: {
            type: 'OBJECT',
            nullable: true,
            description: '후보의 값을 기준으로 추정한 그 음식의 100g당 탄수화물·단백질·지방 g',
            properties: { carbs: { type: 'NUMBER' }, protein: { type: 'NUMBER' }, fat: { type: 'NUMBER' } },
            required: ['carbs', 'protein', 'fat'],
            propertyOrdering: ['carbs', 'protein', 'fat'],
          },
        },
        required: ['i', 'k', 'est'],
        propertyOrdering: ['i', 'k', 'est'],
      },
    },
  },
  required: ['picks'],
} as const;

const matchSchema = z.object({
  picks: z.array(
    z.object({
      i: z.number().int(),
      k: z.number().int().nullable(),
      est: z.object({ carbs: z.number(), protein: z.number(), fat: z.number() }).nullable().optional(),
    }),
  ),
});

/** AI 가 본 먹은 양이 자료의 1인분에서 이만큼 벗어나면 1인분 쪽으로 당긴다 (사진만으로는 무게가 크게 틀릴 수 있다) */
const SERVING_RANGE = { min: 0.4, max: 2.0 } as const;

/** 열량이 탄·단·지에서 오는 몫 (합 1). 열량이 없으면 null */
const energyShare = (m: { carbs: number; protein: number; fat: number }): [number, number, number] | null => {
  const k = macroKcal(m);
  return k > 0 ? [(m.carbs * 4) / k, (m.protein * 4) / k, (m.fat * 9) / k] : null;
};

/**
 * "비슷한 이름"으로 고른 자료가 정말 그 음식인지, AI 가 사진을 보고 적은 100g당 값과 견줘 본다.
 * 열량이 탄·단·지에서 오는 몫이 30% 넘게 옮겨 가 있거나 100g당 열량이 1.8배 넘게 다르면 다른 음식이다 → 자료를 쓰지 않는다.
 * (실제로 있었던 일: 양갈비구이 → "양갈비 스테이크 세트"에 맞춰져 탄수화물이 46g 으로 나왔다)
 */
export function plausibleMatch(own: Per100g | null, entry: FoodDbEntry, ratioOnly: boolean): boolean {
  const a = own ? energyShare(own) : null;
  const b = energyShare(entry);
  if (!own || !a || !b) return true;
  const moved = a.reduce((s, v, i) => s + Math.abs(v - b[i]!), 0) / 2;
  if (moved > 0.3) return false;
  const density = entry.kcal / macroKcal(own);
  return ratioOnly || (density <= 1.8 && density >= 1 / 1.8);
}

/** 웹에서 찾는 데 쓰는 시간 (가운데 값 13초, 느릴 때 23초) */
const WEB_DEADLINE_MS = 25_000;

/** 쓸 수 있는 100g당 추정인지 (음수·100g 초과·전부 0 이면 아니다) */
const usable = (m: Macros | null | undefined): m is Macros =>
  !!m && [m.carbs, m.protein, m.fat].every((v) => fin(v) && v >= 0) && m.carbs + m.protein + m.fat <= 100 + 1e-9 && macroKcal(m) > 0;

/**
 * AI 의 100g당 추정: 사진을 보고 적은 값(own)과 자료를 참고해 따로 적은 값(est)을 평균하고, 음식 종류별 치우침을 바로잡는다.
 * 서로 다른 방법으로 한 추정이라 틀리는 방향이 달라서, 평균이 어느 한쪽보다 낫다 (docs/DECISIONS.md 34).
 * 물·차처럼 열량이 거의 없는 것은 그대로 둔다.
 */
function aiPer100(item: AnalyzedItem, est: Macros | null): Macros | null {
  const own = rawPer100Of(item.ai_raw as unknown as RawItem);
  const both = usable(own) && usable(est);
  const m = both ? meanOf(own, est) : usable(own) ? own : usable(est) ? est : null;
  return m && macroKcal(m) >= 10 ? unbias(m, [item.name, genericOf(item)], both ? 'mean' : 'one', biasFamily(String(item.ai_raw.model ?? ''))) : m;
}

/**
 * 자료의 100g당 값.
 *  - 같은 이름의 실측값: 그대로 쓴다.
 *  - 재료량으로 계산한 값이거나 "비슷한 이름"으로 고른 것: AI 의 추정과 반씩 섞는다.
 */
function dbPer100(entry: FoodDbEntry, ai: Macros | null, matched: FoodDbRef['matched']): Per100g {
  const db = { carbs: entry.carbs, protein: entry.protein, fat: entry.fat, kcal: entry.kcal };
  if (!ai || macroKcal(ai) <= 0 || (matched === 'name' && !/계산/.test(entry.origin))) return normalizePer100(db);
  return normalizePer100({ ...meanOf(db, ai), kcal: (db.kcal + macroKcal(ai)) / 2 });
}

/** 자료에 없는 음식 사진의 항목: AI 의 추정(평균·보정)으로 바꾼다 */
function withAiPer100(item: AnalyzedItem, est: Macros | null): AnalyzedItem {
  if (item.from_label || item.db || remembered(item)) return item;
  const own = rawPer100Of(item.ai_raw as unknown as RawItem);
  const ai = aiPer100(item, est);
  // 술처럼 탄·단·지 밖의 열량(알코올)이 있는 항목은 건드리지 않는다
  if (!ai || !own || macroKcal(own) < 10 || (item.per_100g.kcal ?? macroKcal(own)) > macroKcal(own) * 1.1) return item;
  const per100 = normalizePer100(ai);
  if (!isValidPer100(per100)) return item;
  return { ...item, per_100g: per100, nutrition: itemNutrition(item.estimated_grams, per100), ai_raw: { ...item.ai_raw, ...(est ? { est } : {}) } };
}

/**
 * 자료의 값을 항목에 넣는다.
 *  - 음식 사진: 100g당 값을 자료의 값으로 바꾼다. 먹은 양은 사진을 보고 추정한 값을 쓰되,
 *    자료의 1인분에서 크게 벗어나면 1인분 쪽으로 당기고(정확도 낮음), 추정하지 못했으면 1인분을 쓴다.
 *  - 열량만 적힌 줄: 탄·단·지를 자료의 비율로 다시 나눈다 (열량은 적힌 값 그대로).
 */
export function withFoodDb(item: AnalyzedItem, entry: FoodDbEntry, matched: FoodDbRef['matched'], est: Macros | null = null): AnalyzedItem {
  const ai = aiPer100(item, est);
  if (matched !== 'name' && !plausibleMatch(ai, entry, item.from_label)) return item;
  const per100 = dbPer100(entry, ai, matched);
  if (!isValidPer100(per100)) return item;
  const db: FoodDbRef = { name: entry.name, origin: entry.origin, serving_g: entry.serving_g, matched };
  // 저장할 때 함께 남긴다: 어느 자료의 값을 썼는지
  const ai_raw = { ...item.ai_raw, food_db: { name: entry.name, origin: entry.origin, matched }, ...(est ? { est } : {}) };
  if (item.from_label) {
    const from: RatioSource = matched === 'closest' ? 'db_closest' : 'db';
    const again = labelItem(item.ai_raw as unknown as RawItem, per100, { db, verify: item.verify }, hasFoodPhoto(item), from);
    return again ? { ...again, ai_raw: { ...again.ai_raw, food_db: ai_raw.food_db } } : item;
  }
  let grams = item.estimated_grams;
  let confidence = item.grams_confidence;
  if (okGrams(entry.serving_g)) {
    if (grams === null) {
      grams = round1(entry.serving_g);
      confidence = 'low';
    } else if (!pieceOf(item) && (grams < entry.serving_g * SERVING_RANGE.min || grams > entry.serving_g * SERVING_RANGE.max)) {
      // 개수로 센 음식은 당기지 않는다: 만두 1개를 1인분(250g) 쪽으로 늘리면 1개의 값이 틀린다
      grams = round1(Math.min(entry.serving_g * SERVING_RANGE.max, Math.max(entry.serving_g * SERVING_RANGE.min, grams)));
      confidence = 'low';
    }
  }
  return {
    ...item,
    estimated_grams: grams,
    grams_confidence: confidence,
    per_100g: per100,
    // 술의 열량을 따로 더했다는 메모는 자료의 열량을 쓰면 맞지 않는다
    note: item.note?.replace(/(?:^| · )알코올 [\d.]+% 의 열량 포함$/, '') || null,
    db,
    nutrition: itemNutrition(grams, per100),
    ai_raw,
  };
}

const OFFICIAL_NAME_MAX = 24;
/** 사진에서 본 무게가 공식 무게와 이만큼 다르면 같은 분량이 아니다 (반만 남았거나, 크기가 다르다) */
const SAME_PORTION = { min: 0.45, max: 2.2 } as const;

/**
 * 공식 무게를 아는 메뉴의 먹은 양(g). 사진으로 어림한 무게 대신 공식 무게를 쓴다.
 *  - 개수로 센 음식: 개수 × 1개의 공식 무게.
 *  - 나머지(감자튀김, 음료): 1회분의 공식 무게. 여러 개를 합쳐 적었으면 그 배수.
 *  - 공식 무게와 너무 다르면 사진에서 본 양 그대로 둔다.
 */
function officialGrams(item: AnalyzedItem, serving: number | null): number | null {
  const seen = item.estimated_grams;
  if (!okGrams(serving)) return seen;
  const count = pieceOf(item)?.count;
  if (seen === null) return round1(serving * (count ?? 1));
  const times = seen / (serving * (count ?? 1));
  if (times < SAME_PORTION.min || (count && times > SAME_PORTION.max)) return seen;
  return round1(serving * (count ?? (times < 1.75 ? 1 : Math.round(times))));
}

/**
 * 웹에서 찾은 값을 항목에 넣는다. 사진의 추정과 100g당 열량이 너무 다르면 다른 음식이다 → null (추정값을 쓴다).
 *  - 파는 메뉴: 열량·단백질·무게는 찾은 값 그대로. 업체가 적지 않은 탄수화물·지방은 남은 열량을 그 음식의 비율로 나눈 값.
 *  - 브랜드가 없는 음식(붕어빵): 가게마다 다르므로 찾은 것은 "일반적인 값"이다 → 사진의 추정과 반씩 섞는다 (무게와 100g당 값 모두).
 */
export function withWebFood(item: AnalyzedItem, food: WebFood, opts: { trust?: boolean; /** 이름을 그대로 둔다 (이름이 같아서 찾은 메뉴다) */ keepName?: boolean } = {}): AnalyzedItem | null {
  const own = rawPer100Of(item.ai_raw as unknown as RawItem);
  const abv = Number(item.ai_raw.alcohol_abv) || 0;
  const piece = pieceOf(item);
  const seen = item.estimated_grams;
  const typical = !food.brand && !food.official && !opts.trust;
  let grams = officialGrams(item, food.serving_g);
  if (typical && piece && seen !== null && okGrams(food.serving_g) && grams !== seen) grams = round1(Math.sqrt((seen / piece.count) * food.serving_g) * piece.count);
  // 1회분의 무게를 모르면 사진에서 본 1회분(1개)의 무게로 나눈다
  const basis = food.serving_g ?? (grams === null ? null : grams / (piece?.count ?? 1));
  if (!basis) return null;
  const density = (food.kcal / basis) * 100;
  const ownDensity = own ? macroKcal(own) : 0;
  if (!opts.trust && !abv && ownDensity > 0 && Math.max(density, ownDensity) > 40 && (density / ownDensity > 2.5 || density / ownDensity < 0.4)) return null;
  const of100 = (v: number) => (v / basis) * 100;
  // 술은 알코올의 열량이 들어 있다 → 남은 열량을 탄수화물·지방으로 나누지 않는다
  const macros = abv > 0 && own ? { carbs: food.carbs === null ? own.carbs : of100(food.carbs), protein: food.protein === null ? own.protein : of100(food.protein), fat: food.fat === null ? own.fat : of100(food.fat) } : null;
  const filled = macros ?? (({ carbs, protein, fat }) => ({ carbs: of100(carbs), protein: of100(protein), fat: of100(fat) }))(completeMacros(food, own ?? food.guess));
  const per100 = normalizePer100(typical && own ? { ...meanOf(filled, own), kcal: (density + ownDensity) / 2 } : { ...filled, kcal: density });
  if (!isValidPer100(per100)) return null;
  const named = !typical && !opts.keepName && food.menu.length <= OFFICIAL_NAME_MAX ? food.menu : item.name;
  return {
    ...item,
    // 찾은 메뉴가 무엇인지 보이게 정식 이름으로 적는다
    name: named,
    estimated_grams: grams,
    grams_confidence: typical || grams === seen ? item.grams_confidence : 'high',
    per_100g: per100,
    // 이름이나 값을 어림했다는 메모는 공식 값을 쓰면 맞지 않는다
    note: !typical && /추정/.test(item.note ?? '') ? null : item.note?.replace(/(?:^| · )알코올 [\d.]+% 의 열량 포함$/, '') || null,
    db: null,
    // 일반적인 값과 섞은 것은 여전히 추정이다 → 화면에 공식 값이라고 적지 않는다
    official: typical ? null : { brand: food.brand, menu: food.menu, official: food.official },
    nutrition: itemNutrition(grams, per100),
    ai_raw: { ...item.ai_raw, official: { brand: food.brand, menu: food.menu, official: food.official, url: food.url, ...(typical ? { typical: true } : {}) } },
  };
}

/** 사진에서 본 1개(1잔)의 양 g. 모르면 null */
const eachGrams = (item: AnalyzedItem): number | null => (item.estimated_grams === null ? null : item.estimated_grams / (pieceOf(item)?.count ?? 1));

/**
 * 업체의 메뉴(식약처 자료)를 공식 값의 꼴로 바꾼다: 100g당 값 × 1개의 무게.
 * 1개의 무게가 자료에 없으면 사진에서 본 양으로 계산한다 (each). 그것도 모르면 null.
 */
export function menuFood(menu: BrandMenu, each: number | null): WebFood | null {
  const size = menu.size ?? each;
  if (!size || size <= 0) return null;
  const of = (v: number | null) => (v === null ? null : (v * size) / 100);
  return { brand: menu.maker, menu: menu.name, official: true, serving_g: menu.size, kcal: (menu.kcal * size) / 100, carbs: of(menu.carbs), protein: of(menu.protein), fat: of(menu.fat), sugar: of(menu.sugar), sat: null, guess: null, url: MFDS_SOURCE_URL };
}

/** 브랜드를 알아본 음식에 그 업체 메뉴의 값을 넣는다. 사진의 추정과 너무 다르면(다른 메뉴다) null */
export function withBrandMenu(item: AnalyzedItem, menu: BrandMenu, opts: { trust?: boolean; keepName?: boolean } = {}): AnalyzedItem | null {
  const food = menuFood(menu, eachGrams(item));
  return food ? withWebFood(item, food, opts) : null;
}

const BRAND_PICK_SCHEMA = {
  type: 'OBJECT',
  properties: {
    picks: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { i: { type: 'INTEGER', description: '항목 번호' }, k: { type: 'INTEGER', nullable: true, description: '같은 메뉴인 후보의 번호. 없으면 null' } },
        required: ['i', 'k'],
        propertyOrdering: ['i', 'k'],
      },
    },
  },
  required: ['picks'],
} as const;
const brandPickSchema = z.object({ picks: z.array(z.object({ i: z.number().int(), k: z.number().int().nullable() })) });

interface MenuPending {
  i: number;
  candidates: BrandMenu[];
}

/**
 * 브랜드를 알아본 항목을 그 업체의 메뉴 목록과 맞춘다 (AI 를 부르지 않는다).
 *  - exact: 이름이 같은 메뉴를 찾아 값을 넣은 항목
 *  - pending: 같은 이름은 없고 비슷한 메뉴만 있는 항목 → pickBrandMenus 가 AI 에게 고르게 한다
 * 영양성분을 읽은 항목(적힌 숫자가 정답이다)과 기억한 음식은 건드리지 않는다.
 */
export function matchBrandMenus(items: AnalyzedItem[], menus: BrandMenus | null): { exact: Map<number, AnalyzedItem>; pending: MenuPending[] } {
  const exact = new Map<number, AnalyzedItem>();
  const pending: MenuPending[] = [];
  if (!menus || menus.size === 0) return { exact, pending };
  items.forEach((item, i) => {
    if (item.from_label || remembered(item) || item.amount_unit !== 'g') return;
    const { brand, menu } = item.ai_raw as { brand?: unknown; menu?: unknown };
    if (typeof brand !== 'string' || brand.trim().length < 2) return;
    const texts = [menu, item.name].filter((t): t is string => typeof t === 'string' && t.trim().length >= 2);
    const found = menus.find({ brand, texts, grams: eachGrams(item) });
    const filled = found.exact ? withBrandMenu(item, found.exact, { keepName: true }) : null;
    if (filled) exact.set(i, filled);
    else if (found.candidates.length > 0) pending.push({ i, candidates: found.candidates });
  });
  return { exact, pending };
}

/**
 * 비슷한 메뉴 가운데 같은 메뉴를 AI 에게 고르게 한다 (글자만 보내는 가벼운 요청 한 번).
 * AI 는 후보 번호만 답한다 — 값은 자료에서 오므로 지어낼 수 없다. 고르지 못하거나 실패하면 그 항목은 추정값 그대로다.
 */
export async function pickBrandMenus(
  items: AnalyzedItem[],
  pending: MenuPending[],
  deps: FoodAiDeps,
  remainingMs: number,
  run: Pick<FoodAnalysisRun, 'attempts' | 'tokensIn' | 'tokensOut'>,
  opts: { trust?: boolean } = {},
): Promise<Map<number, AnalyzedItem>> {
  const out = new Map<number, AnalyzedItem>();
  if (pending.length === 0 || remainingMs < 3_500) return out;
  try {
    const r = await askFood(
      {
        kind: 'analyze',
        priority: 'interactive',
        deadlineMs: Math.min(remainingMs - 500, 10_000),
        temperature: 0,
        systemPrompt: loadPrompt('brand_match'),
        parts: [
          {
            text: JSON.stringify({
              items: pending.map((p) => {
                const item = items[p.i]!;
                const { brand, menu } = item.ai_raw as { brand?: string | null; menu?: string | null };
                const each = eachGrams(item);
                return {
                  i: p.i,
                  brand,
                  menu: menu ?? null,
                  name: item.name,
                  note: item.note,
                  grams: each === null ? null : Math.round(each),
                  // size = 1개(1잔)의 무게 g·mL, kcal = 그 1개의 열량 (무게를 모르면 100g당)
                  candidates: p.candidates.map((c, k) => ({ k, name: c.name, size: c.size, kcal: Math.round((c.kcal * (c.size ?? 100)) / 100) })),
                };
              }),
            }),
          },
        ],
        responseSchema: BRAND_PICK_SCHEMA as unknown as Record<string, unknown>,
      },
      deps,
    );
    run.attempts += r.attempts;
    run.tokensIn = (run.tokensIn ?? 0) + (r.tokensIn ?? 0);
    run.tokensOut = (run.tokensOut ?? 0) + (r.tokensOut ?? 0);
    const parsed = brandPickSchema.safeParse(JSON.parse(r.text));
    if (!parsed.success) return out;
    for (const pick of parsed.data.picks) {
      const p = pending.find((x) => x.i === pick.i);
      const menu = p && pick.k !== null ? p.candidates[pick.k] : undefined;
      const filled = menu ? withBrandMenu(items[p!.i]!, menu, opts) : null;
      if (filled) out.set(p!.i, filled);
    }
  } catch (err) {
    // 고르기에 실패해도 분석 결과는 그대로 쓴다
    if (err instanceof GeminiError) run.attempts += err.attempts;
    else if (!(err instanceof SyntaxError)) throw err;
  }
  return out;
}

/** 열량이 이보다 적은 것(블랙커피, 물)은 찾지 않는다: 찾아도 달라지는 것이 없다 */
const WORTH_SEARCHING_KCAL = 30;
/** 브랜드를 모를 때 1개의 일반적인 값을 찾아볼 종류 (붕어빵, 호떡, 타코야끼) */
const STREET: ReadonlySet<Category> = new Set(['디저트/간식', '분식']);

/**
 * 웹에서 값을 찾아볼 항목인가.
 *  - menu: 파는 메뉴 — 브랜드를 알거나, 브랜드를 못 알아본 패스트푸드. 사진을 함께 보내 어느 메뉴인지부터 찾는다.
 *  - typical: 개수로 세는 간식·길거리 음식인데 음식 자료에 같은 이름이 없는 것. 이름으로 1개의 일반적인 값을 찾는다.
 * 영양성분을 읽은 항목(적힌 숫자가 정답이다)과 기억한 음식은 찾지 않는다.
 */
export function webNeed(item: AnalyzedItem, inDb: boolean): 'menu' | 'typical' | null {
  if (item.from_label || remembered(item) || (item.nutrition?.kcal ?? 999) < WORTH_SEARCHING_KCAL) return null;
  const { brand } = item.ai_raw as { brand?: unknown };
  if (typeof brand === 'string' && brand.trim().length >= 2) return 'menu';
  if (!pieceOf(item)) return null;
  if (item.category === '패스트푸드') return 'menu';
  return STREET.has(item.category) && !inDb ? 'typical' : null;
}

/** 먹은 양을 끝내 알 수 없는 음식 항목: 그 종류의 일반적인 1인분으로 채운다 (빈칸으로 두지 않는다) */
function fillMissingGrams(item: AnalyzedItem): AnalyzedItem {
  if (item.amount_unit !== 'g' || item.estimated_grams !== null) return item;
  const grams = DEFAULT_SERVING_G[item.category];
  return { ...item, estimated_grams: grams, grams_confidence: 'low', nutrition: itemNutrition(grams, item.per_100g) };
}

/** 기억한 값을 넣은 항목 (foodMemory): 다시 찾거나 보정하지 않는다 */
const remembered = (item: AnalyzedItem) => item.ai_raw.remembered !== undefined;
const needsDb = (item: AnalyzedItem) => !remembered(item) && (!item.from_label || item.macros_estimated);
/** 열량만 적힌 줄: 탄·단·지의 비율만 있으면 된다 (열량은 적힌 값). 같은 음식이 자료에 없으면 가장 가까운 음식이라도 찾는다 */
const needsRatioOnly = (item: AnalyzedItem) => item.from_label && item.macros_estimated;
/** AI 가 그 음식의 100g당 값을 적지 않아서 종류별 일반 비율로 나눠 둔 항목 → 더 찾아본다 */
const onCategoryRatio = (item: AnalyzedItem) => needsRatioOnly(item) && item.ai_raw.ratio_from === 'category';

/** AI 가 따로 추정해 준 100g당 값으로 열량만 적힌 줄을 다시 나눈다 */
function withAiRatio(item: AnalyzedItem, est: { carbs: number; protein: number; fat: number }): AnalyzedItem {
  if ([est.carbs, est.protein, est.fat].some((v) => !fin(v) || v < 0) || est.carbs + est.protein + est.fat > 100 + 1e-9 || macroKcal(est) <= 0) return item;
  return labelItem(item.ai_raw as unknown as RawItem, normalizePer100(est), { db: item.db, verify: item.verify }, hasFoodPhoto(item), 'ai') ?? item;
}
const genericOf = (item: AnalyzedItem): string | null => {
  const g = (item.ai_raw as { generic_name?: unknown }).generic_name;
  return typeof g === 'string' && g.trim() && g.trim() !== item.name ? shortName(g) : null;
};

/**
 * 파는 음식의 값을 웹에서 찾아 돌려준다 (찾은 항목만, 번호와 함께. null = 빼야 하는 항목). 실패하거나 시간이 모자라면 빈 목록 — 추정값이 그대로 남는다.
 * 찾는 동안 기다리지 않고 추정값을 먼저 볼 수 있다: 시작할 때 onSpare 로 알리고, hurry 신호가 오면 그만 찾는다 (앱의 "바로 보기").
 */
async function fillFromWeb(
  items: AnalyzedItem[],
  inDb: (i: number) => boolean,
  deps: WebDeps,
  remainingMs: number,
  run: Pick<FoodAnalysisRun, 'attempts' | 'tokensIn' | 'tokensOut'>,
  /** 식약처 자료에서 이미 그 메뉴의 값을 찾은 항목 (찾지 않는다) */
  skip: ReadonlySet<number> = new Set(),
): Promise<Array<[number, AnalyzedItem | null]>> {
  if (!deps.web || deps.hurry?.aborted) return [];
  const asks = { menu: [] as FactAsk[], typical: [] as FactAsk[] };
  items.forEach((item, i) => {
    const need = skip.has(i) ? null : webNeed(item, inDb(i));
    if (!need) return;
    const { brand, menu } = item.ai_raw as { brand?: string | null; menu?: string | null };
    const piece = pieceOf(item);
    const each = item.estimated_grams === null ? null : Math.round(item.estimated_grams / (piece?.count ?? 1));
    asks[need].push({ i, name: item.name, brand: need === 'menu' ? (brand ?? null) : null, menu: need === 'menu' ? (menu ?? null) : null, count: piece?.count ?? null, unit: piece?.unit ?? null, grams_each: each });
  });
  if (asks.menu.length + asks.typical.length === 0) return [];
  const deadline = Math.min(remainingMs - 1_000, WEB_DEADLINE_MS);
  const jobs = [asks.menu.length > 0 ? searchFacts(asks.menu, deps.images ?? [], deps, deadline, run) : null, asks.typical.length > 0 ? searchFacts(asks.typical, [], deps, deadline, run) : null];
  deps.onSpare?.();
  const hurried = new Promise<null>((resolve) => deps.hurry?.addEventListener('abort', () => resolve(null), { once: true }));
  const found = await Promise.all(jobs.map((j) => (j ? Promise.race([j, hurried]) : null)));
  const all = found.flatMap((m) => [...(m ?? [])]);
  const filled = all.flatMap(([i, food]): Array<[number, AnalyzedItem | null]> => {
    const next = food === 'part' ? null : withWebFood(items[i]!, food);
    return next ? [[i, next]] : [];
  });
  // 다른 메뉴의 공식 값에 이미 들어 있는 항목은 뺀다 (그 메뉴의 값을 실제로 넣었을 때만)
  return filled.length > 0 ? [...filled, ...all.filter(([, food]) => food === 'part').map(([i]): [number, null] => [i, null])] : [];
}

type WebDeps = FoodAiDeps & { /** 파는 음식의 값을 웹에서 찾는다 */ web?: boolean; images?: AnalysisImage[] };

/**
 * 음식 항목마다 자료에서 같은 음식을 찾는다.
 *  ① 이름이 같으면(띄어쓰기·낱말 순서·표기 차이는 무시) 바로 쓴다. 없으면 세부 종류("차돌짬뽕" → 짬뽕_차돌박이), 흔한 이름("짬뽕") 순으로 찾아 사진의 추정과 반씩 섞는다.
 *  ② 같은 이름이 없으면 비슷한 이름의 후보를 뽑아, 같은 음식이 있는지 AI 에게 고르게 한다 (글자만 보내는 가벼운 요청 한 번).
 *     AI 는 후보 번호만 답한다 — 영양값은 자료에서 오므로 지어낼 수 없다. 고르지 못하면 AI 추정값을 그대로 둔다.
 *  ③ 열량만 적힌 줄(메뉴별 칼로리)은 탄·단·지의 "비율"만 있으면 된다 → 같은 음식이 없으면 주재료·조리법이 가장 가까운 후보를 고르게 하고,
 *     그것도 없으면 그 음식의 일반적인 100g당 값을 추정하게 한다. 끝내 없으면 종류별 일반 비율이 남는다.
 *     어느 경우든 열량은 적힌 값이고, 탄·단·지는 kcal = 4·탄 + 4·단 + 9·지 가 되게 나눈다.
 * 영양성분에 탄·단·지까지 적혀 있던 항목은 건드리지 않는다.
 *
 * 브랜드를 알아본 음식은 먼저 그 업체의 메뉴 목록(자료의 프랜차이즈 메뉴)에서 같은 메뉴를 찾는다 (matchBrandMenus). 찾으면 그 값이 먼저다:
 * 무게와 열량을 어림하지 않고 업체가 낸 1개의 무게와 값을 쓴다.
 * 웹에서 찾기(fillFromWeb)는 설정으로 켰을 때만, 자료에서 찾지 못한 파는 음식에 쓴다.
 */
export async function fillFromFoodDb(
  items: AnalyzedItem[],
  db: FoodDb,
  deps: WebDeps,
  remainingMs: number,
  run: Pick<FoodAnalysisRun, 'attempts' | 'tokensIn' | 'tokensOut'>,
): Promise<AnalyzedItem[]> {
  const out = [...items];
  const brand = matchBrandMenus(items, db.menus);
  for (const [i, item] of brand.exact) out[i] = item;
  // 비슷한 메뉴 고르기와 웹에서 찾기는 아래의 자료 맞추기와 함께 시작하고, 끝에서 기다려 넣는다
  const fromMenus = pickBrandMenus(items, brand.pending, deps, remainingMs, run);
  const fromWeb = fillFromWeb(items, (i) => db.findExact(items[i]!.name) !== null, deps, remainingMs, run, new Set(brand.exact.keys()));
  const pending: Array<{ i: number; candidates: FoodDbEntry[] }> = [];
  out.forEach((item, i) => {
    if (brand.exact.has(i) || !needsDb(item)) return;
    const generic = genericOf(item);
    const exact = db.findExact(item.name);
    if (exact) {
      out[i] = withFoodDb(item, exact, 'name');
      return;
    }
    // "차돌짬뽕": 자료의 세부 종류(짬뽕_차돌박이) → 흔한 이름(짬뽕). 어느 쪽이든 같은 음식은 아니므로 사진의 추정과 반씩 섞는다
    const near = generic ? (db.findVariant(item.name, generic) ?? db.findExact(generic)) : null;
    const mixed = near ? withFoodDb(item, near, 'similar') : item;
    if (mixed.db) {
      out[i] = mixed;
      return;
    }
    const seen = new Set<string>();
    const candidates = [...db.candidates(item.name, 6), ...(generic ? db.candidates(generic, 6) : [])].filter((c) => !seen.has(c.name) && seen.add(c.name)).slice(0, 8);
    // 후보가 하나도 없어도 물어본다: 따로 한 추정을 사진의 추정과 평균한다
    pending.push({ i, candidates });
  });
  // 따로 물어볼 시간이 없거나 실패하면 사진의 추정만으로 치우침을 바로잡는다
  const finish = async () => {
    const drop = new Set<number>();
    for (const [i, item] of await fromWeb) {
      if (item) out[i] = item;
      else drop.add(i);
    }
    // 업체의 메뉴 목록에서 고른 값이 웹에서 찾은 값보다 먼저다
    for (const [i, item] of await fromMenus) {
      out[i] = item;
      drop.delete(i);
    }
    return out.filter((_, i) => !drop.has(i)).map((item) => fillMissingGrams(item.ai_raw.official || item.ai_raw.est !== undefined ? item : withAiPer100(item, null)));
  };
  if (pending.length === 0 || remainingMs < 3_500) return finish();

  try {
    const r = await askFood(
      {
        kind: 'analyze',
        priority: 'interactive',
        deadlineMs: Math.min(remainingMs - 500, 12_000),
        temperature: 0,
        systemPrompt: loadPrompt('food_match'),
        parts: [
          {
            text: JSON.stringify({
              items: pending.map((p) => ({
                i: p.i,
                name: out[p.i]!.name,
                generic_name: genericOf(out[p.i]!),
                category: out[p.i]!.category,
                note: out[p.i]!.note,
                // same = 같은 음식일 때만 고른다 (자료의 값으로 바꾼다) / closest = 가장 가까운 음식이라도 고른다 (비율만 쓴다)
                need: needsRatioOnly(out[p.i]!) ? 'closest' : 'same',
                // measured = 실험실에서 잰 값. 값은 100g당
                candidates: p.candidates.map((c, k) => ({ k, name: c.name, group: c.group, measured: !/계산/.test(c.origin), kcal: c.kcal, carbs: c.carbs, protein: c.protein, fat: c.fat })),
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
    if (parsed.success) {
      for (const pick of parsed.data.picks) {
        const p = pending.find((x) => x.i === pick.i);
        if (!p) continue;
        const item = out[p.i]!;
        const entry = pick.k !== null ? p.candidates[pick.k] : undefined;
        const est = usable(pick.est) ? { carbs: pick.est.carbs, protein: pick.est.protein, fat: pick.est.fat } : null;
        if (entry) out[p.i] = withFoodDb(item, entry, needsRatioOnly(item) ? 'closest' : 'similar', est);
        // 고르지 않았거나, 고른 자료가 사진의 음식과 너무 달라 쓰지 않았다
        if (out[p.i]!.db) continue;
        if (needsRatioOnly(item)) {
          const ai = est && (onCategoryRatio(item) ? est : aiPer100(item, est));
          if (ai) out[p.i] = withAiRatio(item, ai);
        } else out[p.i] = withAiPer100(item, est);
      }
    }
  } catch (err) {
    // 맞추기에 실패해도 분석 결과는 그대로 쓴다 (AI 추정값)
    if (err instanceof GeminiError) run.attempts += err.attempts;
    else if (!(err instanceof SyntaxError)) throw err;
  }
  return finish();
}

// -----------------------------------------------------------------------------
// 영양성분을 읽은 항목: 잘못 읽었을 수 있다는 신호
// -----------------------------------------------------------------------------
/** 사진이 여러 장일 때 그 항목의 영양성분이 있는 사진 (0 부터). 모르면 0 */
export function labelImageIndex(item: AnalyzedItem, imageCount: number): number {
  const raw = rawLabelOf(item);
  const from = fin(raw?.image) ? raw.image : fin(item.ai_raw.source_image) ? item.ai_raw.source_image : 1;
  const idx = from - 1;
  return idx >= 0 && idx < imageCount ? idx : 0;
}

/** 다시 확인해야 하는 항목과 그 이유 (서버 계산만으로 판단한다) */
export function riskyLabels(items: AnalyzedItem[]): Array<{ index: number; risks: string[]; bbox: [number, number, number, number] | null }> {
  const out: Array<{ index: number; risks: string[]; bbox: [number, number, number, number] | null }> = [];
  items.forEach((item, index) => {
    const raw = rawLabelOf(item);
    if (!item.from_label || !raw) return;
    const risks = labelRisks(raw);
    if (risks.length > 0) out.push({ index, risks, bbox: cleanBbox(raw.bbox) });
  });
  return out;
}

/** 다시 읽은 숫자(label)로 그 항목을 다시 계산한다. 이름·자료는 그대로 둔다 */
export function withLabel(item: AnalyzedItem, label: RawLabel, verify: VerifyStatus): AnalyzedItem {
  const raw = { ...(item.ai_raw as unknown as RawItem), label } as RawItem;
  // 열량만 적힌 줄이면 지금의 탄·단·지 비율(자료 또는 AI 추정)을 그대로 쓴다
  const now = item.serving?.per ?? item.per_100g;
  const ratio: Per100g | null = item.macros_estimated && now.carbs + now.protein + now.fat > 0 ? { carbs: now.carbs, protein: now.protein, fat: now.fat } : null;
  const again = labelItem(raw, ratio, { db: item.db, verify }, hasFoodPhoto(item));
  if (!again) return { ...item, verify };
  return toPieces({ ...again, ai_raw: { ...item.ai_raw, label } });
}

/** 다시 볼 때 쓰는 추론 수준 (지금보다 한 단계 위. 이미 가장 높으면 다시 보지 않는다) */
const DEEPER_THINKING: Record<string, string | undefined> = { minimal: 'low', low: 'medium', medium: 'high' };

export interface AnalysisImage {
  data: Buffer;
  mimeType: string;
}

/**
 * 사진 1~2장 분석 (DB 와 무관한 순수 실행부).
 *  - 키 풀 / 스트리밍 / failover / hedging 은 askFood(유료 모델 → Gemini)가 담당
 *  - 응답 JSON 이 스키마·값 범위 검증에 실패하면 다른 모델에게 1회 더 요청하고, 그래도 맞지 않으면 고칠 수 있는 만큼 고쳐 쓴다
 *  - 1장일 때의 요청은 2장 지원과 상관없이 같다 (2장 안내는 2장일 때만 붙는다)
 */
export async function runFoodAnalysis(
  images: AnalysisImage[],
  deps: FoodAiDeps & { deadlineMs?: number; /** 음식 자료. null 이면 찾지 않는다 (기본: 설정에 따라 식약처에서 받아 둔 자료) */ foodDb?: FoodDb | null; /** 파는 음식의 값을 웹에서 찾는가 (기본: 설정대로. 유료 모델이 없으면 찾지 않는다) */ web?: boolean; /** 이 사용자가 값을 정확히 아는 음식 (foodMemory) */ memory?: MemoryFood[] } = {},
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
  const memory = deps.memory ?? [];
  const parts = [
    { text: images.length > 1 ? USER_INSTRUCTION_TWO : USER_INSTRUCTION },
    ...images.slice(0, 2).map((img) => ({ inlineData: { mimeType: img.mimeType, data: img.data.toString('base64') } })),
    ...(memory.length > 0 ? [{ text: memoryPrompt(memory) }] : []),
  ];
  const started = Date.now();
  const deadlineAt = started + (deps.deadlineMs ?? config.gemini.timeoutMs);
  /** 아무것도 찾지 못한 사진을 한 번 더 살펴봤는지 (한 단계 더 깊이 추론하게 해서 한 번만) */
  let lookedAgain = false;
  const deeper = DEEPER_THINKING[config.gemini.photoThinkingLevel.toLowerCase()];
  /** 쓸 수는 있지만 더 나은 답을 찾아보려고 미뤄 둔 답: 아무것도 없다는 답, 규칙에 맞지 않는 답. 다시 보는 데 실패하면 이것을 쓴다 */
  let spare: { value: FoodAnalysis; model: string } | null = null;
  let lastModel: string | undefined;

  const settle = async (value: FoodAnalysis, usedModel: string) => {
    // 음식 사진이면 100g당 값을 AI 의 기억 대신 식약처 자료에서 찾아 넣는다 (못 찾은 음식은 AI 추정값 그대로)
    const foodDb = deps.foodDb === undefined ? (config.gemini.foodDbLookup ? getFoodDb() : null) : deps.foodDb;
    const known = recallFoods(value.items, memory).map((item) => ({ ...item, ai_raw: { ...item.ai_raw, model: usedModel } }));
    const items = foodDb ? await fillFromFoodDb(known, foodDb, { ...deps, web: deps.web ?? config.foodAi.webSearch, images }, deadlineAt - Date.now(), run) : known.map(fillMissingGrams);
    reapplyListTotal(items);
    run.result = { ...value, items: items.map(toPieces), model: usedModel };
    run.errorCode = null;
  };

  for (let i = 0; i < 2 && !run.result; i++) {
    const remaining = deadlineAt - Date.now();
    if (remaining < (deps.tuning?.minAttemptMs ?? 2_000) + 500) {
      run.errorCode ??= 'timeout';
      break;
    }
    try {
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
          responseSchema: (memory.length > 0 ? FOOD_RESPONSE_SCHEMA_WITH_MEMORY : FOOD_RESPONSE_SCHEMA) as unknown as Record<string, unknown>,
        },
        deps,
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
      // 아무것도 찾지 못했다(항목 0개): 어려운 사진일 수 있다 → 시간과 하루 예산이 남아 있으면 한 번만 더 본다
      if (v.ok && v.value.items.length === 0 && deeper && !lookedAgain && i === 0 && deadlineAt - Date.now() > 10_000 && foodAiHasRoom(deps)) {
        lookedAgain = true;
        spare = { value: v.value, model: r.model };
        continue;
      }
      if (v.ok) await settle(v.value, r.model);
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
  if (!run.result && spare && run.errorCode !== 'aborted') await settle(spare.value, spare.model);
  run.latencyMs = Date.now() - started;
  return run;
}
