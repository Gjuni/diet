import { z } from 'zod';
import { config } from '../config.js';
import { MAX_GRAMS, MAX_SERVINGS, itemNutrition, round1 } from '../lib/nutrition.js';
import type { Macros } from './dishBias.js';
import { askFood, foodAiHasRoom, paidModelsNow, vendorOf, type FoodAiDeps } from './foodAi.js';
import { pieceOf, type AnalysisImage, type AnalyzedItem, type ConfirmNote, type FoodAnalysisRun, type ImageType } from './foodAnalysis.js';
import { nameKey } from './foodDb.js';
import { GeminiError, loadPrompt } from './gemini.js';
import { cleanBbox, macroKcal } from './labelMath.js';

/**
 * 2단계 — 사진에서 찾은 음식을 한 번 더 확인한다 (검수).
 *
 *  1단계는 한 번에 여러 가지를 정한다(무엇이 있는지, 이름, 양, 영양값). 그러다 보면 빈 접시의 자국이나 보이지 않는 밥을 음식으로 적는 일이 있다.
 *  그래서 사진을 다시 보내, 이번에는 "적힌 음식이 정말 그 자리에 있는가, 그 이름이 맞는가, 양은 얼마인가"만 따로 보게 한다.
 *
 *  - 1단계의 이름과 위치만 알려 준다. 1단계가 추정한 양과 영양값은 보여 주지 않는다 → 양은 서로 모르는 채로 두 번 잰 값이 된다.
 *  - 답의 첫 칸(seen)에 그 자리에 실제로 보이는 것을, 다음 칸(fill)에 먹을 음식이 얼마나 남아 있는지를 먼저 적게 한다
 *    → 이름에 끌려가지 않고 본 것을 적은 다음에 판정한다. (flash-lite: fill 없이는 빈 접시를 4번 중 1번 음식으로 봤고, 넣은 뒤 6번 모두 맞았다)
 *  - 있다/자국뿐/없다 는 AI 가 사진에서 읽는 사실이고, 빼고 남기고 양을 정하는 일은 서버가 한다 (applyChecks).
 *  - 영양성분을 읽은 항목(표·화면·메뉴 목록)은 건드리지 않는다. 그쪽은 따로 검증한다 (verifyLabel.ts).
 *  - 시간이 모자라거나 실패하면 건너뛴다. 그때는 1단계의 결과가 그대로 쓰인다 (전보다 나빠지지 않는다).
 *
 *  Gemini 만 남았을 때: 사진 전용 모델(하루 한도가 작고 20초 넘게 걸린다)을 기다리지 않고 기본 모델에 바로 묻는다.
 *  측정(2026-12-18, flash-lite medium): 2~5.5초. 사진에 없는 음식 3개를 끼워 넣은 것을 6번 모두 걸러 냈고, 실제로 있는 음식(반찬·소스 포함) 40번의 판정에서
 *  뺀 것은 없었다. low 에서는 2번 중 1번 빈 접시를 음식으로 봤다. (사진 몇 장으로 잰 것이다. docs/DECISIONS.md 52)
 */
const num = (description: string) => ({ type: 'NUMBER', nullable: true, description }) as const;

const STATES = ['food', 'trace', 'absent'] as const;

