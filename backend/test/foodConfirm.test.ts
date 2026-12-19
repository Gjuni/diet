import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fillFromFoodDb, recheckNutrition, validateFoodAnalysis, type AnalyzedItem } from '../src/services/foodAnalysis.js';
import { __resetFoodAiForTests, type PaidRoute } from '../src/services/foodAi.js';
import { applyChecks, parseChecks, type FoodCheck } from '../src/services/foodConfirm.js';
import { FoodDb, type FoodDbEntry } from '../src/services/foodDb.js';
import { runFoodAnalysis } from '../src/services/foodPipeline.js';
import { __resetGeminiStateForTests } from '../src/services/gemini.js';
import { GeminiKeyPool } from '../src/services/geminiKeyPool.js';
import { answerChunks, errorResponse, sleep, sse } from './helpers/fakeGemini.js';

/** 1단계의 답 한 줄 (음식 사진의 항목) */
const row = (name: string, grams: number | null, over: Record<string, unknown> = {}) => ({
  from_label: false,
  label: null,
  name,
  generic_name: name,
  category: '한식',
  count: null,
  unit: null,
  grams_each: null,
  estimated_grams: grams,
  grams_confidence: 'medium',
  reference: '그릇',
  per_100g: { carbs: 4, protein: 6, fat: 2 },
  where: [0.1, 0.2, 0.9, 0.8],
  left: 'full',
  ...over,
});
const analyze = (rows: unknown[], extra: Record<string, unknown> = {}): AnalyzedItem[] => {
  const v = validateFoodAnalysis({ image_type: 'food', is_food: true, list_total_kcal: null, items: rows, ...extra });
  if (!v.ok) throw new Error(v.reason);
  return v.value.items.map((item) => ({ ...item, ai_raw: { ...item.ai_raw, model: 'gemini-3.5-flash-lite' } }));
};
/** 다시 본 결과 한 줄. 먹을 음식이 남은 정도(fill)는 적지 않으면 판정에 어울리는 값이다 (있다 80 / 자국뿐 5 / 없다 0) */
const check = (over: Partial<FoodCheck> = {}): FoodCheck => {
  const state = over.state ?? 'food';
  return { state, fill: state === 'food' ? 80 : state === 'trace' ? 5 : 0, same: true, name: null, count: null, grams: null, per100: null, brandSeen: null, ...over };
};
/** 1단계와 다른 회사의 모델 / 같은 회사의 모델 */
const OTHER = 'claude-sonnet-5-5';
const SAME = 'gemini-3.1-flash-lite';
const checks = (list: Array<Partial<FoodCheck> | null>) => new Map(list.flatMap((c, i) => (c ? [[i, check(c)] as const] : [])));
/** 2단계의 답 한 줄 */
const seen = (i: number, state: 'food' | 'trace' | 'absent', over: Record<string, unknown> = {}) => ({
  i,
  seen: state === 'food' ? '냄비에 국물과 건더기' : '빈 접시에 양념 자국',
  fill: state === 'food' ? 80 : state === 'trace' ? 5 : 0,
  state,
  same: state === 'food',
  name: null,
  count: null,
  grams_each: null,
  grams: null,
  reference: null,
  per_100g: null,
  brand_seen: null,
  ...over,
});

describe('1단계: 사진에 실제로 있는 음식만', () => {
  it('다 먹고 자국만 남았다고 적은 것(left = trace)은 항목으로 두지 않는다', () => {
    const items = analyze([row('해물알탕', 1400), row('무채무침', 25, { left: 'trace' }), row('콩나물무침', 40, { left: 'some' })]);
    expect(items.map((i) => i.name)).toEqual(['해물알탕', '콩나물무침']);
  });

  it('근거 칸이 없거나 꼴이 틀린 답도 받는다 (그 칸만 버린다)', () => {
    const [a, b] = analyze([row('김밥', 230, { where: 'left', left: 'half' }), { ...row('라면', 500), where: undefined, left: undefined }]);
    expect([a!.ai_raw.where, a!.ai_raw.left, b!.ai_raw.left]).toEqual([null, null, undefined]);
  });
});

describe('2단계의 답 읽기', () => {
  it('꼴이 맞는 줄만 쓴다. 음식이 없다고 한 줄의 양·영양값은 버린다', () => {
    const got = parseChecks({
      checks: [
        seen(0, 'food', { grams: 1500, per_100g: { carbs: 3, protein: 6, fat: 2 } }),
        seen(1, 'trace', { grams: 20, per_100g: { carbs: 5, protein: 1, fat: 0 } }),
        seen(2, 'food', { count: 4, grams_each: 30, grams: 999 }),
        { i: 3, state: '있음' },
        'x',
        seen(0, 'absent'),
      ],
    });
    expect([...got.keys()]).toEqual([0, 1, 2]);
    expect(got.get(0)).toMatchObject({ state: 'food', same: true, grams: 1500, per100: { carbs: 3, protein: 6, fat: 2 } });
    expect(got.get(1)).toMatchObject({ state: 'trace', same: null, grams: null, per100: null });
    // 개수로 센 음식은 개수 × 1개의 무게
    expect(got.get(2)).toMatchObject({ count: 4, grams: 120 });
  });

  it('자국만 남았다고 적어 놓고(fill 10 이하) 음식이 있다고 한 답은, 먼저 적은 관찰을 따라 자국으로 본다', () => {
    const got = parseChecks({
      checks: [seen(0, 'food', { fill: 5, grams: 150 }), seen(1, 'food', { fill: 15, grams: 40 }), seen(2, 'food', { fill: null, grams: 200 }), seen(3, 'food', { fill: 10, grams: 30 }), seen(4, 'food', { fill: 11, grams: 30 })],
    });
    expect(got.get(0)).toMatchObject({ state: 'trace', grams: null });
    // 적게 담긴 반찬(15)은 음식이다. 칸을 비운 답은 판정대로 둔다
    expect(got.get(1)).toMatchObject({ state: 'food', grams: 40 });
    expect(got.get(2)).toMatchObject({ state: 'food', grams: 200 });
    // 지시문에 적은 기준과 같다: 10 까지는 자국, 11 부터는 음식
    expect(got.get(3)).toMatchObject({ state: 'trace', grams: null });
    expect(got.get(4)).toMatchObject({ state: 'food', grams: 30 });
  });

  it('말이 안 되는 값은 쓰지 않는다 (음수·100g 을 넘는 영양소·0)', () => {
    const got = parseChecks({ checks: [seen(0, 'food', { grams: -5, per_100g: { carbs: 80, protein: 30, fat: 10 } }), seen(1, 'food', { grams: 0, per_100g: { carbs: 0, protein: 0, fat: 0 } })] });
    expect(got.get(0)).toMatchObject({ grams: null, per100: null });
    expect(got.get(1)).toMatchObject({ grams: null, per100: null });
    // 반올림하면 0 이 되는 값도 쓰지 않는다 (양이 0g 인 항목이 생기지 않게)
    const tiny = parseChecks({ checks: [seen(0, 'food', { grams: 0.03 }), seen(1, 'food', { count: 0.04, grams_each: 30, grams: 0.04 })] });
    expect(tiny.get(0)).toMatchObject({ grams: null });
    expect(tiny.get(1)).toMatchObject({ count: null, grams: null });
    expect(parseChecks({ picks: [] }).size).toBe(0);
    expect(parseChecks(null).size).toBe(0);
  });
});

