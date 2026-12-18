import type { BrandMenu } from './brandMenus.js';
import type { FoodAiDeps } from './foodAi.js';
import { pickBrandMenus, toPieces, withBrandMenu, withFoodDb, withWebFood, type AnalyzedItem } from './foodAnalysis.js';
import { getFoodDb } from './foodData.js';
import { nameKey, type FoodDb } from './foodDb.js';
import { fetchMfds, mfdsConfigured, type MfdsDeps, type MfdsRow } from './mfdsApi.js';
import { searchFacts, type RunTally } from './officialFacts.js';

/**
 * 이름으로 영양값 찾기: 사용자가 음식 이름을 고쳐 적었을 때("맥도날드 빅맥", "비비고 왕교자") 그 음식의 값을 다시 채운다.
 * 사진에 포장이 없으면 어느 브랜드인지 알 수 없다 → 이름을 적으면 공식 값을 찾는다. (docs/DECISIONS.md 49)
 *   ① 브랜드로 시작하는 이름이면 그 업체의 메뉴 (받아 둔 식약처 자료)
 *   ② 받아 둔 음식 자료에 똑같은 이름이 있으면 그 값
 *   ③ 식약처 API 에서 그 이름의 제품(가공식품)을 찾는다 — 33만 줄이라 받아 두지 않고 이때만 부른다
 *   ④ 웹에서 찾은 값 (설정으로 켰을 때만)
 * 값은 모두 자료에서 온다. AI 는 비슷한 이름 가운데 같은 것을 고르는 일만 한다. 찾지 못하면 null.
 */
export interface LookupInput {
  name: string;
  /** 개수로 세고 있으면 그 단위와 개수 */
  unit?: string | null;
  count?: number | null;
  /** 지금의 먹은 양 전체 g (모르면 null) */
  grams?: number | null;
}

const WEB_MS = 30_000;
/** 식약처 API 를 기다리는 시간 (한 번에 1~11초 걸린다) */
const API_MS = 12_000;
const PICK_MS = 12_000;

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
  deps: FoodAiDeps & { foodDb?: FoodDb; /** 식약처 API 를 불러도 되는가 (하루 횟수를 다 썼으면 false) */ remote?: boolean; /** 웹에서 찾아도 되는가 */ web?: boolean; mfds?: MfdsDeps } = {},
  /** AI 에 물은 횟수가 여기에 더해진다. remote = 받아 둔 자료 밖(API·웹)에서 찾았다 */
  run: RunTally & { remote?: boolean } = { attempts: 0, tokensIn: null, tokensOut: null },
): Promise<AnalyzedItem | null> {
  const name = input.name.replace(/\s+/g, ' ').trim();
  const count = input.unit && input.count && input.count > 0 ? input.count : null;
  const grams = input.grams && input.grams > 0 ? input.grams : null;
  const itemOf = (each: number | null, raw: Record<string, unknown> = {}): AnalyzedItem => ({
    name,
    category: '기타',
    amount_unit: 'g',
    estimated_grams: grams ?? (each !== null ? each * (count ?? 1) : null),
    grams_confidence: 'high',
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

  if (deps.remote !== false) {
    const products = await searchProducts(name, deps.mfds).catch(() => null);
    if (products) run.remote = true;
    const item = products?.exact ? fromMenu(products.exact) : products && products.candidates.length > 0 ? await picked(products.candidates, {}) : null;
    if (item) return item;
  }

  if (deps.web !== true || deps.remote === false) return null;
  run.remote = true;
  const found = await searchFacts([{ i: 0, name, brand: null, menu: null, count, unit: input.unit ?? null, grams_each: null }], [], deps, WEB_MS, run);
  const food = found.get(0);
  return food && food !== 'part' ? done(withWebFood(itemOf(food.serving_g), food, { trust: true })) : null;
}

/** 테스트용 */
export const __resetProductsForTests = () => kept.clear();
