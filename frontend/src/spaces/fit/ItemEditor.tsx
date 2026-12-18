import { useId, useRef, useState } from 'react';
import { api, ApiError } from '../../api/client';
import type { AnalyzedItem, Category, Confidence, LabelOption, LabelView, MealItem, MealTotals, Per100g, PerServing } from '../../api/types';
import { Field, IconButton, IconTrash, SegmentedControl } from '../../design';
import { CATEGORIES, CONFIDENCE_LABEL } from '../../lib/constants';
import { n1 } from '../../lib/format';
import {
  itemNutrition,
  MAX_KCAL_PER_100,
  MAX_PER_SERVING_G,
  MAX_PER_SERVING_KCAL,
  MAX_SERVINGS,
  per100FromTotal,
  per100Valid,
  round1,
  servingNutrition,
  type Macros,
} from '../../lib/nutrition';

/** 화면에서 편집 중인 음식 1개 (입력값은 문자열로 들고 있다가 저장할 때 숫자로 변환) */
export interface DraftItem {
  key: string;
  name: string;
  category: Category;
  /**
   * 먹은 양의 단위. g = 먹은 양(g) × 100g당 값, serving = 제공량 × 개수.
   * serving 은 개수로 세는 음식(햄버거 1개, 피자 3조각)이거나, g 이 적혀 있지 않은 영양성분(키오스크·앱 화면, "1개당")을 읽었을 때다: g 을 요구하지 않는다.
   */
  unit: 'g' | 'serving';
  /** 제공량의 이름 ("1회 제공량", "1개", "1인분") */
  servingName: string;
  /** 먹은 개수 (0.5 단위로 고른다. 개수로 세는 음식은 1개씩, 바로 적을 수도 있다) */
  servings: string;
  /** 사진에서 본 1개의 무게 g (개수로 세는 음식). 모르면 null */
  pieceGrams: number | null;
  /** 제공량 1개의 값 */
  perServing: MacroInputs;
  /** 탄·단·지가 추정값이다 (열량만 적힌 화면) */
  macrosEstimated: boolean;
  grams: string;
  /** AI 가 추정한 원래 g (사용자가 바꿨는지 판단용) */
  aiGrams: number | null;
  confidence: Confidence | null;
  /** 지금의 영양값이 어느 이름의 것인지. 이름을 고치면 달라진다 → 그 이름으로 값을 다시 찾을 수 있다 */
  valueName: string;
  /** 값의 출처 ("맥도날드 공식 값", "전에 기록한 값"). AI 가 어림한 값이면 null */
  official: string | null;
  /** 영양성분표에서 읽은 값인지 */
  fromLabel: boolean;
  /** 영양성분표에서 읽은, 고를 수 있는 분량들 (1봉지 / 총 내용량). 표가 아니면 null → 먹은 양은 g 으로만 고친다 */
  label: LabelView | null;
  /** 표의 분량으로 고른 먹은 양 (1봉지 × count, 또는 전부). g 을 직접 고치면 null */
  pick: LabelPick | null;
  mode: 'per100' | 'total';
  /** kcal 은 비워 두면 탄·단·지로 계산한다. 표기 열량이나 술처럼 열량을 따로 아는 때만 적는다 */
  per100: MacroInputs;
  total: MacroInputs;
  /**
   * "먹은 양 기준"으로 적은 값이 100g당 얼마인지 (칸마다, 반올림하지 않은 값. 비운 칸은 null).
   * 먹은 양을 고치면 이 값에 새 양을 곱해 total 을 다시 채운다 → 먹은 양과 영양값이 함께 움직인다.
   * null: 아직 정해지지 않음 (먹은 양 없이 값부터 적는 중). 이때는 먹은 양을 적어도 값을 건드리지 않는다.
   */
  totalBasis: MacroBasis | null;
  note: string;
  /** 분석 결과의 몇 번째 항목이었는지 (서버가 그 항목의 AI 원본을 붙인다). 직접 추가한 음식은 null */
  analysisIndex: number | null;
}

export type MacroBasis = Record<keyof MacroInputs, number | null>;

export interface MacroInputs {
  carbs: string;
  protein: string;
  fat: string;
  kcal: string;
}
const NO_INPUT: MacroInputs = { carbs: '', protein: '', fat: '', kcal: '' };

export interface LabelPick {
  kind: LabelOption['kind'];
  count: number;
}

let seq = 0;
const key = () => `d${Date.now().toString(36)}${(seq++).toString(36)}`;
const s = (v: number | null | undefined) => (v === null || v === undefined ? '' : String(v));

/** 값의 출처를 짧게: 업체가 낸 값, 전에 기록한 값. AI 가 어림한 값이면 null */
const sourceText = (it: AnalyzedItem): string | null => (it.official ? `${it.official.brand} 공식 값` : it.mine ? '전에 기록한 값' : null);

const inputsOf = (v: Per100g | PerServing): MacroInputs => ({ carbs: s(v.carbs), protein: s(v.protein), fat: s(v.fat), kcal: s(v.kcal) });

