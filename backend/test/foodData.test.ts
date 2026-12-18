import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrandMenus } from '../src/services/brandMenus.js';
import { __resetFoodAiForTests } from '../src/services/foodAi.js';
import { fillFromFoodDb, runFoodAnalysis, type AnalyzedItem } from '../src/services/foodAnalysis.js';
import { __setFoodDataForTests, buildFoodData, downloadFoodRows, getFoodDb, readFoodCache, refreshFoodData } from '../src/services/foodData.js';
import { FoodDb } from '../src/services/foodDb.js';
import { __resetProductsForTests, lookupFoodByName, searchProducts } from '../src/services/foodLookup.js';
import { __resetGeminiStateForTests } from '../src/services/gemini.js';
import { GeminiKeyPool } from '../src/services/geminiKeyPool.js';
import { fetchMfds, MfdsError, toMfdsRow } from '../src/services/mfdsApi.js';
import { answerChunks, sse } from './helpers/fakeGemini.js';
import { fixtureRows, rawRows, realDb } from './helpers/foodFixture.js';

const KEY = 'secret-service-key-1234';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const page = (items: unknown[], totalCount = items.length) => json({ header: { resultCode: '00', resultMsg: 'NORMAL SERVICE.' }, body: { pageNo: 1, totalCount, numOfRows: items.length, items } });
const usage = () => ({ attempts: 0, tokensIn: null as number | null, tokensOut: null as number | null });
const tuning = { stallTimeoutMs: 1000, hedgeAfterMs: 0, minAttemptMs: 10, acquireWaitMs: 100 };
const kcalOf = (m: { carbs: number; protein: number; fat: number }) => m.carbs * 4 + m.protein * 4 + m.fat * 9;

beforeEach(() => {
  __resetFoodAiForTests();
  __resetGeminiStateForTests();
  __resetProductsForTests();
});

describe('식약처 API 호출', () => {
  const raw = { FOOD_NM_KR: ' 비비고  왕교자 ', DB_GRP_NM: '가공식품', DB_CLASS_NM: '상용제품', FOOD_OR_CD: '', FOOD_CAT1_NM: '만두류', MAKER_NM: '씨제이제일제당㈜', CRT_MTH_NM: '수집', SERVING_SIZE: '100g', AMT_NUM1: '190.000', AMT_NUM2: '', AMT_NUM3: '7.00', AMT_NUM4: '9.00', AMT_NUM5: '', AMT_NUM6: '20.00', AMT_NUM7: '2.00', Z10500: '1,050.000g', NUTRI_AMOUNT_SERVING: '150g' };

  it('JSON 으로 받아 쓰는 칸만 숫자로 바꾼다. 빈 칸은 null, 쉼표가 든 숫자도 읽는다', async () => {
    const fetchImpl = vi.fn(async (_u: string) => page([raw], 1));
    const r = await fetchMfds({ name: '비비고 왕교자', maker: '씨제이', cls: '상용제품', rows: 9999 }, { fetchImpl: fetchImpl as unknown as typeof fetch, apiKey: KEY });
    expect(r).toEqual({
      total: 1,
      rows: [{ name: '비비고 왕교자', group: '가공식품', representative: false, category: '만두류', originCode: null, maker: '씨제이제일제당㈜', method: '수집', basis: 'g', kcal: 190, water: null, protein: 7, fat: 9, ash: null, carbs: 20, sugar: 2, size: 1050, servingRef: 150 }],
    });
    const url = new URL(fetchImpl.mock.calls[0]![0]);
    expect(url.pathname).toBe('/1471000/FoodNtrCpntDbInfo03/getFoodNtrCpntDbInq03');
    // 한 번에 500줄까지만 달라고 한다 (그보다 많이 달라고 하면 빈 답이 온다)
    expect(Object.fromEntries(url.searchParams)).toEqual({ serviceKey: KEY, type: 'json', pageNo: '1', numOfRows: '500', FOOD_NM_KR: '비비고 왕교자', MAKER_NM: '씨제이', DB_CLASS_NM: '상용제품' });
  });

  it('기준량이 100g·100mL 가 아닌 줄, 이름이 없는 줄을 가린다', () => {
    expect(toMfdsRow({ ...raw, SERVING_SIZE: '100mL', Z10500: '591.000mL', NUTRI_AMOUNT_SERVING: '200ml(g)' })).toMatchObject({ basis: 'mL', size: 591, servingRef: 200 });
    expect(toMfdsRow({ ...raw, SERVING_SIZE: '354mL' })!.basis).toBeNull();
    expect(toMfdsRow({ ...raw, NUTRI_AMOUNT_SERVING: '생·숙면 200g, 건면 100g' })!.servingRef).toBeNull();
    expect(toMfdsRow({ ...raw, FOOD_NM_KR: ' ' })).toBeNull();
    expect(toMfdsRow(null)).toBeNull();
  });

  it('인증키가 틀리면 XML 로 답한다 → 거절로 알린다. 오류에 인증키(주소)를 남기지 않는다', async () => {
    const xml = '<OpenAPI_ServiceResponse><cmmMsgHeader><errMsg>SERVICE ERROR</errMsg><returnAuthMsg>SERVICE_KEY_IS_NOT_REGISTERED_ERROR</returnAuthMsg></cmmMsgHeader></OpenAPI_ServiceResponse>';
    const refused = await fetchMfds({ name: '김밥' }, { fetchImpl: async () => new Response(xml), apiKey: KEY }).catch((e) => e);
    expect(refused).toBeInstanceOf(MfdsError);
    expect(refused).toMatchObject({ code: 'refused', message: 'SERVICE_KEY_IS_NOT_REGISTERED_ERROR' });

    const failing = async (url: string) => {
      throw new TypeError(`fetch failed: ${url}`);
    };
    const broken = await fetchMfds({ name: '김밥' }, { fetchImpl: failing as unknown as typeof fetch, apiKey: KEY }).catch((e) => e);
    expect(broken).toMatchObject({ code: 'http' });
    expect(String(broken.message)).not.toContain(KEY);
    expect(await fetchMfds({ name: '김밥' }, { fetchImpl: async () => json({ header: { resultCode: '22', resultMsg: 'LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR' } }), apiKey: KEY }).catch((e) => e.code)).toBe('refused');
    expect(await fetchMfds({ name: '김밥' }, { fetchImpl: async () => new Response('x', { status: 502 }), apiKey: KEY }).catch((e) => e.message)).toBe('HTTP 502');
    // 테스트 환경에는 키가 없다
    expect(await fetchMfds({ name: '김밥' }).catch((e) => e.code)).toBe('not_configured');
  });
});

