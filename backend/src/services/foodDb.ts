import fs from 'node:fs';
import path from 'node:path';
import { BACKEND_ROOT } from '../config.js';

/**
 * 음식 영양성분 자료 (식품의약품안전처 "전국통합식품영양성분정보(음식)표준데이터", 공공데이터포털 15100070).
 * data/foods.json 은 scripts/build-food-db.mjs 가 원본에서 추려 만든다.
 *
 * 쓰는 곳: 사진 분석이 음식 이름을 알아내면, 100g당 영양값은 AI 의 기억 대신 이 자료에서 찾아 넣는다.
 *  - findExact: 이름이 같은 음식 (띄어쓰기·낱말 순서 차이는 같은 것으로 본다: "돌솥비빔밥" = "돌솥 비빔밥", "참치김밥" = "김밥_참치")
 *  - candidates: 이름이 비슷한 음식 몇 개 (같은 음식인지는 호출한 쪽이 따로 확인한다)
 */
export interface FoodDbEntry {
  name: string;
  group: string;
  /** 자료의 종류: 가정식(분석값) / 외식(분석값) / 외식(재료량으로 계산) / 급식(재료량으로 계산) / 업체가 낸 값 */
  origin: string;
  /** 100g당 */
  kcal: number;
  carbs: number;
  protein: number;
  fat: number;
  /** 1인분 무게(g). 모르면 null */
  serving_g: number | null;
}

interface Indexed {
  entry: FoodDbEntry;
  /** 이름의 열쇠들 (괄호 안의 다른 이름 포함) */
  keys: string[];
  bigrams: Set<string>[];
  rank: number;
}

/** 자료의 종류별 믿을 만한 순서 (작을수록 먼저) */
const ORIGIN_ORDER = ['가정식(분석값)', '외식(분석값)', '외식(재료량으로 계산)', '급식(재료량으로 계산)', '업체가 낸 값'];

/** 같은 말의 다른 표기 (자료가 쓰는 쪽으로 맞춘다) */
const SPELLINGS: ReadonlyArray<readonly [RegExp, string]> = [
  [/계란/g, '달걀'],
  [/돈까스|돈카츠/g, '돈가스'],
  [/후라이/g, '프라이'],
  [/모둠/g, '모듬'],
  [/자장/g, '짜장'],
  [/찌게/g, '찌개'],
  [/떡볶기/g, '떡볶이'],
  [/쭈꾸미/g, '주꾸미'],
  [/소세지/g, '소시지'],
  [/깍뚜기/g, '깍두기'],
  [/만둣국/g, '만두국'],
  [/순댓국/g, '순대국'],
  [/북엇국/g, '북어국'],
  [/초콜렛/g, '초콜릿'],
  [/도너츠/g, '도넛'],
];

/** 비교용 열쇠: 띄어쓰기·밑줄·기호를 없애고 소문자로, 표기를 맞춘다 */
export function nameKey(s: string): string {
  let key = s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_·ㆍ,./\-+&'"!?~]+/g, '')
    .replace(/[()[\]{}]/g, '');
  for (const [re, to] of SPELLINGS) key = key.replace(re, to);
  return key;
}

/** 이름을 낱말로 나눈다 ("김밥_참치" → 김밥, 참치) */
const tokensOf = (s: string) => s.normalize('NFKC').toLowerCase().split(/[\s_·ㆍ,./\-+&]+/).map((t) => t.replace(/[()[\]{}'"!?~]/g, '')).filter(Boolean);

/** "돼지고기볶음(제육볶음)" → ["돼지고기볶음", "제육볶음"]. 괄호 안이 다른 이름이 아니라 설명(영문 표기, 용량 등)이면 본 이름만 */
function spellings(name: string): string[] {
  const out = [name.replace(/\([^)]*\)/g, ' ')];
  for (const m of name.matchAll(/\(([^)]+)\)/g)) {
    const inner = m[1]!.trim();
    if (/[가-힣]{2,}/.test(inner) && !/\d/.test(inner)) out.push(inner);
  }
  return out;
}

function permutations<T>(list: T[]): T[][] {
  if (list.length <= 1) return [list];
  return list.flatMap((x, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest]));
}

/** 이름이 이만큼은 겹쳐야 후보로 올린다 */
const MIN_SCORE = 0.4;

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

export class FoodDb {
  private readonly items: Indexed[];
  private readonly exact = new Map<string, Indexed>();
  /** 기본 이름 → 세부 종류들: "짬뽕" → [짬뽕_차돌박이 (차돌박이), 짬뽕_삼선 (삼선) …] */
  private readonly variants = new Map<string, Array<{ it: Indexed; parts: string[] }>>();

