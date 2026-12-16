import type { RawCheck, RawColumn, RawLabel } from './labelMath.js';

/**
 * 검증 모델이 글자 그대로 옮겨 적은 표(열 제목 + 줄)에서 숫자를 뽑아 Gemini 가 읽은 값과 견줄 수 있는 모양으로 바꾼다.
 *
 * 검증 모델(nemotron-3.5-super-vl)에게 "단백질은 몇 g 인가"를 바로 물으면, 추론을 끄면 옆 줄의 숫자를 적고(당류 12g 을 단백질로),
 * 추론을 켜면 맞지만 13~34초가 걸린다. 표를 줄째로 옮겨 적게만 하면 추론 없이 1~4초에 정확하다 → 숫자를 고르는 일은 여기서 한다.
 */
export interface LabelCopy {
  columns: string[];
  rows: Array<{ name: string; cells: string[] }>;
}

type ColumnKey = 'per_serving' | 'per_total' | 'per_100';
type CellKey = 'kcal' | 'carbs_g' | 'protein_g' | 'fat_g';
const COLUMNS: ColumnKey[] = ['per_serving', 'per_total', 'per_100'];
const CELLS: CellKey[] = ['kcal', 'carbs_g', 'protein_g', 'fat_g'];

const num = (s: string) => Number(s.replace(/,/g, ''));
const clean = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim();

type Nutrient = Exclude<CellKey, 'kcal'> | 'sugar_g' | 'fiber_g' | 'sugar_alcohol_g' | 'sat_fat_g' | 'trans_fat_g' | 'sodium_mg';
/** 줄의 이름 → 영양소. 더 자세한 이름이 먼저다 ("포화지방"은 "지방"이 아니다). null = 쓰지 않는 줄 */
const NAMES: Array<[RegExp, Nutrient | null]> = [
  [/열량|칼로리|에너지|kcal/i, null],
  [/당알코올|에리스리톨|알룰로스|말티톨|자일리톨|소르비톨/, 'sugar_alcohol_g'],
  [/식이\s*섬유/, 'fiber_g'],
  [/첨가당|콜레스테롤|오메가|불포화/, null],
  [/포화\s*지방/, 'sat_fat_g'],
  [/트랜스\s*지방/, 'trans_fat_g'],
  [/당류|^당$/, 'sugar_g'],
  [/나트륨/, 'sodium_mg'],
  [/탄수화물/, 'carbs_g'],
  [/단백질/, 'protein_g'],
  [/지방/, 'fat_g'],
];
const nutrientOf = (name: string): Nutrient | null => NAMES.find(([re]) => re.test(clean(name)))?.[1] ?? null;

interface Amount {
  value: number | null;
  pct: number | null;
}

/** 한 줄에서 그 단위의 값들 (왼쪽부터, 열마다 하나). 바로 뒤의 % 는 그 값의 기준치 비율이다. "?" 는 읽지 못한 칸 */
function amountsOf(text: string, unit: 'g' | 'mg'): Amount[] {
  const out: Amount[] = [];
  for (const m of clean(text).matchAll(/(\?|\d[\d,]*(?:\.\d+)?)\s*(kcal|mg|ml|g|%)?/gi)) {
    const u = m[2]?.toLowerCase();
    if (u === '%') {
      const last = out.at(-1);
      if (last && last.pct === null && m[1] !== '?') last.pct = num(m[1]!);
    } else if (u === unit || (m[1] === '?' && !u)) out.push({ value: m[1] === '?' ? null : num(m[1]!), pct: null });
  }
  return out;
}

const BASES: Array<[RegExp, ColumnKey]> = [
  [/총/g, 'per_total'],
  [/100\s*(?:g|ml)/gi, 'per_100'],
  [/\d*\s*(?:회|봉지|봉|개|컵|병|캔|조각|포|팩|인분|스쿱)|제공량|serving/gi, 'per_serving'],
];
/** 글에서 마지막으로 나온 기준 ("총 내용량 450g / 1회 제공량 150g당" → 1회 제공량) */
function basisOf(text: string): ColumnKey | null {
  let best: { at: number; key: ColumnKey } | null = null;
  // "총 10회 제공량"은 총 내용량이다
  const t = clean(text).replace(/총\s*\d+\s*(?:회|봉지|개)\s*(?:제공량)?/g, '총');
  for (const [re, key] of BASES) for (const m of t.matchAll(re)) if (!best || m.index >= best.at) best = { at: m.index, key };
  return best?.key ?? null;
}

