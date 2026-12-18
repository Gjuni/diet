import { z } from 'zod';
import { MAX_KCAL_PER_100 } from '../lib/nutrition.js';
import type { Macros } from './dishBias.js';
import { askWeb, canSearchWeb, type FoodAiDeps } from './foodAi.js';
import type { AnalysisImage } from './foodAnalysis.js';
import { nameKey } from './foodDb.js';
import { loadPrompt } from './gemini.js';

/**
 * 파는 음식(프랜차이즈 메뉴, 제품, 길거리 음식)의 영양값을 웹에서 찾는다. (docs/DECISIONS.md 48)
 *
 * 무게와 열량을 사진으로 어림하는 대신, 그 메뉴의 공식 값을 찾아 쓴다: 에그 맥머핀은 140g, 306kcal 이다.
 * 자료 파일로 만들어 두지 않는다 — 메뉴는 계속 바뀐다. 그때그때 지금 파는 메뉴의 값을 찾고, 찾은 값은 얼마 동안 메모리에 둔다.
 *
 *  - 브랜드 메뉴는 사진을 함께 보낸다: AI 가 생김새로 "토마토 치킨버거"라고 부른 것이 어느 메뉴인지 메뉴 목록과 견줘야 안다.
 *  - 브랜드가 없는 음식(붕어빵)은 이름만 보낸다: 1개의 일반적인 무게와 열량을 찾는다.
 *  - AI 는 페이지의 숫자를 옮겨 적기만 하고, 서버가 범위와 열량 식(4·4·9)으로 검사한다. 맞지 않으면 쓰지 않는다.
 *  - 사용자에 관한 것은 보내지 않는다.
 */
export interface WebFood {
  /** 파는 브랜드. 길거리 음식처럼 없으면 null */
  brand: string | null;
  menu: string;
  /** 업체나 식품의약품안전처의 공식 값 */
  official: boolean;
  /** 1개(1회분)의 무게 g. 모르면 null */
  serving_g: number | null;
  /** 아래는 그 1개(1회분)의 값. 페이지에 없던 칸은 null */
  kcal: number;
  carbs: number | null;
  protein: number | null;
  fat: number | null;
  sugar: number | null;
  sat: number | null;
  /** 재료로 어림한 탄·단·지. 사진의 추정이 없을 때 비어 있는 칸을 채울 비율로만 쓴다 */
  guess: Macros | null;
  url: string;
}

export interface FactAsk {
  i: number;
  name: string;
  brand: string | null;
  /** 짐작한 정식 메뉴 이름. 모르면 null */
  menu: string | null;
  count: number | null;
  unit: string | null;
  grams_each: number | null;
}

export interface RunTally {
  attempts: number;
  tokensIn: number | null;
  tokensOut: number | null;
}

const num = (description: string) => ({ type: 'NUMBER', nullable: true, description }) as const;
const KEYS = ['i', 'part_of', 'found', 'brand', 'menu', 'name_is_enough', 'official', 'serving_g', 'kcal', 'carbs_g', 'protein_g', 'fat_g', 'sugar_g', 'sat_fat_g', 'guess', 'url'] as const;
const SCHEMA = {
  type: 'OBJECT',
  properties: {
    facts: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          i: { type: 'INTEGER', description: '항목 번호' },
          part_of: { type: 'INTEGER', nullable: true, description: '이 항목이 다른 항목의 메뉴에 이미 들어 있는 재료이면 그 항목의 번호. 아니면 null' },
          found: { type: 'BOOLEAN', description: '같은 메뉴(음식)의 열량을 찾았으면 true' },
          brand: { type: 'STRING', nullable: true, description: '그 메뉴를 파는 브랜드의 한국어 이름. 브랜드가 없는 음식이면 null' },
          menu: { type: 'STRING', nullable: true, description: '페이지에 적힌 정식 메뉴 이름 (크기 포함)' },
          name_is_enough: { type: 'BOOLEAN', description: '사진을 보지 않고 입력의 brand 와 menu 만으로도 이 메뉴라고 알 수 있으면 true' },
          official: { type: 'BOOLEAN', description: '업체의 공식 페이지나 식품의약품안전처의 값이면 true' },
          serving_g: num('1개(1회분)의 무게 g 또는 ml'),
          kcal: num('1개(1회분)의 열량'),
          carbs_g: num('1개의 탄수화물 g. 적혀 있지 않으면 null'),
          protein_g: num('1개의 단백질 g. 적혀 있지 않으면 null'),
          fat_g: num('1개의 지방 g. 적혀 있지 않으면 null'),
          sugar_g: num('1개의 당류 g. 적혀 있지 않으면 null'),
          sat_fat_g: num('1개의 포화지방 g. 적혀 있지 않으면 null'),
          guess: {
            type: 'OBJECT',
            nullable: true,
            description: '그 메뉴 1개에 들어 있을 탄수화물·단백질·지방 g 을 재료로 어림한 값',
            properties: { carbs: { type: 'NUMBER' }, protein: { type: 'NUMBER' }, fat: { type: 'NUMBER' } },
            propertyOrdering: ['carbs', 'protein', 'fat'],
          },
          url: { type: 'STRING', nullable: true, description: '숫자를 읽은 페이지의 주소' },
        },
        required: [...KEYS],
        propertyOrdering: [...KEYS],
      },
    },
  },
  required: ['facts'],
} as const;

