import { nameKey } from './foodDb.js';

/**
 * 프랜차이즈 메뉴 (식약처 자료의 "상용제품" 가운데 음식 묶음: 업체가 낸 값). (docs/DECISIONS.md 49)
 *
 * 사진의 포장에서 브랜드를 알아보면, 무게와 열량을 어림하는 대신 그 업체의 메뉴 목록에서 같은 메뉴를 찾아 쓴다:
 * 빅맥은 223g, 582kcal 이다. 업체가 열량과 단백질만 낸 메뉴가 많다 → 비어 있는 탄수화물·지방은 열량 식으로 채운다 (officialFacts.completeMacros).
 *
 * 자료의 이름은 "분류_메뉴 [온도] [(크기)]" 꼴이다: "버거_빅맥 버거", "커피_아메리카노 아이스(ICED)", "라떼_제주 까망 라떼 핫(HOT) (Grande)".
 * 사진에서 읽은 이름("빅맥", "아이스 아메리카노 L")과는 낱말 순서·띄어쓰기·분류 낱말이 다르므로, 온도와 크기를 떼어 내고 견준다.
 */
/** 값의 출처로 남기는 주소 (식약처 식품영양성분 데이터베이스) */
export const MFDS_SOURCE_URL = 'https://various.foodsafetykorea.go.kr/nutrient/';

export interface BrandMenu {
  maker: string;
  /** 자료의 이름 그대로 */
  full: string;
  /** 메뉴 이름 (분류와 영문 온도 표기를 뗀 것): "빅맥 버거", "아메리카노 아이스" */
  name: string;
  basis: 'g' | 'mL';
  /** 1개(1잔)의 무게 g·mL. 모르면 null */
  size: number | null;
  /** 아래는 100g(mL)당. 업체가 내지 않은 칸은 null */
  kcal: number;
  carbs: number | null;
  protein: number | null;
  fat: number | null;
  sugar: number | null;
}

type Temp = 'ice' | 'hot';
interface Parsed {
  cores: string[];
  temp: Temp | null;
  size: string | null;
}

const TEMP: Record<string, Temp> = { 아이스: 'ice', ice: 'ice', iced: 'ice', 차가운: 'ice', 핫: 'hot', hot: 'hot', 따뜻한: 'hot', 뜨거운: 'hot' };
const SIZE: Record<string, string> = {
  short: 'short', 숏: 'short', tall: 'tall', 톨: 'tall', grande: 'grande', 그란데: 'grande', venti: 'venti', 벤티: 'venti',
  small: 'small', 스몰: 'small', s: 'small', regular: 'regular', 레귤러: 'regular', r: 'regular', medium: 'medium', 미디움: 'medium', 미디엄: 'medium', m: 'medium',
  large: 'large', 라지: 'large', l: 'large', xl: 'xl', 엑스라지: 'xl', jumbo: 'jumbo', 점보: 'jumbo',
};
/** "아이스아메리카노"처럼 붙여 쓴 온도. 아이스크림·아이스티처럼 그 자체가 이름인 말은 나누지 않는다 */
const GLUED_ICE = /^아이스(?!크림|티$|바$|볼$|박스|케이크|케익)(.{2,})$/;