describe('받은 줄로 자료 만들기', () => {
  const row = (over: Record<string, unknown>) => toMfdsRow({ FOOD_NM_KR: '시험국', DB_GRP_NM: '음식', DB_CLASS_NM: '품목대표', FOOD_OR_CD: '1', FOOD_CAT1_NM: '국 및 탕류', MAKER_NM: null, SERVING_SIZE: '100g', AMT_NUM1: '50', AMT_NUM2: '88', AMT_NUM3: '4', AMT_NUM4: '2', AMT_NUM5: '1', AMT_NUM6: '4', Z10500: '300g', ...over })!;

  it('같은 이름이면 분석한 값 > 재료량으로 계산한 값 > 업체가 낸 값. 같은 등급은 가운데 값', () => {
    const { foods } = buildFoodData([
      row({ FOOD_OR_CD: '2', MAKER_NM: '어느식당', DB_CLASS_NM: '상용제품', AMT_NUM1: '90' }),
      row({ FOOD_OR_CD: '4', AMT_NUM1: '70' }),
      row({ FOOD_OR_CD: '3', AMT_NUM1: '60', Z10500: '400g' }),
      row({ FOOD_OR_CD: '3', AMT_NUM1: '64', Z10500: '500g' }),
    ]);
    expect(foods).toEqual([{ name: '시험국', group: '국 및 탕류', origin: '외식(분석값)', kcal: 62, carbs: 4, protein: 4, fat: 2, serving_g: 450 }]);
    // 급식은 산업체(7) → 중고등학교(6) → 초등학교(5) 순 (수분 89 + 4 + 4 + 2 + 1 = 100g 이라 값은 그대로다)
    const school = buildFoodData([row({ FOOD_OR_CD: '5', AMT_NUM1: '40', AMT_NUM2: '89' }), row({ FOOD_OR_CD: '7', AMT_NUM1: '44', AMT_NUM2: '89' }), row({ FOOD_OR_CD: '6', AMT_NUM1: '48', AMT_NUM2: '89' })]).foods[0]!;
    expect(school).toMatchObject({ origin: '급식(재료량으로 계산)', kcal: 44 });
  });

  it('재료량으로 계산한 줄은 성분의 합이 100g 이 되게 맞추고, 맞출 수 없으면 쓰지 않는다', () => {
    // 수분 50 + 탄 8 + 단 4 + 지 2 + 회분 0 = 64g → 100/64 배
    const fixed = buildFoodData([row({ FOOD_OR_CD: '4', AMT_NUM1: '64', AMT_NUM2: '50', AMT_NUM5: '', AMT_NUM6: '8' })]).foods[0]!;
    expect(fixed).toMatchObject({ kcal: 100, carbs: 12.5, protein: 6.3, fat: 3.1 });
    expect(buildFoodData([row({ FOOD_OR_CD: '4', AMT_NUM2: '' })]).foods).toEqual([]); // 수분을 모른다
    expect(buildFoodData([row({ FOOD_OR_CD: '4', AMT_NUM2: '20' })]).foods).toEqual([]); // 합이 60g 이 안 된다
    // 분석한 값은 손대지 않는다
    expect(buildFoodData([row({ AMT_NUM2: '20' })]).foods[0]).toMatchObject({ kcal: 50 });
  });

  it('쓸 수 없는 줄: 탄수화물·지방이 빈 줄, 100g 기준이 아닌 줄, 밀키트, 음식이 아닌 묶음', () => {
    const none = [row({ AMT_NUM6: '' }), row({ AMT_NUM4: '' }), row({ SERVING_SIZE: '354mL' }), row({ FOOD_NM_KR: '스테이크_간편조리세트_양갈비' }), row({ DB_GRP_NM: '원재료성' }), row({ AMT_NUM1: '990' }), row({ FOOD_OR_CD: '9' })];
    expect(buildFoodData(none).foods).toEqual([]);
    expect(buildFoodData([row({ Z10500: '100g' })]).foods[0]!.serving_g).toBeNull(); // 기준량과 같은 100 은 1인분이 아니다
  });

  it('프랜차이즈 메뉴는 열량만 있어도 남긴다 (음식 자료에는 넣지 않는다)', () => {
    const { foods, menus } = buildFoodData([row({ FOOD_NM_KR: '버거_더블빅맥 버거', FOOD_OR_CD: '2', DB_CLASS_NM: '상용제품', MAKER_NM: '맥도날드', AMT_NUM1: '275', AMT_NUM3: '14.73', AMT_NUM4: '', AMT_NUM6: '', Z10500: '292.000g' })]);
    expect(foods).toEqual([]);
    expect(menus).toEqual([{ maker: '맥도날드', full: '버거_더블빅맥 버거', name: '더블빅맥 버거', basis: 'g', size: 292, kcal: 275, carbs: null, protein: 14.73, fat: null, sugar: null }]);
  });

  it('실제 줄: 원재료는 빼고, 계산값을 바로잡고, 업체의 메뉴를 모은다', () => {
    const { foods, menus } = buildFoodData(fixtureRows());
    expect(foods.find((f) => f.name === '짬뽕')).toMatchObject({ origin: '가정식(분석값)', kcal: 58 });
    expect(foods.find((f) => f.name === '탕수육')!.kcal).toBeGreaterThan(160); // 계산값 그대로면 113
    expect(foods.some((f) => /멥쌀|간편조리/.test(f.name))).toBe(false);
    expect(menus.filter((m) => m.maker === '맥도날드')).toHaveLength(25);
    expect(menus.find((m) => m.full === '버거_빅맥 버거')).toMatchObject({ name: '빅맥 버거', size: 223, kcal: 261 });
  });
});