/** 열량: 값마다 바로 앞의 말로 기준을 안다 ("1봉지당 85 kcal", "총 343 kcal"). 표 아래의 "2,000kcal 기준"은 뺀다 */
function kcalsOf(copy: LabelCopy): Array<{ value: number; basis: ColumnKey | null }> {
  const text = (r: LabelCopy['rows'][number]) => clean([r.name, ...r.cells].join(' | '));
  const usable = copy.rows.filter((r) => nutrientOf(r.name) === null && /kcal/i.test(text(r)) && !/기준이므로|필요\s*열량|1일\s*영양/.test(text(r)));
  const named = usable.filter((r) => /열량|칼로리|에너지/.test(r.name));
  const read = (rows: typeof usable) =>
    rows.flatMap((r) => {
      const out: Array<{ value: number; basis: ColumnKey | null }> = [];
      let from = 0;
      const t = text(r);
      for (const m of t.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*kcal/gi)) {
        out.push({ value: num(m[1]!), basis: basisOf(t.slice(from, m.index)) });
        from = m.index + m[0].length;
      }
      return out;
    });
  return read(named.length > 0 ? named.slice(0, 1) : usable.slice(0, 1));
}

/** 열 제목 → 기준. "1일 영양성분 기준치에 대한 비율" 같은 % 칸의 제목은 열이 아니다 */
const titleBases = (columns: string[]) =>
  columns
    .map((c) => clean(c).replace(/1일.*$/, '').trim())
    .filter((c) => c && !/비율|기준치|%/.test(c))
    .map(basisOf)
    .filter((b): b is ColumnKey => b !== null);

const filled = (c: RawColumn | null | undefined) => CELLS.filter((k) => typeof c?.[k] === 'number');
const close = (a: number, b: number) => Math.abs(a - b) < 0.051;
/** 두 열에서 값이 다른 칸의 수 (둘 다 읽은 칸만) */
const clashes = (a: RawColumn, b: RawColumn) => CELLS.filter((k) => typeof a[k] === 'number' && typeof b[k] === 'number' && !close(a[k]!, b[k]!)).length;

/** 옮겨 적은 열들을 Gemini 의 열에 놓는 모든 방법 (같은 자리에 둘을 놓지 않는다) */
function placements(n: number, keys: ColumnKey[]): ColumnKey[][] {
  if (n === 0) return [[]];
  return keys.flatMap((k) => placements(n - 1, keys.filter((x) => x !== k)).map((rest) => [k, ...rest]));
}

const grams = (text: string, re: RegExp) => {
  const m = re.exec(text);
  return m ? num(m[1]!) : null;
};

/**
 * 옮겨 적은 표 → 견줄 수 있는 값. like 는 Gemini 가 읽은 값이고, 어느 열이 어느 열인지 맞추는 데만 쓴다 (숫자를 고치지 않는다).
 * 견줄 칸이 모자라면 null → 대조하지 못한 것으로 본다 (한두 칸만 같은 것을 "대조했다"고 하지 않는다).
 */
