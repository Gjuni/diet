import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { BrandMenus, menuNameOf, type BrandMenu } from './brandMenus.js';
import { FoodDb, nameKey, type FoodDbEntry } from './foodDb.js';
import { fetchMfds, MFDS_MAX_ROWS, mfdsConfigured, type MfdsDeps, type MfdsRow } from './mfdsApi.js';

/**
 * 음식 영양성분 자료를 식약처 API 에서 받아 만든다. (docs/DECISIONS.md 49)
 *
 * 저장소에 자료 파일을 두지 않는다: 서버가 음식 묶음(2만 줄쯤)을 통째로 받아 메모리에 두고, 일주일마다 다시 받는다.
 * 식약처가 값을 고치거나 메뉴를 더하면 그대로 따라온다. 받은 것은 파일로도 남겨, 서버를 다시 켜면 바로 쓴다.
 * 받는 데 1~7분 걸리므로(응답이 느리다) 뒤에서 받고, 다 받으면 한 번에 바꾼다. 실패하면 가지고 있던 자료를 계속 쓴다.
 *
 * 받은 줄에서 두 가지를 만든다.
 *  - 음식 자료(FoodDb): 같은 이름의 줄이 여러 개면 믿을 만한 것부터 고른다 — 분석한 값 > 재료량으로 계산한 값 > 업체가 낸 값.
 *    같은 등급이 여러 줄이면 가운데 값을 쓴다. 탄수화물이나 지방이 비어 있는 줄은 뺀다.
 *    "재료량으로 계산"한 줄은 질량으로 검산한다: 100g 이면 수분 + 탄수화물 + 단백질 + 지방 + 회분도 100g 이어야 한다.
 *    분석한 값은 모두 100g 인데 계산한 값은 가운데가 64g 이다(재료 일부의 성분이 빠진 채 적혀 있다 → 열량이 25% 낮다).
 *    60~140g 이면 합이 100g 이 되게 맞추고, 그 밖이거나 수분이 없으면 쓰지 않는다.
 *    간편조리세트(밀키트)는 뺀다: 곁들임·소스가 섞인 값이라 같은 이름의 음식과 다르다.
 *  - 프랜차이즈 메뉴(BrandMenus): 업체가 낸 줄 전부 (열량만 있어도 쓴다).
 */

/** 식품기원 코드 → [믿을 만한 순서, 자료의 종류]. 급식 세 가지(산업체 → 중고등학교 → 초등학교)의 순서는 예전 자료 파일과 같은 결과가 나오는 것으로 맞췄다 */
const ORIGIN: Record<string, readonly [number, string]> = {
  '1': [1, '가정식(분석값)'],
  '3': [2, '외식(분석값)'],
  '4': [3, '외식(재료량으로 계산)'],
  '7': [4, '급식(재료량으로 계산)'],
  '6': [5, '급식(재료량으로 계산)'],
  '5': [6, '급식(재료량으로 계산)'],
  '2': [7, '업체가 낸 값'],
  '8': [7, '업체가 낸 값'],
};

const r1 = (v: number) => Math.round((v + Number.EPSILON) * 10) / 10;
const median = (list: number[]) => {
  const a = [...list].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m]! : (a[m - 1]! + a[m]!) / 2;
};
/** 1인분 무게로 쓸 수 있는 값. 기준량과 같은 100 은 1인분이 아니다 */
const servingOf = (size: number | null): number | null => (size !== null && size > 0 && size !== 100 && size <= 3_000 ? r1(size) : null);