describe('2단계: 다시 본 결과를 적용한다', () => {
  it('자국뿐이거나 보이지 않는다고 한 음식은 뺀다. 있다고 한 음식만 남는다', () => {
    const items = analyze([row('해물알탕', 1400), row('무채무침', 25), row('흰밥', 200)]);
    const out = applyChecks(items, checks([{ grams: 1500 }, { state: 'trace' }, { state: 'absent' }]), 'm');
    expect(out.map((i) => i.name)).toEqual(['해물알탕']);
  });

  it('양은 서로 모르는 채로 두 번 잰 값을 합친다 (800g 과 1,200g → 980g). 영양값도 그 양으로 다시 계산한다', () => {
    const [stew] = applyChecks(analyze([row('알탕', 800)]), checks([{ grams: 1200 }]), 'gemini-3.5-flash-lite');
    expect(stew).toMatchObject({ estimated_grams: 980, grams_confidence: 'medium', ai_raw: { estimated_grams: 800, confirm: { model: 'gemini-3.5-flash-lite', grams: 1200, same: true } } });
    // 100g당 4·6·2 = 58kcal → 980g
    expect(stew!.nutrition).toMatchObject({ kcal: 568.4 });
  });

  it('다른 회사의 모델이 비슷하게 봤으면 기준 물체 없이 본 "낮음"을 "보통"으로 올리고, 크게 다르면 "낮음"이다', () => {
    const one = (first: number, second: number, over: Record<string, unknown> = {}) => applyChecks(analyze([row('비빔밥', first, over)]), checks([{ grams: second }]), OTHER)[0]!;
    expect(one(400, 450, { reference: null })).toMatchObject({ estimated_grams: 420, grams_confidence: 'medium' });
    expect(one(400, 450, { grams_confidence: 'high' })).toMatchObject({ grams_confidence: 'high' });
    // 1.25배를 넘으면 "높음"이라고 하지 않는다
    expect(one(400, 560, { grams_confidence: 'high' })).toMatchObject({ estimated_grams: 470, grams_confidence: 'medium' });
    // 1.6배를 넘으면 낮음
    expect(one(300, 600, { grams_confidence: 'high' })).toMatchObject({ estimated_grams: 420, grams_confidence: 'low' });
  });

  it('2.5배 넘게 다르면 서로 다른 것을 잰 것이다(그릇 하나와 여러 그릇): 섞지 않고 처음 본 양을 두되 낮음으로 적는다', () => {
    const [rice] = applyChecks(analyze([row('흰밥', 420, { grams_confidence: 'high' })]), checks([{ grams: 150 }]), OTHER);
    expect(rice).toMatchObject({ estimated_grams: 420, grams_confidence: 'low', ai_raw: { confirm: { grams: 150 } } });
  });

  it('1단계가 양을 적지 못했으면 다시 본 양을 쓴다. 다시 본 쪽도 못 적었으면 그대로 둔다', () => {
    expect(applyChecks(analyze([row('샐러드', null)]), checks([{ grams: 150 }]), 'm')[0]).toMatchObject({ estimated_grams: 150, grams_confidence: 'low' });
    expect(applyChecks(analyze([row('샐러드', 180)]), checks([{ grams: null }]), 'm')[0]).toMatchObject({ estimated_grams: 180, grams_confidence: 'medium' });
  });

  it('개수로 센 음식: 개수가 같으면 1개의 무게를 합치고, 다르게 셌으면 처음 센 개수를 두고 정확도를 낮춘다 (어느 쪽이 맞는지 서버는 알 수 없다)', () => {
    const dumplings = () => analyze([row('군만두', 140, { count: 4, unit: '개', grams_each: 35, grams_confidence: 'high' })]);
    expect(applyChecks(dumplings(), checks([{ count: 4, grams: 120 }]), OTHER)[0]).toMatchObject({ estimated_grams: 130, grams_confidence: 'high', ai_raw: { count: 4 } });
    expect(applyChecks(dumplings(), checks([{ count: 5, grams: 150 }]), OTHER)[0]).toMatchObject({ estimated_grams: 140, grams_confidence: 'low', ai_raw: { count: 4 } });
  });

  it('다른 음식이라고 봤으면 이름은 그대로 두되 정확도를 낮추고, 그 기록을 남긴다 (4단계가 쓴다)', () => {
    const [item] = applyChecks(analyze([row('돈가스', 200, { grams_confidence: 'high' })]), checks([{ same: false, name: '생선가스', grams: 200 }]), 'm');
    expect(item).toMatchObject({ name: '돈가스', grams_confidence: 'low', ai_raw: { confirm: { same: false, name: '생선가스' } } });
  });

  it('다른 음식이라고 해 놓고 같은 이름을 적은 답은 같다고 본 것으로 다룬다 (정확도를 낮추지 않는다)', () => {
    const [item] = applyChecks(analyze([row('꽃게라면', 620, { grams_confidence: 'high' })]), checks([{ same: false, name: '꽃게 라면', grams: 650 }]), OTHER);
    expect(item).toMatchObject({ name: '꽃게라면', estimated_grams: 630, grams_confidence: 'high', ai_raw: { confirm: { same: true, name: null } } });
  });

  it('그 자리에 있는 것이 목록의 다른 음식이라고 하면 뺀다 (없는 음식이 남의 그릇을 가리킨 것이다). 목록에 없는 음식이라고 하면 이름은 두고 정확도만 낮춘다', () => {
    const items = () => analyze([row('짬뽕', 700), row('돌솥비빔밥', 400), row('군만두', 140)]);
    const twice = applyChecks(items(), checks([{ grams: 700 }, { same: false, name: '군만두', grams: 130 }, { grams: 130 }]), 'm');
    expect(twice.map((i) => i.name)).toEqual(['짬뽕', '군만두']);
    const other = applyChecks(items(), checks([{ grams: 700 }, { same: false, name: '탕수육', grams: 380 }, { grams: 130 }]), 'm');
    expect(other.map((i) => [i.name, i.grams_confidence])).toEqual([['짬뽕', 'medium'], ['돌솥비빔밥', 'low'], ['군만두', 'medium']]);
  });

  it('이름이 일부만 겹치는 음식은 같은 그릇을 가리킬 때만 같은 음식으로 본다: 김치찌개 옆의 김치 반찬은 남는다', () => {
    const pot = [0.05, 0.3, 0.6, 0.95];
    // 찌개(왼쪽 아래)와 반찬(오른쪽 위)은 그릇이 다르다 → 반찬을 "김치"라고 고쳐 불러도 찌개를 두 번 적은 것이 아니다
    const table = analyze([row('김치찌개', 600, { where: pot }), row('깍두기', 40, { where: [0.7, 0.05, 0.95, 0.3] })]);
    expect(applyChecks(table, checks([{ grams: 600 }, { same: false, name: '김치', grams: 40 }]), 'm').map((i) => [i.name, i.grams_confidence])).toEqual([['김치찌개', 'medium'], ['깍두기', 'low']]);
    // 사진에 없는 밥이 찌개 냄비 안을 가리켰고, 그 자리의 음식은 "찌개"라고 했다 → 같은 음식을 두 번 적은 것이다
    const ghost = analyze([row('김치찌개', 600, { where: pot }), row('흰밥', 200, { where: [0.1, 0.4, 0.5, 0.9] })]);
    expect(applyChecks(ghost, checks([{ grams: 600 }, { same: false, name: '찌개', grams: 500 }]), 'm').map((i) => i.name)).toEqual(['김치찌개']);
    // 위치를 모르면 이름이 일부 겹친다는 것만으로 빼지 않는다
    const blind = analyze([row('김치찌개', 600, { where: pot }), row('깍두기', 40, { where: null })]);
    expect(applyChecks(blind, checks([{ grams: 600 }, { same: false, name: '김치', grams: 40 }]), 'm').map((i) => i.name)).toEqual(['김치찌개', '깍두기']);
    // 다른 사진의 같은 자리는 같은 그릇이 아니다
    const two = analyze([row('김치찌개', 600, { where: pot, source_image: 1 }), row('흰밥', 200, { where: pot, source_image: 2 })]);
    expect(applyChecks(two, checks([{ grams: 600 }, { same: false, name: '찌개', grams: 500 }]), 'm').map((i) => i.name)).toEqual(['김치찌개', '흰밥']);
  });

  it('가장 큰 음식의 보호는 다시 본 항목 가운데서 고른다. 다시 보지 않은 항목에 대한 답은 쓰지 않는다', () => {
    const items = analyze([row('김치찌개', 400), row('흰밥', 200), row('탄산음료', 500)]);
    // 표를 읽지 못해 추정으로 돌린 음료: 표를 찍은 사진의 것이어서 다시 보지 않는다
    const drink = { ...items[2]!, ai_raw: { ...items[2]!.ai_raw, from_label: true } };
    const all = [items[0]!, items[1]!, drink];
    // 찌개와 밥을 모두 없다고 한 답(사진을 잘못 봤다): 다시 본 것 가운데 가장 큰 찌개를 없다고 했으므로 그 답을 쓰지 않는다
    const out = applyChecks(all, checks([{ state: 'absent' }, { state: 'absent' }, null]), 'm');
    expect(out.map((i) => [i.name, i.grams_confidence])).toEqual([['김치찌개', 'low'], ['흰밥', 'low'], ['탄산음료', 'medium']]);
    // 묻지 않은 음료를 없다고 한 답은 쓰지 않는다
    const stray = applyChecks(all, checks([{ grams: 400 }, { grams: 200 }, { state: 'absent' }]), 'm');
    expect(stray.map((i) => i.name)).toEqual(['김치찌개', '흰밥', '탄산음료']);
    expect(stray[2]).toEqual(drink);
  });

  it('브랜드는 근거가 사진에 보인다고 확인됐을 때만 남긴다. 아니면 지워서 업체의 값을 찾지 않게 한다 (일반 음식으로 다룬다)', () => {
    const burger = () => analyze([row('치즈버거', 115, { brand: '맥도날드', menu: '치즈버거' })]);
    expect(applyChecks(burger(), checks([{ brandSeen: true }]), 'm')[0]!.ai_raw).toMatchObject({ brand: '맥도날드', menu: '치즈버거' });
    expect(applyChecks(burger(), checks([{ brandSeen: false }]), 'm')[0]!.ai_raw).toMatchObject({ brand: null, menu: null });
    // 답하지 않은 것은 확인된 것이 아니다
    expect(applyChecks(burger(), checks([{ brandSeen: null }]), 'm')[0]!.ai_raw).toMatchObject({ brand: null, menu: null });
    // 다시 보지 못한 항목(검수 실패·건너뜀)은 1단계가 읽은 대로 둔다
    expect(applyChecks(burger(), checks([null]), 'm')[0]!.ai_raw).toMatchObject({ brand: '맥도날드', menu: '치즈버거' });
  });

  it('한 쟁반의 음식은 같은 매장의 것이다: 컵이나 상자 하나에서 브랜드가 읽혔으면 같은 브랜드를 적은 다른 음식에도 쓴다', () => {
    const tray = analyze([row('맥스파이시 상하이 버거', 240, { brand: '맥도날드', menu: '맥스파이시 상하이 버거' }), row('후렌치 후라이', 110, { brand: '맥도날드', menu: '후렌치 후라이 M' }), row('김밥', 230, { brand: '김밥천국', menu: '김밥' })]);
    const out = applyChecks(tray, checks([{ brandSeen: false }, { brandSeen: true }, { brandSeen: false }]), 'm');
    expect(out.map((i) => i.ai_raw.brand)).toEqual(['맥도날드', '맥도날드', null]);
  });

  it('영양성분을 읽은 항목과 답이 없는 항목은 그대로 둔다', () => {
    const items = analyze([row('김밥', 230), row('라면', 500)]);
    const label = { ...items[0]!, from_label: true };
    const out = applyChecks([label, items[1]!], checks([{ state: 'absent' }, null]), 'm');
    expect(out).toEqual([label, items[1]]);
  });

  it('양이 가장 많은 음식을 없다고 하면 다시 본 쪽이 틀린 것이다: 그 답 전체를 쓰지 않는다 (아무것도 빼지 않고 정확도만 낮춘다)', () => {
    const items = analyze([row('해물알탕', 1400, { grams_confidence: 'high' }), row('흰밥', 200), row('깍두기', 40, { grams_confidence: 'high' })]);
    // 알탕(1,400g)을 없다고 하고 밥만 있다고 한 답: 믿으면 반찬 하나가 끼니 전체가 된다
    const out = applyChecks(items, checks([{ state: 'absent' }, { state: 'food', grams: 300 }, { state: 'trace' }]), 'm');
    expect(out.map((i) => [i.name, i.estimated_grams, i.grams_confidence])).toEqual([['해물알탕', 1400, 'low'], ['흰밥', 200, 'medium'], ['깍두기', 40, 'low']]);
    expect(out[1]!.ai_raw.confirm).toBeUndefined();
    // 먹던 중인 음식(some)도 가장 많은 음식일 수 있다: 하나뿐인 음식을 자국이라고 한 답은 쓰지 않는다
    expect(applyChecks(analyze([row('비빔밥', 250, { left: 'some' })]), checks([{ state: 'trace' }]), 'm').map((i) => [i.name, i.grams_confidence])).toEqual([['비빔밥', 'low']]);
  });

  it('자국뿐이라는 판정만 있고 자국만 남았다는 관찰이 없으면(fill 을 적지 않았거나 10 을 넘는다) 빼지 않고 정확도만 낮춘다', () => {
    const items = () => analyze([row('해물알탕', 1400), row('깍두기', 40, { grams_confidence: 'high' })]);
    expect(applyChecks(items(), checks([{ grams: 1400 }, { state: 'trace', fill: null }]), 'm').map((i) => [i.name, i.grams_confidence])).toEqual([['해물알탕', 'medium'], ['깍두기', 'low']]);
    expect(applyChecks(items(), checks([{ grams: 1400 }, { state: 'trace', fill: 30 }]), 'm').map((i) => i.name)).toEqual(['해물알탕', '깍두기']);
    expect(applyChecks(items(), checks([{ grams: 1400 }, { state: 'trace', fill: 5 }]), 'm').map((i) => i.name)).toEqual(['해물알탕']);
    // 보이지 않는다는 답은 그 자체로 뺀다
    expect(applyChecks(items(), checks([{ grams: 1400 }, { state: 'absent', fill: null }]), 'm').map((i) => i.name)).toEqual(['해물알탕']);
  });

  it('같은 회사의 모델이 두 번 비슷하게 봤다고 정확도를 올리지는 않는다 (같은 쪽으로 틀릴 수 있다)', () => {
    const [same] = applyChecks(analyze([row('비빔밥', 400, { reference: null })]), checks([{ grams: 420 }]), SAME);
    expect(same).toMatchObject({ estimated_grams: 410, grams_confidence: 'low' });
    const [other] = applyChecks(analyze([row('비빔밥', 400, { reference: null })]), checks([{ grams: 420 }]), OTHER);
    expect(other).toMatchObject({ estimated_grams: 410, grams_confidence: 'medium' });
  });
});