export function labelFromCopy(copy: LabelCopy, like: RawLabel | null = null): RawLabel | null {
  const byName = new Map<Nutrient, Amount[]>();
  let unclear = false;
  for (const r of copy.rows) {
    const key = nutrientOf(r.name);
    const text = [r.name, ...r.cells].join(' | ');
    if (/\?/.test(text)) unclear = true;
    if (!key || byName.has(key)) continue;
    let amounts = amountsOf(text, key === 'sodium_mg' ? 'mg' : 'g');
    // 단위 없이 숫자만 적힌 화면 ("탄수화물 43")
    if (amounts.length === 0) amounts = r.cells.map(clean).filter((c) => /^\d[\d,]*(\.\d+)?$/.test(c)).map((c) => ({ value: num(c), pct: null }));
    if (amounts.length > 0) byName.set(key, amounts);
  }
  const kcals = kcalsOf(copy);
  const macros = (['carbs_g', 'protein_g', 'fat_g'] as const).map((k) => byName.get(k) ?? []);
  const n = Math.min(3, Math.max(kcals.length > 0 ? 1 : 0, ...macros.map((m) => m.length)));
  if (n === 0) return null;

  const titles = titleBases(copy.columns);
  const kinds: Array<ColumnKey | null> = Array.from({ length: n }, (_, i) => (titles.length === n && new Set(titles).size === n ? titles[i]! : n === 1 ? (kcals[0]?.basis ?? titles[0] ?? null) : null));
  const cols: RawColumn[] = Array.from({ length: n }, (_, i) => ({
    kcal: kcals.length === n ? kcals[i]!.value : (kcals.find((k) => k.basis !== null && k.basis === kinds[i])?.value ?? null),
    carbs_g: macros[0]![i]?.value ?? null,
    protein_g: macros[1]![i]?.value ?? null,
    fat_g: macros[2]![i]?.value ?? null,
  }));

  // 열을 제자리에 놓는다: 제목으로 아는 것이 먼저, 모르거나 Gemini 에 없는 열이면 숫자가 가장 잘 맞는 자리
  const theirs = COLUMNS.filter((k) => filled(like?.[k]).length > 0);
  const known = kinds.every((k): k is ColumnKey => k !== null) && new Set(kinds).size === n;
  let place: Array<ColumnKey | null>;
  if (theirs.length === 0) place = kinds.map((k, i) => k ?? COLUMNS[i]!);
  else if (known && kinds.every((k) => theirs.includes(k!))) place = kinds;
  else {
    const use = cols.slice(0, theirs.length);
    const best = placements(use.length, theirs)
      .map((p) => ({ p, bad: p.reduce((s, k, i) => s + clashes(use[i]!, like![k]!), 0) }))
      .sort((a, b) => a.bad - b.bad)[0]!;
    place = cols.map((_, i) => best.p[i] ?? null);
  }

  const out: RawLabel = { serving_name: null, serving_grams: null, total_grams: null, per_serving: null, per_total: null, per_100: null, check: null, legible: !unclear };
  place.forEach((k, i) => {
    if (k && filled(cols[i]).length > 0) out[k] = cols[i]!;
  });
  if (like) {
    const need = Math.min(3, ...theirs.filter((k) => out[k]).map((k) => filled(like[k]).length));
    const shared = (k: ColumnKey) => filled(like[k]).filter((c) => typeof out[k]?.[c] === 'number').length;
    if (theirs.length === 0 || !theirs.some((k) => out[k] && shared(k) >= need)) return null;
  }

  const all = clean(copy.rows.map((r) => [r.name, ...r.cells].join(' ')).join(' / '));
  // 기준량은 Gemini 도 읽었을 때만 견준다 (표기 방식이 다양해서 한쪽에만 있는 것은 근거가 되지 않는다)
  if (!like || like.total_grams) out.total_grams = grams(all, /총\s*(?:내용량|\d+\s*회\s*제공량)\s*[:(]?\s*(\d[\d,]*(?:\.\d+)?)\s*(?:g|ml)/i);
  if (!like || like.serving_grams) out.serving_grams = grams(all, /1\s*(?:회\s*제공량|봉지|봉|개|컵|병|캔|조각|포|팩)\s*[:(]?\s*(\d[\d,]*(?:\.\d+)?)\s*(?:g|ml)/i) ?? grams(all, /\(\s*(\d[\d,]*(?:\.\d+)?)\s*(?:g|ml)\s*[×x*]\s*\d+/i);

  const firstKey = place[0] ?? null;
  if (firstKey) {
    const of = (k: Nutrient) => byName.get(k)?.[0]?.value ?? null;
    const pct = (k: Nutrient) => byName.get(k)?.[0]?.pct ?? null;
    const check: RawCheck = {
      basis: firstKey === 'per_total' ? 'total' : firstKey === 'per_100' ? '100' : 'serving',
      sugar_g: of('sugar_g'), fiber_g: of('fiber_g'), sugar_alcohol_g: of('sugar_alcohol_g'), sat_fat_g: of('sat_fat_g'), trans_fat_g: of('trans_fat_g'), sodium_mg: of('sodium_mg'),
      carbs_pct: pct('carbs_g'), protein_pct: pct('protein_g'), fat_pct: pct('fat_g'),
    };
    out.check = check;
  }
  return out;
}