export function buildFoodData(rows: MfdsRow[]): { foods: FoodDbEntry[]; menus: BrandMenu[] } {
  const groups = new Map<string, Array<{ rank: number; origin: string; group: string; kcal: number; carbs: number; protein: number; fat: number; serving: number | null }>>();
  const menus = new Map<string, BrandMenu>();
  for (const r of rows) {
    if (r.group !== '음식' || !r.basis) continue;
    if (r.maker && r.kcal !== null && r.kcal >= 0 && r.kcal <= 950) {
      const key = `${nameKey(r.maker)}|${r.name}`;
      if (!menus.has(key)) menus.set(key, { maker: r.maker, full: r.name, name: menuNameOf(r.name), basis: r.basis, size: servingOf(r.size), kcal: r.kcal, carbs: r.carbs, protein: r.protein, fat: r.fat, sugar: r.sugar });
    }
    const origin = r.originCode ? ORIGIN[r.originCode] : undefined;
    const { kcal, carbs, protein, fat } = r;
    if (!origin || kcal === null || carbs === null || protein === null || fat === null) continue;
    if ([kcal, carbs, protein, fat].some((v) => v < 0) || carbs + protein + fat > 105 || kcal > 950 || (kcal <= 0 && carbs + protein + fat >= 1)) continue;
    if (/간편조리/.test(r.name)) continue;
    let f = 1;
    if (/계산/.test(origin[1])) {
      const sum = r.water === null ? null : r.water + carbs + protein + fat + (r.ash ?? 0);
      if (sum === null || sum < 60 || sum > 140) continue;
      f = 100 / sum;
    }
    if (kcal * f > 950 || (carbs + protein + fat) * f > 105) continue;
    const list = groups.get(r.name) ?? [];
    list.push({ rank: origin[0], origin: origin[1], group: r.category, kcal: kcal * f, carbs: carbs * f, protein: protein * f, fat: fat * f, serving: servingOf(r.size) });
    groups.set(r.name, list);
  }
  const foods: FoodDbEntry[] = [];
  for (const [name, list] of groups) {
    const best = Math.min(...list.map((x) => x.rank));
    const pick = list.filter((x) => x.rank === best);
    const servings = pick.flatMap((x) => (x.serving === null ? [] : [x.serving]));
    foods.push({
      name,
      group: pick[0]!.group,
      origin: pick[0]!.origin,
      kcal: r1(median(pick.map((x) => x.kcal))),
      carbs: r1(median(pick.map((x) => x.carbs))),
      protein: r1(median(pick.map((x) => x.protein))),
      fat: r1(median(pick.map((x) => x.fat))),
      serving_g: servings.length > 0 ? r1(median(servings)) : null,
    });
  }
  foods.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  return { foods, menus: [...menus.values()] };
}

// -----------------------------------------------------------------------------
// 받아 오기: 품목대표 전부 + 상용제품의 음식 묶음
// -----------------------------------------------------------------------------
const PAGE_TIMEOUT_MS = 90_000;
const PARALLEL = 3;
/** 상용제품은 34만 줄이고 음식 묶음(1만 5천 줄쯤)이 앞에 모여 있다 → 음식이 없는 쪽이 나오면 그만 받는다. 이 쪽수는 넘지 않는다 */
const MAX_MENU_PAGES = 120;

async function page(cls: '품목대표' | '상용제품', n: number, deps: MfdsDeps): Promise<{ total: number; rows: MfdsRow[] }> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fetchMfds({ cls, page: n, rows: MFDS_MAX_ROWS }, { timeoutMs: PAGE_TIMEOUT_MS, ...deps });
    } catch (err) {
      last = err;
      if ((err as { code?: string }).code === 'not_configured' || (err as { code?: string }).code === 'refused') break;
    }
  }
  throw last;
}

export async function downloadFoodRows(deps: MfdsDeps = {}): Promise<MfdsRow[]> {
  const dish = (rows: MfdsRow[]) => rows.filter((r) => r.group === '음식');
  const first = await page('품목대표', 1, deps);
  const out = dish(first.rows);
  const pages = Math.ceil(first.total / MFDS_MAX_ROWS);
  for (let n = 2; n <= pages; n += PARALLEL) {
    const got = await Promise.all(Array.from({ length: Math.min(PARALLEL, pages - n + 1) }, (_, k) => page('품목대표', n + k, deps)));
    for (const p of got) out.push(...dish(p.rows));
  }
  for (let n = 1; n <= MAX_MENU_PAGES; n += PARALLEL) {
    const got = await Promise.all(Array.from({ length: PARALLEL }, (_, k) => page('상용제품', n + k, deps)));
    for (const p of got) out.push(...dish(p.rows));
    if (got.some((p) => dish(p.rows).length === 0)) break;
  }
  return out;
}

// -----------------------------------------------------------------------------
// 가지고 있는 자료 (메모리 + 파일)
// -----------------------------------------------------------------------------
type FoodRow = [string, string, string, number, number, number, number, number | null];
type MenuRow = [string, string, 'g' | 'mL', number | null, number, number | null, number | null, number | null, number | null];
interface CacheFile {
  version: 1;
  fetched_at: string;
  foods: FoodRow[];
  menus: MenuRow[];
}

/** 이보다 적으면 덜 받은 것이다 → 쓰지 않는다 (음식 3,200개쯤, 메뉴 15,000개쯤이 정상) */
const MIN_FOODS = 1_000;

export interface State {
  db: FoodDb;
  fetchedAt: number | null;
}
let state: State | null = null;
let refreshing: Promise<boolean> | null = null;