describe('분석 한 번의 흐름: 찾기 → 다시 보기 → 자료에서 찾기 → 다시 견주기', () => {
  const image = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const tuning = { stallTimeoutMs: 1000, hedgeAfterMs: 0, minAttemptMs: 10, acquireWaitMs: 100 };
  const FIRST = { image_type: 'food', is_food: true, list_total_kcal: null, items: [row('해물알탕', 1400), row('무채무침', 25), row('흰밥', 200, { where: [0.86, 0.86, 1, 1] })] };
  const SECOND = { checks: [seen(0, 'food', { grams: 1500, reference: '냄비', per_100g: { carbs: 3, protein: 6, fat: 2 } }), seen(1, 'trace'), seen(2, 'absent', { seen: '밥그릇이나 밥이 보이지 않음' })] };
  /** 요청의 지시문으로 몇 단계의 요청인지 가른다 */
  const isConfirm = (init: RequestInit) => JSON.parse(init.body as string).systemInstruction.parts[0].text.includes('검수자');
  beforeEach(() => __resetGeminiStateForTests());

  it('빈 접시의 자국과 사진에 없는 밥이 결과에 남지 않는다. 남은 음식의 양은 두 번 본 값이다', async () => {
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks(isConfirm(init) ? SECOND : FIRST), init.signal));
    const run = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning, foodDb: null, confirm: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(run.attempts).toBe(2);
    expect(run.result!.items.map((i) => [i.name, i.estimated_grams])).toEqual([['해물알탕', 1450]]);

    // 다시 볼 때 보내는 것: 사진, 그리고 이름·위치·사진 번호·브랜드뿐. 1단계가 추정한 양과 영양값은 보내지 않는다 (서로 모르는 채로 재야 두 번 잰 값이다)
    const body = JSON.parse(fetchImpl.mock.calls[1]![1].body as string);
    const parts = body.contents[0].parts;
    expect(parts).toHaveLength(3);
    expect(parts[1].inlineData.mimeType).toBe('image/jpeg');
    expect(JSON.parse(parts[2].text)).toEqual({
      items: [
        { i: 0, name: '해물알탕', where: [0.1, 0.2, 0.9, 0.8], image: 1, brand: null },
        { i: 1, name: '무채무침', where: [0.1, 0.2, 0.9, 0.8], image: 1, brand: null },
        { i: 2, name: '흰밥', where: [0.86, 0.86, 1, 1], image: 1, brand: null },
      ],
    });
    // 추론 수준은 사진을 볼 때의 것(medium). low 에서는 빈 접시를 음식으로 본 일이 있었다
    expect(body.generationConfig.thinkingConfig.thinkingLevel).toBe('MEDIUM');
    expect(body.generationConfig.temperature).toBe(0);
  });

  it('1단계의 요청은 지시문과 사진뿐이고, 답에는 근거 칸(where, left)을 반드시 적게 한다', async () => {
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks(isConfirm(init) ? SECOND : FIRST), init.signal));
    await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning, foodDb: null, confirm: true });
    const first = JSON.parse(fetchImpl.mock.calls[0]![1].body as string);
    expect(first.contents[0].parts).toHaveLength(2);
    expect(Object.keys(first.generationConfig.responseSchema.properties.items.items.properties)).not.toContain('mine');
    expect(first.generationConfig.responseSchema.properties.items.items.required).toEqual(expect.arrayContaining(['where', 'left']));
  });

  it('다시 보기에 실패하거나 엉뚱한 답이 와도 분석은 끝난다 (1단계의 결과 그대로)', async () => {
    for (const second of [() => errorResponse(500, { message: 'boom', status: 'INTERNAL' }), (init: RequestInit) => sse(answerChunks(FIRST), init.signal), (init: RequestInit) => sse(answerChunks({ checks: 'none' }), init.signal)]) {
      __resetGeminiStateForTests();
      const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => (isConfirm(init) ? second(init) : sse(answerChunks(FIRST), init.signal)));
      const run = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], { pool: new GeminiKeyPool(['k1', 'k2']), fetchImpl, tuning, foodDb: null, confirm: true });
      expect(run.errorCode).toBeNull();
      expect(run.result!.items.map((i) => [i.name, i.estimated_grams])).toEqual([['해물알탕', 1400], ['무채무침', 25], ['흰밥', 200]]);
    }
  });

  it('남은 시간이 모자라면 다시 보지 않는다. 꺼 두면(FOOD_CONFIRM=false) 보내지 않는다', async () => {
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks(isConfirm(init) ? SECOND : FIRST), init.signal));
    const short = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning, foodDb: null, confirm: true, deadlineMs: 6_000 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(short.result!.items).toHaveLength(3);
    const off = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning, foodDb: null, confirm: false });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(off.result!.items).toHaveLength(3);
  });

  it('영양성분만 읽은 사진은 다시 보지 않는다 (적힌 숫자의 검증은 따로 한다)', async () => {
    const label = { serving_name: '1개', serving_grams: 39, total_grams: null, per_serving: { kcal: 171, carbs_g: 25, protein_g: 2, fat_g: 7 }, per_total: null, per_100: null, check: null, legible: true, bbox: [0, 0, 1, 1] };
    const LABEL = { image_type: 'label', is_food: true, list_total_kcal: null, items: [{ ...row('초코파이', null, { where: null, left: null }), from_label: true, label, per_100g: null }] };
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks(LABEL), init.signal));
    const run = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning, foodDb: null, confirm: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(run.result!.items[0]).toMatchObject({ name: '초코파이', from_label: true, nutrition: { kcal: 171 } });
  });

  it('음식 사진과 메뉴판을 함께 올렸으면 음식이 찍힌 사진만 다시 본다 (메뉴판은 음식을 찾을 곳이 아니다)', async () => {
    const MIXED = { ...FIRST, image_types: ['menu_kcal', 'food'], items: [row('짬뽕', 700, { source_image: 2 })] };
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks(isConfirm(init) ? { checks: [seen(0, 'food', { grams: 750 })] } : MIXED), init.signal));
    const run = await runFoodAnalysis([{ data: image, mimeType: 'image/png' }, { data: image, mimeType: 'image/jpeg' }], { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning, foodDb: null, confirm: true });
    const parts = JSON.parse(fetchImpl.mock.calls[1]![1].body as string).contents[0].parts;
    expect(parts.map((p: { text?: string; inlineData?: { mimeType: string } }) => p.inlineData?.mimeType ?? 'text')).toEqual(['text', 'image/jpeg', 'text']);
    // 보낸 사진 가운데 첫 번째다
    expect(JSON.parse(parts[2].text).items).toEqual([{ i: 0, name: '짬뽕', where: [0.1, 0.2, 0.9, 0.8], image: 1, brand: null }]);
    expect(run.result!.items[0]).toMatchObject({ name: '짬뽕', estimated_grams: 720 });
  });

  it('사진이 2장이면 다시 볼 때도 두 장을 함께 보내고, 항목마다 어느 사진의 것인지 알린다', async () => {
    const TWO = { ...FIRST, image_types: ['food', 'food'], items: [row('해물알탕', 1400, { source_image: 1 }), row('흰밥', 200, { source_image: 2 })] };
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks(isConfirm(init) ? { checks: [seen(0, 'food'), seen(1, 'food')] } : TWO), init.signal));
    await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }, { data: image, mimeType: 'image/png' }], { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning, foodDb: null, confirm: true });
    const parts = JSON.parse(fetchImpl.mock.calls[1]![1].body as string).contents[0].parts;
    expect(parts.map((p: { text?: string; inlineData?: { mimeType: string } }) => p.inlineData?.mimeType ?? 'text')).toEqual(['text', 'image/jpeg', 'image/png', 'text']);
    expect(JSON.parse(parts[3].text).items.map((i: { image: number }) => i.image)).toEqual([1, 2]);
  });
});