const CONFIRM_SCHEMA = {
  type: 'OBJECT',
  properties: {
    checks: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          i: { type: 'INTEGER', description: '항목 번호' },
          // 판정보다 앞에 쓰게 한다: 본 것을 적고, 먹을 음식이 얼마나 남아 있는지를 수로 적은 다음에 판정한다
          seen: { type: 'STRING', description: '그 위치에서 실제로 보이는 것 (40자 이내)' },
          fill: {
            type: 'INTEGER',
            nullable: true,
            description: '그 자리에 먹을 음식이 남아 있는 정도 0~100. 먹을 만큼 있으면 30 이상(접시가 크거나 반찬처럼 양이 적어도), 그릇 없이 놓였거나 포장된 음식은 100, 다 먹고 자국만 남았으면 10 이하, 그 음식이 보이지 않으면 0',
          },
          state: { type: 'STRING', enum: [...STATES], description: 'food 먹을 만큼 담겨 있다 / trace 빈 그릇·자국뿐 / absent 보이지 않는다' },
          same: { type: 'BOOLEAN', description: '분석가의 이름이 그 음식을 부르는 말로 맞으면 true' },
          name: { type: 'STRING', nullable: true, description: 'same 이 false 일 때 사진에서 본 음식의 이름. 아니면 null' },
          count: num('개수로 세는 음식의 개수. 아니면 null'),
          grams_each: num('1개의 무게 g. 아니면 null'),
          grams: num('사진에 보이는 그 음식 전체의 무게 g. 음식이 없으면 null'),
          reference: { type: 'STRING', nullable: true, description: '크기의 기준으로 삼은 물체. 없으면 null' },
          per_100g: {
            type: 'OBJECT',
            nullable: true,
            description: '그 음식 100g당 탄수화물·단백질·지방 g. 음식이 없으면 null',
            properties: { carbs: { type: 'NUMBER' }, protein: { type: 'NUMBER' }, fat: { type: 'NUMBER' } },
            required: ['carbs', 'protein', 'fat'],
            propertyOrdering: ['carbs', 'protein', 'fat'],
          },
          // null 을 허용하지 않는다: 답을 건너뛰면 근거가 없다는 것과 구별되지 않아, 읽힌 브랜드가 지워진다
          brand_seen: { type: 'BOOLEAN', description: '브랜드의 근거(글자·로고·포장)가 사진에 보이면 true, 보이지 않으면 false. brand 가 없는 항목은 false' },
        },
        required: ['i', 'seen', 'fill', 'state', 'same', 'name', 'count', 'grams_each', 'grams', 'reference', 'per_100g', 'brand_seen'],
        propertyOrdering: ['i', 'seen', 'fill', 'state', 'same', 'name', 'count', 'grams_each', 'grams', 'reference', 'per_100g', 'brand_seen'],
      },
    },
  },
  required: ['checks'],
} as const;

const n = z.number().nullable().optional().catch(null);
const checkSchema = z.object({
  i: z.number().int(),
  fill: n,
  state: z.enum(STATES),
  same: z.boolean().nullable().optional().catch(null),
  name: z.string().nullable().optional().catch(null),
  count: n,
  grams_each: n,
  grams: n,
  per_100g: z.object({ carbs: z.number(), protein: z.number(), fat: z.number() }).nullable().optional().catch(null),
  brand_seen: z.boolean().nullable().optional().catch(null),
});
const answerSchema = z.object({ checks: z.array(z.unknown()) });

/** 다시 본 결과 (한 항목). 서버가 범위를 확인한 값만 담는다 */
export interface FoodCheck {
  state: (typeof STATES)[number];
  /** 먹을 음식이 남아 있다고 적은 정도 0~100 (자국만 남았으면 10 이하, 먹을 만큼 있으면 30 이상). 적지 않았으면 null */
  fill: number | null;
  /** 이름이 맞다고 봤는가. 판정하지 않았으면 null */
  same: boolean | null;
  /** 이름이 다르다고 봤을 때 그 음식의 이름 */
  name: string | null;
  count: number | null;
  /** 따로 잰 양 g (개수로 센 음식이면 개수 × 1개의 무게) */
  grams: number | null;
  /** 따로 본 100g당 값 */
  per100: Macros | null;
  /** 브랜드의 근거가 보이는가. 답하지 않았으면 null */
  brandSeen: boolean | null;
}

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const okGrams = (g: unknown): g is number => fin(g) && g > 0 && g <= MAX_GRAMS;
const okMacros = (m: Macros | null | undefined): m is Macros =>
  !!m && [m.carbs, m.protein, m.fat].every((v) => fin(v) && v >= 0) && m.carbs + m.protein + m.fat <= 100 + 1e-9 && macroKcal(m) > 0;

/** 먹을 음식이 이만큼도 남아 있지 않다고 적었으면 음식이 담긴 것이 아니다 (지시문: 다 먹고 자국만 남았으면 10 이하, 먹을 만큼 있으면 30 이상) */
const EMPTY_FILL = 10;

