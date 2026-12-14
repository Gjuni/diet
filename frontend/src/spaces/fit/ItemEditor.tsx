import type { AnalyzedItem, Category, Confidence, FoodDbRef, LabelOption, LabelView, MealItem, MealTotals, Per100g } from '../../api/types';
import { Field, IconButton, IconTrash, SegmentedControl } from '../../design';
import { CATEGORIES, CONFIDENCE_LABEL } from '../../lib/constants';
import { n1 } from '../../lib/format';
import { itemNutrition, MAX_KCAL_PER_100, per100FromTotal, per100Valid, round1 } from '../../lib/nutrition';

/** 화면에서 편집 중인 음식 1개 (입력값은 문자열로 들고 있다가 저장할 때 숫자로 변환) */
export interface DraftItem {
  key: string;
  name: string;
  category: Category;
  grams: string;
  /** AI 가 추정한 원래 g (사용자가 바꿨는지 판단용) */
  aiGrams: number | null;
  confidence: Confidence | null;
  /** 영양성분표에서 읽은 값인지 */
  fromLabel: boolean;
  /** 고를 수 있는 분량들: 영양성분표의 1봉지 / 총 내용량, 또는 식약처 자료의 1인분. 없으면 null */
  label: LabelView | null;
  /** 100g당 값을 식약처 자료에서 가져왔으면 그 자료와 그때의 값 (화면에 출처로 보여 준다) */
  db: (FoodDbRef & { per_100g: Per100g }) | null;
  /** 표의 분량으로 고른 먹은 양 (1봉지 × count, 또는 전부). g 을 직접 고치면 null */
  pick: LabelPick | null;
  mode: 'per100' | 'total';
  /** kcal 은 비워 두면 탄·단·지로 계산한다. 표기 열량이나 술처럼 열량을 따로 아는 때만 적는다 */
  per100: MacroInputs;
  total: MacroInputs;
  note: string;
  aiRaw: Record<string, unknown> | null;
}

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

const inputsOf = (v: Per100g): MacroInputs => ({ carbs: s(v.carbs), protein: s(v.protein), fat: s(v.fat), kcal: s(v.kcal) });

export function emptyDraft(): DraftItem {
  return {
    key: key(),
    name: '',
    category: '한식',
    grams: '',
    aiGrams: null,
    confidence: null,
    fromLabel: false,
    label: null,
    db: null,
    pick: null,
    mode: 'total',
    per100: { ...NO_INPUT },
    total: { ...NO_INPUT },
    note: '',
    aiRaw: null,
  };
}

export function draftFromAnalysis(it: AnalyzedItem): DraftItem {
  const db = it.from_label !== true && it.db ? { ...it.db, per_100g: it.per_100g } : null;
  const label =
    it.from_label === true && it.label && it.label.options.length > 0
      ? it.label
      : db?.serving_g
        ? // 식약처 자료의 1인분으로도 먹은 양을 고를 수 있게 한다 (기본값은 사진을 보고 추정한 양 그대로)
          { options: [{ kind: 'serving' as const, name: '1인분', grams: db.serving_g, per_100g: it.per_100g, printed: null }], per_100: null, consistent: true }
        : null;
  // 영양성분표: 서버가 정한 기본 분량(1봉지, 없으면 총 내용량)이 골라진 상태로 시작한다
  const first = it.from_label === true ? (label?.options.find((o) => o.grams === it.estimated_grams) ?? null) : null;
  return {
    key: key(),
    name: it.name,
    category: it.category,
    grams: s(it.estimated_grams),
    aiGrams: it.estimated_grams,
    confidence: it.grams_confidence,
    fromLabel: it.from_label === true,
    label,
    db,
    pick: first ? { kind: first.kind, count: 1 } : null,
    mode: 'per100',
    per100: inputsOf(it.per_100g),
    total: { ...NO_INPUT },
    note: it.note ?? '',
    aiRaw: it.ai_raw,
  };
}

export function draftFromMealItem(it: MealItem): DraftItem {
  return {
    key: it.id,
    name: it.name,
    category: it.category,
    grams: s(it.grams),
    aiGrams: it.grams_source === 'ai' ? it.grams : null,
    confidence: it.grams_confidence,
    fromLabel: false,
    label: null,
    db: null,
    pick: null,
    mode: 'per100',
    per100: inputsOf(it.per_100g),
    total: { ...NO_INPUT },
    note: it.note ?? '',
    aiRaw: null,
  };
}