describe('자료 받아 오기', () => {
  const dish = rawRows().filter((r) => r.DB_GRP_NM === '음식');
  const reps = dish.filter((r) => r.DB_CLASS_NM === '품목대표');
  const menus = dish.filter((r) => r.DB_CLASS_NM === '상용제품');
  const other = { ...reps[0], FOOD_NM_KR: '과자_어느 제품', DB_GRP_NM: '가공식품', DB_CLASS_NM: '상용제품', MAKER_NM: '어느제과' };
  /** 품목대표 2쪽(전체 600줄이라고 답한다) + 상용제품: 1쪽은 음식, 2쪽은 음식과 가공식품이 섞임, 3쪽부터는 가공식품뿐 */
  const api = () =>
    vi.fn(async (u: string) => {
      const q = new URL(u).searchParams;
      const n = Number(q.get('pageNo'));
      if (q.get('DB_CLASS_NM') === '품목대표') return page(n === 1 ? reps.slice(0, 40) : n === 2 ? reps.slice(40) : [], 600);
      return page(n === 1 ? menus.slice(0, 30) : n === 2 ? [...menus.slice(30), other] : [other, other], 340_000);
    });
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'food-data-'));
  });
  afterEach(() => {
    __setFoodDataForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('품목대표는 전부, 상용제품은 음식 묶음이 끝나는 데까지만 받는다 (34만 줄을 다 받지 않는다)', async () => {
    const fetchImpl = api();
    const rows = await downloadFoodRows({ fetchImpl: fetchImpl as unknown as typeof fetch, apiKey: KEY });
    expect(rows).toHaveLength(dish.length);
    expect(rows.every((r) => r.group === '음식')).toBe(true);
    const asked = fetchImpl.mock.calls.map(([u]) => `${new URL(u).searchParams.get('DB_CLASS_NM')} ${new URL(u).searchParams.get('pageNo')}`);
    expect(asked).toEqual(['품목대표 1', '품목대표 2', '상용제품 1', '상용제품 2', '상용제품 3']);
    expect(new URL(fetchImpl.mock.calls[0]![0]).searchParams.get('numOfRows')).toBe('500');
  });

  it('받은 자료를 메모리와 파일에 둔다. 파일을 다시 읽으면 같은 자료다', async () => {
    const cacheFile = path.join(dir, 'cache', 'food-data.json');
    expect(await refreshFoodData({ fetchImpl: api() as unknown as typeof fetch, apiKey: KEY, cacheFile, minFoods: 10 })).toBe(true);
    expect(getFoodDb().findExact('김밥')).toMatchObject({ kcal: 140, serving_g: 230 });
    expect(getFoodDb().menus!.find({ brand: '맥도날드', texts: ['빅맥'], grams: null }).exact).toMatchObject({ full: '버거_빅맥 버거' });
    const again = readFoodCache(cacheFile)!;
    expect(again.db.size).toBe(getFoodDb().size);
    expect(again.db.findExact('짬뽕')).toEqual(getFoodDb().findExact('짬뽕'));
    expect(again.db.menus!.size).toBe(getFoodDb().menus!.size);
    expect(Date.now() - again.fetchedAt!).toBeLessThan(60_000);
    expect(fs.readFileSync(cacheFile, 'utf8')).not.toContain(KEY);
    expect(fs.existsSync(`${cacheFile}.tmp`)).toBe(false);
  });

  it('받지 못하거나 덜 받았으면 가지고 있던 자료를 그대로 쓴다', async () => {
    const cacheFile = path.join(dir, 'food-data.json');
    const old = new FoodDb([{ name: '옛음식', group: '', origin: '가정식(분석값)', kcal: 1, carbs: 0, protein: 0, fat: 0, serving_g: null }]);
    __setFoodDataForTests(old, 1);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // 덜 받았다 (기본은 음식 1,000개 이상이어야 쓴다)
    expect(await refreshFoodData({ fetchImpl: api() as unknown as typeof fetch, apiKey: KEY, cacheFile })).toBe(false);
    // 한도를 넘겼다고 거절한다 → 다시 묻지 않는다
    const refused = vi.fn(async () => json({ header: { resultCode: '22', resultMsg: 'LIMITED' } }));
    expect(await refreshFoodData({ fetchImpl: refused as unknown as typeof fetch, apiKey: KEY, cacheFile })).toBe(false);
    expect(refused).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.join(' ')).not.toContain(KEY);
    warn.mockRestore();
    expect(getFoodDb()).toBe(old);
    expect(fs.existsSync(cacheFile)).toBe(false);
    expect(readFoodCache(cacheFile)).toBeNull();
  });
});