export function emptyDraft(): DraftItem {
  return {
    key: key(),
    name: '',
    category: '한식',
    unit: 'g',
    servingName: '',
    servings: '1',
    pieceGrams: null,
    perServing: { ...NO_INPUT },
    macrosEstimated: false,
    grams: '',
    aiGrams: null,
    confidence: null,
    valueName: '',
    official: null,
    fromLabel: false,
    label: null,
    pick: null,
    mode: 'total',
    per100: { ...NO_INPUT },
    total: { ...NO_INPUT },
    totalBasis: null,
    note: '',
    analysisIndex: null,
  };
}

/** index: 분석 결과에서 이 항목의 자리 */
export function draftFromAnalysis(it: AnalyzedItem, index: number | null = null): DraftItem {
  // 봉지·총 내용량으로 고르는 것은 영양성분을 읽었을 때만이다. 음식 사진은 먹은 양(g)을 바로 고친다.
  const label = it.from_label === true && it.label && it.label.options.length > 0 ? it.label : null;
  const serving = it.amount_unit === 'serving' ? it.serving : null;
  // 서버가 정한 기본 분량(1봉지, 없으면 총 내용량 / g 이 없으면 제공량 1개)이 골라진 상태로 시작한다
  const first = serving ? (label?.options[0] ?? null) : (label?.options.find((o) => o.grams !== null && o.grams === it.estimated_grams) ?? null);
  return {
    key: key(),
    name: it.name,
    category: it.category,
    unit: serving ? 'serving' : 'g',
    servingName: serving?.name ?? '',
    servings: serving ? s(serving.count) : '1',
    pieceGrams: serving?.grams ?? null,
    perServing: serving ? inputsOf(serving.per) : { ...NO_INPUT },
    macrosEstimated: it.macros_estimated === true,
    grams: s(it.estimated_grams),
    aiGrams: it.estimated_grams,
    confidence: it.grams_confidence,
    valueName: it.name,
    official: sourceText(it),
    fromLabel: it.from_label === true,
    label,
    pick: first ? { kind: first.kind, count: 1 } : null,
    mode: 'per100',
    per100: inputsOf(it.per_100g),
    total: { ...NO_INPUT },
    totalBasis: null,
    note: it.note ?? '',
    analysisIndex: index,
  };
}

export function draftFromMealItem(it: MealItem): DraftItem {
  return {
    key: it.id,
    name: it.name,
    category: it.category,
    unit: it.amount_unit === 'serving' ? 'serving' : 'g',
    servingName: it.serving_name ?? '',
    servings: it.amount_unit === 'serving' ? s(it.servings) : '1',
    pieceGrams: null,
    perServing: it.per_serving ? inputsOf(it.per_serving) : { ...NO_INPUT },
    macrosEstimated: false,
    grams: s(it.grams),
    aiGrams: it.grams_source === 'ai' ? it.grams : null,
    confidence: it.grams_confidence,
    valueName: it.name,
    official: null,
    fromLabel: false,
    label: null,
    pick: null,
    mode: 'per100',
    per100: inputsOf(it.per_100g),
    total: { ...NO_INPUT },
    totalBasis: null,
    note: it.note ?? '',
    analysisIndex: null,
  };
}

const PICK_STEP = 0.5;
const MAX_PICK_COUNT = 20;
const stepCount = (count: number) => Math.min(MAX_PICK_COUNT, Math.max(PICK_STEP, Math.round(count / PICK_STEP) * PICK_STEP));

/**
 * 표의 분량을 고른다: 먹은 양 = 그 분량 × count, 영양값 = 표의 그 열 (그래서 합계가 표에 적힌 숫자와 같다).
 * g 이 적혀 있지 않은 분량이면 제공량 단위로 둔다 (g 을 지어내지 않는다).
 */
export function applyLabelPick(d: DraftItem, kind: LabelOption['kind'], count: number): DraftItem {
  const opt = d.label?.options.find((o) => o.kind === kind);
  if (!opt) return d;
  const n = kind === 'total' && opt.grams !== null ? 1 : stepCount(count);
  if (opt.grams === null || !opt.per_100g) {
    return { ...d, unit: 'serving', pick: { kind, count: n }, servings: s(n), servingName: opt.name, perServing: inputsOf(opt.per) };
  }
  return {
    ...d,
    unit: 'g',
    pick: { kind, count: n },
    grams: s(round1(opt.grams * n)),
    mode: 'per100',
    per100: inputsOf(opt.per_100g),
  };
}

/** 제공량 단위: 먹은 개수를 고친다 (0.5 단위, 0.5 ~ 20) */
export function changeServings(d: DraftItem, count: number): DraftItem {
  return { ...d, servings: s(stepCount(count)) };
}

/** 개수로 세는 음식이면 그 단위: "1개" → 개, "1조각" → 조각. "1회 제공량"·"1인분"은 null */
export const pieceUnit = (name: string | null | undefined): string | null => /^1\s*(개|조각|장|줄|마리|대|꼬치|알|쪽)$/.exec(name?.trim() ?? '')?.[1] ?? null;