describe('무료 Gemini: 사진 전용 모델을 기다리는 동안 예비 답으로 2단계를 미리 해 둔다', () => {
  const image = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const FIRST = { image_type: 'food', is_food: true, list_total_kcal: null, items: [row('해물알탕', 1400), row('흰밥', 200)] };
  const SECOND = { checks: [seen(0, 'food', { grams: 1500 }), seen(1, 'absent')] };
  const modelOf = (url: string) => /models\/([^:]+):/.exec(url)![1]!;
  const isConfirm = (init: RequestInit) => JSON.parse(init.body as string).systemInstruction.parts[0].text.includes('검수자');
  /** photo = 사진 전용 모델이 답하기까지 걸리는 시간(ms). null 이면 끝내 답하지 않는다. confirmMs = 다시 보기의 답이 오기까지 걸리는 시간 */
  const world = (photo: { afterMs: number; answer: unknown } | null, over: Record<string, unknown> = {}, confirmMs = 0) => {
    const asked: string[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      const m = modelOf(url);
      asked.push(isConfirm(init) ? `${m}:confirm` : m);
      if (m === 'photo-a') {
        if (!photo) return new Promise<Response>((_r, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
        return sse(answerChunks(photo.answer), init.signal, { firstDelayMs: photo.afterMs });
      }
      return isConfirm(init) ? sse(answerChunks(SECOND), init.signal, { firstDelayMs: confirmMs }) : sse(answerChunks(FIRST), init.signal);
    };
    const deps = { pool: new GeminiKeyPool(['k1', 'k2']), photoRoutes: [{ model: 'photo-a', pool: new GeminiKeyPool(['k1', 'k2']) }], fetchImpl, foodDb: null, confirm: true, tuning: { stallTimeoutMs: 5_000, minAttemptMs: 10, acquireWaitMs: 100, hedgeAfterMs: 20, preferFirstMs: 400, ...over } };
    return { asked, deps };
  };
  beforeEach(() => __resetGeminiStateForTests());

  it('사진 전용 모델이 끝내 답하지 않으면: 기다리는 동안 이미 확인이 끝나 있고, 그 결과를 그대로 쓴다 (다시 묻지 않는다)', async () => {
    const { asked, deps } = world(null);
    const told: number[] = [];
    const t0 = Date.now();
    const run = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], { ...deps, onSpare: () => void told.push(asked.length) });
    expect(run.result!.items.map((i) => [i.name, i.estimated_grams])).toEqual([['해물알탕', 1450]]);
    // 사진 전용 모델 1번, 예비(기본 모델) 1번, 다시 보기 1번. 기다린 시간(0.4초)이 지나자마자 끝난다
    expect(asked).toEqual(['photo-a', 'gemini-3.8-flash', 'gemini-3.8-flash:confirm']);
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect(run.attempts).toBe(3);
    // "바로 볼 수 있다"는 확인까지 끝난 뒤에 알린다
    expect(told).toEqual([3]);
  });

  it('사진 전용 모델의 답이 제때 오면 그 답이 결과다: 미리 해 둔 것은 버리고 그 답으로 다시 확인한다', async () => {
    const BETTER = { ...FIRST, items: [row('알탕', 1600)] };
    const { asked, deps } = world({ afterMs: 150, answer: BETTER });
    const run = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], deps);
    expect(run.model).toBe('photo-a');
    expect(run.result!.items.map((i) => [i.name, i.estimated_grams])).toEqual([['알탕', 1550]]);
    expect(asked.filter((a) => a.endsWith(':confirm'))).toHaveLength(2);
    // 보낸 요청은 모두 센다
    expect(run.attempts).toBe(4);
  });

  it('"바로 보기"로 재촉하면 미리 해 둔 결과로 바로 끝난다 (다시 묻지 않는다)', async () => {
    const { asked, deps } = world(null, { preferFirstMs: 5_000 });
    const hurry = new AbortController();
    const t0 = Date.now();
    const run = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], { ...deps, hurry: hurry.signal, onSpare: () => hurry.abort() });
    expect(run.result!.items.map((i) => i.name)).toEqual(['해물알탕']);
    expect(Date.now() - t0).toBeLessThan(2_000);
    // 미리 해 둔 결과를 그대로 썼다: 다시 보기는 한 번뿐이다
    expect(asked.filter((a) => a.endsWith(':confirm'))).toHaveLength(1);
    expect(run.attempts).toBe(3);
  });

  it('1단계의 답이 정해진 뒤에는 "바로 볼 수 있다"고 알리지 않는다 (그만두게 한 미리 하기가 끝나면서 버튼을 다시 켜지 않는다)', async () => {
    const BETTER = { ...FIRST, items: [row('알탕', 1600)] };
    // 예비 답의 다시 보기(0.3초 걸린다)가 끝나기 전에 사진 전용 모델이 답한다(0.12초)
    const a = world({ afterMs: 120, answer: BETTER }, {}, 300);
    const events: string[] = [];
    const run = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], { ...a.deps, onSpare: () => void events.push('바로 볼 수 있다'), onFirstLook: () => void events.push('정해졌다') });
    expect(run.model).toBe('photo-a');
    expect(run.result!.items.map((i) => i.name)).toEqual(['알탕']);
    expect(events).toEqual(['정해졌다']);

    // 예비 답이 그대로 답이 됐는데 미리 하기가 아직 끝나지 않았을 때도 같다: 끝나기를 기다려 그 결과를 쓴다 (다시 묻지 않는다)
    __resetGeminiStateForTests();
    const b = world(null, { preferFirstMs: 100 }, 300);
    const later: string[] = [];
    const spare = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], {
      ...b.deps,
      onSpare: () => void later.push('바로 볼 수 있다'),
      onFirstLook: () => {
        later.push('정해졌다');
        b.asked.push('정해졌다');
      },
    });
    expect(spare.result!.items.map((i) => i.name)).toEqual(['해물알탕']);
    expect(later).toEqual(['정해졌다']);
    // 답이 정해진 뒤에 새로 보낸 다시 보기는 없다 (먼저 보낸 것의 답을 기다렸다)
    expect(b.asked.slice(b.asked.indexOf('정해졌다') + 1).filter((x) => x.endsWith(':confirm'))).toEqual([]);
  });
});