describe('프랜차이즈 메뉴 맞추기', () => {
  const menus = realDb().menus!;
  const find = (brand: string, text: string, grams: number | null = null) => menus.find({ brand, texts: [text], grams });

  it('분류 낱말·띄어쓰기·낱말 순서가 달라도 같은 메뉴다', () => {
    expect(find('맥도날드', '빅맥').exact?.full).toBe('버거_빅맥 버거'); // 더블빅맥이 아니다
    expect(find('맥도날드', '빅맥 버거').exact?.full).toBe('버거_빅맥 버거');
    expect(find('맥도날드', '맥도날드 1955버거').exact?.full).toBe('버거_1955 버거');
    expect(find('던킨', '페이머스 글레이즈드').exact?.full).toBe('도넛_페이머스 글레이즈드 도넛'); // 업체명이 "던킨도너츠"로 적힌 줄
    expect(find('맥도날드', '맥스파이시 상하이 버거').exact?.full).toBe('버거_맥스파이시상하이 버거');
  });

  it('브랜드를 다르게 적어도 같은 업체를 찾는다. 모르는 브랜드는 찾지 않는다', () => {
    expect(find('메가커피', '아이스 아메리카노').exact?.maker).toBe('메가MGC커피');
    expect(find('메가MGC커피', '아이스아메리카노').exact?.full).toBe('커피_아메리카노 아이스(ICED)');
    expect(find('롯데리아', '불고기 버거')).toEqual({ exact: null, candidates: [] });
    expect(find('맥', '빅맥')).toEqual({ exact: null, candidates: [] });
    expect(menus.has('스타벅스')).toBe(true);
  });

  it('온도와 크기: 이름에 적힌 것을 따르고, 온도가 없으면 따뜻한 것, 크기가 없으면 본 양에 가까운 것', () => {
    expect(find('스타벅스', '아이스 카페 라떼 톨').exact?.full).toBe('커피_카페 라떼 아이스(ICED) (Tall)');
    expect(find('스타벅스', '카페라떼').exact?.full).toBe('커피_카페 라떼 핫(HOT) (Tall)');
    expect(find('메가MGC커피', '아메리카노').exact?.full).toBe('커피_아메리카노 핫(HOT)');
    // 아이스크림·아이스티의 "아이스"는 온도가 아니다
    expect(find('메가MGC커피', '아이스크림 라떼').exact).toBeNull();
  });

  it('같은 이름이 없으면 비슷한 메뉴를 후보로 준다 (값을 넣지는 않는다)', () => {
    const r = find('맥도날드', '상하이 스파이시 치킨버거');
    expect(r.exact).toBeNull();
    expect(r.candidates.map((c) => c.full)).toContain('버거_맥스파이시상하이 버거');
    expect(r.candidates.length).toBeLessThanOrEqual(8);
    expect(find('맥도날드', '감자튀김')).toEqual({ exact: null, candidates: [] });
  });

  it('"맥도날드 빅맥"처럼 브랜드로 시작하는 이름을 나눈다', () => {
    expect(menus.split('맥도날드 빅맥')).toEqual({ brand: '맥도날드', menu: '빅맥' });
    expect(menus.split('메가커피 아이스 아메리카노')).toEqual({ brand: '메가커피', menu: '아이스 아메리카노' });
    expect(menus.split('김치찌개')).toBeNull();
    expect(menus.split('맥도날드')).toBeNull();
    expect(new BrandMenus([]).split('맥도날드 빅맥')).toBeNull();
  });
});

