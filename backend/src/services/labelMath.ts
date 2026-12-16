import { MAX_GRAMS, MAX_KCAL_PER_100, MAX_PER_SERVING_G, MAX_PER_SERVING_KCAL, isValidPer100, normalizePer100, round1, type Category, type Per100g, type PerServing } from '../lib/nutrition.js';

/**
 * 영양성분(제품 뒷면의 표, 키오스크·앱의 영양정보 화면, 메뉴별 칼로리 목록)에서 읽은 숫자를 다루는 계산.
 * AI 는 숫자를 읽기만 하고, 여기서 서버가 계산·검산한다. 외부 호출은 없다.
 *
 *  1) resolveLabel: 읽은 숫자 → 고를 수 있는 분량과 그 분량의 값
 *     - 적힌 숫자가 정답이다. 열량(kcal)이 적혀 있으면 그 값을 쓴다 (4·4·9 로 다시 만들지 않는다).
 *       당알코올·식이섬유가 든 제품은 표기 열량이 공식보다 낮은 것이 정상이다.
 *     - g 이 적혀 있으면 g 단위(먹은 양 = 그 g), 없으면 제공량 단위("1회 제공량 × 1"). g 을 지어내지 않는다.
 *     - 열량만 있고 탄·단·지가 없으면(메뉴별 칼로리 목록) 그 음식의 일반적인 비율을 표기 열량에 맞춰 나눈다 (추정 표시).
 *  2) labelRisks: 잘못 읽었을 수 있다는 신호. 사용자에게 보여 주지 않고, 다시 확인할지 정하는 데만 쓴다.
 *  3) evidenceScore / resolveReadings: 두 번 읽은 값이 다를 때 표 안의 근거(% 기준치, 열 사이 대조, 열량 식, 상하 관계)로 고른다.
 */

/** AI 가 읽은 한 열 (1회 제공량당 / 총 내용량당 / 100g당). 표에 없는 칸은 null */
export interface RawColumn {
  kcal?: number | null;
  carbs_g?: number | null;
  protein_g?: number | null;
  fat_g?: number | null;
}

/** 검산용으로 함께 읽은 값 (basis 열 기준) */
export interface RawCheck {
  basis?: 'serving' | 'total' | '100' | null;
  sugar_g?: number | null;
  fiber_g?: number | null;
  sugar_alcohol_g?: number | null;
  sat_fat_g?: number | null;
  trans_fat_g?: number | null;
  sodium_mg?: number | null;
  carbs_pct?: number | null;
  protein_pct?: number | null;
  fat_pct?: number | null;
}

export interface RawLabel {
  serving_name?: string | null;
  serving_grams?: number | null;
  total_grams?: number | null;
  per_serving?: RawColumn | null;
  per_total?: RawColumn | null;
  per_100?: RawColumn | null;
  check?: RawCheck | null;
  legible?: boolean | null;
  /** 영양성분이 적힌 영역: [왼쪽, 위, 오른쪽, 아래], 사진 대비 0~1 */
  bbox?: number[] | null;
  /** 2장일 때 영양성분이 있는 사진의 번호 (1 또는 2) */
  image?: number | null;
}

/** 화면에서 고를 수 있는 분량 하나 */
export interface LabelOption {
  kind: 'serving' | 'total' | 'hundred';
  /** "1봉지", "1회 제공량", "총 내용량", "100g", "1인분" */
  name: string;
  /** 이 분량의 g. 표에 g 이 없으면 null → 제공량 단위로 기록한다 */
  grams: number | null;
  /** 이 분량 1개에 든 값. 표에 그 열이 있으면 적힌 숫자 그대로, 없으면 다른 열에서 환산한 값 */
  per: PerServing;
  /** g 을 아는 분량: g 단위로 저장할 때 쓰는 100g당 값 */
  per_100g: Per100g | null;
}

export interface LabelView {
  options: LabelOption[];
  /** 표에 열량만 있어서 탄·단·지는 그 음식의 일반적인 비율로 나눈 추정값이다 */
  macros_estimated: boolean;
}

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const okGrams = (g: number | null | undefined): g is number => fin(g) && g > 0 && g <= MAX_GRAMS;
const nonNeg = (v: number | null | undefined): number | null => (fin(v) && v >= 0 ? v : null);