/** AI 의 답 → 항목 번호별 판정. 꼴이 맞지 않는 줄은 버린다 (그 항목은 확인하지 못한 것으로 남는다) */
export function parseChecks(raw: unknown): Map<number, FoodCheck> {
  const out = new Map<number, FoodCheck>();
  const answer = answerSchema.safeParse(raw);
  if (!answer.success) return out;
  for (const row of answer.data.checks) {
    const c = checkSchema.safeParse(row);
    if (!c.success || out.has(c.data.i)) continue;
    const d = c.data;
    // 남은 것이 거의 없다고 적어 놓고(10 이하) 음식이 있다고 한 답: 먼저 적은 관찰을 따른다 → 자국이다
    const state = d.state === 'food' && fin(d.fill) && d.fill <= EMPTY_FILL ? 'trace' : d.state;
    const food = state === 'food';
    // 반올림한 값으로 범위를 본다: 0.03 같은 값이 0 으로 남으면 양이 0g 인 항목이 된다
    const whole = (v: unknown) => (fin(v) && okGrams(round1(v)) ? round1(v) : null);
    const count = food && fin(d.count) && round1(d.count) > 0 && d.count <= MAX_SERVINGS ? round1(d.count) : null;
    const grams = !food ? null : ((count !== null && okGrams(d.grams_each) ? whole(count * d.grams_each) : null) ?? whole(d.grams));
    out.set(d.i, {
      state,
      fill: fin(d.fill) ? Math.min(100, Math.max(0, d.fill)) : null,
      same: food ? (d.same ?? null) : null,
      name: food && d.same === false ? d.name?.replace(/\s+/g, ' ').trim().slice(0, 15) || null : null,
      count,
      grams,
      per100: food && okMacros(d.per_100g) ? { carbs: d.per_100g.carbs, protein: d.per_100g.protein, fat: d.per_100g.fat } : null,
      brandSeen: d.brand_seen ?? null,
    });
  }
  return out;
}

/**
 * 두 번 잰 양이 near 배 안이면 "같게 봤다", far 배를 넘으면 "크게 다르게 봤다", apart 배를 넘으면 "서로 다른 것을 쟀다".
 * (2026-12-18 실제 사진 11개 음식: 대부분 1.25배 안. 벤치마크로 다시 맞춘다)
 */
const AGREE = { near: 1.25, far: 1.6, apart: 2.5 } as const;
const RANK = { low: 0, medium: 1, high: 2 } as const;
const LEVELS = ['low', 'medium', 'high'] as const;
type Confidence = AnalyzedItem['grams_confidence'];
const atMost = (c: Confidence, cap: Confidence): Confidence => LEVELS[Math.min(RANK[c], RANK[cap])]!;
const atLeast = (c: Confidence, floor: Confidence): Confidence => LEVELS[Math.max(RANK[c], RANK[floor])]!;

/** 어림한 무게에 어울리는 자릿수로 (980g, 45g, 7g): 소수점까지 적으면 잰 값처럼 보인다 */
const tidy = (g: number) => (g >= 200 ? Math.round(g / 10) * 10 : g >= 50 ? Math.round(g / 5) * 5 : Math.max(1, Math.round(g)));
/** 서로 모르는 채로 두 번 잰 양 → 하나로. 무게의 오차는 배수로 나므로 곱의 제곱근(기하평균)을 쓴다 */
const together = (a: number, b: number) => tidy(Math.sqrt(a * b));

/** 다시 보는 항목인가: 음식 사진에서 보고 g 으로 추정한 것. 영양성분을 읽은 항목, 표를 읽지 못해 추정으로 돌린 항목(표를 찍은 사진의 것이다), 제공량으로 적은 항목은 아니다 */
const reviewed = (item: AnalyzedItem) => !item.from_label && item.ai_raw.from_label !== true && item.amount_unit === 'g';

/** 두 상자가 겹치는 넓이 ÷ 작은 상자의 넓이 (0~1). 상자가 없으면 0 */
function overlap(a: unknown, b: unknown): number {
  const [p, q] = [cleanBbox(a), cleanBbox(b)];
  if (!p || !q) return 0;
  const w = Math.min(p[2], q[2]) - Math.max(p[0], q[0]);
  const h = Math.min(p[3], q[3]) - Math.max(p[1], q[1]);
  if (w <= 0 || h <= 0) return 0;
  const area = (r: [number, number, number, number]) => (r[2] - r[0]) * (r[3] - r[1]);
  return (w * h) / Math.min(area(p), area(q));
}
/** 두 항목의 위치가 이만큼 겹치면 같은 그릇을 가리킨 것이다 */
const SAME_PLACE = 0.5;

/** 1단계가 적은 브랜드 (견주기 좋게 다듬은 것). 없으면 null */
const brandOf = (item: AnalyzedItem): string | null => (typeof item.ai_raw.brand === 'string' && item.ai_raw.brand.trim() ? nameKey(item.ai_raw.brand) : null);