const n = z.number().nullable().optional();
const factSchema = z.object({
  i: z.number().int(),
  part_of: n,
  found: z.boolean(),
  brand: z.string().nullable().optional(),
  menu: z.string().nullable().optional(),
  name_is_enough: z.boolean().nullable().optional(),
  official: z.boolean().nullable().optional(),
  serving_g: n, kcal: n, carbs_g: n, protein_g: n, fat_g: n, sugar_g: n, sat_fat_g: n,
  guess: z.object({ carbs: z.number(), protein: z.number(), fat: z.number() }).nullable().optional().catch(null),
  url: z.string().nullable().optional(),
});
type RawFact = z.infer<typeof factSchema>;

const r1 = (v: number) => Math.round(v * 10) / 10;
const ok = (v: number | null | undefined, max: number): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? r1(v) : null);

/** 업체나 기관이 아니라 값을 모아 둔 사이트·블로그 (공식 값이라고 적지 않는다) */
const THIRD_PARTY = /fatsecret|pillyze|inout\.team|geniet|gginiplan|calrank|doinglab|dangjjak|kkulkkul|nofat|gapjigi|pastahealth|yazio|myfitnesspal|namu\.wiki|wikipedia|tistory|blog|velog|brunch|youtube|instagram|news|\bcafe\.naver/i;

/** 찾아온 값을 검사한다. 쓸 수 없으면 null */
export function acceptFact(a: RawFact, ask: Pick<FactAsk, 'name' | 'brand'>): WebFood | null {
  if (!a.found) return null;
  const kcal = ok(a.kcal, 4_000);
  const serving = ok(a.serving_g, 3_000);
  const grams = serving !== null && serving >= 2 ? serving : null;
  // 어디서 읽었는지 알 수 없는 값은 쓰지 않는다
  const url = a.url && /^https?:\/\/[^\s]+$/i.test(a.url) && a.url.length <= 500 && URL.canParse(a.url) ? a.url : null;
  if (kcal === null || !url) return null;
  if (grams !== null && (kcal / grams) * 100 > MAX_KCAL_PER_100) return null;
  let [carbs, protein, fat] = [ok(a.carbs_g, 500), ok(a.protein_g, 500), ok(a.fat_g, 500)];
  if (grams !== null && (carbs ?? 0) + (protein ?? 0) + (fat ?? 0) > grams * 1.05 + 1) return null;
  // 적힌 영양소의 열량이 전체 열량보다 뚜렷이 크거나, 셋을 다 읽었는데 열량과 크게 어긋나면 잘못 읽은 것이다 → 열량만 쓴다
  const sum = (carbs ?? 0) * 4 + (protein ?? 0) * 4 + (fat ?? 0) * 9;
  const all = carbs !== null && protein !== null && fat !== null;
  if (sum > kcal * 1.2 + 15 || (all && sum < kcal * 0.7 - 15)) [carbs, protein, fat] = [null, null, null];
  return {
    brand: a.brand?.trim().slice(0, 40) || ask.brand,
    menu: (a.menu ?? ask.name).replace(/[®™]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60) || ask.name,
    official: a.official === true && !THIRD_PARTY.test(new URL(url).hostname),
    serving_g: grams,
    kcal,
    carbs, protein, fat,
    sugar: ok(a.sugar_g, 500),
    sat: ok(a.sat_fat_g, 300),
    guess: a.guess && [a.guess.carbs, a.guess.protein, a.guess.fat].every((v) => v >= 0) && a.guess.carbs + a.guess.protein + a.guess.fat > 0 ? a.guess : null,
    url,
  };
}