/** 읽은 한 열을 정리한다: 음수·비현실적인 값은 버린다. 열량과 탄·단·지가 모두 없으면 null */
function cleanColumn(c: RawColumn | null | undefined): { kcal: number | null; macros: { carbs: number; protein: number; fat: number } | null } | null {
  if (!c) return null;
  const kcalRaw = nonNeg(c.kcal);
  const kcal = kcalRaw !== null && kcalRaw <= MAX_PER_SERVING_KCAL ? kcalRaw : null;
  const [carbs, protein, fat] = [nonNeg(c.carbs_g), nonNeg(c.protein_g), nonNeg(c.fat_g)];
  // 탄·단·지는 셋 다 읽었을 때만 쓴다 (하나라도 없으면 합계를 믿을 수 없다). 표에 없는 칸은 null 로 온다 → "열량만 있는 줄"
  const macros = carbs !== null && protein !== null && fat !== null && Math.max(carbs, protein, fat) <= MAX_PER_SERVING_G ? { carbs, protein, fat } : null;
  if (kcal === null && !macros) return null;
  // 열량도 없고 탄·단·지가 모두 0 이면 읽은 것이 없는 열이다
  if (kcal === null && macros && macros.carbs + macros.protein + macros.fat === 0) return null;
  return { kcal, macros };
}
type Column = NonNullable<ReturnType<typeof cleanColumn>>;

/** 한 열을 다른 기준량으로 환산한다 (factor 배) */
const scale = (c: Column, factor: number): Column => ({
  kcal: c.kcal === null ? null : c.kcal * factor,
  macros: c.macros ? { carbs: c.macros.carbs * factor, protein: c.macros.protein * factor, fat: c.macros.fat * factor } : null,
});

// -----------------------------------------------------------------------------
// 열량의 식: kcal = 탄수화물 g × 4 + 단백질 g × 4 + 지방 g × 9
//   열량은 적혀 있는데 탄·단·지가 적혀 있지 않으면, 이 식이 성립하도록 탄·단·지를 정한다.
//   모르는 것은 "셋의 비율"뿐이다. 비율은 음식 자료 → AI 의 추정 → 종류별 일반 비율 순으로 가져온다.
//   어떤 경우에도 열량이 있는데 탄·단·지가 0 인 값은 내보내지 않는다.
// -----------------------------------------------------------------------------
export const KCAL_PER_G = { carbs: 4, protein: 4, fat: 9 } as const;
type Macro = { carbs: number; protein: number; fat: number };
const MACROS = ['carbs', 'protein', 'fat'] as const;

/** 탄·단·지에서 나오는 열량 */
export const macroKcal = (m: Macro): number => m.carbs * KCAL_PER_G.carbs + m.protein * KCAL_PER_G.protein + m.fat * KCAL_PER_G.fat;

/**
 * 종류별로 열량이 탄수화물·단백질·지방에서 오는 비율(%). 음식 자료에도 없고 AI 도 비율을 적지 않았을 때 쓰는 마지막 추정이다.
 * (한국인 영양소 섭취기준의 에너지 적정 비율 탄 55~65 · 단 7~20 · 지 15~30 을 가운데에 두고, 기름을 많이 쓰는 종류는 지방 쪽으로 옮긴 값)
 */
const CATEGORY_ENERGY_SPLIT: Record<Category, readonly [number, number, number]> = {
  한식: [55, 18, 27],
  중식: [48, 15, 37],
  일식: [55, 20, 25],
  양식: [45, 15, 40],
  분식: [58, 12, 30],
  아시안: [55, 17, 28],
  패스트푸드: [42, 15, 43],
  '샐러드/건강식': [35, 25, 40],
  '디저트/간식': [55, 6, 39],
  음료: [75, 10, 15],
  기타: [50, 15, 35],
};

/** 그 종류의 일반적인 탄·단·지 비율 (g 의 비. 크기는 의미가 없다) */
export function categoryRatio(category: Category): Per100g {
  const [c, p, f] = CATEGORY_ENERGY_SPLIT[category];
  return { carbs: c / KCAL_PER_G.carbs, protein: p / KCAL_PER_G.protein, fat: f / KCAL_PER_G.fat };
}

