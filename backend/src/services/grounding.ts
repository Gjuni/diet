/**
 * AI 가 쓴 문장 속 숫자가 근거 있는 값인지 확인한다 (지어낸 숫자 걸러내기).
 *
 * 코치는 숫자를 근거로 말한다. 그런데 그 숫자가 입력에 없는 값이면(잘못 계산했거나 지어냈거나) 문장 전체를 믿을 수 없다.
 *  - 문장에서 단위가 붙은 숫자(kcal, kg, g, %, 세트, 분)를 뽑는다.
 *  - 각 숫자가 "같은 단위의 사실"(코치에게 보낸 입력 JSON 의 값 + 서버가 확정한 값) 중 하나와 맞는지 본다. 반올림은 허용한다.
 *    단위는 입력의 키 이름으로 안다: `protein_g` → g, `target_kcal` → kcal, `weight_change_pct` → %.
 *    그래서 "단백질 5g" 이 우연히 다른 값(5%)과 같다고 통과하지 않는다.
 *  - 하나라도 맞지 않으면 호출한 쪽이 그 답을 버린다 (다시 시키고, 그래도 안 되면 규칙으로 만든 문구를 쓴다).
 *
 * 보지 않는 것:
 *  - "300~500kcal" 같은 범위, "1kg 당" 같은 기준 표현: 사용자의 기록이 아니라 일반 지침이다.
 *  - 단위가 없는 숫자, 횟수·날짜: 잘못 걸러낼 위험이 더 크다.
 */

export type Unit = 'kcal' | 'kg' | 'g' | '%' | '세트' | '분';
export const UNITS: readonly Unit[] = ['kcal', 'kg', 'g', '%', '세트', '분'];

/** 단위별 사실 */
export type Facts = Record<Unit, number[]>;

export const emptyFacts = (): Facts => ({ kcal: [], kg: [], g: [], '%': [], 세트: [], 분: [] });

/** 코치 문장에 써도 되는 일반 지침의 숫자 (prompts/coach_persona.md 에 적힌 값) */
export const GUIDELINE_FACTS: Partial<Facts> = {
  kcal: [7700, 1500, 1200, 500, 300, 250, 100, 50],
  '%': [25, 20, 15, 10, 1, 0.5],
  g: [40, 30, 25, 20, 14, 2.2, 1.6, 0.8, 0.6],
  kg: [1, 0.5],
};

const UNIT_PATTERN: Record<Unit, string> = {
  kcal: 'kcal|칼로리',
  kg: 'kg|킬로그램|킬로(?!칼)',
  g: 'g|그램',
  '%': '%|퍼센트',
  세트: '세트',
  분: '분',
};

/** 키 이름으로 그 값의 단위를 안다. 모르는 키(나이, 키, 끼니 수 등)는 null — 어떤 단위의 사실로도 치지 않는다 */
export function unitOfKey(key: string): Unit | null {
  const k = key.toLowerCase();
  if (/(^|_)(pct|percent|ratio)($|_)/.test(k)) return '%'; // "duration" 안의 ratio 에 속지 않게 낱말 단위로 본다
  if (k.includes('kcal')) return 'kcal';
  if (/(^|_)kg($|_)/.test(k)) return 'kg';
  if (/(^|_)g($|_)|^grams$/.test(k)) return 'g';
  if (/(^|_)sets$/.test(k)) return '세트';
  if (/(^|_)min$/.test(k)) return '분';
  return null;
}

/**
 * 값(객체·배열 포함) 안의 숫자를 단위별로 모은다. 문자열 속 숫자는 보지 않는다 (날짜·시각·음식 이름이 섞인다).
 * 비율 묶음(`macro_ratio: { carbs: 40, ... }`)처럼 부모 키가 단위를 정하면 그 안의 숫자도 같은 단위다.
 */
export function collectFacts(value: unknown, into: Facts = emptyFacts(), unit: Unit | null = null): Facts {
  if (typeof value === 'number') {
    if (unit && Number.isFinite(value)) into[unit].push(Math.abs(value));
  } else if (Array.isArray(value)) {
    for (const v of value) collectFacts(v, into, typeof v === 'number' ? unit : unit === '%' ? unit : null);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) collectFacts(v, into, unitOfKey(k) ?? (unit === '%' ? unit : null));
  }
  return into;
}

/** 사실에 값을 더한다 (서버가 확정한 추천값, 일반 지침의 숫자 등) */
export function withFacts(facts: Facts, ...more: Array<Partial<Facts>>): Facts {
  const out = emptyFacts();
  for (const u of UNITS) out[u] = [...facts[u], ...more.flatMap((m) => (m[u] ?? []).map(Math.abs))];
  return out;
}

/**
 * 문장에 쓴 숫자 n 이 사실 v 를 말한 것으로 볼 수 있는가 (반올림해 말한 정도만 허용한다).
 *  - 1 미만: ±0.05 — "0.5kg" ← 0.46
 *  - 10 미만: ±0.5 — "단백질 8g" ← 8.4
 *  - 그 이상: ±0.5 또는 ±2% — "95g" ← 95.4, "약 1,900kcal" ← 1,912
 */
export function numberMatches(n: number, v: number): boolean {
  const a = Math.abs(v);
  const diff = Math.abs(Math.abs(n) - a);
  const tolerance = a < 1 ? 0.05 : a < 10 ? 0.5 : Math.max(0.5, a * 0.02);
  return diff <= tolerance + 1e-9;
}

export interface CitedNumber {
  value: number;
  unit: Unit;
  /** 문장에 적힌 그대로 (로그용) */
  text: string;
}

/** 문장에서 단위가 붙은 숫자를 뽑는다 (범위와 "~당" 표현은 뺀다) */
export function citedNumbers(text: string, units: readonly Unit[]): CitedNumber[] {
  const out: CitedNumber[] = [];
  for (const unit of units) {
    // 숫자 앞: 다른 숫자·소수점·범위 기호가 아니어야 한다. 단위 뒤: 영문자가 이어지면 다른 낱말이다.
    const re = new RegExp(`(?<![\\d.,~∼〜\\-–])(\\d{1,3}(?:,\\d{3})+|\\d+)(\\.\\d+)?\\s*(?:${UNIT_PATTERN[unit]})(?![A-Za-z])`, 'g');
    for (const m of text.matchAll(re)) {
      const after = text.slice(m.index + m[0].length, m.index + m[0].length + 4);
      if (/^\s*[~∼〜\-–]\s*\d/.test(after)) continue; // "20g~40g" 의 앞쪽
      if (/^\s*(당|마다)/.test(after)) continue; // "1kg 당 1.6g", "100g당"
      if (unit === '분' && /^(의|할|량|류)/.test(after)) continue; // "3분의 1", "3분할"
      const value = Number(`${m[1]!.replace(/,/g, '')}${m[2] ?? ''}`);
      if (Number.isFinite(value)) out.push({ value, unit, text: m[0].trim() });
    }
  }
  return out;
}

/**
 * 문장에서 근거 없는 숫자를 찾는다. 빈 배열이면 통과.
 * @param facts 단위별 사실 (collectFacts 로 모은 입력 숫자 + 서버가 확정한 값)
 * @param units 확인할 단위. 기본은 kcal, kg, g, %
 */
export function ungroundedNumbers(text: string, facts: Facts, units: readonly Unit[] = ['kcal', 'kg', 'g', '%']): CitedNumber[] {
  return citedNumbers(text, units).filter((c) => !facts[c.unit].some((v) => numberMatches(c.value, v)));
}