/** 있다고 확인한 항목: 양을 두 번 잰 값으로 정하고, 얼마나 믿을 만한지 다시 적는다 */
function confirmed(item: AnalyzedItem, c: FoodCheck, model: string, brands: Set<string>): AnalyzedItem {
  const first = item.estimated_grams;
  const piece = pieceOf(item);
  let grams = first;
  let confidence = item.grams_confidence;
  if (piece && c.count !== null && c.count !== piece.count) {
    // 개수를 다르게 셌다: 어느 쪽이 맞는지 서버는 알 수 없다 → 처음 센 개수를 두고 정확도를 낮춘다
    confidence = 'low';
  } else if (c.grams !== null) {
    if (first === null) {
      grams = c.grams;
      confidence = 'low';
    } else {
      const ratio = Math.max(first, c.grams) / Math.min(first, c.grams);
      if (ratio > AGREE.apart) {
        // 서로 다른 것을 잰 것이다 (그릇 하나와 여러 그릇, 건더기와 국물까지) → 섞지 않고 처음 본 양을 두되 낮음으로 적는다
        confidence = 'low';
      } else {
        grams = together(first, c.grams);
        // 비슷하게 봤을 때: 다른 회사의 모델이 그렇게 봤으면 기준 물체 없이 본 "낮음"을 "보통"으로 올린다. 같은 회사의 모델이 두 번 본 것으로는 올리지 않는다
        const other = vendorOf(String(item.ai_raw.model ?? '')) !== vendorOf(model);
        confidence = ratio <= AGREE.near ? (other ? atLeast(confidence, 'medium') : confidence) : ratio <= AGREE.far ? atMost(confidence, 'medium') : 'low';
      }
    }
  }
  // 무슨 음식인지가 엇갈렸으면 양이 맞아도 그 항목은 확실하지 않다
  if (c.same === false) confidence = 'low';
  const note: ConfirmNote = { model, same: c.same, name: c.name, grams: c.grams, per_100g: c.per100 };
  // 브랜드는 근거(글자·로고·포장)가 사진에 보인다고 확인됐을 때만 쓴다. 아니면 업체의 값을 찾지 않고 일반 음식으로 다룬다
  const brand = brandOf(item);
  const noBrand = brand !== null && !brands.has(brand) ? { brand: null, menu: null } : {};
  return { ...item, estimated_grams: grams, grams_confidence: confidence, nutrition: itemNutrition(grams, item.per_100g), ai_raw: { ...item.ai_raw, ...noBrand, confirm: note } };
}

/**
 * 다시 본 결과를 항목에 적용한다 (서버의 규칙. AI 는 사실만 답했다).
 *  - 보이지 않는다고 한 음식은 뺀다. 자국뿐이라고 한 음식은 자국만 남았다는 관찰(fill ≤ 10)이 함께 있을 때 뺀다 (판정만 있고 관찰이 없으면 정확도만 낮춘다).
 *  - 그 자리의 음식이 목록의 다른 항목이라고 한 것도 뺀다 (같은 음식을 두 번 적었다).
 *  - 있다고 한 음식은 양을 두 번 잰 값으로 정한다.
 *  - 답이 없는 항목(확인하지 못했다)과 다시 보지 않는 항목(영양성분을 읽은 것 등)은 그대로 둔다. 묻지 않은 번호에 대한 답은 쓰지 않는다.
 *  - 다시 본 것 가운데 양이 가장 많은 음식을 없다고 하면, 다시 본 쪽이 사진을 잘못 본 것이다 → 그 답 전체를 쓰지 않는다.
 *    아무것도 빼지 않고, 없다고 한 음식의 정확도만 낮춘다 (1단계만 한 것보다 나빠지지 않는다).
 */