/** 표의 분량을 고른다: 먹은 양 = 그 분량 × count, 영양값 = 표의 그 열 (그래서 합계가 표에 적힌 숫자와 같다) */
export function applyLabelPick(d: DraftItem, kind: LabelOption['kind'], count: number): DraftItem {
  const opt = d.label?.options.find((o) => o.kind === kind);
  if (!opt) return d;
  const n = kind === 'total' ? 1 : Math.min(MAX_PICK_COUNT, Math.max(PICK_STEP, Math.round(count / PICK_STEP) * PICK_STEP));
  return {
    ...d,
    pick: { kind, count: n },
    grams: s(round1(opt.grams * n)),
    mode: 'per100',
    per100: inputsOf(opt.per_100g),
  };
}

const PICK_STEP = 0.5;
const MAX_PICK_COUNT = 20;

/** "1봉지" × 2 → "2봉지", "1회 제공량" × 1.5 → "1.5회 제공량" */
export function servingCountText(name: string, count: number): string {
  const unit = /^1\s*\S/.test(name) ? name.replace(/^1\s*/, '') : null;
  return unit ? `${n1(count)}${unit}` : `${name} × ${n1(count)}`;
}

/** 표의 한 분량에 적힌 값 (그 열이 없어 환산했으면 계산값) */
function optionFacts(o: LabelOption): string {
  if (o.printed) {
    const kcal = o.printed.kcal === null ? '' : `${n1(o.printed.kcal)}kcal · `;
    return `${kcal}탄 ${n1(o.printed.carbs_g)}g · 단 ${n1(o.printed.protein_g)}g · 지 ${n1(o.printed.fat_g)}g`;
  }
  const c = itemNutrition(o.grams, o.per_100g);
  return c ? `탄 ${n1(c.carbs_g)}g · 단 ${n1(c.protein_g)}g · 지 ${n1(c.fat_g)}g (환산)` : '';
}

const num = (v: string): number | null => {
  if (v.trim() === '') return null;
  const n = Number(v.replace(',', '.'));
  return Number.isFinite(n) ? n : NaN;
};

export interface DraftEval {
  grams: number | null;
  per100: Per100g | null;
  error: string | null;
}

/** 입력값 해석 + 검증 */
export function evaluateDraft(d: DraftItem): DraftEval {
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
    const e = evaluateDraft(d);
    const n = e.per100 ? itemNutrition(e.grams, e.per100) : null;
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
  if (e.error || !e.per100) throw new Error(e.error ?? '입력값을 확인해 주세요.');
  const userChangedGrams = e.grams !== d.aiGrams;
  return {
    name: d.name.trim(),
    category: d.category,
    grams: e.grams,
    grams_source: e.grams === null ? null : source === 'ai' && !userChangedGrams ? 'ai' : 'user',
    grams_confidence: source === 'ai' ? d.confidence : null,
    per_100g: e.per100,
    note: d.note.trim() || null,
    ai_raw: d.aiRaw,
  };
}