  constructor(entries: FoodDbEntry[]) {
    this.items = entries.map((entry) => {
      const keys = [...new Set(spellings(entry.name).map(nameKey).filter((k) => k.length >= 2))];
      const rank = ORIGIN_ORDER.indexOf(entry.origin);
      return { entry, keys, bigrams: keys.map(bigramsOf), rank: rank < 0 ? ORIGIN_ORDER.length : rank };
    });
    const put = (key: string, it: Indexed, strong: boolean) => {
      if (key.length < 2) return;
      const cur = this.exact.get(key);
      // 같은 열쇠가 겹치면: 이름 그대로인 것 > 믿을 만한 자료 순
      if (!cur || (strong && !cur.keys.includes(key)) || (strong === cur.keys.includes(key) && it.rank < cur.rank)) this.exact.set(key, it);
    };
    for (const it of this.items) for (const k of it.keys) put(k, it, true);
    for (const it of this.items) {
      const [base, ...parts] = it.entry.name.replace(/\([^)]*\)/g, ' ').split('_').map(nameKey).filter(Boolean);
      if (!base || parts.length === 0) continue;
      const list = this.variants.get(base) ?? [];
      list.push({ it, parts });
      this.variants.set(base, list);
    }
    // 낱말 순서만 다른 이름: "김밥_참치" ↔ "참치김밥" (낱말 2~3개일 때만)
    for (const it of this.items) {
      for (const s of spellings(it.entry.name)) {
        const tokens = tokensOf(s);
        if (tokens.length < 2 || tokens.length > 3) continue;
        for (const p of permutations(tokens)) put(p.join(''), it, false);
      }
    }
  }

  get size(): number {
    return this.items.length;
  }

  /** 이름이 같은 음식. 없으면 null */
  findExact(name: string): FoodDbEntry | null {
    return this.exact.get(nameKey(name))?.entry ?? null;
  }

  /**
   * 세부 종류: "차돌짬뽕"(흔한 이름 "짬뽕") → "짬뽕_차돌박이". 흔한 이름으로 뭉뚱그리면 차돌짬뽕(88kcal)에 짬뽕(58kcal)의 값이 들어간다.
   * 자료의 세부 낱말이 모두 이름에 있어야 한다 (줄여 쓴 말은 앞부분이 같으면 된다: 차돌 ↔ 차돌박이).
   */
  findVariant(name: string, generic: string): FoodDbEntry | null {
    const key = nameKey(name);
    const base = nameKey(generic);
    const at = key.indexOf(base);
    if (base.length < 2 || at < 0 || key === base) return null;
    const extra = key.slice(0, at) + key.slice(at + base.length);
    const score = (part: string) => (part === extra || (part.length >= 2 && key.includes(part)) ? part.length : extra.length >= 2 && part.startsWith(extra) ? extra.length : 0);
    let best: { it: Indexed; score: number } | null = null;
    for (const { it, parts } of this.variants.get(base) ?? []) {
      const scores = parts.map(score);
      if (scores.some((s) => s === 0)) continue;
      const total = scores.reduce((a, b) => a + b, 0);
      if (!best || total > best.score || (total === best.score && it.rank < best.it.rank)) best = { it, score: total };
    }
    return best?.it.entry ?? null;
  }

  /**
   * 이름이 비슷한 음식 (비슷한 순). 글자 두 개씩 묶어 겹치는 정도로 본다.
   * 같은 음식이라는 보장은 없다 — "소불고기"에 "불고기_돼지고기"가 나올 수 있다.
   */
  candidates(name: string, limit = 6): FoodDbEntry[] {
    const key = nameKey(name);
    if (key.length < 2) return [];
    const q = bigramsOf(key);
    const scored: Array<{ it: Indexed; score: number }> = [];
    for (const it of this.items) {
      let score = Math.max(...it.bigrams.map((b) => dice(q, b)));
      // 한쪽 이름이 다른 쪽에 통째로 들어 있으면 (비빔밥 ⊂ 돌솥비빔밥) 후보로 올린다
      if (it.keys.some((k) => key.includes(k) || k.includes(key))) score = Math.max(score, 0.5) + 0.1;
      if (score >= MIN_SCORE) scored.push({ it, score });
    }
    scored.sort((a, b) => b.score - a.score || a.it.rank - b.it.rank || a.it.entry.name.length - b.it.entry.name.length);
    return scored.slice(0, limit).map((s) => s.it.entry);
  }
}

type Row = [string, string | null, string, string, number, number, number, number, number | null];

let shared: FoodDb | null = null;

/** data/foods.json 을 읽어 둔다 (처음 한 번). 파일이 없으면 빈 자료 — 사진 분석은 AI 추정값으로 계속 돈다 */
export function getFoodDb(): FoodDb {
  if (shared) return shared;
  const file = path.join(BACKEND_ROOT, 'data', 'foods.json');
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { foods: Row[] };
    shared = new FoodDb(raw.foods.map(([name, , group, origin, kcal, carbs, protein, fat, serving_g]) => ({ name, group, origin, kcal, carbs, protein, fat, serving_g })));
  } catch (err) {
    console.warn(`[food-db] ${file} 을 읽지 못했습니다: ${(err as Error).message}`);
    shared = new FoodDb([]);
  }
  return shared;
}