describe('사진 분석: 브랜드를 알아본 음식은 그 업체의 메뉴 값을 쓴다', () => {
  const db = realDb();
  const seen = (name: string, raw: Record<string, unknown>, over: Partial<AnalyzedItem> = {}): AnalyzedItem => ({
    name,
    category: '패스트푸드',
    amount_unit: 'g',
    estimated_grams: 210,
    grams_confidence: 'medium',
    per_100g: { carbs: 22, protein: 12, fat: 12 },
    serving: null,
    macros_estimated: false,
    note: '추정',
    from_label: false,
    label: null,
    db: null,
    verify: null,
    nutrition: { carbs_g: 46.2, protein_g: 25.2, fat_g: 25.2, kcal: 512.4 },
    ai_raw: { name, per_100g: { carbs: 22, protein: 12, fat: 12 }, count: 1, unit: '개', grams_each: 210, ...raw },
    ...over,
  });

  it('이름이 같은 메뉴가 있으면 AI 를 부르지 않고 업체가 낸 1개의 무게와 값을 쓴다', async () => {
    const fetchImpl = vi.fn();
    const [mac] = await fillFromFoodDb([seen('빅맥', { brand: '맥도날드', menu: '빅맥' })], db, { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning }, 10_000, usage());
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(mac).toMatchObject({
      name: '빅맥',
      estimated_grams: 223, // 사진으로 본 210g 이 아니라 업체가 낸 223g
      grams_confidence: 'high',
      per_100g: { kcal: 261, carbs: 22.4, protein: 12.1, fat: 13.9 },
      official: { brand: '맥도날드', menu: '빅맥 버거', official: true },
      note: null,
      db: null,
    });
    expect(Math.round(mac!.nutrition!.kcal)).toBe(582);
    expect(mac!.ai_raw.official).toMatchObject({ brand: '맥도날드', menu: '빅맥 버거', url: expect.stringContaining('foodsafetykorea.go.kr') });
  });

  it('업체가 열량과 단백질만 낸 메뉴: 탄수화물과 지방을 열량 식(4·4·9)으로 채운다', async () => {
    const [big] = await fillFromFoodDb([seen('더블 빅맥', { brand: '맥도날드', menu: '더블 빅맥' }, { estimated_grams: 280 })], db, { pool: new GeminiKeyPool(['k1']), fetchImpl: vi.fn(), tuning }, 10_000, usage());
    expect(big).toMatchObject({ estimated_grams: 292, per_100g: { kcal: 275, protein: 14.7 } });
    expect(big!.per_100g.carbs).toBeGreaterThan(0);
    expect(big!.per_100g.fat).toBeGreaterThan(0);
    expect(kcalOf(big!.per_100g)).toBeCloseTo(275, 0);
  });

  it('음료: 크기를 적지 않았으면 본 양에 가까운 것. 열량이 거의 없어도 업체 값을 쓴다', async () => {
    const drink = seen('아이스 아메리카노', { brand: '메가커피', menu: '아이스 아메리카노', count: null, unit: null, grams_each: null, per_100g: { carbs: 0.5, protein: 0.1, fat: 0 } }, { category: '음료', estimated_grams: 600, per_100g: { carbs: 0.5, protein: 0.1, fat: 0 } });
    const [ame] = await fillFromFoodDb([drink], db, { pool: new GeminiKeyPool(['k1']), fetchImpl: vi.fn(), tuning }, 10_000, usage());
    expect(ame).toMatchObject({ name: '아이스 아메리카노', estimated_grams: 710, official: { brand: '메가MGC커피', official: true } });
    expect(Math.round(ame!.nutrition!.kcal)).toBe(14);
  });

  it('같은 이름이 없으면 비슷한 메뉴 가운데 AI 가 고른다 (번호만 답한다). 고른 메뉴의 이름으로 바꾼다', async () => {
    const calls: Array<{ system: string; sent: any }> = [];
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      const system = body.systemInstruction.parts[0].text as string;
      const sent = JSON.parse(body.contents[0].parts[0].text);
      calls.push({ system, sent });
      if (!system.includes('그 브랜드의 메뉴 목록')) return sse(answerChunks({ picks: [] }), init.signal);
      const k = (sent.items[0].candidates as Array<{ k: number; name: string }>).find((c) => c.name === '맥스파이시상하이 버거')!.k;
      return sse(answerChunks({ picks: [{ i: 0, k }, { i: 1, k: null }] }), init.signal);
    });
    const run = usage();
    const out = await fillFromFoodDb(
      [seen('상하이 스파이시 치킨버거', { brand: '맥도날드', menu: '상하이 스파이시 치킨버거' }), seen('토마토 치즈버거', { brand: '맥도날드', menu: null })],
      db,
      { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning },
      10_000,
      run,
    );
    expect(out[0]).toMatchObject({ name: '맥스파이시상하이 버거', estimated_grams: 246, official: { brand: '맥도날드', official: true } });
    expect(Math.round(out[0]!.nutrition!.kcal)).toBe(502);
    // 고르지 않은 항목은 추정값 그대로다 (공식 값이라고 하지 않는다)
    expect(out[1]!.official ?? null).toBeNull();
    expect(out[1]!.estimated_grams).toBe(210);
    const pick = calls.find((c) => c.system.includes('그 브랜드의 메뉴 목록'))!;
    // 보낸 것: 브랜드·이름과 후보의 이름·무게·열량뿐. 사진은 보내지 않는다
    expect(Object.keys(pick.sent.items[0])).toEqual(['i', 'brand', 'menu', 'name', 'note', 'grams', 'candidates']);
    expect(pick.sent.items[0]).toMatchObject({ i: 0, brand: '맥도날드', grams: 210 });
    expect(pick.sent.items[0].candidates.find((c: { name: string }) => c.name === '맥스파이시상하이 버거')).toEqual({ k: expect.any(Number), name: '맥스파이시상하이 버거', size: 246, kcal: 502 });
  });

  it('건드리지 않는 것: 영양성분을 읽은 항목, 브랜드를 모르는 항목, 자료에 없는 브랜드. 값이 터무니없이 다르면 다른 메뉴다', async () => {
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks({ picks: [] }), init.signal));
    const label = seen('빅맥', { brand: '맥도날드', menu: '빅맥' }, { from_label: true });
    const nobrand = seen('빅맥', {});
    const lotte = seen('불고기버거', { brand: '롯데리아', menu: '불고기버거' });
    // 사진으로는 100g당 60kcal 쯤인 것(국물)이 빅맥일 수는 없다
    const soup = seen('빅맥', { brand: '맥도날드', menu: '빅맥', per_100g: { carbs: 8, protein: 3, fat: 1.5 } }, { per_100g: { carbs: 8, protein: 3, fat: 1.5 } });
    const out = await fillFromFoodDb([label, nobrand, lotte, soup], db, { pool: new GeminiKeyPool(['k1']), fetchImpl, tuning }, 10_000, usage());
    expect(out[0]).toBe(label);
    for (const it_ of out.slice(1)) expect(it_.official ?? null).toBeNull();
  });

  it('웹에서 찾기는 기본으로 꺼져 있다: 유료 모델이 있어도 검색 도구를 쓰지 않는다', async () => {
    const bodies: any[] = [];
    const photo = { image_type: 'food', is_food: true, items: [{ name: '토마토 치킨버거', brand: '버거왕', menu: '토마토 치킨버거', category: '패스트푸드', estimated_grams: 200, grams_confidence: 'medium', per_100g: { carbs: 22, protein: 12, fat: 12 }, count: 1, unit: '개', grams_each: 200, note: null, from_label: false, label: null }] };
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      bodies.push(body);
      const answer = bodies.length === 1 ? photo : { picks: [] };
      return json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(answer) }] }], usage: { input_tokens: 1, output_tokens: 1 } });
    });
    const paid = [{ provider: 'openai' as const, model: 'gpt-test', effort: 'medium', apiKey: 'k', apiBase: 'https://api.openai.com/v1', keyId: 'o1' }];
    const r = await runFoodAnalysis([{ data: Buffer.from('jpg'), mimeType: 'image/jpeg' }], { fetchImpl: fetchImpl as unknown as typeof fetch, pool: new GeminiKeyPool([]), paid, paidHedgeAfterMs: 0, foodDb: db });
    expect(r.result?.items).toHaveLength(1);
    expect(bodies.some((b) => b.tools)).toBe(false);
  });
});