const usable = (ratio: Per100g | null | undefined): Per100g | null => (ratio && macroKcal(ratio) > 0 ? ratio : null);

/** 열량만 있는 열: 비율(ratio, 없으면 fallback)대로 나눠 kcal = 4·탄 + 4·단 + 9·지 가 되게 한다 */
function macrosFromRatio(kcal: number, ratio: Per100g | null, fallback: Per100g | null): Macro {
  const r = usable(ratio) ?? usable(fallback);
  if (!r) return { carbs: 0, protein: 0, fat: 0 };
  const f = kcal / macroKcal(r);
  return { carbs: r.carbs * f, protein: r.protein * f, fat: r.fat * f };
}

/**
 * 줄마다의 열량과 전체의 탄·단·지 합계를 둘 다 맞춘다 (메뉴 목록 + 영양소 상세).
 *   ① 탄·단·지마다 줄들을 더하면 적힌 합계와 같다  ② 줄마다 4·탄 + 4·단 + 9·지 가 그 줄의 열량(의 몫)과 같다
 * 처음 값은 그 음식의 추정 비율이고, 두 조건이 함께 맞을 때까지 줄과 열을 번갈아 맞춘다 (반복 비례 맞춤).
 * 결과는 0.1g 단위이며 ①은 정확히, ②는 반올림만큼의 차이로 성립한다.
 */
export function fitToTotals(rows: Array<{ kcal: number; prior: Macro }>, totals: Macro): Macro[] {
  const colTarget = MACROS.map((k) => Math.max(0, totals[k]) * KCAL_PER_G[k]);
  const colSum = colTarget.reduce((a, b) => a + b, 0);
  if (rows.length === 0 || colSum <= 0) return rows.map(() => ({ carbs: 0, protein: 0, fat: 0 }));
  const kcalSum = rows.reduce((s, r) => s + Math.max(0, r.kcal), 0);
  // 적힌 합계의 열량(4·4·9)과 줄들의 열량 합이 조금 다를 수 있다(표기 반올림, 식이섬유) → 줄의 몫으로 본다
  const rowTarget = rows.map((r) => (kcalSum > 0 ? (Math.max(0, r.kcal) / kcalSum) * colSum : colSum / rows.length));
  const energy = rows.map((r, i) => {
    const e = MACROS.map((k) => Math.max(0, r.prior[k]) * KCAL_PER_G[k]);
    const s = e.reduce((a, b) => a + b, 0);
    // 전체의 비율을 2% 섞는다: 어떤 영양소가 0 인 추정만 모여 있어도 합계를 채울 수 있다
    return colTarget.map((c, k) => rowTarget[i]! * (0.98 * (s > 0 ? e[k]! / s : c / colSum) + 0.02 * (c / colSum)));
  });
  const fitColumns = () => {
    for (let k = 0; k < 3; k++) {
      const s = energy.reduce((a, r) => a + r[k]!, 0);
      if (s > 0) for (const r of energy) r[k] = (r[k]! * colTarget[k]!) / s;
    }
  };
  for (let n = 0; n < 80; n++) {
    fitColumns();
    let worst = 0;
    energy.forEach((r, i) => {
      const s = r.reduce((a, b) => a + b, 0);
      if (s <= 0) return;
      const f = rowTarget[i]! / s;
      worst = Math.max(worst, Math.abs(f - 1));
      for (let k = 0; k < 3; k++) r[k] = r[k]! * f;
    });
    if (worst < 1e-7) break;
  }
  fitColumns(); // 합계는 정확해야 한다
  const out = rows.map(() => ({ carbs: 0, protein: 0, fat: 0 }));
  MACROS.forEach((key, k) => {
    // 0.1g 단위로 내림한 뒤, 모자란 만큼을 나머지가 큰 줄부터 0.1g 씩 준다 → 더하면 적힌 합계와 같다
    const exact = energy.map((r) => (r[k]! / KCAL_PER_G[key]) * 10);
    const base = exact.map((v) => Math.floor(v + 1e-9));
    let left = Math.round(Math.max(0, totals[key]) * 10) - base.reduce((a, b) => a + b, 0);
    const order = exact.map((v, i) => [v - base[i]!, i] as const).sort((a, b) => b[0] - a[0]);
    for (let j = 0; left > 0 && order.length > 0; j = (j + 1) % order.length, left--) base[order[j]![1]]! += 1;
    base.forEach((v, i) => (out[i]![key] = v / 10));
  });
  return out;
}