/**
 * 공식 값에 비어 있는 탄수화물·지방(·단백질)을 채운다. 열량과 적혀 있는 값은 건드리지 않는다.
 *   남은 열량 = 열량 − 4·단 − 4·탄 − 9·지 (아는 것만) 을, 그 음식의 비율(own)로 나눈다.
 *   당류는 탄수화물에, 포화지방은 지방에 들어 있으므로 그보다 작아지지 않게 한다.
 * own: 사진을 보고 추정한 그 음식의 탄·단·지 (비율만 쓴다). 없으면 일반적인 비율.
 */
export function completeMacros(f: Pick<WebFood, 'kcal' | 'protein' | 'carbs' | 'fat' | 'sugar' | 'sat'>, own: Macros | null): Macros {
  const ownKcal = own ? own.carbs * 4 + own.protein * 4 + own.fat * 9 : 0;
  const share = own && ownKcal > 0 ? { c: (own.carbs * 4) / ownKcal, p: (own.protein * 4) / ownKcal, f: (own.fat * 9) / ownKcal } : { c: 0.45, p: 0.15, f: 0.4 };
  const protein = f.protein ?? (f.kcal * share.p) / 4;
  const rest = Math.max(0, f.kcal - protein * 4 - (f.carbs ?? 0) * 4 - (f.fat ?? 0) * 9);
  if (f.carbs !== null && f.fat !== null) return { carbs: f.carbs, protein, fat: f.fat };
  if (f.carbs !== null) return { carbs: f.carbs, protein, fat: rest / 9 };
  if (f.fat !== null) return { carbs: rest / 4, protein, fat: f.fat };
  const both = share.c + share.f;
  const wanted = (rest * (both > 0 ? share.f / both : 0.5)) / 9;
  const most = Math.max(0, (rest - (f.sugar ?? 0) * 4) / 9);
  const fat = Math.min(rest / 9, Math.max(f.sat ?? 0, Math.min(wanted, most)));
  return { carbs: Math.max(0, (rest - fat * 9) / 4), protein, fat };
}

// -----------------------------------------------------------------------------
// 찾은 값은 얼마 동안 메모리에 둔다 (같은 메뉴를 먹을 때마다 다시 찾지 않게. 서버를 다시 켜면 비워진다)
//   메뉴가 바뀌면 따라가도록 2주가 지나면 다시 찾는다. 없다는 답은 하루만 믿는다.
// -----------------------------------------------------------------------------
const KEEP_MS = { found: 14 * 86_400_000, missing: 86_400_000 };
const MAX_KEPT = 500;
const kept = new Map<string, { until: number; food: WebFood | null }>();
const keyOf = (brand: string | null, menu: string) => `${nameKey(brand ?? '')}|${nameKey(menu.replace(/[®™]/g, ''))}`;

function recallFact(ask: FactAsk): WebFood | null | undefined {
  const k = kept.get(keyOf(ask.brand, ask.menu ?? ask.name));
  return k && k.until > Date.now() ? k.food : undefined;
}

function keep(key: string, food: WebFood | null) {
  kept.delete(key); // 다시 넣어 맨 뒤(가장 최근)로
  kept.set(key, { until: Date.now() + (food ? KEEP_MS.found : KEEP_MS.missing), food });
  if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
}

