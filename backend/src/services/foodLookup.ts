import { z } from 'zod';
import type { BrandMenu } from './brandMenus.js';
import type { Macros } from './dishBias.js';
import { askFood, type FoodAiDeps } from './foodAi.js';
import { pickBrandMenus, toPieces, withBrandMenu, withFoodDb, withNameEstimate, type AnalyzedItem } from './foodAnalysis.js';
import { getFoodDb } from './foodData.js';
import { nameKey, type FoodDb, type FoodDbEntry } from './foodDb.js';
import { GeminiError, loadPrompt } from './gemini.js';
import { fetchMfds, mfdsConfigured, type MfdsDeps, type MfdsRow } from './mfdsApi.js';
import type { RunTally } from './officialFood.js';

/**
 * 이름으로 영양값 찾기: 사용자가 음식 이름을 적거나 고쳐 적었을 때("맥도날드 빅맥", "비비고 왕교자", "차돌짬뽕") 그 음식의 값을 채운다.
 * 사진에 포장이 없으면 어느 브랜드인지 알 수 없다 → 이름을 적으면 업체의 값을 찾는다. (docs/DECISIONS.md 49, 51)
 *   ① 전에 기록한 같은 이름의 음식이 있으면 그때의 값 그대로
 *   ② 브랜드로 시작하는 이름이면 그 업체의 메뉴 (받아 둔 식약처 자료)
 *   ③ 받아 둔 음식 자료에 똑같은 이름이 있으면 그 값
 *   ④ 똑같은 이름이 없으면 AI 에게 묻는다(글자만 보내는 요청 한 번): 자료에 같은 음식이 있는가, 제품 이름인가, 어림한 100g당 값과 1인분은 얼마인가
 *      - 자료에 같은 음식이 있으면 그 값을 어림과 반씩 섞는다 ("차돌짬뽕" → 짬뽕_차돌박이)
 *      - 제품 이름이면 식약처 API 에서 그 제품(가공식품)을 찾는다 — 33만 줄이라 받아 두지 않고 이때만 부른다 (8~12초)
 *      - 어디에도 없으면 어림한 값을 쓴다. 정확도는 낮음으로 적어 화면에 "AI 추정"으로 보인다
 * 음식이 아닌 이름이면 null.
 */
export interface LookupInput {
  name: string;
  /** 개수로 세고 있으면 그 단위와 개수 */
  unit?: string | null;
  count?: number | null;
  /** 지금의 먹은 양 전체 g (모르면 null) */
  grams?: number | null;
}

/** 식약처 API 를 기다리는 시간 (한 번에 1~11초 걸린다) */
const API_MS = 12_000;
const PICK_MS = 12_000;

// -----------------------------------------------------------------------------
// ④ 이름으로 어림하기
// -----------------------------------------------------------------------------
const GUESS_SCHEMA = {
  type: 'OBJECT',
  properties: {
    k: { type: 'INTEGER', nullable: true, description: '같은 음식인 후보의 번호. 없으면 null' },
    packaged: { type: 'BOOLEAN', description: '포장 제품이나 프랜차이즈 메뉴의 이름이면 true' },
    per_100g: {
      type: 'OBJECT',
      nullable: true,
      description: '그 음식 100g당 탄수화물·단백질·지방 g. 무슨 음식인지 알 수 없으면 null',
      properties: { carbs: { type: 'NUMBER' }, protein: { type: 'NUMBER' }, fat: { type: 'NUMBER' } },
      required: ['carbs', 'protein', 'fat'],
      propertyOrdering: ['carbs', 'protein', 'fat'],
    },
    serving_g: { type: 'NUMBER', nullable: true, description: '보통 한 번에 먹는 양의 무게 g' },
  },
  required: ['k', 'packaged', 'per_100g', 'serving_g'],
  propertyOrdering: ['k', 'packaged', 'per_100g', 'serving_g'],
} as const;
const guessSchema = z.object({
  k: z.number().int().nullable(),
  packaged: z.boolean().nullable().optional(),
  per_100g: z.object({ carbs: z.number(), protein: z.number(), fat: z.number() }).nullable(),
  serving_g: z.number().nullable(),
});

interface NameGuess {
  /** 자료에 있는 같은 음식 */
  entry: FoodDbEntry | null;
  packaged: boolean;
  /** 어림한 100g당 값. 쓸 수 없으면 null */
  per100: Macros | null;
  /** 어림한 1인분(1개)의 무게 g */
  serving: number | null;
}