function toPer(c: Column, ratio: Per100g | null, fallback: Per100g | null): PerServing {
  const m = c.macros ?? macrosFromRatio(c.kcal ?? 0, ratio, fallback);
  return {
    carbs: round1(m.carbs),
    protein: round1(m.protein),
    fat: round1(m.fat),
    ...(c.kcal === null ? {} : { kcal: round1(c.kcal) }),
  };
}

/**
 * g 을 아는 분량의 100g당 값. 표기 열량은 항상 함께 넘긴다 → 그 분량의 kcal 이 표에 적힌 값과 같아진다.
 * 기준량보다 영양소가 뚜렷이 많으면(탄+단+지 > 기준량 × 1.05) 잘못 읽은 열이다 → null.
 */
function per100Of(per: PerServing, grams: number): Per100g | null {
  const kcal = per.kcal === null || per.kcal === undefined ? null : (per.kcal / grams) * 100;
  const p = normalizePer100({
    carbs: (per.carbs / grams) * 100,
    protein: (per.protein / grams) * 100,
    fat: (per.fat / grams) * 100,
    kcal: kcal !== null && kcal <= MAX_KCAL_PER_100 ? kcal : null,
  });
  return isValidPer100(p) ? p : null;
}

export interface ResolvedLabel {
  view: LabelView;
  /** 열량만 읽어서 탄·단·지 비율이 필요한 표인지 (음식 자료를 찾으면 그 비율로 다시 계산한다) */
  needsRatio: boolean;
}

/**
 * 읽은 숫자로 고를 수 있는 분량을 만든다. 첫 번째 분량이 기본값이다.
 *
 *   표에 적힌 것                                  먹은 양 기본값          값
 *   1회 제공량(g 있음)                            그 g                    그 열 그대로
 *   총 내용량(g 있음)만                           총 내용량 g             그 열 그대로
 *   100g당 + 총 내용량 g                          총 내용량 g             100g당 × g / 100
 *   100g당만                                      100g × 1                100g당 그대로
 *   1회 제공량 / 1개 / 1컵 … (g 없음)             그 이름 × 1 (제공량)    그 열 그대로
 *   기준 표시 없이 값만                           1인분 × 1 (제공량)      그대로
 *
 * ratio: 열량만 있는 표에서 탄·단·지를 나눌 비율 (그 음식의 100g당 값). 없거나 0 이면 fallback(그 종류의 일반 비율)을 쓴다.
 * 쓸 수 있는 숫자가 없으면 null.
 */
export function resolveLabel(raw: RawLabel | null | undefined, ratio: Per100g | null = null, fallback: Per100g | null = null): ResolvedLabel | null {
  if (!raw) return null;
  const servingG = okGrams(raw.serving_grams) ? raw.serving_grams : null;
  const totalG = okGrams(raw.total_grams) ? raw.total_grams : null;
  const serving = cleanColumn(raw.per_serving);
  const total = cleanColumn(raw.per_total);
  const hundred = cleanColumn(raw.per_100);
  if (!serving && !total && !hundred) return null;

  const servingName = servingNameOf(raw.serving_name);
  const options: LabelOption[] = [];
  const push = (kind: LabelOption['kind'], name: string, grams: number | null, col: Column) => {
    const per = toPer(col, ratio, fallback);
    options.push({ kind, name, grams: grams === null ? null : round1(grams), per, per_100g: grams === null ? null : per100Of(per, grams) });
  };

  // g 을 아는 분량: 그 열이 없으면 100g당 열 → 다른 열 순으로 환산한다
  if (servingG) {
    const col = serving ?? (hundred ? scale(hundred, servingG / 100) : total && totalG ? scale(total, servingG / totalG) : null);
    if (col) push('serving', servingName ?? '1회 제공량', servingG, col);
  }
  if (totalG && (!servingG || Math.abs(totalG - servingG) > 0.05)) {
    const col = total ?? (hundred ? scale(hundred, totalG / 100) : serving && servingG ? scale(serving, totalG / servingG) : null);
    if (col) push('total', '총 내용량', totalG, col);
  }
  if (options.length === 0 && hundred && !serving && !total) push('hundred', '100g', 100, hundred);
  // g 을 모르는 분량 (제공량 단위): 표의 말 그대로, 기준이 적혀 있지 않으면 "1인분"
  if (options.length === 0) {
    const col = serving ?? total ?? hundred!;
    push('serving', servingName ?? '1인분', null, col);
  }
  // g 을 알지만 100g당 값이 말이 안 되는 분량(잘못 읽은 열)은 g 없이 제공량 단위로 돌린다 → 적힌 숫자는 그대로 쓴다
  for (const o of options) if (o.grams !== null && !o.per_100g) o.grams = null;

  const used = [serving, total, hundred].filter(Boolean) as Column[];
  const needsRatio = used.every((c) => c.macros === null);
  return { view: { options, macros_estimated: needsRatio }, needsRatio };
}