describe('유료 모델을 쓸 수 있을 때의 다시 보기', () => {
  const image = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const FIRST = { image_type: 'food', is_food: true, list_total_kcal: null, items: [row('해물알탕', 1400, { reference: null }), row('흰밥', 200)] };
  const SECOND = { checks: [seen(0, 'food', { grams: 1500 }), seen(1, 'absent')] };
  const PAID: PaidRoute[] = [
    { provider: 'openai', model: 'gpt-6-sol', effort: 'medium', apiKey: 'paid-openai', keyId: 'o1', apiBase: 'https://openai.test/v1' },
    { provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'medium', apiKey: 'paid-anthropic', keyId: 'a1', apiBase: 'https://anthropic.test/v1' },
  ];
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const openaiOk = (answer: unknown) => json({ status: 'completed', output: [{ type: 'reasoning' }, { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(answer) }] }], usage: { input_tokens: 1000, output_tokens: 50 } });
  const anthropicOk = (answer: unknown) =>
    json({ stop_reason: 'end_turn', content: [{ type: 'thinking' }, { type: 'text', text: '```json\n' + JSON.stringify(answer) + '\n```' }], usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 900, output_tokens: 40 } });
  const never = (init: RequestInit) => new Promise<Response>((_r, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  const whoOf = (url: string) => (url.startsWith('https://openai.test') ? 'openai' : url.startsWith('https://anthropic.test') ? 'anthropic' : /models\/([^:]+):/.exec(url)![1]!);
  /** 지시문으로 몇 단계의 요청인지 가른다 (어느 회사의 요청이든 지시문이 본문에 들어 있다) */
  const isConfirm = (init: RequestInit) => String(init.body).includes('검수자');
  const tuning = { stallTimeoutMs: 5_000, minAttemptMs: 10, acquireWaitMs: 100, hedgeAfterMs: 20, preferFirstMs: 2_000 };
  beforeEach(() => {
    __resetFoodAiForTests();
    __resetGeminiStateForTests();
  });

  it('1단계를 답한 모델이 아닌 다른 회사의 모델이 다시 본다. 따로 재서 비슷하게 봤으면 기준 물체 없이 본 "낮음"이 "보통"이 된다', async () => {
    const asked: string[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      const [who, confirm] = [whoOf(url), isConfirm(init)];
      asked.push(confirm ? `${who}:confirm` : who);
      const answer = confirm ? SECOND : FIRST;
      return who === 'openai' ? openaiOk(answer) : who === 'anthropic' ? anthropicOk(answer) : sse(answerChunks(answer), init.signal);
    };
    const run = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], { fetchImpl, pool: new GeminiKeyPool(['g1']), paid: PAID, paidHedgeAfterMs: 0, tuning, foodDb: null, confirm: true });
    expect(asked).toEqual(['openai', 'anthropic:confirm']);
    expect(run.result!.items.map((i) => [i.name, i.estimated_grams, i.grams_confidence])).toEqual([['해물알탕', 1450, 'medium']]);
    expect(run.result!.items[0]!.ai_raw).toMatchObject({ model: 'gpt-6-sol', confirm: { model: 'claude-sonnet-5-5' } });
  });

  it('유료 모델이 답하는 중에는 Gemini 의 예비 답으로 미리 하지 않는다 (버려질 일에 요청을 쓰지 않는다)', async () => {
    // ChatGPT 는 0.3초 뒤에 답하고 Claude 는 1단계에 답하지 않는다 → 그 사이에 Gemini 에도 묻게 되고, 기본 모델의 예비 답이 먼저 온다
    const asked: string[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      const [who, confirm] = [whoOf(url), isConfirm(init)];
      asked.push(confirm ? `${who}:confirm` : who);
      if (who === 'openai') {
        await sleep(300);
        return openaiOk(confirm ? SECOND : FIRST);
      }
      if (who === 'anthropic') return confirm ? anthropicOk(SECOND) : never(init);
      return who === 'photo-a' ? never(init) : sse(answerChunks(confirm ? SECOND : FIRST), init.signal);
    };
    const told: string[] = [];
    const deps = { fetchImpl, pool: new GeminiKeyPool(['g1', 'g2']), photoRoutes: [{ model: 'photo-a', pool: new GeminiKeyPool(['g1', 'g2']) }], paid: PAID, paidHedgeAfterMs: 20, tuning, foodDb: null, confirm: true };
    const run = await runFoodAnalysis([{ data: image, mimeType: 'image/jpeg' }], { ...deps, onSpare: () => void told.push('예비 답') });
    expect(run.model).toBe('gpt-6-sol');
    expect(asked).toContain('photo-a');
    // 예비 답이 왔다는 것은 그대로 알리되, 그 답으로 다시 보기를 미리 보내지는 않는다. 다시 보기는 ChatGPT 의 답으로 한 번, Claude 에게
    expect(told).toEqual(['예비 답']);
    expect(asked.filter((a) => a.endsWith(':confirm'))).toEqual(['anthropic:confirm']);
    expect(run.result!.items.map((i) => i.name)).toEqual(['해물알탕']);
  });
});