/** 개수로 세는 음식의 −/+: 1개씩. 1개보다 적게 먹었으면 반 개 */
export function stepPieces(d: DraftItem, dir: 1 | -1): DraftItem {
  const n = num(d.servings);
  const now = n !== null && Number.isFinite(n) && n > 0 ? n : 1;
  const next = dir === 1 ? (now < 1 ? 1 : Math.min(MAX_SERVINGS, now + 1)) : now > 1 ? Math.max(1, now - 1) : PICK_STEP;
  return { ...d, servings: s(round1(next)) };
}

/**
 * 먹은 양의 단위를 바꾼다.
 *  - g 으로: 지금의 합계(제공량 × 개수)를 "먹은 양 기준" 값으로 옮긴다. 1개의 무게를 알면 g 도 채우고, 모르면 비워 둔다 → g 을 적으면 100g당 값이 계산된다.
 *  - 제공량으로: 적어 둔 제공량의 값으로 돌아간다.
 */
export function switchUnit(d: DraftItem, unit: 'g' | 'serving'): DraftItem {
  if (unit === d.unit) return d;
  if (unit === 'serving') return { ...d, unit, pick: null };
  const e = evaluateDraft(d);
  const n = e.nutrition;
  const kcal = num(d.perServing.kcal) === null ? '' : s(n?.kcal);
  const total = { carbs: s(n?.carbs_g), protein: s(n?.protein_g), fat: s(n?.fat_g), kcal };
  const grams = d.pieceGrams && e.serving ? round1(d.pieceGrams * e.serving.servings) : null;
  return { ...d, unit, pick: null, grams: s(grams), aiGrams: grams, mode: 'total', total, totalBasis: grams === null ? null : basisOf(total, grams) };
}

/** "1봉지" × 2 → "2봉지", "1회 제공량" × 1.5 → "1.5회 제공량" */
export function servingCountText(name: string, count: number): string {
  const unit = /^1\s*\S/.test(name) ? name.replace(/^1\s*/, '') : null;
  return unit ? `${n1(count)}${unit}` : `${name} × ${n1(count)}`;
}

/** 제공량 단위의 먹은 양: 개수로 세는 음식은 "3조각", 나머지는 "1회 제공량 × 1", "1인분 × 0.5" */
export const servingAmountText = (name: string | null | undefined, count: number | null | undefined): string => {
  const piece = pieceUnit(name);
  return piece ? `${n1(count ?? 1)}${piece}` : `${name?.trim() || '1인분'} × ${n1(count ?? 1)}`;
};

const num = (v: string): number | null => {
  if (v.trim() === '') return null;
  const n = Number(v.replace(',', '.'));
  return Number.isFinite(n) ? n : NaN;
};

const MACRO_KEYS = ['carbs', 'protein', 'fat', 'kcal'] as const;
const validGrams = (text: string): number | null => {
  const g = num(text);
  return g !== null && Number.isFinite(g) && g > 0 ? g : null;
};

/** "먹은 양 기준"으로 적은 값이 100g당 얼마인지. 비웠거나 숫자가 아닌 칸은 null */
function basisOf(total: MacroInputs, grams: number): MacroBasis {
  const b: MacroBasis = { carbs: null, protein: null, fat: null, kcal: null };
  for (const k of MACRO_KEYS) {
    const v = num(total[k]);
    b[k] = v === null || !Number.isFinite(v) ? null : (v * 100) / grams;
  }
  return b;
}

/**
 * 먹은 양을 고친다. "먹은 양 기준"으로 적고 있으면 그 값들도 같은 비율로 따라 바뀐다 (100g당 값은 그대로).
 *  - 늘 기준값(totalBasis)에서 다시 계산하므로, 250 → 25 → 2 → 30 → 300 처럼 한 글자씩 고쳐도 오차가 쌓이지 않는다.
 *  - 칸을 비웠거나 0 이면 값은 그대로 두고, 다시 적는 순간 그 양에 맞춘다.
 *  - 기준값이 아직 없으면(값부터 적고 먹은 양을 처음 적는 중) 값을 건드리지 않는다.
 */
export function changeGrams(d: DraftItem, text: string): DraftItem {
  const next: DraftItem = { ...d, grams: text, pick: null };
  const g = validGrams(text);
  if (d.mode !== 'total' || !d.totalBasis || g === null) return next;
  const total = { ...d.total };
  for (const k of MACRO_KEYS) {
    const b = d.totalBasis[k];
    if (b !== null) total[k] = s(round1((b * g) / 100));
  }
  return { ...next, total };
}

/** "먹은 양 기준" 값을 고친다. 지금의 먹은 양에 대한 값이므로 기준값을 새로 잡는다 (먹은 양이 없으면 미정) */
export function changeTotal(d: DraftItem, key: keyof MacroInputs, text: string): DraftItem {
  const total = { ...d.total, [key]: text };
  const g = validGrams(d.grams);
  return { ...d, total, totalBasis: g === null ? null : basisOf(total, g) };
}