/** 표에서 읽은 제공량의 이름: 12자 이하, 줄바꿈·제어문자 없이 */
export function cleanName(name: string | null | undefined): string | null {
  const s = Array.from(name ?? '')
    .map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch))
    .join('')
    .split(' ')
    .filter(Boolean)
    .join(' ');
  return Array.from(s).slice(0, 12).join('').trim() || null;
}

/**
 * 제공량의 이름으로 쓸 수 있는 말인가: 분량을 나타내는 말("1회 제공량", "1개", "2조각", "1인분")만 받는다.
 * 모델이 제목의 낱말("세트", 제품명)을 기준 분량으로 적어 오면 쓰지 않는다 → "1인분".
 */
export function servingNameOf(name: string | null | undefined): string | null {
  const s = cleanName(name);
  return s && (/^\d/.test(s) || /제공량|인분|회분|serving/i.test(s)) ? s : null;
}

/** 표 영역 좌표가 쓸 수 있는 값인지: 숫자 4개, 각 0~1, 오른쪽 > 왼쪽, 아래 > 위 */
export function cleanBbox(b: unknown): [number, number, number, number] | null {
  if (!Array.isArray(b) || b.length !== 4 || !b.every((v) => fin(v) && v >= 0 && v <= 1)) return null;
  const [x0, y0, x1, y1] = b as [number, number, number, number];
  return x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : null;
}

// -----------------------------------------------------------------------------
// 검산: 표 안에는 같은 정보가 여러 번 적혀 있다
// -----------------------------------------------------------------------------
/** 1일 영양성분 기준치 (식품 등의 표시기준). "탄수화물 14g 4%" 의 % 는 14 / 324 다 */
const DAILY = { carbs: 324, protein: 55, fat: 54 } as const;
/** 당알코올 1g 의 열량: 에리스리톨은 0 에 가깝고 나머지는 약 2.4. 종류를 모르므로 0~2.4 를 모두 허용한다 */
const SUGAR_ALCOHOL_KCAL_MAX = 2.4;
/** 열량이 아주 작은 표(0~30kcal)는 표기 반올림만으로 비율이 크게 벌어진다 */
const KCAL_SLACK = 10;

interface Col {
  kcal: number | null;
  carbs: number | null;
  protein: number | null;
  fat: number | null;
}
const col = (c: RawColumn | null | undefined): Col | null =>
  c ? { kcal: nonNeg(c.kcal), carbs: nonNeg(c.carbs_g), protein: nonNeg(c.protein_g), fat: nonNeg(c.fat_g) } : null;

interface Verdict {
  pass: number;
  fail: number;
  /** 어긋난 근거의 이름 */
  failed: string[];
}