export function applyChecks(items: AnalyzedItem[], checks: Map<number, FoodCheck>, model: string): AnalyzedItem[] {
  const checkOf = (item: AnalyzedItem, i: number) => {
    const c = reviewed(item) ? checks.get(i) : undefined;
    // 다른 음식이라고 해 놓고 같은 이름을 적은 답(실제로 있었다: "꽃게라면이 아니라 꽃게라면")은 같다고 본 것이다
    return c && c.same === false && c.name && nameKey(c.name) === nameKey(item.name) ? { ...c, same: true, name: null } : c;
  };
  /** 다시 본 쪽이 음식이 아니라고 했는가 / 그래서 뺄 것인가 */
  const denied = (item: AnalyzedItem, i: number) => (checkOf(item, i)?.state ?? 'food') !== 'food';
  const gone = (item: AnalyzedItem, i: number) => {
    const c = checkOf(item, i);
    return !!c && (c.state === 'absent' || (c.state === 'trace' && c.fill !== null && c.fill <= EMPTY_FILL));
  };
  const doubted = (item: AnalyzedItem) => ({ ...item, grams_confidence: 'low' as const });
  let main = -1;
  items.forEach((item, i) => {
    // 다시 본 항목 가운데서 고른다: 다시 보지 않은 항목이 가장 크면 그 항목에는 답이 없어 이 보호가 꺼진다
    if (!reviewed(item) || item.estimated_grams === null) return;
    if (main < 0 || item.estimated_grams > items[main]!.estimated_grams!) main = i;
  });
  if (main >= 0 && denied(items[main]!, main)) return items.map((item, i) => (denied(item, i) ? doubted(item) : item));
  // 그 자리에 있는 것은 다른 음식이라고 했는데, 그 음식이 목록의 다른 항목이다 → 같은 음식을 두 번 적은 것이다(없는 음식이 남의 그릇을 가리켰다) → 뺀다.
  // 이름이 똑같으면 그렇게 본다. 이름이 일부만 겹치면(알탕 ↔ 해물알탕) 같은 그릇을 가리킬 때만 그렇게 본다:
  // 김치찌개 옆의 김치, 된장찌개 옆의 된장처럼 이름만 겹치고 그릇이 다른 반찬은 다른 음식이다 → 남기고 정확도만 낮춘다
  const place = (item: AnalyzedItem) => (item.ai_raw as { where?: unknown }).where;
  const twice = (i: number, c: FoodCheck) => {
    const mine = c.same === false && c.name ? nameKey(c.name) : '';
    if (mine.length < 2) return false;
    return items.some((other, j) => {
      if (j === i || other.from_label || denied(other, j) || checkOf(other, j)?.same === false) return false;
      const theirs = nameKey(other.name);
      if (mine === theirs) return true;
      const partly = theirs.length >= 2 && (mine.includes(theirs) || theirs.includes(mine));
      return partly && items[i]!.ai_raw.source_image === other.ai_raw.source_image && overlap(place(items[i]!), place(other)) >= SAME_PLACE;
    });
  };
  // 근거가 보인다고 확인된 브랜드: 한 쟁반의 음식은 같은 매장의 것이다 → 컵이나 상자 하나에서 읽혔으면 그 브랜드를 적은 다른 음식에도 쓴다
  const brands = new Set(items.flatMap((item, i) => (checkOf(item, i)?.brandSeen === true ? [brandOf(item)].filter((b): b is string => b !== null) : [])));
  return items.flatMap((item, i) => {
    const c = checkOf(item, i);
    if (!c) return [item];
    if (c.state === 'food') return twice(i, c) ? [] : [confirmed(item, c, model, brands)];
    return gone(item, i) ? [] : [doubted(item)];
  });
}

/** 다시 볼 때 남겨 두는 시간: 그 뒤의 자료 찾기가 쓸 몫, 영양성분을 읽은 항목이 있으면 그 검증이 쓸 몫 */
const RESERVE_MS = { match: 4_000, label: 3_500 } as const;
/** 이보다 시간이 적으면 다시 보지 않는다: 답(가장 빠른 모델도 3~5.5초)을 받지 못하고 요청만 쓴다 */
const MIN_MS = 6_000;
const MAX_MS = 12_000;
const USER_INSTRUCTION = '첨부한 사진을 보고 아래 목록의 항목마다 확인해, 지정된 JSON 형식으로만 답하세요.';

/**
 * 사진을 다시 보고 항목을 확인한다. 음식 사진에서 추정한 항목이 없거나, 시간·예산이 모자라거나, 실패하면 items 를 그대로 돌려준다.
 * firstModel: 1단계를 답한 모델. 다른 유료 모델을 쓸 수 있으면 그 모델에게 묻는다 (같은 모델보다 틀리는 곳이 다르다).
 */
