/**
 * AI 가 추정한 100g당 값의 치우침을 바로잡는다.
 *
 * AI 는 국물 음식의 물을 적게 잡아 열량을 높게 적고, 기름을 쓰거나 마른 음식은 낮게 적는다.
 * 식약처의 실측값(실험실에서 분석한 값)이 있는 음식 500가지를 이름만 보여 주고 추정하게 해서 잰 비율이다(실측 ÷ 추정의 가운데 값).
 * 표본을 둘로 나눠도 같은 쪽으로 치우친 종류만 둔다. 볶음·죽은 두 표본의 결과가 엇갈려서 넣지 않았다.
 * 세 영양소에 같은 값을 곱한다 → 탄·단·지 비율은 그대로이고 열량 식(4·4·9)도 유지된다. (docs/DECISIONS.md 34)
 *
 * 치우침은 모델마다 다르다: GPT 는 국물을 거의 맞게 적어서, Gemini 에 맞춘 값(×0.71)을 곱하면 오히려 30% 가까이 낮아진다 (47).
 */
export interface Macros {
  carbs: number;
  protein: number;
  fat: number;
}

type Kind = '국물' | '면' | '무침' | '구이' | '절임' | '튀김';

/** 추정한 모델의 계열. Claude 는 Gemini 와 같은 쪽으로 치우쳐서 같은 값을 쓴다 */
export type BiasFamily = 'gpt' | 'gemini';
export const biasFamily = (model: string): BiasFamily => (model.startsWith('gpt') ? 'gpt' : 'gemini');

/** one: 추정 하나일 때, mean: 사진의 추정과 자료를 참고한 추정을 평균했을 때 */
const FACTOR: Record<BiasFamily, Record<Kind, { one: number; mean: number }>> = {
  gemini: {
    국물: { one: 0.71, mean: 0.81 },
    면: { one: 0.72, mean: 0.71 },
    무침: { one: 1.29, mean: 1.18 },
    구이: { one: 1.23, mean: 1.2 },
    절임: { one: 1.18, mean: 1.09 },
    튀김: { one: 1.19, mean: 1.17 },
  },
  gpt: {
    국물: { one: 1, mean: 1 },
    면: { one: 0.84, mean: 0.88 },
    무침: { one: 1.26, mean: 1.09 },
    구이: { one: 1.07, mean: 1.1 },
    절임: { one: 1.39, mean: 1.1 },
    튀김: { one: 1.15, mean: 1.14 },
  },
};

/** 이름의 끝말 → 종류 (위에서부터 먼저 맞는 것). 파스타는 면과 치우침이 달랐고, 샐러드는 재어 본 것이 적어 뺐다 */
const ENDINGS: Array<[RegExp, Kind | null]> = [
  [/(스파게티|파스타|샐러드|사탕|설탕)$/, null],
  [/(김치|깍두기|장아찌|절임|젓|젓갈|피클)$/, '절임'],
  [/(국수|면|우동|수제비|짬뽕|떡국|만두국|만둣국)$/, '면'],
  [/(국|탕|찌개|전골|지리|개장)$/, '국물'],
  [/(나물|무침|생채|겉절이)$/, '무침'],
  [/(구이|스테이크|갈비)$/, '구이'],
  [/(튀김|까스|가스|강정|탕수육|치킨)$/, '튀김'],
];

export function dishKind(name: string): Kind | null {
  const head = name.normalize('NFKC').replace(/\([^)]*\)/g, '').split('_')[0]!.trim();
  return ENDINGS.find(([re]) => re.test(head))?.[1] ?? null;
}

/** 이름(보이는 이름 → 흔한 이름)으로 종류를 찾아 바로잡는다. 종류를 모르면 그대로 */
export function unbias(m: Macros, names: Array<string | null | undefined>, from: 'one' | 'mean', family: BiasFamily = 'gemini'): Macros {
  const kind = names.reduce<Kind | null>((found, n) => found ?? (n ? dishKind(n) : null), null);
  if (!kind) return m;
  const sum = m.carbs + m.protein + m.fat;
  // 100g 안에 100g 넘게 들어갈 수는 없다
  const f = sum > 0 ? Math.min(FACTOR[family][kind][from], 100 / sum) : 1;
  return { carbs: m.carbs * f, protein: m.protein * f, fat: m.fat * f };
}

export const meanOf = (a: Macros, b: Macros): Macros => ({ carbs: (a.carbs + b.carbs) / 2, protein: (a.protein + b.protein) / 2, fat: (a.fat + b.fat) / 2 });