/**
 * 읽은 값이 표 안의 근거와 맞는지 센다 (근거마다 통과 / 어긋남 / 판단 불가).
 *  - % 기준치: 탄수화물 324g, 단백질 55g, 지방 54g 기준으로 역산한 값이 표의 % 와 맞는가
 *  - 열 사이: 1봉지당 × 봉지 수 ≈ 총 내용량당, 100g당 × g ÷ 100 ≈ 그 열
 *  - 열량 식: 4 × (탄 − 식이섬유 − 당알코올) + 2 × 식이섬유 + (0~2.4) × 당알코올 + 4 × 단 + 9 × 지 ≈ 표기 열량
 *  - 상하 관계: 당류 ≤ 탄수화물, 포화지방 + 트랜스지방 ≤ 지방
 *  - 열 혼동: 열량이 나트륨 값과 같은 숫자면 나트륨을 열량으로 읽은 것이다
 */
export function evidence(raw: RawLabel): Verdict {
  const v: Verdict = { pass: 0, fail: 0, failed: [] };
  const mark = (ok: boolean, name: string) => {
    if (ok) v.pass += 1;
    else {
      v.fail += 1;
      v.failed.push(name);
    }
  };
  const cols = { serving: col(raw.per_serving), total: col(raw.per_total), '100': col(raw.per_100) };
  const check = raw.check ?? null;
  const basis = check?.basis && cols[check.basis] ? cols[check.basis] : null;
  const servingG = okGrams(raw.serving_grams) ? raw.serving_grams : null;
  const totalG = okGrams(raw.total_grams) ? raw.total_grams : null;

  // % 기준치 (표의 % 는 정수로 반올림되어 있다 → ±0.5%p 에 읽은 값의 반올림 여유를 더한다)
  if (basis && check) {
    for (const k of ['carbs', 'protein', 'fat'] as const) {
      const pct = nonNeg(check[`${k}_pct`]);
      const g = basis[k];
      if (pct === null || g === null) continue;
      mark(Math.abs((g / DAILY[k]) * 100 - pct) <= 0.5 + 50 / DAILY[k] + 0.05, `pct_${k}`);
    }
    // 상하 관계
    const sugar = nonNeg(check.sugar_g);
    if (sugar !== null && basis.carbs !== null) mark(sugar <= basis.carbs + 0.5, 'sugar_gt_carbs');
    const sat = nonNeg(check.sat_fat_g);
    if (sat !== null && basis.fat !== null) mark(sat + (nonNeg(check.trans_fat_g) ?? 0) <= basis.fat + 0.5, 'satfat_gt_fat');
    // 열 혼동
    const sodium = nonNeg(check.sodium_mg);
    if (sodium !== null && sodium > 0 && basis.kcal !== null) mark(Math.abs(basis.kcal - sodium) > 0.5, 'kcal_eq_sodium');
  }

  // 열량 식 (열마다): 공식 값이 표기 열량의 0.8~1.2 배 안에 드는가.
  //  - 공식 값이 표기 열량보다 뚜렷이 작다 → 탄·단·지를 덜 읽었다
  //  - 공식 값이 뚜렷이 크다 → 당알코올·식이섬유가 있으면 정상(그만큼 빼고 본다), 없으면 잘못 읽었다
  // 식이섬유·당알코올은 검산용 값이 있는 열(basis)에서만 안다. 표에 검산용 값이 없으면 처음 읽은 열로 본다.
  const primary = basis ?? (check ? null : (cols.serving ?? cols.total ?? cols['100']));
  for (const [name, c] of Object.entries(cols)) {
    if (!c || c.kcal === null || c.carbs === null || c.protein === null || c.fat === null) continue;
    const fiber = c === basis ? (nonNeg(check?.fiber_g) ?? 0) : 0;
    const polyol = c === basis ? (nonNeg(check?.sugar_alcohol_g) ?? 0) : 0;
    const netCarbs = Math.max(0, c.carbs - fiber - polyol);
    const low = 4 * netCarbs + 2 * fiber + 4 * c.protein + 9 * c.fat;
    const high = low + SUGAR_ALCOHOL_KCAL_MAX * polyol + 2 * fiber; // 식이섬유를 4kcal 로 센 표도 있다
    const underRead = high < c.kcal * 0.8 - KCAL_SLACK;
    const overRead = low > c.kcal * 1.2 + KCAL_SLACK;
    // 그 밖의 열은 식이섬유·당알코올을 몰라서, 표기 열량이 공식보다 낮은 것은 문제 삼지 않는다
    mark(c === primary ? !underRead && !overRead : !underRead, `kcal_formula_${name}`);
  }

  // 열 사이 대조
  const cross = (a: Col | null, b: Col | null, factor: number | null, name: string) => {
    if (!a || !b || factor === null) return;
    for (const k of ['kcal', 'carbs', 'protein', 'fat'] as const) {
      const x = a[k];
      const y = b[k];
      if (x === null || y === null) continue;
      // 표의 반올림(±0.5)이 배수만큼 쌓인다. 열량은 5kcal 단위로 적는 표가 많다
      const tol = (k === 'kcal' ? 3 : 0.6) * Math.max(1, factor) + (k === 'kcal' ? Math.max(3, y * 0.04) : 1);
      mark(Math.abs(x * factor - y) <= tol, `cross_${name}_${k}`);
    }
  };
  cross(cols.serving, cols.total, servingG && totalG ? totalG / servingG : null, 'serving_total');
  cross(cols['100'], cols.serving, servingG ? servingG / 100 : null, '100_serving');
  cross(cols['100'], cols.total, totalG ? totalG / 100 : null, '100_total');

  // 기준량보다 영양소가 많을 수는 없다
  const over = (c: Col | null, g: number | null, name: string) => {
    if (!c || g === null || c.carbs === null || c.protein === null || c.fat === null) return;
    mark(c.carbs + c.protein + c.fat <= g * 1.05 + 1, `over_${name}`);
  };
  over(cols.serving, servingG, 'serving');
  over(cols.total, totalG, 'total');
  over(cols['100'], 100, '100');
  return v;
}