describe('이름으로 영양값 찾기: 받아 둔 자료 → 식약처 API 의 제품', () => {
  const db = realDb();
  const product = (name: string, over: Record<string, unknown> = {}) => ({ FOOD_NM_KR: name, DB_GRP_NM: '가공식품', DB_CLASS_NM: '상용제품', MAKER_NM: '씨제이제일제당㈜', SERVING_SIZE: '100g', AMT_NUM1: '190.000', AMT_NUM3: '7.00', AMT_NUM4: '9.00', AMT_NUM6: '20.00', AMT_NUM7: '2.00', Z10500: '1,050.000g', NUTRI_AMOUNT_SERVING: '150g', ...over });
  /** 이름(FOOD_NM_KR)에 그 말이 들어 있는 줄을 주는 API */
  const api = (rows: Array<Record<string, unknown>>) =>
    vi.fn(async (u: string) => {
      const q = new URL(u).searchParams;
      const hit = rows.filter((r) => String(r.FOOD_NM_KR).includes(q.get('FOOD_NM_KR') ?? '') && String(r.MAKER_NM ?? '').includes(q.get('MAKER_NM') ?? ''));
      return page(hit);
    });
  const mfds = (fetchImpl: unknown) => ({ fetchImpl: fetchImpl as typeof fetch, apiKey: KEY });

  it('브랜드로 시작하는 이름은 그 업체의 메뉴에서 찾는다 (API·AI 를 부르지 않는다)', async () => {
    const none = vi.fn();
    const run = { ...usage(), remote: false };
    const r = await lookupFoodByName({ name: '맥도날드 빅맥', unit: '개', count: 2, grams: 420 }, { foodDb: db, fetchImpl: none, mfds: mfds(none) }, run);
    expect(r).toMatchObject({ name: '맥도날드 빅맥', amount_unit: 'serving', serving: { name: '1개', count: 2, grams: 223 }, official: { brand: '맥도날드', official: true } });
    expect(Math.round(r!.nutrition!.kcal)).toBe(1164);
    expect(none).not.toHaveBeenCalled();
    expect(run.remote).toBe(false);
    // 양을 모르면 업체가 낸 1개의 무게
    expect(await lookupFoodByName({ name: '스타벅스 아이스 카페 라떼' }, { foodDb: db, mfds: mfds(none) })).toMatchObject({ estimated_grams: 355, official: { brand: '스타벅스' } });
  });

  it('받아 둔 자료에 없으면 식약처 API 에서 제품을 찾는다. 여러 번 나눠 먹는 포장은 1회 섭취참고량을 쓴다', async () => {
    const fetchImpl = api([product('비비고 왕교자'), product('비비고 왕교자 김치'), product('왕교자 젤리', { MAKER_NM: '서주푸드(주)2공장' })]);
    const run = { ...usage(), remote: false };
    const r = await lookupFoodByName({ name: '비비고 왕교자' }, { foodDb: db, mfds: mfds(fetchImpl) }, run);
    expect(r).toMatchObject({ name: '비비고 왕교자', estimated_grams: 150, per_100g: { kcal: 190, carbs: 20, protein: 7, fat: 9 }, official: { brand: '씨제이제일제당', menu: '비비고 왕교자', official: true } });
    expect(Math.round(r!.nutrition!.kcal)).toBe(285);
    expect(run).toMatchObject({ remote: true, attempts: 0 });
    // 먹은 양을 알면 그 양으로 계산한다
    expect(Math.round((await lookupFoodByName({ name: '비비고 왕교자', grams: 300 }, { foodDb: db, mfds: mfds(fetchImpl) }))!.nutrition!.kcal)).toBe(570);
    // 같은 이름은 다시 묻지 않는다
    const asked = fetchImpl.mock.calls.length;
    await lookupFoodByName({ name: '비비고  왕교자' }, { foodDb: db, mfds: mfds(fetchImpl) });
    expect(fetchImpl.mock.calls.length).toBe(asked);
  });

  it('"업체 제품"으로 적어도 찾고, 이름이 같은 줄이 여럿이면 가운데 값. 한 번에 먹는 포장은 포장 전체가 1회분이다', async () => {
    const ramen = (kcal: string, size: string) => product('신라면', { MAKER_NM: '(주)농심', AMT_NUM1: kcal, Z10500: size, NUTRI_AMOUNT_SERVING: '생·숙면 200g, 건면 100g, 유탕면(봉지)120g' });
    const fetchImpl = api([ramen('415', '120g'), ramen('420', '120g'), ramen('425', '120g'), product('신라면블랙', { MAKER_NM: '(주)농심' })]);
    const hit = await searchProducts('농심 신라면', mfds(fetchImpl));
    expect(hit!.exact).toMatchObject({ maker: '농심', name: '신라면', kcal: 420, size: 120 });
    const r = await lookupFoodByName({ name: '농심 신라면' }, { foodDb: db, mfds: mfds(fetchImpl) });
    expect(r).toMatchObject({ estimated_grams: 120, official: { brand: '농심' } });
    expect(Math.round(r!.nutrition!.kcal)).toBe(504);
  });

  it('이름이 같은 제품이 없으면 비슷한 것 가운데 AI 가 고른다. 고르지 않으면 null', async () => {
    const fetchImpl = api([product('비비고 왕교자 김치'), product('비비고 왕교자 골드', { AMT_NUM1: '200.000' })]);
    let wanted: string | null = '비비고 왕교자 골드';
    const sent: any[] = [];
    const ai = vi.fn(async (_u: string, init: RequestInit) => {
      const item = JSON.parse(JSON.parse(init.body as string).contents[0].parts[0].text).items[0];
      sent.push(item);
      const k = (item.candidates as Array<{ k: number; name: string }>).find((c) => c.name === wanted)?.k ?? null;
      return sse(answerChunks({ picks: [{ i: 0, k }] }), init.signal);
    });
    const deps = { foodDb: db, mfds: mfds(fetchImpl), pool: new GeminiKeyPool(['k1']), fetchImpl: ai, tuning };
    const run = { ...usage(), remote: false };
    const r = await lookupFoodByName({ name: '비비고 왕교자 만두' }, deps, run);
    expect(r).toMatchObject({ name: '비비고 왕교자 만두', estimated_grams: 150, per_100g: { kcal: 200 }, official: { menu: '비비고 왕교자 골드', official: true } });
    expect(run).toMatchObject({ remote: true, attempts: 1 });
    expect(sent[0].candidates.map((c: { name: string }) => c.name).sort()).toEqual(['비비고 왕교자 골드', '비비고 왕교자 김치']);
    __resetProductsForTests();
    wanted = null;
    expect(await lookupFoodByName({ name: '비비고 왕교자 만두' }, deps)).toBeNull();
  });

  it('어디에도 없거나 API 가 실패하면 null. 하루 횟수를 다 썼으면 API 를 부르지 않는다', async () => {
    const empty = api([]);
    expect(await lookupFoodByName({ name: '아무도모르는음식' }, { foodDb: db, mfds: mfds(empty) })).toBeNull();
    const down = vi.fn(async () => new Response('x', { status: 503 }));
    const run = { ...usage(), remote: false };
    expect(await lookupFoodByName({ name: '어떤제품' }, { foodDb: db, mfds: mfds(down) }, run)).toBeNull();
    expect(run.remote).toBe(false);
    const never = vi.fn();
    expect(await lookupFoodByName({ name: '어떤제품' }, { foodDb: db, mfds: mfds(never), remote: false, web: true })).toBeNull();
    expect(never).not.toHaveBeenCalled();
    // 키가 없으면(테스트 환경) 찾지 않는다
    expect(await searchProducts('어떤제품')).toBeNull();
  });
});