function parse(text: string, drop: ReadonlySet<string> = new Set()): Parsed {
  const tokens: string[] = [];
  let temp: Temp | null = null;
  let size: string | null = null;
  const words = text.normalize('NFKC').toLowerCase().replace(/[()[\]{}]/g, ' ').split(/[\s_·ㆍ,/+&-]+/);
  for (let w of words) {
    w = w.replace(/['"!?~.®™]/g, '');
    if (!w) continue;
    const glued = GLUED_ICE.exec(w);
    if (glued) {
      temp ??= 'ice';
      w = glued[1]!;
    }
    if (TEMP[w]) temp ??= TEMP[w]!;
    else if (SIZE[w]) size ??= SIZE[w]!;
    else if (/^\d+(\.\d+)?(ml|oz)$/.test(w)) size ??= w;
    else if (!drop.has(nameKey(w))) tokens.push(w);
  }
  const cores = new Set<string>();
  const add = (list: string[]) => {
    const k = nameKey(list.join(''));
    if (k.length >= 2) cores.add(k);
  };
  add(tokens);
  if (tokens.length >= 2 && tokens.length <= 3) add([...tokens].sort());
  return { cores: [...cores], temp, size };
}

interface Indexed extends Parsed {
  menu: BrandMenu;
  makerKey: string;
  bigrams: Set<string>[];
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

/** 브랜드 이름에서 업종을 나타내는 끝말을 뗀다: 메가커피 → 메가, 던킨도너츠 → 던킨 */
const brandCore = (key: string) => key.replace(/(커피|카페|도너츠|도넛|코리아|치킨|피자|버거|베이커리)$/, '') || key;

/** 자료의 이름을 분류와 메뉴로 나눈다: "버거_빅맥 버거" → ["버거", "빅맥 버거"] */
function splitFull(full: string): [string, string] {
  const at = full.indexOf('_');
  return at < 0 ? ['', full] : [full.slice(0, at).trim(), full.slice(at + 1).replace(/_/g, ' ').trim()];
}

/** 화면에 보일 메뉴 이름: 영문으로 한 번 더 적은 온도는 뺀다 ("아메리카노 아이스(ICED)" → "아메리카노 아이스") */
export const menuNameOf = (full: string): string => splitFull(full)[1].replace(/\((ICED|HOT)\)/gi, '').replace(/\s+/g, ' ').trim();

export interface MenuAsk {
  brand: string;
  /** 견줘 볼 이름들 (짐작한 정식 메뉴 이름, 음식 이름) */
  texts: string[];
  /** 사진에서 본 1개(1잔)의 양 g. 모르면 null */
  grams: number | null;
}

const MIN_SCORE = 0.35;

export class BrandMenus {
  private readonly byMaker = new Map<string, Indexed[]>();
  private count = 0;

  constructor(menus: BrandMenu[]) {
    for (const menu of menus) {
      const makerKey = nameKey(menu.maker);
      if (makerKey.length < 2) continue;
      const [word, rest] = splitFull(menu.full);
      // 이름 끝에 업체명을 한 번 더 적은 줄이 있다: "오트카페라떼 아이스(ICED) (더벤티)"
      const p = parse(rest, new Set([makerKey]));
      const wordKey = nameKey(word);
      const cores = new Set(p.cores);
      // 분류 낱말이 이름에 다시 들어 있으면 뗀 것도 같은 이름이다: "빅맥 버거" = "빅맥"
      if (wordKey.length >= 2) for (const c of p.cores) if (c.length > wordKey.length + 1 && (c.endsWith(wordKey) || c.startsWith(wordKey))) cores.add(c.endsWith(wordKey) ? c.slice(0, -wordKey.length) : c.slice(wordKey.length));
      if (cores.size === 0) continue;
      const list = this.byMaker.get(makerKey) ?? [];
      list.push({ menu, makerKey, cores: [...cores], temp: p.temp, size: p.size, bigrams: [...cores].map(bigramsOf) });
      this.byMaker.set(makerKey, list);
      this.count += 1;
    }
  }

  get size(): number {
    return this.count;
  }

  /** 그 브랜드로 볼 수 있는 업체들의 열쇠. 없거나 서로 다른 업체가 여럿 걸리면 빈 목록 */
  private makersOf(brand: string): string[] {
    const b = nameKey(brand);
    if (b.length < 2) return [];
    if (this.byMaker.has(b)) {
      // 같은 브랜드를 다르게 적은 업체명도 함께 본다: 던킨 = 던킨도너츠
      return [...this.byMaker.keys()].filter((k) => k === b || brandCore(k) === brandCore(b));
    }
    const core = brandCore(b);
    if (core.length < 2) return [];
    // 줄여 적은 브랜드도 찾는다 (메가 → 메가MGC, 투썸 → 투썸플레이스). 더 길게 적은 것은 다른 말이 붙은 것이다 ("맥도날드 1955")
    const hits = [...this.byMaker.keys()].filter((k) => brandCore(k).startsWith(core));
    // 서로 다른 브랜드가 함께 걸렸으면 어느 쪽인지 알 수 없다
    const cores = new Set(hits.map(brandCore));
    const one = [...cores].every((x) => [...cores].every((y) => x.startsWith(y) || y.startsWith(x)));
    return one ? hits : [];
  }

  has(brand: string): boolean {
    return this.makersOf(brand).length > 0;
  }

  /**
   * 그 브랜드의 메뉴에서 같은 메뉴를 찾는다.
   *  - exact: 이름이 같은 메뉴 (온도·크기가 여럿이면 이름에 적힌 것, 없으면 사진에서 본 양에 가장 가까운 것)
   *  - candidates: 같은 이름이 없을 때, 이름이 비슷한 메뉴 몇 개 (같은 메뉴인지는 호출한 쪽이 따로 확인한다)
   */
  find(ask: MenuAsk, limit = 8): { exact: BrandMenu | null; candidates: BrandMenu[] } {
    const makers = this.makersOf(ask.brand);
    if (makers.length === 0) return { exact: null, candidates: [] };
    const rows = makers.flatMap((k) => this.byMaker.get(k) ?? []);
    const drop = new Set([nameKey(ask.brand), brandCore(nameKey(ask.brand)), ...makers]);
    const asks = ask.texts.map((t) => parse(t, drop)).filter((p) => p.cores.length > 0);
    if (asks.length === 0) return { exact: null, candidates: [] };

    for (const q of asks) {
      const same = rows.filter((r) => r.cores.some((c) => q.cores.includes(c)) && (!q.temp || !r.temp || q.temp === r.temp) && (!q.size || !r.size || q.size === r.size));
      if (same.length === 0) continue;
      // 온도를 적지 않았으면 따뜻한 것으로 본다 (차가운 음료는 이름에 "아이스"가 붙는다)
      const temp = q.temp ?? 'hot';
      const rank = (r: Indexed) => (r.temp === null || r.temp === temp ? 0 : 1) * 10 + (q.size && r.size === q.size ? 0 : q.size ? 1 : 0);
      const gap = (r: Indexed) => (ask.grams !== null && r.menu.size !== null ? Math.abs(r.menu.size - ask.grams) : Number.MAX_SAFE_INTEGER);
      same.sort((a, b) => rank(a) - rank(b) || gap(a) - gap(b) || (a.menu.size ?? 0) - (b.menu.size ?? 0));
      return { exact: same[0]!.menu, candidates: [] };
    }

    const scored: Array<{ r: Indexed; score: number }> = [];
    for (const r of rows) {
      let score = 0;
      for (const q of asks) {
        for (const c of q.cores) {
          const b = bigramsOf(c);
          score = Math.max(score, ...r.bigrams.map((x) => dice(b, x)));
          if (r.cores.some((k) => k.includes(c) || c.includes(k))) score = Math.max(score, 0.5) + 0.1;
        }
      }
      if (score >= MIN_SCORE) scored.push({ r, score });
    }
    scored.sort((a, b) => b.score - a.score || a.r.menu.full.length - b.r.menu.full.length);
    return { exact: null, candidates: scored.slice(0, limit).map((s) => s.r.menu) };
  }

  /** "맥도날드 빅맥"처럼 브랜드로 시작하는 이름을 브랜드와 메뉴 이름으로 나눈다. 아는 브랜드가 아니면 null */
  split(name: string): { brand: string; menu: string } | null {
    const words = name.replace(/\s+/g, ' ').trim().split(' ');
    for (let n = Math.min(2, words.length - 1); n >= 1; n--) {
      const brand = words.slice(0, n).join(' ');
      if (this.has(brand)) return { brand, menu: words.slice(n).join(' ') };
    }
    return null;
  }
}