/**
 * 표가 사진에서 차지하는 넓이가 이보다 작으면 글자가 작아 잘못 읽기 쉽다 → 숫자가 서로 맞아 보여도 확대해서 다시 읽는다.
 * AI 가 적는 영역은 실행마다 조금씩 다르다: 2% 로 두었더니 1.8~2.3% 인 표가 어떤 때는 그냥 통과했다 (263kcal 를 141kcal 로).
 */
export const SMALL_LABEL_AREA = 0.04;

/**
 * 잘못 읽었을 수 있다는 신호. 하나라도 있으면 다시 확인한다 (사용자에게는 보여 주지 않는다).
 * 표기 열량이 공식보다 낮은 것만으로는 신호가 아니다 — 당알코올·식이섬유가 든 제품은 그것이 정상이다.
 */
export function labelRisks(raw: RawLabel): string[] {
  const risks = [...evidence(raw).failed];
  if (raw.legible === false) risks.push('not_legible');
  const box = cleanBbox(raw.bbox);
  if (box && (box[2] - box[0]) * (box[3] - box[1]) < SMALL_LABEL_AREA) risks.push('small_area');
  return risks;
}

// -----------------------------------------------------------------------------
// 두 번 읽은 값이 다를 때
// -----------------------------------------------------------------------------
type ColumnKey = 'per_serving' | 'per_total' | 'per_100';
type CellKey = keyof RawColumn;
/** 두 값이 표의 표기 단위(0.1) 안에서 같은가 */
const same = (a: number | null | undefined, b: number | null | undefined) => (a ?? null) === null || (b ?? null) === null ? (a ?? null) === (b ?? null) : Math.abs(a! - b!) < 0.051;

export interface ReadingDiff {
  /** 예: 'per_serving.kcal', 'serving_grams' */
  field: string;
  a: number | null;
  b: number | null;
}

/** 두 읽기에서 값이 다른 칸 (열량·탄·단·지·기준량). b 가 읽지 못한 칸(null)은 다른 것으로 치지 않는다 */
export function diffReadings(a: RawLabel, b: RawLabel): ReadingDiff[] {
  const out: ReadingDiff[] = [];
  for (const g of ['serving_grams', 'total_grams'] as const) {
    if (fin(b[g]) && !same(a[g], b[g])) out.push({ field: g, a: a[g] ?? null, b: b[g] ?? null });
  }
  for (const c of ['per_serving', 'per_total', 'per_100'] as const) {
    for (const k of ['kcal', 'carbs_g', 'protein_g', 'fat_g'] as const) {
      const x = a[c]?.[k] ?? null;
      const y = b[c]?.[k] ?? null;
      if (y !== null && !same(x, y)) out.push({ field: `${c}.${k}`, a: x, b: y });
    }
  }
  return out;
}