/** 이름만 보고 AI 가 어림한다. 값은 서버가 범위를 검사한다. 실패하면 null */
async function guessByName(name: string, db: FoodDb, deps: FoodAiDeps, run: RunTally): Promise<NameGuess | null> {
  const candidates = db.candidates(name, 8);
  try {
    const r = await askFood(
      {
        kind: 'analyze',
        priority: 'interactive',
        deadlineMs: PICK_MS,
        temperature: 0,
        systemPrompt: loadPrompt('food_estimate'),
        parts: [{ text: JSON.stringify({ name, candidates: candidates.map((c, k) => ({ k, name: c.name, group: c.group, measured: !/계산/.test(c.origin), kcal: c.kcal, carbs: c.carbs, protein: c.protein, fat: c.fat })) }) }],
        responseSchema: GUESS_SCHEMA as unknown as Record<string, unknown>,
      },
      deps,
    );
    run.attempts += r.attempts;
    run.tokensIn = (run.tokensIn ?? 0) + (r.tokensIn ?? 0);
    run.tokensOut = (run.tokensOut ?? 0) + (r.tokensOut ?? 0);
    const p = guessSchema.safeParse(JSON.parse(r.text));
    if (!p.success) return null;
    const m = p.data.per_100g;
    const ok = !!m && [m.carbs, m.protein, m.fat].every((v) => Number.isFinite(v) && v >= 0) && m.carbs + m.protein + m.fat <= 100 && m.carbs * 4 + m.protein * 4 + m.fat * 9 > 0;
    const serving = p.data.serving_g;
    return {
      entry: p.data.k !== null ? (candidates[p.data.k] ?? null) : null,
      packaged: p.data.packaged === true,
      per100: ok ? m : null,
      serving: typeof serving === 'number' && serving > 0 && serving <= 3_000 ? Math.round(serving) : null,
    };
  } catch (err) {
    if (err instanceof GeminiError) run.attempts += err.attempts;
    else if (!(err instanceof SyntaxError)) throw err;
    return null;
  }
}

// -----------------------------------------------------------------------------
// ③ 제품 찾기
// -----------------------------------------------------------------------------
/** 업체 이름에서 회사 꼴을 나타내는 말을 뗀다: "(주)농심" → "농심", "씨제이제일제당㈜" → "씨제이제일제당" */
const makerName = (maker: string): string =>
  maker
    .replace(/\(주\)|㈜|주식회사|유한회사|농업회사법인|영농조합법인|\(유\)/g, ' ')
    .replace(/(?:[가-힣]{2})?\s*제?\s*\d*\s*공장$|[가-힣]+지점$/g, ' ')
    .replace(/\s+제?\s*\d+\s*$/, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * 제품 1회분의 무게. 식약처 자료의 "식품 중량"은 포장 전체다 (만두 한 봉지 1,050g).
 * 한 번에 먹는 포장(과자 한 봉지, 음료 한 병, 라면 한 개)은 포장 전체를, 여러 번 나눠 먹는 포장은 1회 섭취참고량을 쓴다.
 */
function productServing(r: MfdsRow): number | null {
  if (r.servingRef !== null && r.size !== null && r.size / r.servingRef >= 3) return r.servingRef;
  const size = r.size ?? r.servingRef;
  return size !== null && size !== 100 && size <= 1_000 ? size : null;
}

const usableRow = (r: MfdsRow): r is MfdsRow & { basis: 'g' | 'mL'; kcal: number } => r.basis !== null && r.kcal !== null && r.kcal >= 0 && r.kcal <= 950;
const toMenu = (r: MfdsRow & { basis: 'g' | 'mL'; kcal: number }): BrandMenu => ({
  maker: r.maker ? makerName(r.maker) || r.maker : '식약처',
  full: r.name,
  name: r.name,
  basis: r.basis,
  size: productServing(r),
  kcal: r.kcal,
  carbs: r.carbs,
  protein: r.protein,
  fat: r.fat,
  sugar: r.sugar,
});

const median = (list: number[]) => {
  const a = [...list].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m]! : (a[m - 1]! + a[m]!) / 2;
};
const mid = (list: Array<number | null>): number | null => {
  const known = list.filter((v): v is number => v !== null);
  return known.length > 0 ? median(known) : null;
};

/** 이름이 똑같은 줄들을 하나로: 공장·포장마다 값이 조금씩 다르게 올라 있다 → 가운데 값 */
function merge(rows: BrandMenu[]): BrandMenu {
  const first = rows[0]!;
  return { ...first, size: mid(rows.map((r) => r.size)), kcal: median(rows.map((r) => r.kcal)), carbs: mid(rows.map((r) => r.carbs)), protein: mid(rows.map((r) => r.protein)), fat: mid(rows.map((r) => r.fat)), sugar: mid(rows.map((r) => r.sugar)) };
}