/** 먹은 양 칸을 떠날 때: 값부터 적고 먹은 양을 나중에 적었다면 이제 기준값을 잡는다 (다음부터는 먹은 양을 고치면 값이 따라간다) */
export function settleGrams(d: DraftItem): DraftItem {
  const g = validGrams(d.grams);
  if (d.mode !== 'total' || d.totalBasis || g === null) return d;
  return { ...d, totalBasis: basisOf(d.total, g) };
}

/**
 * 이름으로 영양값 찾기(POST /meals/lookup)에 보낼 값: 이름과 지금의 먹은 양.
 * 먹은 양(g)은 그 음식의 것일 때만 보낸다: 사진에서 본 양이거나 직접 적은 양.
 * 앞서 다른 이름으로 찾아 채워진 양은 보내지 않는다 (짬뽕 700g 이 과자의 양이 되면 안 된다) → 새 음식의 1인분으로 채워진다.
 */
export function lookupRequest(d: DraftItem) {
  const unit = d.unit === 'serving' ? pieceUnit(d.servingName) : null;
  const count = unit ? num(d.servings) : null;
  const known = count !== null && Number.isFinite(count) && count > 0 ? round1(count) : null;
  const fromPhoto = d.analysisIndex !== null;
  const typed = d.unit === 'g' ? validGrams(d.grams) : null;
  const grams = d.unit === 'g' ? (typed !== null && (fromPhoto || typed !== d.aiGrams) ? typed : null) : fromPhoto && known !== null && d.pieceGrams ? round1(d.pieceGrams * known) : null;
  return { name: d.name.trim(), unit: known === null ? null : unit, count: known, grams };
}

/**
 * 찾은 값으로 채운다. 적어 둔 이름·카테고리는 그대로 두고 영양값과 먹은 양만 바꾼다.
 * 먹은 양(g)을 직접 고쳤으면 그 양을 지킨다 (값만 새로 찾은 것으로).
 */
export function applyLookup(d: DraftItem, item: AnalyzedItem): DraftItem {
  const next: DraftItem = { ...draftFromAnalysis(item, d.analysisIndex), key: d.key, name: d.name, category: d.category, note: d.note, valueName: d.name.trim() };
  const typed = d.unit === 'g' ? validGrams(d.grams) : null;
  return typed !== null && typed !== d.aiGrams && next.unit === 'g' ? changeGrams(next, d.grams) : next;
}

export interface DraftEval {
  grams: number | null;
  per100: Per100g | null;
  /** 제공량 단위일 때: 먹은 개수와 제공량 1개의 값 */
  serving: { servings: number; per: PerServing } | null;
  /** 먹은 양 기준 합계 (서버·DB 와 같은 식). 먹은 양을 모르거나 입력이 맞지 않으면 null */
  nutrition: Macros | null;
  error: string | null;
}

const NONE = { grams: null, per100: null, serving: null, nutrition: null };

/** 제공량 단위의 입력값 해석 + 검증 */
function evaluateServing(d: DraftItem): DraftEval {
  if (!d.name.trim()) return { ...NONE, error: '음식 이름을 입력해 주세요.' };
  const count = num(d.servings);
  if (count === null || Number.isNaN(count) || count <= 0 || count > MAX_SERVINGS) {
    return { ...NONE, error: `먹은 개수는 0보다 크고 ${MAX_SERVINGS} 이하로 입력해 주세요.` };
  }
  const [c, p, f] = [num(d.perServing.carbs) ?? 0, num(d.perServing.protein) ?? 0, num(d.perServing.fat) ?? 0];
  const kcal = num(d.perServing.kcal);
  if ([c, p, f].some((v) => Number.isNaN(v) || v < 0) || (kcal !== null && (Number.isNaN(kcal) || kcal < 0))) {
    return { ...NONE, error: '영양값은 0 이상의 숫자로 입력해 주세요.' };
  }
  if ([c, p, f].some((v) => v > MAX_PER_SERVING_G) || (kcal !== null && kcal > MAX_PER_SERVING_KCAL)) {
    return { ...NONE, error: '영양값이 너무 커요. 다시 확인해 주세요.' };
  }
  const per: PerServing = { carbs: round1(c), protein: round1(p), fat: round1(f), ...(kcal === null ? {} : { kcal: round1(kcal) }) };
  const servings = round1(count);
  return { grams: null, per100: null, serving: { servings, per }, nutrition: servingNutrition(servings, per), error: null };
}

/** 입력값 해석 + 검증 */
export function evaluateDraft(d: DraftItem): DraftEval {
  if (d.unit === 'serving') return evaluateServing(d);
  const r = evaluateGrams(d);
  return { ...r, serving: null, nutrition: r.per100 ? itemNutrition(r.grams, r.per100) : null };
}