const MACROS = [
  ['carbs', '탄수화물'],
  ['protein', '단백질'],
  ['fat', '지방'],
] as const;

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
  const nutrition = e.per100 ? itemNutrition(e.grams, e.per100) : null;
  /** 100g 을 먹었을 때의 값 = 100g당 영양값과 열량 */
  const per100g = e.per100 ? itemNutrition(100, e.per100) : null;
  const set = (patch: Partial<DraftItem>) => onChange({ ...draft, ...patch });
  const label = index !== undefined ? `음식 ${index + 1}` : '음식';

  const switchMode = (mode: 'per100' | 'total') => {
    if (mode === draft.mode) return;
    // 현재 값을 다른 방식으로 환산해 채워 준다
    if (mode === 'total' && e.per100 && e.grams) {
      const n = itemNutrition(e.grams, e.per100);
      // 열량은 따로 적어 둔 때만 옮긴다 (비워 둔 칸은 계속 계산값을 쓴다)
      const kcal = e.per100.kcal === null || e.per100.kcal === undefined ? '' : s(n?.kcal);
      set({ mode, total: { carbs: s(n?.carbs_g), protein: s(n?.protein_g), fat: s(n?.fat_g), kcal } });
    } else if (mode === 'per100' && e.per100) {
      set({ mode, per100: inputsOf(e.per100) });
    } else set({ mode });
  };

  const serving = draft.label?.options.find((o) => o.kind === 'serving') ?? null;
  const total = draft.label?.options.find((o) => o.kind === 'total') ?? null;
  const servingCount = draft.pick?.kind === 'serving' ? draft.pick.count : 1;
  const dbPer100 = draft.db ? itemNutrition(100, draft.db.per_100g) : null;

  const macroInputs = draft.mode === 'per100' ? draft.per100 : draft.total;
  const setMacro = (k: keyof MacroInputs, v: string) =>
    draft.mode === 'per100' ? set({ per100: { ...draft.per100, [k]: v } }) : set({ total: { ...draft.total, [k]: v } });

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
      {draft.db && (
        <div className="labelpick" role="group" aria-label="식약처 식품영양성분 자료의 값">
          <p className="labelpick__title">영양값 출처: 식약처 식품영양성분 자료</p>
          <ul className="labelpick__facts">
            <li>
              <b>{draft.db.name}</b>
              <span>
                100g당 {n1(dbPer100?.kcal)}kcal · 탄 {n1(draft.db.per_100g.carbs)}g · 단 {n1(draft.db.per_100g.protein)}g · 지 {n1(draft.db.per_100g.fat)}g
              </span>
            </li>
          </ul>
          <p className="small sub">
            {draft.db.origin}
            {draft.db.matched === 'similar' ? ' · 이름이 비슷한 자료에서 골랐어요' : ''}. 음식 이름과 먹은 양은 AI 가 사진을 보고 추정했어요. 다른 음식이면 이름과 값을 고쳐 주세요.
          </p>
          {serving && (
            <>
              <p className="labelpick__title">자료의 1인분은 {n1(serving.grams)}g 이에요</p>
              <div className="labelpick__choices">
                <div className={`stepper${draft.pick?.kind === 'serving' ? ' stepper--on' : ''}`}>
                  <button
                    type="button"
                    aria-label="1인분 줄이기"
                    disabled={draft.pick?.kind !== 'serving' || servingCount <= PICK_STEP}
                    onClick={() => onChange(applyLabelPick(draft, 'serving', servingCount - PICK_STEP))}
                  >
                    −
                  </button>
                  <button type="button" className="stepper__value" aria-pressed={draft.pick?.kind === 'serving'} onClick={() => onChange(applyLabelPick(draft, 'serving', servingCount))}>
                    {servingCountText(serving.name, servingCount)}으로
                  </button>
                  <button
                    type="button"
                    aria-label="1인분 늘리기"
                    disabled={servingCount >= MAX_PICK_COUNT}
                    onClick={() => onChange(applyLabelPick(draft, 'serving', draft.pick?.kind === 'serving' ? servingCount + PICK_STEP : servingCount))}
                  >
                    +
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      )}
      {draft.aiRaw && !draft.db && !draft.fromLabel && (
        <p className="small sub">영양값 출처: AI 추정 — 식약처 자료에서 같은 음식을 찾지 못했어요. 값을 확인해 주세요.</p>
      )}
      {draft.label && !draft.db && (
        <div className="labelpick" role="group" aria-label="영양성분표에서 읽은 값">
          <p className="labelpick__title">표에 적힌 값</p>
          <ul className="labelpick__facts">
            {draft.label.options.map((o) => (
              <li key={o.kind}>
                <b>
                  {o.name} {n1(o.grams)}g
                </b>
                <span>{optionFacts(o)}</span>
              </li>
            ))}
          </ul>
          {!draft.label.consistent && (
            <p className="notice notice--warn">표의 숫자가 서로 맞지 않아요. 사진이 흐렸을 수 있으니 아래 값을 표와 비교해 주세요.</p>
          )}
          <p className="labelpick__title">얼마나 드셨어요?</p>
          <div className="labelpick__choices">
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
                <button
                  type="button"
                  className="stepper__value"
                  aria-pressed={draft.pick?.kind === 'serving'}
                  onClick={() => onChange(applyLabelPick(draft, 'serving', servingCount))}
                >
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
              <button
                type="button"
                className="labelpick__all"
                aria-pressed={draft.pick?.kind === 'total'}
                onClick={() => onChange(applyLabelPick(draft, 'total', 1))}
              >
                {serving ? '전부' : '총 내용량'} {n1(total.grams)}g
              </button>
            )}
          </div>
        </div>
      )}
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
          hint={
            draft.aiGrams === null
              ? undefined
              : draft.fromLabel
                ? draft.pick
                  ? '위에서 고른 분량'
                  : '직접 입력'
                : draft.db && draft.pick
                  ? '자료의 1인분 기준'
                  : draft.confidence
                  ? `AI 추정, ${CONFIDENCE_LABEL[draft.confidence]}`
                  : undefined
          }
        >
          <input className="input" inputMode="decimal" value={draft.grams} onChange={(ev) => set({ grams: ev.target.value, pick: null })} />
        </Field>
      </div>
      {e.grams === null && !e.error && (
        <p className="notice notice--warn">먹은 양(g)을 모르면 비워 둬도 돼요. 대신 하루 합계에서는 빠지고, 나중에 채울 수 있어요.</p>
      )}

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
      <div className="grid-3">
        {MACROS.map(([k, name]) => (
          <Field key={k} label={name} unit="g">
            <input className="input" inputMode="decimal" value={macroInputs[k]} onChange={(ev) => setMacro(k, ev.target.value)} />
          </Field>
        ))}
      </div>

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