function withField(raw: RawLabel, field: string, value: number | null): RawLabel {
  if (!field.includes('.')) return { ...raw, [field]: value };
  const [c, k] = field.split('.') as [ColumnKey, CellKey];
  return { ...raw, [c]: { ...(raw[c] ?? {}), [k]: value } };
}

export interface Resolution {
  /** 고른 값을 넣은 읽기 */
  label: RawLabel;
  /** 근거로 갈린 칸 수 / 근거로 갈리지 않아 a 의 값을 그대로 둔 칸 */
  decided: number;
  undecided: ReadingDiff[];
}

/** 다른 칸이 이보다 많으면 조합을 다 보지 않고 한 칸씩 본다 (2^10 = 1024 조합까지) */
const MAX_JOINT_DIFFS = 10;

/**
 * 두 읽기(a = 1차, b = 다른 모델 또는 확대해서 다시 읽은 값)가 다른 칸마다, 표 안의 근거에 더 잘 맞는 값을 고른다.
 * 잘못 읽은 칸들은 서로 맞물려 있다(나트륨 열을 열량으로 읽으면 1봉지당·총 내용량당이 함께 틀린다). 그래서 한 칸씩이 아니라
 * "어느 칸을 b 의 값으로 할지"의 모든 조합에 근거 점수(통과 − 어긋남)를 매겨, 가장 높은 조합을 고른다.
 * 가장 높은 조합이 여럿이고 그 사이에서 값이 갈리는 칸은 정하지 못한 것이다 (a 의 값을 그대로 둔다).
 * 검산용 값(check)은 b 가 읽었고 a 에 없으면 가져온다 — 근거가 늘어난다.
 * (b 를 믿을 수 없을 때는 borrowCheck = false: 믿을 수 없는 검산용 값으로 근거를 매기지 않는다)
 */
export function resolveReadings(a: RawLabel, b: RawLabel, borrowCheck = true): Resolution {
  const score = (r: RawLabel) => {
    const e = evidence(r);
    return e.pass - e.fail;
  };
  const base: RawLabel = borrowCheck ? { ...a, check: mergeCheck(a.check, b.check) } : a;
  const diffs = diffReadings(base, b);
  if (diffs.length === 0) return { label: base, decided: 0, undecided: [] };
  const build = (mask: number) => diffs.reduce((l, d, i) => (mask & (1 << i) ? withField(l, d.field, d.b) : l), base);

  if (diffs.length > MAX_JOINT_DIFFS) {
    let label = base;
    const undecided: ReadingDiff[] = [];
    for (const d of diffs) {
      const alt = withField(label, d.field, d.b);
      const [s0, s1] = [score(label), score(alt)];
      if (s1 > s0) label = alt;
      else if (s1 === s0) undecided.push(d);
    }
    return { label, decided: diffs.length - undecided.length, undecided };
  }

  let best = -Infinity;
  let winners: number[] = [];
  for (let mask = 0; mask < 1 << diffs.length; mask++) {
    const s = score(build(mask));
    if (s > best) {
      best = s;
      winners = [mask];
    } else if (s === best) winners.push(mask);
  }
  // 가장 높은 조합들이 모두 같은 값을 고른 칸만 정해진 것이다
  let chosen = 0;
  const undecided: ReadingDiff[] = [];
  diffs.forEach((d, i) => {
    const picks = new Set(winners.map((m) => (m >> i) & 1));
    if (picks.size > 1) undecided.push(d);
    else if (picks.has(1)) chosen |= 1 << i;
  });
  return { label: build(chosen), decided: diffs.length - undecided.length, undecided };
}

function mergeCheck(a: RawCheck | null | undefined, b: RawCheck | null | undefined): RawCheck | null {
  if (!a) return b ?? null;
  if (!b || (b.basis ?? null) !== (a.basis ?? null)) return a;
  const out: RawCheck = { ...a };
  for (const k of Object.keys(b) as Array<keyof RawCheck>) {
    if (k !== 'basis' && (out[k] ?? null) === null && fin(b[k])) (out as Record<string, unknown>)[k] = b[k];
  }
  return out;
}