/** 한 줄짜리 짧은 이름 (긴 글이나 기호를 보내지 않는다) */
const clean = (s: string) => s.normalize('NFKC').replace(/[^\p{L}\p{N}\s.,%&+()'\-/]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);

/** 검색 횟수의 상한: 메뉴를 사진과 견주며 찾을 때 / 이름만으로 찾을 때 */
const SEARCHES = { photo: 5, name: 3 };

/**
 * 항목들의 값을 찾는다 (기억한 것은 바로, 나머지는 한 번의 요청으로). 찾은 것만 항목 번호와 함께 돌려준다.
 * 'part' = 찾은 다른 메뉴의 값에 이미 들어 있는 것 (샌드위치 앞에 보이게 놓은 치킨텐더) → 따로 더하면 두 번 세게 된다.
 * images 가 있으면 사진도 함께 보낸다. 요청이 실패하면 기억한 것만 돌려준다 (추정값이 그대로 남는다).
 */
export async function searchFacts(list: FactAsk[], images: AnalysisImage[], deps: FoodAiDeps, deadlineMs: number, run: RunTally): Promise<Map<number, WebFood | 'part'>> {
  const found = new Map<number, WebFood | 'part'>();
  const asks = list.map((a) => ({ ...a, name: clean(a.name), brand: a.brand ? clean(a.brand) || null : null, menu: a.menu ? clean(a.menu) || null : null })).filter((a) => a.name.length >= 2);
  const todo = asks.filter((a) => {
    const food = recallFact(a);
    if (food) found.set(a.i, food);
    return food === undefined;
  });
  if (todo.length === 0 || !canSearchWeb(deps) || deadlineMs < 5_000) return found;
  try {
    const r = await askWeb(
      {
        systemPrompt: loadPrompt('official_lookup'),
        parts: [
          ...images.slice(0, 2).map((img) => ({ inlineData: { mimeType: img.mimeType, data: img.data.toString('base64') } })),
          // 브랜드가 없는 음식은 사진에서 본 무게를 알려 주지 않는다: 그 숫자에 끌려가지 않고 일반적인 무게를 찾게
          { text: JSON.stringify({ items: todo.map(({ grams_each, ...a }) => (images.length > 0 || a.brand ? { ...a, grams_each } : { i: a.i, name: a.name })) }) },
        ],
        schema: SCHEMA as unknown as Record<string, unknown>,
        maxSearches: images.length > 0 ? SEARCHES.photo : SEARCHES.name,
        deadlineMs,
      },
      deps,
    );
    run.attempts += r.attempts;
    run.tokensIn = (run.tokensIn ?? 0) + (r.tokensIn ?? 0);
    run.tokensOut = (run.tokensOut ?? 0) + (r.tokensOut ?? 0);
    const parts: Array<[number, number]> = [];
    const body = JSON.parse(r.text) as { facts?: unknown };
    for (const raw of Array.isArray(body.facts) ? body.facts : []) {
      const p = factSchema.safeParse(raw);
      const ask = p.success ? todo.find((a) => a.i === p.data.i) : undefined;
      if (!p.success || !ask) continue;
      if (images.length > 0 && typeof p.data.part_of === 'number' && p.data.part_of !== ask.i) {
        parts.push([ask.i, p.data.part_of]);
        continue;
      }
      const food = acceptFact(p.data, ask);
      const key = keyOf(ask.brand, ask.menu ?? ask.name);
      if (food) {
        found.set(ask.i, food);
        // 사진을 봐야 알 수 있던 이름("치킨버거")으로는 기억하지 않는다: 다음 치킨버거는 다른 메뉴일 수 있다
        if (images.length === 0 || p.data.name_is_enough === true) keep(key, food);
        if (food.brand) keep(keyOf(food.brand, food.menu), food);
      } else if (!p.data.found && images.length === 0) keep(key, null);
    }
    // 들어 있다고 한 그 메뉴의 공식 값을 찾았을 때만 뺀다
    for (const [i, host] of parts) if (typeof found.get(host) === 'object') found.set(i, 'part');
  } catch (err) {
    run.attempts += (err as { attempts?: number }).attempts ?? 0;
    const code = (err as { code?: string }).code;
    if (code !== 'aborted') console.warn('[analysis] 웹에서 찾기 실패 (추정값을 쓴다):', code ?? (err as Error).message);
  }
  return found;
}

/** 테스트용 */
export const __resetFactsForTests = () => kept.clear();