const bigramsOf = (key: string) => {
  const set = new Set<string>();
  for (let i = 0; i < key.length - 1; i++) set.add(key.slice(i, i + 2));
  return set;
};
function dice(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let both = 0;
  for (const x of a) if (b.has(x)) both += 1;
  return (2 * both) / (a.size + b.size);
}

// 찾은 제품은 얼마 동안 메모리에 둔다 (같은 이름을 다시 찾을 때 API 를 부르지 않게). 없다는 답은 하루만 믿는다
const KEEP_MS = { found: 14 * 86_400_000, missing: 86_400_000 };
const MAX_KEPT = 300;
const kept = new Map<string, { until: number; found: ProductHit }>();
interface ProductHit {
  exact: BrandMenu | null;
  candidates: BrandMenu[];
}

/**
 * 그 이름의 제품을 식약처 API 에서 찾는다. API 는 이름의 일부가 같은 줄을 준다.
 *  - 적은 이름 그대로, 띄어쓰기를 뺀 이름, "업체 + 제품"으로 나눈 것, 끝 낱말을 뺀 이름을 함께 묻는다 (응답이 느려서 차례로 묻지 않는다).
 *  - exact: 이름이 똑같은 제품 / candidates: 비슷한 제품 몇 개.
 * API 를 쓸 수 없으면 null.
 */
export async function searchProducts(name: string, deps: MfdsDeps = {}): Promise<ProductHit | null> {
  if (!mfdsConfigured(deps)) return null;
  const key = nameKey(name);
  const hit = kept.get(key);
  if (hit && hit.until > Date.now()) return hit.found;
  const words = name.split(' ').filter(Boolean);
  const queries: Array<{ name: string; maker?: string }> = [{ name }];
  if (words.length >= 2) {
    queries.push({ name: words.join('') });
    queries.push({ maker: words[0]!, name: words.slice(1).join(' ') });
    if (words.length >= 3) {
      queries.push({ maker: words[0]!, name: words.slice(1).join('') });
      // 끝 낱말을 뺀 이름: "비비고 왕교자 만두" → "비비고 왕교자" (제품 이름에 없는 말을 덧붙여 적었을 때)
      queries.push({ name: words.slice(0, -1).join(' ') });
    }
  }
  const got = await Promise.allSettled(queries.map((q) => fetchMfds({ ...q, rows: 100 }, { timeoutMs: API_MS, ...deps })));
  if (got.every((g) => g.status === 'rejected')) return null;
  const seen = new Set<string>();
  const rows = got.flatMap((g) => (g.status === 'fulfilled' ? g.value.rows : [])).filter(usableRow).filter((r) => {
    const k = `${r.maker ?? ''}|${r.name}|${r.kcal}|${r.size ?? ''}`;
    return !seen.has(k) && seen.add(k);
  });
  // 이름이 같은가: 적은 이름 전체, 또는 업체명을 뗀 나머지
  const rest = words.length >= 2 ? nameKey(words.slice(1).join('')) : null;
  const same = rows.filter((r) => nameKey(r.name) === key || (rest !== null && nameKey(r.name) === rest && nameKey(r.maker ?? '').includes(nameKey(words[0]!))));
  let found: ProductHit;
  if (same.length > 0) found = { exact: merge(same.map(toMenu)), candidates: [] };
  else {
    const q = [bigramsOf(key), ...(rest ? [bigramsOf(rest)] : [])];
    const scored = rows.map((r) => ({ r, score: Math.max(...q.map((b) => dice(b, bigramsOf(nameKey(r.name))))) })).filter((x) => x.score >= 0.4);
    scored.sort((a, b) => b.score - a.score || a.r.name.length - b.r.name.length);
    const names = new Set<string>();
    found = { exact: null, candidates: scored.filter((x) => !names.has(`${x.r.maker}|${x.r.name}`) && names.add(`${x.r.maker}|${x.r.name}`)).slice(0, 8).map((x) => toMenu(x.r)) };
  }
  kept.delete(key);
  kept.set(key, { until: Date.now() + (found.exact || found.candidates.length > 0 ? KEEP_MS.found : KEEP_MS.missing), found });
  if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
  return found;
}