const toDb = (foods: FoodDbEntry[], menus: BrandMenu[]) => new FoodDb(foods, new BrandMenus(menus));

/** 받아 둔 자료 파일을 읽는다. 없거나 깨졌으면 null */
export function readFoodCache(file: string): State | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as CacheFile;
    if (raw.version !== 1 || !Array.isArray(raw.foods) || !Array.isArray(raw.menus)) return null;
    const foods = raw.foods.map(([name, group, origin, kcal, carbs, protein, fat, serving_g]): FoodDbEntry => ({ name, group, origin, kcal, carbs, protein, fat, serving_g }));
    const menus = raw.menus.map(([maker, full, basis, size, kcal, carbs, protein, fat, sugar]): BrandMenu => ({ maker, full, name: menuNameOf(full), basis, size, kcal, carbs, protein, fat, sugar }));
    const at = Date.parse(raw.fetched_at);
    return { db: toDb(foods, menus), fetchedAt: Number.isFinite(at) ? at : null };
  } catch {
    return null;
  }
}

function writeCache(file: string, foods: FoodDbEntry[], menus: BrandMenu[], at: number) {
  const body: CacheFile = {
    version: 1,
    fetched_at: new Date(at).toISOString(),
    foods: foods.map((f) => [f.name, f.group, f.origin, f.kcal, f.carbs, f.protein, f.fat, f.serving_g]),
    menus: menus.map((m) => [m.maker, m.full, m.basis, m.size, m.kcal, m.carbs, m.protein, m.fat, m.sugar]),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 다 쓴 뒤에 바꿔치기한다: 쓰다가 멈춰도 이전 파일이 남는다
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(body));
  fs.renameSync(`${file}.tmp`, file);
}

function loaded(): State {
  state ??= readFoodCache(config.foodData.cacheFile) ?? { db: new FoodDb([], new BrandMenus([])), fetchedAt: null };
  return state;
}

/** 지금 가지고 있는 음식 자료. 아직 받지 못했으면 빈 자료 — 사진 분석은 AI 추정값으로 계속 돈다 */
export function getFoodDb(): FoodDb {
  return loaded().db;
}

export function foodDataStatus(): { foods: number; menus: number; fetchedAt: Date | null } {
  const s = loaded();
  return { foods: s.db.size, menus: s.db.menus?.size ?? 0, fetchedAt: s.fetchedAt === null ? null : new Date(s.fetchedAt) };
}

const isStale = (s: State) => s.fetchedAt === null || Date.now() - s.fetchedAt > config.foodData.refreshDays * 86_400_000;

/** 자료를 다시 받는다. 받았으면 true. 실패하거나 덜 받았으면 가지고 있던 자료를 그대로 둔다 (false) */
export function refreshFoodData(deps: MfdsDeps & { cacheFile?: string; /** 이보다 적게 받았으면 쓰지 않는다 (테스트용) */ minFoods?: number } = {}): Promise<boolean> {
  refreshing ??= (async () => {
    const started = Date.now();
    try {
      const { foods, menus } = buildFoodData(await downloadFoodRows(deps));
      if (foods.length < (deps.minFoods ?? MIN_FOODS)) throw new Error(`받은 음식이 ${foods.length}개뿐입니다`);
      writeCache(deps.cacheFile ?? config.foodData.cacheFile, foods, menus, started);
      state = { db: toDb(foods, menus), fetchedAt: started };
      console.info(`[food-data] 식약처 자료를 받았습니다: 음식 ${foods.length}개, 프랜차이즈 메뉴 ${menus.length}개 (${Math.round((Date.now() - started) / 1000)}초)`);
      return true;
    } catch (err) {
      console.warn(`[food-data] 식약처 자료를 받지 못했습니다 (가지고 있는 자료를 계속 씁니다): ${(err as Error).message}`);
      return false;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

/** 자료가 없거나 오래됐으면 뒤에서 다시 받는다 (서버를 켤 때, 그리고 날마다 한 번 확인한다) */
export function refreshFoodDataIfStale(): Promise<boolean> | null {
  const s = loaded();
  if (!mfdsConfigured()) {
    if (s.db.size === 0) console.warn('[food-data] MFDS_FOOD_API_KEY 가 없고 받아 둔 자료도 없습니다 → 음식 자료 없이 AI 추정값만 씁니다');
    return null;
  }
  return isStale(s) ? refreshFoodData() : null;
}

/** 테스트용 */
export function __setFoodDataForTests(db: FoodDb | null, fetchedAt: number | null = null) {
  state = db ? { db, fetchedAt } : null;
}