describe('3·4단계: 자료에서 찾은 값을 사진에서 본 것과 다시 견준다', () => {
  const entry = (name: string, kcal: number, carbs: number, protein: number, fat: number, origin = '가정식(분석값)'): FoodDbEntry => ({ name, group: '밥류', origin, kcal, carbs, protein, fat, serving_g: null });
  const DB = new FoodDb([entry('돈가스', 280, 20, 15, 15), entry('샐러드', 300, 10, 5, 27), entry('콩나물국', 6, 0.5, 0.6, 0.2)]);
  const usage = () => ({ attempts: 0, tokensIn: null, tokensOut: null });
  const fill = async (items: AnalyzedItem[]) => recheckNutrition(items, await fillFromFoodDb(items, DB, {}, 0, usage()));
  /** 1단계가 본 음식 하나와, 다시 본 결과(again). by = 다시 본 모델 (기본: 1단계와 같은 회사의 모델) */
  const looked = (name: string, own: { carbs: number; protein: number; fat: number }, again: Partial<FoodCheck> | null, over: Record<string, unknown> = {}, by = SAME) => {
    const items = analyze([row(name, 200, { per_100g: own, ...over })]);
    return again ? applyChecks(items, checks([{ grams: 200, ...again }]), by) : items;
  };

  it('이름이 같고 종류도 확인된 음식은 자료의 실측값 그대로다', async () => {
    const [item] = await fill(looked('돈가스', { carbs: 18, protein: 14, fat: 16 }, { per100: { carbs: 20, protein: 15, fat: 14 } }));
    expect(item).toMatchObject({ per_100g: { kcal: 280, carbs: 20, protein: 15, fat: 15 }, db: { name: '돈가스', matched: 'name' }, nutrition: { kcal: 560 } });
  });

  it('다시 본 쪽이 다른 음식이라고 했으면 이름으로 찾은 값을 그대로 믿지 않는다 → 사진에서 본 값과 반씩 섞는다', async () => {
    const [item] = await fill(looked('돈가스', { carbs: 10, protein: 16, fat: 6 }, { same: false, name: '생선가스', per100: { carbs: 10, protein: 16, fat: 6 } }));
    // 자료 280kcal, 사진에서 본 값 10·16·6 = 158kcal → 튀김 보정(×1.19) 188kcal → 평균 234kcal
    expect(item!.db).toMatchObject({ name: '돈가스', matched: 'similar' });
    // 식사와 함께 남는 기록에도 섞은 값이라고 적힌다
    expect(item!.ai_raw.food_db).toMatchObject({ name: '돈가스', matched: 'similar' });
    expect(item!.per_100g.kcal).toBeCloseTo(234, 0);
    expect(item!.grams_confidence).toBe('low');
  });

  it('다른 회사의 두 모델이 따로 본 값은 서로 맞는데 자료의 값만 터무니없이 다르면(2.5배 넘게) 같은 음식이 아니다 → 사진에서 본 값을 쓴다', async () => {
    const leafy = { carbs: 5, protein: 2, fat: 3 };
    const [item] = await fill(looked('샐러드', leafy, { per100: { carbs: 6, protein: 2, fat: 3 } }, {}, OTHER));
    expect(item).toMatchObject({ db: null, grams_confidence: 'low' });
    expect(item!.per_100g.kcal ?? item!.per_100g.carbs * 4 + item!.per_100g.protein * 4 + item!.per_100g.fat * 9).toBeLessThan(80);
    // 같은 회사의 모델이 두 번 본 것으로는 실측값을 뒤집지 않는다 (같은 쪽으로 틀린다: 국물 음식을 둘 다 높게 본다)
    const [twin] = await fill(looked('샐러드', leafy, { per100: { carbs: 6, protein: 2, fat: 3 } }, {}, SAME));
    expect(twin).toMatchObject({ per_100g: { kcal: 300 }, db: { matched: 'name' } });
    // 한 번만 봤으면(다시 보기를 건너뛴 경우) 뒤집지 않는다
    const [once] = await fill(looked('샐러드', leafy, null));
    expect(once).toMatchObject({ per_100g: { kcal: 300 }, db: { matched: 'name' } });
    // 두 번 본 값이 서로 다르면 뒤집지 않는다
    const [split] = await fill(looked('샐러드', leafy, { per100: { carbs: 12, protein: 6, fat: 14 } }, {}, OTHER));
    expect(split).toMatchObject({ per_100g: { kcal: 300 }, db: { matched: 'name' } });
  });

  it('양이 자료의 1인분과 3배 넘게 다르면 양은 그대로 두고 정확도만 낮춘다. 다른 회사의 모델이 따로 재서 비슷하게 봤으면 그대로 믿는다', async () => {
    const db = new FoodDb([{ ...entry('김치찌개', 61, 3, 4, 3.5), serving_g: 400 }]);
    const pot = async (again: Partial<FoodCheck> | null, by = SAME) => {
      const items = analyze([row('김치찌개', 1500, { grams_confidence: 'high' })]);
      const sure = again ? applyChecks(items, checks([again]), by) : items;
      return recheckNutrition(sure, await fillFromFoodDb(sure, db, {}, 0, usage()))[0]!;
    };
    // 1,500g 은 1인분(400g)의 3.75배: 양은 바꾸지 않는다 (여럿이 먹는 냄비일 수 있다)
    expect(await pot(null)).toMatchObject({ estimated_grams: 1500, grams_confidence: 'low', nutrition: { kcal: 915 } });
    expect(await pot({ grams: 1400 }, SAME)).toMatchObject({ estimated_grams: 1450, grams_confidence: 'low' });
    expect(await pot({ grams: 1400 }, OTHER)).toMatchObject({ estimated_grams: 1450, grams_confidence: 'high' });
  });

  it('이름이 같아도 같은 음식이라고 단정할 수 없는 줄은 그대로 쓰지 않는다: 괄호 안의 다른 이름으로 찾은 줄, 어느 업체의 것인지 모르는 업체의 값', async () => {
    const db = new FoodDb([entry('쑥전(부침개)', 180, 24, 5, 7), entry('새우버거', 260, 26, 10, 13, '업체가 낸 값'), entry('김치전', 150, 20, 4, 6)]);
    const fillWith = async (name: string, own: { carbs: number; protein: number; fat: number }) => {
      const items = analyze([row(name, 200, { per_100g: own })]);
      return recheckNutrition(items, await fillFromFoodDb(items, db, {}, 0, usage()))[0]!;
    };
    // "부침개"는 쑥전의 괄호 안 이름이다 → 사진에서 본 값과 반씩 섞는다 (자료 180kcal 그대로가 아니다)
    const jeon = await fillWith('부침개', { carbs: 20, protein: 5, fat: 10 });
    expect(jeon.db).toMatchObject({ name: '쑥전(부침개)', matched: 'similar' });
    expect(jeon.per_100g.kcal).not.toBe(180);
    // 업체가 낸 값: 브랜드를 확인하지 않은 음식에는 그대로 쓰지 않는다
    const burger = await fillWith('새우버거', { carbs: 24, protein: 9, fat: 12 });
    expect(burger.db).toMatchObject({ name: '새우버거', matched: 'similar' });
    expect(burger.per_100g.kcal).not.toBe(260);
    // 본 이름으로 찾은 실측값은 그대로다
    expect((await fillWith('김치전', { carbs: 20, protein: 5, fat: 10 })).per_100g).toMatchObject({ kcal: 150, carbs: 20, protein: 4, fat: 6 });
  });

  it('열량이 거의 없는 음식은 배수로 견주지 않는다 (콩나물국 6kcal 과 추정 14kcal)', async () => {
    const [item] = await fill(looked('콩나물국', { carbs: 1.5, protein: 1.5, fat: 0.5 }, { per100: { carbs: 1.5, protein: 1.5, fat: 0.5 } }));
    expect(item).toMatchObject({ per_100g: { kcal: 6 }, db: { name: '콩나물국', matched: 'name' } });
  });

  it('자료에 없는 음식의 값은 두 번 본 값의 평균이다 (볼 때마다 덜 흔들린다)', async () => {
    const [item] = await fill(looked('처음 보는 음식', { carbs: 33, protein: 6, fat: 4 }, { per100: { carbs: 27, protein: 8, fat: 6 } }));
    expect(item).toMatchObject({ db: null, per_100g: { carbs: 30, protein: 7, fat: 5 } });
  });
});