export async function confirmFoods(
  images: AnalysisImage[],
  items: AnalyzedItem[],
  deps: FoodAiDeps,
  opts: { remainingMs: number; firstModel: string; run: Pick<FoodAnalysisRun, 'attempts' | 'tokensIn' | 'tokensOut'>; /** 사진마다의 종류 (2장일 때 음식이 찍힌 사진만 다시 본다) */ imageTypes?: ImageType[] },
): Promise<AnalyzedItem[]> {
  // 음식 사진에서 보고 추정한 항목만 다시 본다
  const targets = items.map((item, i) => ({ item, i })).filter(({ item }) => reviewed(item));
  const budget = Math.min(opts.remainingMs - RESERVE_MS.match - (items.some((i) => i.from_label) ? RESERVE_MS.label : 0), MAX_MS);
  if (targets.length === 0 || budget < MIN_MS || deps.signal?.aborted || !foodAiHasRoom(deps)) return items;

  // 메뉴판·영양성분표만 찍힌 사진은 음식을 찾을 곳이 아니다 → 보내지 않는다. 다만 항목이 그 사진의 것이라고 적혀 있으면 보낸다 (1단계가 종류를 잘못 적었을 수 있다)
  const all = images.slice(0, 2).map((img, n) => ({ img, n: n + 1 }));
  const sourceOf = (item: AnalyzedItem) => (fin(item.ai_raw.source_image) && all.some(({ n }) => n === item.ai_raw.source_image) ? (item.ai_raw.source_image as number) : null);
  const noFood = (n: number) => ['label', 'nutrition_screen', 'menu_kcal'].includes(opts.imageTypes?.[n - 1] ?? '');
  const kept = all.filter(({ n }) => !noFood(n) || targets.some(({ item }) => sourceOf(item) === n));
  const sent = kept.length > 0 ? kept : all;
  /** 1단계가 적은 사진 번호 → 이번에 보내는 사진 가운데 몇 번째인지. 모르면(여러 장인데 적지 않았다) null = 모든 사진에서 찾는다 */
  const imageOf = (item: AnalyzedItem) => (sent.length === 1 ? 1 : sourceOf(item) === null ? null : sent.findIndex(({ n }) => n === sourceOf(item)) + 1);

  const paid = paidModelsNow(deps);
  // 예비 답·"바로 보기"는 1단계의 것이다. 이 요청에는 넘기지 않는다
  const { onSpare: _onSpare, hurry: _hurry, ...base } = deps;
  // 없어도 되는 요청이다: 쓸 키가 없으면 줄을 서지 않고 건너뛴다 (다른 사람의 1단계 요청을 막지 않는다)
  const rest = { ...base, tuning: { ...base.tuning, acquireWaitMs: 1_500 } };
  try {
    const r = await askFood(
      {
        kind: 'analyze',
        priority: 'interactive',
        deadlineMs: budget,
        temperature: 0,
        // Gemini: 사진 전용 모델을 기다리지 않고 기본 모델에 바로 묻되(photo 를 켜지 않는다), 추론 수준은 사진을 볼 때의 것을 쓴다
        thinkingLevel: config.gemini.photoThinkingLevel,
        ...(paid.length > 1 && paid.includes(opts.firstModel) ? { avoidModel: opts.firstModel } : {}),
        systemPrompt: loadPrompt('food_confirm'),
        parts: [
          { text: USER_INSTRUCTION },
          ...sent.map(({ img }) => ({ inlineData: { mimeType: img.mimeType, data: img.data.toString('base64') } })),
          {
            text: JSON.stringify({
              items: targets.map(({ item, i }) => {
                const raw = item.ai_raw as { where?: unknown; brand?: unknown };
                return { i, name: item.name, where: cleanBbox(raw.where), image: imageOf(item), brand: typeof raw.brand === 'string' && raw.brand.trim() ? raw.brand.trim() : null };
              }),
            }),
          },
        ],
        responseSchema: CONFIRM_SCHEMA as unknown as Record<string, unknown>,
      },
      rest,
    );
    opts.run.attempts += r.attempts;
    opts.run.tokensIn = (opts.run.tokensIn ?? 0) + (r.tokensIn ?? 0);
    opts.run.tokensOut = (opts.run.tokensOut ?? 0) + (r.tokensOut ?? 0);
    // 묻지 않은 번호에 대한 답은 applyChecks 가 쓰지 않는다 (다시 보는 항목의 답만 본다)
    const out = applyChecks(items, parseChecks(JSON.parse(r.text)), r.model);
    if (out.length < items.length) console.info(`[analysis] 다시 보기(${r.model}): ${items.length}개 중 ${items.length - out.length}개는 사진에 없어 뺐습니다.`);
    return out;
  } catch (err) {
    // 확인에 실패해도 분석 결과는 그대로 쓴다
    if (err instanceof GeminiError) opts.run.attempts += err.attempts;
    else if (!(err instanceof SyntaxError)) throw err;
    return items;
  }
}