// -----------------------------------------------------------------------------
export async function lookupFoodByName(
  input: LookupInput,
  deps: FoodAiDeps & {
    foodDb?: FoodDb;
    /** 받아 둔 자료 밖(AI 의 어림, 식약처 API)에서 찾아도 되는가 (하루 횟수를 다 썼으면 false) */
    remote?: boolean;
    mfds?: MfdsDeps;
    /** 이 사용자가 전에 기록한 같은 이름의 음식 (foodMemory.findPastFood) */
    past?: (input: LookupInput) => Promise<AnalyzedItem | null>;
  } = {},
  /** AI 에 물은 횟수가 여기에 더해진다. remote = 받아 둔 자료 밖(AI 의 어림, 식약처 API)에서 찾아봤다 */
  run: RunTally & { remote?: boolean } = { attempts: 0, tokensIn: null, tokensOut: null },
): Promise<AnalyzedItem | null> {
  const name = input.name.replace(/\s+/g, ' ').trim();
  const count = input.unit && input.count && input.count > 0 ? input.count : null;
  const grams = input.grams && input.grams > 0 ? input.grams : null;
  const itemOf = (each: number | null, raw: Record<string, unknown> = {}, confidence: AnalyzedItem['grams_confidence'] = 'high'): AnalyzedItem => ({
    name,
    category: '기타',
    amount_unit: 'g',
    estimated_grams: grams ?? (each !== null ? each * (count ?? 1) : null),
    grams_confidence: confidence,
    per_100g: { carbs: 0, protein: 0, fat: 0 },
    serving: null,
    macros_estimated: false,
    note: null,
    from_label: false,
    label: null,
    db: null,
    nutrition: null,
    verify: null,
    ai_raw: { name, generic_name: null, count, unit: count === null ? null : input.unit, grams_each: count === null ? null : grams !== null ? grams / count : each, ...raw },
  });
  const done = (item: AnalyzedItem | null) => (item?.nutrition ? toPieces({ ...item, name }) : null);
  // 사용자가 적은 이름이다 → 사진의 추정과 견주지 않고 찾은 값을 그대로 쓴다
  const fromMenu = (menu: BrandMenu, raw: Record<string, unknown> = {}) => done(withBrandMenu(itemOf(menu.size, raw), menu, { trust: true }));
  /** 비슷한 이름만 있을 때: 같은 것을 AI 에게 고르게 한다 */
  const picked = async (candidates: BrandMenu[], raw: Record<string, unknown>) =>
    done((await pickBrandMenus([itemOf(null, raw)], [{ i: 0, candidates }], deps, PICK_MS, run, { trust: true })).get(0) ?? null);

  const mine = await deps.past?.({ ...input, name }).catch(() => null);
  if (mine) return mine;

  const db = deps.foodDb ?? getFoodDb();
  const split = db.menus?.split(name);
  if (split && db.menus) {
    const raw = { brand: split.brand, menu: split.menu };
    const found = db.menus.find({ brand: split.brand, texts: [split.menu], grams: grams !== null ? grams / (count ?? 1) : null });
    const item = found.exact ? fromMenu(found.exact, raw) : found.candidates.length > 0 ? await picked(found.candidates, raw) : null;
    if (item) return item;
  }

  const entry = db.findExact(name);
  const own = entry && done(withFoodDb(itemOf(entry.serving_g), entry, 'name'));
  if (own) return own;

  if (deps.remote === false) return null;
  // 똑같은 이름이 없다: AI 의 어림과 제품 찾기를 함께 시작한다 (제품 찾기는 8~12초 걸려서 차례로 하지 않는다)
  run.remote = true;
  const searching = searchProducts(name, deps.mfds).catch(() => null);
  const guess = await guessByName(name, db, deps, run);

  // 자료에 같은 음식이 있다 → 그 값을 어림과 반씩 섞는다 (값이 터무니없이 다르면 withFoodDb 가 쓰지 않는다)
  const similar = guess?.entry ? done(withFoodDb(itemOf(guess.entry.serving_g ?? guess.serving, {}, 'medium'), guess.entry, 'similar', guess.per100)) : null;
  if (similar?.db) return similar;

  // 제품 이름이면 식약처 API 의 답을 기다린다. 일반 음식이면 기다리지 않는다
  if (!guess || guess.packaged) {
    const products = await searching;
    const item = products?.exact ? fromMenu(products.exact) : products && products.candidates.length > 0 ? await picked(products.candidates, {}) : null;
    if (item) return item;
  }

  // 어디에도 없다 → 이름으로 어림한 값
  return guess?.per100 ? done(withNameEstimate(itemOf(guess.serving, {}, 'low'), guess.per100)) : null;
}

/** 요청을 받는 쪽(routes/meals.ts)이 쓰는 실행 환경. 테스트에서만 가짜 AI·API 로 바꾼다 */
let runtime: FoodAiDeps & { mfds?: MfdsDeps } = {};
export const lookupRuntime = (): FoodAiDeps & { mfds?: MfdsDeps } => runtime;

/** 테스트용 */
export const __resetProductsForTests = () => kept.clear();
export const __setLookupRuntimeForTests = (deps: FoodAiDeps & { mfds?: MfdsDeps } = {}) => void (runtime = deps);