function evaluateGrams(d: DraftItem): Pick<DraftEval, 'grams' | 'per100' | 'error'> {
  const grams = num(d.grams);
  if (!d.name.trim()) return { grams, per100: null, error: '음식 이름을 입력해 주세요.' };
  if (grams !== null && (Number.isNaN(grams) || grams <= 0 || grams > 5000)) {
    return { grams: null, per100: null, error: '먹은 양은 0보다 크고 5000g 이하로 입력해 주세요.' };
  }
  let per100: Per100g;
  /** 따로 적은 열량 (비웠으면 null → 탄·단·지로 계산) */
  let kcal: number | null;
  if (d.mode === 'per100') {
    const c = num(d.per100.carbs) ?? 0;
    const p = num(d.per100.protein) ?? 0;
    const f = num(d.per100.fat) ?? 0;
    per100 = { carbs: c, protein: p, fat: f };
    kcal = num(d.per100.kcal);
  } else {
    if (grams === null) return { grams, per100: null, error: '먹은 양 기준으로 적으려면 먹은 양(g)을 먼저 입력해 주세요.' };
    const c = num(d.total.carbs) ?? 0;
    const p = num(d.total.protein) ?? 0;
    const f = num(d.total.fat) ?? 0;
    per100 = { carbs: per100FromTotal(c, grams), protein: per100FromTotal(p, grams), fat: per100FromTotal(f, grams) };
    const k = num(d.total.kcal);
    kcal = k === null ? null : per100FromTotal(k, grams);
  }
  if ([per100.carbs, per100.protein, per100.fat].some((v) => Number.isNaN(v) || v < 0) || (kcal !== null && (Number.isNaN(kcal) || kcal < 0))) {
    return { grams, per100: null, error: '영양값은 0 이상의 숫자로 입력해 주세요.' };
  }
  if (kcal !== null && kcal > MAX_KCAL_PER_100) {
    return { grams, per100: null, error: `열량이 너무 커요. 100g당 ${MAX_KCAL_PER_100}kcal 을 넘을 수 없어요.` };
  }
  if (kcal !== null) per100.kcal = kcal;
  if (!per100Valid(per100)) {
    return { grams, per100: null, error: '탄수화물·단백질·지방을 더한 값이 먹은 양보다 클 수 없어요.' };
  }
  return { grams: grams === null ? null : round1(grams), per100, error: null };
}

/**
 * 저장하기 전에 보여 주는 끼니 합계. 서버와 같은 식(itemNutrition)으로 음식마다 계산해 더한다.
 * 먹은 양을 적지 않았거나 입력이 아직 맞지 않는 음식은 빠진다.
 */
export function draftTotals(drafts: DraftItem[]): MealTotals {
  const t = { carbs: 0, protein: 0, fat: 0, kcal: 0 };
  for (const d of drafts) {
    const n = evaluateDraft(d).nutrition;
    if (!n) continue;
    // 값이 0.1 단위라 10배 한 정수로 더한다
    t.carbs += Math.round(n.carbs_g * 10);
    t.protein += Math.round(n.protein_g * 10);
    t.fat += Math.round(n.fat_g * 10);
    t.kcal += Math.round(n.kcal * 10);
  }
  return { carbs_g: t.carbs / 10, protein_g: t.protein / 10, fat_g: t.fat / 10, kcal: t.kcal / 10 };
}

export function draftToPayload(d: DraftItem, source: 'ai' | 'manual') {
  const e = evaluateDraft(d);
  const common = { name: d.name.trim(), category: d.category, note: d.note.trim() || null, analysis_index: source === 'ai' ? d.analysisIndex : null };
  if (e.serving && !e.error) {
    return { ...common, amount_unit: 'serving' as const, servings: e.serving.servings, serving_name: d.servingName.trim() || '1인분', per_serving: e.serving.per };
  }
  if (e.error || !e.per100) throw new Error(e.error ?? '입력값을 확인해 주세요.');
  const userChangedGrams = e.grams !== d.aiGrams;
  return {
    ...common,
    amount_unit: 'g' as const,
    grams: e.grams,
    grams_source: e.grams === null ? null : source === 'ai' && !userChangedGrams ? 'ai' : 'user',
    grams_confidence: source === 'ai' ? d.confidence : null,
    per_100g: e.per100,
  };
}

/** 저장한 음식을 고칠 때 보내는 값 (먹은 양과 영양값은 단위에 맞는 칸만) */
export function draftToPatch(d: DraftItem) {
  const p = draftToPayload(d, 'manual');
  const head = { name: p.name, category: p.category, note: p.note, amount_unit: p.amount_unit };
  return p.amount_unit === 'serving' ? { ...head, servings: p.servings, serving_name: p.serving_name, per_serving: p.per_serving } : { ...head, grams: p.grams, per_100g: p.per_100g };
}

const MACROS = [
  ['carbs', '탄수화물'],
  ['protein', '단백질'],
  ['fat', '지방'],
] as const;

const SOLD: ReadonlySet<Category> = new Set(['패스트푸드', '디저트/간식', '음료']);

/** 음식 1개 편집: 이름 / 카테고리 / 먹은 양 / 영양값(100g당 또는 먹은 양 기준). 계산 결과를 바로 보여 준다. */
export function ItemEditor({
  draft,
  onChange,
  onRemove,
  index,
  showError,
}: {
  draft: DraftItem;
  onChange: (next: DraftItem) => void;
  onRemove?: () => void;
  index?: number;
  /** 저장을 눌러 본 뒤에만 오류를 보여 준다 (입력 도중에 빨갛게 만들지 않는다) */
  showError?: boolean;
}) {
  const e = evaluateDraft(draft);
  const nutrition = e.nutrition;
  const byServing = draft.unit === 'serving';
  /** 개수로 세는 음식의 단위 (개, 조각 …) */
  const piece = byServing ? pieceUnit(draft.servingName) : null;
  const countId = useId();
  /** 100g 을 먹었을 때의 값 = 100g당 영양값과 열량 */
  const per100g = e.per100 ? itemNutrition(100, e.per100) : null;
  const set = (patch: Partial<DraftItem>) => onChange({ ...draft, ...patch });
  const label = index !== undefined ? `음식 ${index + 1}` : '음식';

  // 이름을 고쳤으면 그 이름으로 영양값을 다시 찾을 수 있다 ("에그머핀" → "맥도날드 에그 맥머핀")
  const latest = useRef(draft);
  latest.current = draft;
  const [finding, setFinding] = useState(false);
  const [missed, setMissed] = useState<{ name: string; text: string } | null>(null);
  const typedName = draft.name.trim();
  const canFind = typedName.length >= 2 && typedName !== draft.valueName && !draft.fromLabel;
  /** AI 가 어림한, 사 먹는 일이 많은 종류: 브랜드를 적으면 공식 값을 찾을 수 있다고 알려 준다 (집밥에는 띄우지 않는다) */
  const guessed = draft.analysisIndex !== null && !draft.fromLabel && draft.official === null && !canFind && SOLD.has(draft.category);
  const find = async () => {
    const request = lookupRequest(draft);
    setFinding(true);
    setMissed(null);
    try {
      const { item } = await api<{ item: AnalyzedItem | null }>('/meals/lookup', { method: 'POST', body: request });
      // 찾는 동안 이름을 또 고쳤으면 그 값은 쓰지 않는다
      if (latest.current.name.trim() !== request.name) return;
      if (item) onChange(applyLookup(latest.current, item));
      else setMissed({ name: request.name, text: '찾지 못했어요. 음식 이름을 다시 적어 보세요.' });
    } catch (err) {
      setMissed({ name: request.name, text: err instanceof ApiError ? err.message : '찾지 못했어요. 잠시 후 다시 해 주세요.' });
    } finally {
      setFinding(false);
    }
  };

  const switchMode = (mode: 'per100' | 'total') => {
    if (mode === draft.mode) return;
    // 현재 값을 다른 방식으로 환산해 채워 준다
    if (mode === 'total' && e.per100 && e.grams) {
      const n = itemNutrition(e.grams, e.per100);
      // 열량은 따로 적어 둔 때만 옮긴다 (비워 둔 칸은 계속 계산값을 쓴다)
      const kcal = e.per100.kcal === null || e.per100.kcal === undefined ? '' : s(n?.kcal);
      set({
        mode,
        total: { carbs: s(n?.carbs_g), protein: s(n?.protein_g), fat: s(n?.fat_g), kcal },
        // 기준값은 100g당 값 그대로 (반올림된 합계에서 거꾸로 구하지 않는다)
        totalBasis: { carbs: e.per100.carbs, protein: e.per100.protein, fat: e.per100.fat, kcal: e.per100.kcal ?? null },
      });
    } else if (mode === 'per100' && e.per100) {
      set({ mode, per100: inputsOf(e.per100) });
    } else set({ mode, totalBasis: mode === 'total' ? null : draft.totalBasis });
  };

  // g 이 적힌 표에서 고르는 분량 (1봉지 × n / 전부). g 이 없는 분량은 아래의 제공량 단위로 다룬다
  const serving = draft.label?.options.find((o) => o.kind === 'serving' && o.grams !== null) ?? null;
  const total = draft.label?.options.find((o) => o.kind === 'total' && o.grams !== null) ?? null;
  // "전부"를 고른 상태에서 줄이면 전부에서 반 개를 뺀 만큼이 된다 (1개로 돌아가지 않는다)
  const servingCount =
    draft.pick?.kind === 'serving' ? draft.pick.count : draft.pick?.kind === 'total' && serving?.grams && total?.grams ? total.grams / serving.grams : 1;
  const count = num(draft.servings);
  const servings = count !== null && Number.isFinite(count) && count > 0 ? count : 1;
  /** 제공량으로 적어 둔 값이 있으면 g 으로 바꿨다가도 돌아갈 수 있다 */
  const canUseServing = !byServing && draft.servingName !== '' && MACROS.some(([k]) => draft.perServing[k] !== '');

  const macroInputs = byServing ? draft.perServing : draft.mode === 'per100' ? draft.per100 : draft.total;
  // 값을 직접 고치면 더는 업체의 값도, 전에 기록한 값도 아니다
  const setMacro = (k: keyof MacroInputs, v: string) =>
    byServing
      ? set({ perServing: { ...draft.perServing, [k]: v }, official: null })
      : draft.mode === 'per100'
        ? set({ per100: { ...draft.per100, [k]: v }, official: null })
        : onChange({ ...changeTotal(draft, k, v), official: null });

  return (
    <section className="editor" aria-label={label}>
      <div className="split" style={{ alignItems: 'flex-end' }}>
        <div className="grow">
          <Field label="음식 이름">
            <input className="input" value={draft.name} maxLength={40} onChange={(ev) => set({ name: ev.target.value })} />
          </Field>
        </div>
        {onRemove && (
          <IconButton label={`${label} 빼기`} onClick={onRemove} style={{ marginBottom: 2 }}>
            <IconTrash />
          </IconButton>
        )}
      </div>
      {guessed && <p className="field__hint namefind__hint">브랜드를 함께 적으면 공식 값을 찾아요</p>}
      {canFind && (
        <div className="namefind">
          <button type="button" className="labelpick__all" disabled={finding} aria-busy={finding} onClick={() => void find()}>
            {finding ? '찾는 중' : '이 이름으로 영양값 찾기'}
          </button>
          {missed?.name === typedName && (
            <p className="field__hint" role="status">
              {missed.text}
            </p>
          )}
        </div>
      )}
      {piece && (
        // 개수로 세는 음식: 몇 개(조각·장)를 먹었는지 바로 적거나 −/+ 로 1개씩 고친다
        <div className="field">
          <label className="field__label" htmlFor={countId}>
            먹은 양
          </label>
          <div className="labelpick__choices">
            <div className="stepper stepper--on">
              <button type="button" aria-label="먹은 개수 줄이기" disabled={servings <= PICK_STEP} onClick={() => onChange(stepPieces(draft, -1))}>
                −
              </button>
              <label className="stepper__value stepper__count" htmlFor={countId}>
                <input
                  id={countId}
                  inputMode="decimal"
                  value={draft.servings}
                  style={{ width: `${Math.max(2, draft.servings.length + 1)}ch` }}
                  onFocus={(ev) => ev.target.select()}
                  onChange={(ev) => set({ servings: ev.target.value })}
                />
                {piece}
              </label>
              <button type="button" aria-label="먹은 개수 늘리기" disabled={servings >= MAX_SERVINGS} onClick={() => onChange(stepPieces(draft, 1))}>
                +
              </button>
            </div>
            <button type="button" className="labelpick__all" onClick={() => onChange(switchUnit(draft, 'g'))}>
              g으로 적기
            </button>
          </div>
          {draft.pieceGrams !== null && (
            <p className="field__hint">
              {draft.official ? `${draft.official}, ${draft.servingName} ${n1(draft.pieceGrams)}g` : `AI 추정, ${draft.servingName} 약 ${n1(draft.pieceGrams)}g`}
            </p>
          )}
        </div>
      )}
      {byServing && !piece && (
        // g 이 적혀 있지 않은 영양성분: 먹은 양은 제공량의 개수다 (g 을 묻지 않는다)
        <div className="labelpick__choices" role="group" aria-label="먹은 양 고르기">
          <div className="stepper stepper--on">
            <button type="button" aria-label="먹은 개수 줄이기" disabled={servings <= PICK_STEP} onClick={() => onChange(changeServings(draft, servings - PICK_STEP))}>
              −
            </button>
            <span className="stepper__value" aria-live="polite">
              {servingAmountText(draft.servingName, servings)}
            </span>
            <button type="button" aria-label="먹은 개수 늘리기" disabled={servings >= MAX_PICK_COUNT} onClick={() => onChange(changeServings(draft, servings + PICK_STEP))}>
              +
            </button>
          </div>
          <button type="button" className="labelpick__all" onClick={() => onChange(switchUnit(draft, 'g'))}>
            g으로 적기
          </button>
        </div>
      )}
      {!byServing && (serving || total) && (
        // 영양성분표(과자 등): 먹은 양을 봉지 수로 고른다. 설명 없이 버튼만 둔다 (g 으로 고치려면 아래 먹은 양 칸)
        <div className="labelpick__choices" role="group" aria-label="먹은 양 고르기">
          {serving && (
            <div className={`stepper${draft.pick?.kind === 'serving' ? ' stepper--on' : ''}`}>
              <button
                type="button"
                aria-label={`${serving.name} 줄이기`}
                disabled={servingCount <= PICK_STEP}
                onClick={() => onChange(applyLabelPick(draft, 'serving', servingCount - PICK_STEP))}
              >
                −
              </button>
              <button type="button" className="stepper__value" aria-pressed={draft.pick?.kind === 'serving'} onClick={() => onChange(applyLabelPick(draft, 'serving', servingCount))}>
                {servingCountText(serving.name, servingCount)}
              </button>
              <button
                type="button"
                aria-label={`${serving.name} 늘리기`}
                disabled={servingCount >= MAX_PICK_COUNT}
                onClick={() => onChange(applyLabelPick(draft, 'serving', draft.pick?.kind === 'serving' ? servingCount + PICK_STEP : servingCount))}
              >
                +
              </button>
            </div>
          )}
          {total && (
            <button type="button" className="labelpick__all" aria-pressed={draft.pick?.kind === 'total'} onClick={() => onChange(applyLabelPick(draft, 'total', 1))}>
              {serving ? '전부' : '총 내용량'} {n1(total.grams)}g
            </button>
          )}
        </div>
      )}
      {canUseServing && (
        <div className="labelpick__choices">
          <button type="button" className="labelpick__all" onClick={() => onChange(switchUnit(draft, 'serving'))}>
            {draft.servingName} 기준으로 적기
          </button>
        </div>
      )}
      {byServing ? (
        <Field label="카테고리">
          <select className="input" value={draft.category} onChange={(ev) => set({ category: ev.target.value as Category })}>
            {CATEGORIES.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </Field>
      ) : (
        <div className="grid-2">
          <Field label="카테고리">
            <select className="input" value={draft.category} onChange={(ev) => set({ category: ev.target.value as Category })}>
              {CATEGORIES.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </Field>
          <Field
            label="먹은 양"
            unit="g"
            hint={draft.official ?? (draft.aiGrams !== null && !draft.fromLabel && draft.confidence ? `AI 추정, ${CONFIDENCE_LABEL[draft.confidence]}` : undefined)}
          >
            <input
              className="input"
              inputMode="decimal"
              value={draft.grams}
              onChange={(ev) => onChange(changeGrams(draft, ev.target.value))}
              onBlur={() => {
                const settled = settleGrams(draft);
                if (settled !== draft) onChange(settled);
              }}
            />
          </Field>
        </div>
      )}
      {!byServing && e.grams === null && !e.error && (
        <p className="notice notice--warn">먹은 양(g)을 모르면 비워 둬도 돼요. 대신 하루 합계에서는 빠지고, 나중에 채울 수 있어요.</p>
      )}

      {byServing ? (
        <p className="computed__title">
          {draft.servingName.trim() || '1인분'} 기준 {draft.macrosEstimated && <span className="tag">탄단지 추정</span>}
        </p>
      ) : (
        <SegmentedControl
          label="영양값 입력 방식"
          block
          value={draft.mode}
          onChange={switchMode}
          options={[
            { value: 'per100', label: '100g당 값' },
            { value: 'total', label: '먹은 양 기준' },
          ]}
        />
      )}
      <div className="grid-3">
        {MACROS.map(([k, name]) => (
          <Field key={k} label={name} unit="g">
            <input className="input" inputMode="decimal" value={macroInputs[k]} onChange={(ev) => setMacro(k, ev.target.value)} />
          </Field>
        ))}
      </div>

      {byServing ? (
        <Field label="열량" unit="kcal">
          {/* 비워 둔 열량은 탄·단·지로 계산한다 → 그 값을 흐리게 보여 준다 */}
          <input
            className="input"
            inputMode="decimal"
            value={macroInputs.kcal}
            placeholder={e.serving ? n1(servingNutrition(1, e.serving.per)?.kcal) : undefined}
            onChange={(ev) => setMacro('kcal', ev.target.value)}
          />
        </Field>
      ) : (
        <>
          <Field
            label={draft.mode === 'per100' ? '100g당 열량 (선택)' : '먹은 양의 열량 (선택)'}
            unit="kcal"
            hint="비워 두면 탄수화물·단백질·지방으로 계산해요. 표에 적힌 열량이나 술의 열량은 여기에 적어 주세요."
          >
            <input className="input" inputMode="decimal" value={macroInputs.kcal} onChange={(ev) => setMacro('kcal', ev.target.value)} />
          </Field>

          <p className="per100" aria-live="polite">
            <span>
              100g당 <b>{n1(per100g?.kcal)}</b> kcal
            </span>
            {draft.mode === 'total' && per100g && (
              <span>
                탄 {n1(per100g.carbs_g)} · 단 {n1(per100g.protein_g)} · 지 {n1(per100g.fat_g)}
              </span>
            )}
          </p>
        </>
      )}

      <p className="computed__title">먹은 양 기준 합계</p>
      <div className="computed" aria-live="polite">
        <div>
          탄수화물 <b>{n1(nutrition?.carbs_g)}</b>
        </div>
        <div>
          단백질 <b>{n1(nutrition?.protein_g)}</b>
        </div>
        <div>
          지방 <b>{n1(nutrition?.fat_g)}</b>
        </div>
        <div>
          kcal <b>{n1(nutrition?.kcal)}</b>
        </div>
      </div>
      {draft.note && <p className="small sub">메모: {draft.note}</p>}
      {showError && e.error && (
        <p className="field__error" role="alert">
          {e.error}
        </p>
      )}
    </section>
  );
}
