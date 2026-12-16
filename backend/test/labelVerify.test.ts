import { beforeEach, describe, expect, it, vi } from 'vitest';
import { validateFoodAnalysis, type AnalysisImage, type FoodAnalysis } from '../src/services/foodAnalysis.js';
import { __resetGeminiStateForTests } from '../src/services/gemini.js';
import { GeminiKeyPool } from '../src/services/geminiKeyPool.js';
import { CATEGORIES } from '../src/lib/nutrition.js';
import { categoryRatio, cleanBbox, cleanName, diffReadings, evidence, fitToTotals, labelRisks, resolveReadings, type RawLabel } from '../src/services/labelMath.js';
import { LabelVerifier, verifyCloseup, verifyFirstPass, type PendingCloseup } from '../src/services/verifyLabel.js';
import { answerChunks, sse } from './helpers/fakeGemini.js';

const col = (kcal: number | null, carbs: number | null = null, protein: number | null = null, fat: number | null = null) => ({ kcal, carbs_g: carbs, protein_g: protein, fat_g: fat });
const check = (over: Record<string, unknown> = {}) => ({ basis: 'serving' as const, sugar_g: null, fiber_g: null, sugar_alcohol_g: null, sat_fat_g: null, trans_fat_g: null, sodium_mg: null, carbs_pct: null, protein_pct: null, fat_pct: null, ...over });
const label = (over: Partial<RawLabel>): RawLabel => ({ serving_name: '1봉지', serving_grams: null, total_grams: null, per_serving: null, per_total: null, per_100: null, check: null, legible: true, bbox: [0.1, 0.1, 0.9, 0.9], ...over });

/**
 * 실제 표: 1봉지(55g) 263kcal · 탄 31.6g 10% · 단 5.8g 11% · 지 12.7g 24% · 나트륨 285mg, 총 165g 789kcal.
 * 글자가 작아 잘못 읽은 값: 나트륨(285·855)을 열량으로 읽고, 탄·단을 열량 식에 맞게 채웠다 → 4·4·9 검산은 통과한다.
 */
const TRUE_LABEL = label({ serving_grams: 55, total_grams: 165, per_serving: col(263, 31.6, 5.8, 12.7), per_total: col(789, 94.8, 17.4, 38.1), check: check({ sodium_mg: 285, sugar_g: 12, sat_fat_g: 4, carbs_pct: 10, protein_pct: 11, fat_pct: 24 }) });
/** 검증 모델이 같은 표를 옮겨 적은 답 (열 제목 + 줄) */
const COPY = {
  columns: ['1봉지당', '총 내용량당'],
  rows: [
    { name: '총 내용량', cells: ['165 g (55 g × 3봉지)'] }, { name: '열량', cells: ['1봉지당 263 kcal', '총 내용량당 789 kcal'] }, { name: '탄수화물', cells: ['31.6 g', '10 %', '94.8 g', '29 %'] },
    { name: '당류', cells: ['12 g', '12 %', '36 g', '36 %'] }, { name: '지방', cells: ['12.7 g', '24 %', '38.1 g', '71 %'] }, { name: '단백질', cells: ['5.8 g', '11 %', '17.4 g', '32 %'] },
  ],
};
const MISREAD = label({ ...TRUE_LABEL, per_serving: col(285, 37.5, 5, 12.7), per_total: col(855, 94.8, 17.4, 38.1) });

describe('표 안의 근거로 하는 검산 (서버 계산)', () => {
  it('바르게 읽은 표는 신호가 없다', () => {
    expect(labelRisks(TRUE_LABEL)).toEqual([]);
    expect(evidence(TRUE_LABEL).fail).toBe(0);
  });

  it('열량 식(4·4·9)은 통과하지만 % 기준치·나트륨·열 사이 대조에서 잡힌다', () => {
    // 37.5×4 + 5×4 + 12.7×9 = 284.3 ≈ 285 → 열량 식만으로는 못 잡는다
    const risks = labelRisks(MISREAD);
    expect(risks).not.toContain('kcal_formula_serving');
    expect(risks).toEqual(expect.arrayContaining(['pct_carbs', 'pct_protein', 'kcal_eq_sodium', 'cross_serving_total_carbs']));
  });

  it('당알코올·식이섬유가 든 제품은 표기 열량이 공식보다 낮은 것이 정상이다 (신호가 아니다)', () => {
    const zero = label({ total_grams: 350, per_total: col(15, 22, 0, 0), check: check({ basis: 'total', sugar_alcohol_g: 20, sodium_mg: 35, carbs_pct: 7 }) });
    expect(labelRisks(zero)).toEqual([]);
    // 당알코올이 없는데 표기 열량이 공식보다 뚜렷이 낮으면 잘못 읽었을 수 있다
    expect(labelRisks({ ...zero, check: check({ basis: 'total', carbs_pct: 7 }) })).toContain('kcal_formula_total');
    // 공식 값이 표기 열량보다 뚜렷이 작다 → 탄·단·지를 덜 읽었다
    expect(labelRisks(label({ serving_grams: 50, per_serving: col(300, 10, 2, 1) }))).toContain('kcal_formula_serving');
  });

  it('상하 관계, 작은 표, 모델이 흐리다고 답한 표', () => {
    expect(labelRisks(label({ serving_grams: 30, per_serving: col(120, 15, 2, 5.5), check: check({ sugar_g: 21 }) }))).toContain('sugar_gt_carbs');
    expect(labelRisks(label({ serving_grams: 30, per_serving: col(120, 15, 2, 5.5), check: check({ sat_fat_g: 5, trans_fat_g: 2 }) }))).toContain('satfat_gt_fat');
    expect(labelRisks({ ...TRUE_LABEL, legible: false })).toEqual(['not_legible']);
    // 표가 사진의 4% 보다 작으면 글자가 작아 잘못 읽기 쉽다. 같은 표의 영역을 AI 가 1.8%, 2.3% 로 다르게 적은 일이 있었다 → 둘 다 걸려야 한다
    expect(labelRisks({ ...TRUE_LABEL, bbox: [0.4, 0.4, 0.53, 0.5] })).toEqual(['small_area']);
    expect(labelRisks({ ...TRUE_LABEL, bbox: [0.63, 0.58, 0.79, 0.69] })).toEqual(['small_area']);
    expect(labelRisks({ ...TRUE_LABEL, bbox: [0.58, 0.58, 0.79, 0.69] })).toEqual(['small_area']);
    expect(labelRisks({ ...TRUE_LABEL, bbox: [0.3, 0.3, 0.6, 0.55] })).toEqual([]);
  });

  it('표 위치 좌표: 숫자 4개, 각 0~1, 오른쪽 > 왼쪽, 아래 > 위. 벗어나면 쓰지 않는다', () => {
    expect(cleanBbox([0.1, 0.2, 0.9, 0.8])).toEqual([0.1, 0.2, 0.9, 0.8]);
    for (const bad of [[0.5, 0.2, 0.4, 0.8], [0.1, 0.8, 0.9, 0.8], [0, 0, 1.2, 1], [-0.1, 0, 1, 1], [0, 0, 1], [0, 0, 1, Number.NaN], '0,0,1,1', null]) {
      expect(cleanBbox(bad)).toBeNull();
    }
  });

  it('제공량의 이름: 12자, 제어문자 없이', () => {
    expect(cleanName('  1회 제공량  ')).toBe('1회 제공량');
    expect(cleanName('1개\r\n(45g)\t기준\u0000')).toBe('1개 (45g) 기준');
    expect(Array.from(cleanName('가'.repeat(40))!)).toHaveLength(12);
    expect(cleanName(' \n ')).toBeNull();
  });
});

describe('두 번 읽은 값이 다를 때: 표 안의 근거에 더 맞는 값을 고른다', () => {
  it('문서의 예: 탄 37.5 → 31.6, 열량 285 → 263, 단 5 → 5.8, 총 열량 855 → 789 (추가 호출 없이)', () => {
    expect(diffReadings(MISREAD, TRUE_LABEL).map((d) => d.field)).toEqual(['per_serving.kcal', 'per_serving.carbs_g', 'per_serving.protein_g', 'per_total.kcal']);
    const r = resolveReadings(MISREAD, TRUE_LABEL);
    expect(r.undecided).toEqual([]);
    expect(r.label.per_serving).toEqual(col(263, 31.6, 5.8, 12.7));
    expect(r.label.per_total!.kcal).toBe(789);
  });

  it('다른 모델이 틀리게 읽었으면 처음 읽은 값을 지킨다', () => {
    const wrong = label({ ...TRUE_LABEL, per_serving: col(263, 3.16, 5.8, 12.7) }); // 소수점을 잘못 읽었다
    const r = resolveReadings(TRUE_LABEL, wrong);
    expect(r.undecided).toEqual([]);
    expect(r.label.per_serving!.carbs_g).toBe(31.6);
  });

  it('근거가 없으면(%도 없고 열도 하나) 정하지 못한 칸으로 남는다 → 확대해서 다시 읽는다', () => {
    const a = label({ per_serving: col(255, 43.4, 12.2, 10.3) });
    const b = label({ per_serving: col(255, 43.4, 12.2, 10.2) });
    const r = resolveReadings(a, b);
    expect(r.undecided.map((d) => d.field)).toEqual(['per_serving.fat_g']);
    expect(r.label.per_serving!.fat_g).toBe(10.3);
  });

  it('다른 모델이 읽지 못한 칸(null)은 다른 것으로 치지 않고, 검산용 값은 받아 온다', () => {
    const a = label({ serving_grams: 55, per_serving: col(263, 31.6, 5.8, 12.7) });
    const b = label({ serving_grams: 55, per_serving: col(263, null, 5.8, 12.7), check: check({ carbs_pct: 10 }) });
    expect(diffReadings(a, b)).toEqual([]);
    expect(resolveReadings(a, b).label.check).toMatchObject({ carbs_pct: 10 });
  });
});

// -----------------------------------------------------------------------------
// 검증 모델 (OpenRouter)
// -----------------------------------------------------------------------------
const IMAGE: AnalysisImage = { data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), mimeType: 'image/jpeg' };
const KEY = 'test-openrouter-key';
const reply = (content: unknown, status = 200) => new Response(JSON.stringify(status === 200 ? { choices: [{ message: { content: JSON.stringify(content) } }] } : content), { status });
const fail = (status: number, message: string) => new Response(JSON.stringify({ error: { code: status, message } }), { status });
const verifierWith = (fetchImpl: typeof fetch, over: Record<string, unknown> = {}, clock = { t: Date.UTC(2026, 11, 15, 3) }) =>
  new LabelVerifier({ keys: [KEY], model: 'nvidia/nemotron-3.5-super-vl:free', mode: 'auto', apiBase: 'https://openrouter.test/api/v1', timeoutMs: 500, fetchImpl, now: () => clock.t, prompt: () => 'read the numbers', ...over });

describe('검증 모델 호출', () => {
  it('모델 ID 는 하나로 고정하고(대체 모델 목록·자동 라우팅 없음), 사진과 형식(JSON 스키마)을 보낸다', async () => {
    const fetchImpl = vi.fn(async () => reply(COPY));
    const v = verifierWith(fetchImpl as unknown as typeof fetch);
    const read = await v.read(IMAGE, { like: TRUE_LABEL });
    expect(read!.per_serving).toEqual(col(263, 31.6, 5.8, 12.7));
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://openrouter.test/api/v1/chat/completions');
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe('nvidia/nemotron-3.5-super-vl:free');
    expect(body).not.toHaveProperty('models');
    expect(body).not.toHaveProperty('route');
    expect(body.temperature).toBe(0);
    expect(body.response_format.type).toBe('json_schema');
    expect(body.reasoning).toEqual({ enabled: false }); // 옮겨 적기만 하므로 추론하지 않는다 (켜면 13~34초)
    expect(init.body as string).not.toContain('31.6'); // Gemini 가 읽은 값은 알려 주지 않는다 (답이 따라간다)
    expect(body.messages[1].content[1].image_url.url).toBe(`data:image/jpeg;base64,${IMAGE.data.toString('base64')}`);
    // 키는 인증 헤더에만 있다 (본문·상태에는 없다)
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    expect(init.body as string).not.toContain(KEY);
    expect(JSON.stringify(v.status())).not.toContain(KEY);
    expect(v.status()).toMatchObject({ configured: true, mode: 'model', today: { calls: 1, ok: 1, failed: 0 } });
  });

  it('요금이 붙는 모델, 키 없음, gemini_only 고정이면 부르지 않는다', async () => {
    const fetchImpl = vi.fn(async () => reply(COPY));
    for (const over of [{ model: 'nvidia/nemotron-3.5-super-vl' }, { keys: [] }, { mode: 'gemini_only' }]) {
      const v = verifierWith(fetchImpl as unknown as typeof fetch, over);
      expect(v.available).toBe(false);
      expect(await v.read(IMAGE)).toBeNull();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('형식이 틀리거나 숫자가 없는 답, 너무 큰 답은 쓰지 않는다 (그 사진만 검증을 건너뛴다)', async () => {
    const answers: Response[] = [
      new Response('not json', { status: 200 }),
      reply({ rows: 'many' }),
      reply({ columns: [], rows: [{ name: '영양정보', cells: [] }] }),
      new Response('x'.repeat(70_000), { status: 200 }),
    ];
    const v = verifierWith((async () => answers.shift()!) as unknown as typeof fetch);
    for (let i = 0; i < 4; i++) expect(await v.read(IMAGE)).toBeNull();
    expect(v.status().mode).toBe('model');
  });

  it('제한 시간을 넘기면 기다리지 않는다', async () => {
    const slow = ((_u: string, init: RequestInit) =>
      new Promise<Response>((_res, rej) => init.signal!.addEventListener('abort', () => rej(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))))) as unknown as typeof fetch;
    const v = verifierWith(slow, { timeoutMs: 1_000 });
    const started = Date.now();
    expect(await v.read(IMAGE, { timeoutMs: 1_000 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(v.status().today.failed).toBe(1);
  });
});

describe('검증 모델을 부른 기록 (관리자 화면에서 센다)', () => {
  it('부른 횟수와 숫자를 얻지 못한 횟수를 작업마다 남긴다. 한도 거절·키 오류, 숫자를 하나도 읽지 못한 답도 실패로 센다', async () => {
    const answers = [() => reply(COPY), () => reply({ columns: [], rows: [] }), () => fail(429, 'Rate limit exceeded: free-models-per-min'), () => reply({ nonsense: true, rows: 'x' }), () => fail(401, 'No auth')];
    const v = verifierWith((async () => answers.shift()!()) as unknown as typeof fetch);
    const tally = { calls: 0, failed: 0 };
    expect(await v.read(IMAGE, { tally })).not.toBeNull();
    expect(tally).toEqual({ calls: 1, failed: 0 });
    for (let i = 0; i < 4; i++) expect(await v.read(IMAGE, { tally })).toBeNull();
    expect(tally).toEqual({ calls: 5, failed: 4 });
    // 쓸 수 있는 키가 없으면 부르지 않으므로 세지 않는다
    await v.read(IMAGE, { tally });
    expect(tally).toEqual({ calls: 5, failed: 4 });
  });

  it('하루 무료 한도를 다 쓰면 언제 다시 쓸 수 있는지 알려 준다', async () => {
    const clock = { t: Date.UTC(2026, 11, 15, 3) };
    const v = verifierWith((async () => fail(429, 'Rate limit exceeded: free-models-per-day')) as unknown as typeof fetch, {}, clock);
    expect(v.status().paused_until).toBeNull();
    await v.read(IMAGE);
    expect(v.status()).toMatchObject({ mode: 'model', paused_until: '2026-12-16T00:00:00.000Z' });
    clock.t = Date.UTC(2026, 11, 16, 0, 1);
    expect(v.status().paused_until).toBeNull();
  });
});

describe('무료가 끝났는지의 판정', () => {
  it('모델이 없다(404) / 크레딧이 필요하다(402) → 곧바로 Gemini 만으로 확인하는 방식으로', async () => {
    for (const [res, reason] of [[fail(404, 'No endpoints found'), 'model_missing'], [fail(402, 'Insufficient credits'), 'paid']] as const) {
      const fetchImpl = vi.fn(async () => res);
      const v = verifierWith(fetchImpl as unknown as typeof fetch);
      expect(await v.read(IMAGE)).toBeNull();
      expect(v.status()).toMatchObject({ mode: 'gemini_only', reason });
      expect(v.available).toBe(false);
      await v.read(IMAGE);
      expect(fetchImpl).toHaveBeenCalledTimes(1); // 더 부르지 않는다
    }
  });

  it('무료 하루 한도를 다 썼다 → 방식은 그대로, 다음 날(UTC 00:00)까지만 건너뛴다', async () => {
    const clock = { t: Date.UTC(2026, 11, 15, 20) };
    const fetchImpl = vi.fn(async () => fail(429, 'Rate limit exceeded: free-models-per-day'));
    const v = verifierWith(fetchImpl as unknown as typeof fetch, {}, clock);
    expect(await v.read(IMAGE)).toBeNull();
    expect(v.status().mode).toBe('model');
    expect(v.available).toBe(false);
    clock.t = Date.UTC(2026, 11, 16, 0, 1);
    expect(v.available).toBe(true);
  });

  it('잠깐의 실패(429·5xx)는 그 사진만 건너뛴다. 10번 이어지면 끄고, 6시간마다 한 건으로 되살아났는지 본다', async () => {
    const clock = { t: Date.UTC(2026, 11, 15, 3) };
    let ok = false;
    const fetchImpl = vi.fn(async () => (ok ? reply(COPY) : fail(503, 'overloaded')));
    const v = verifierWith(fetchImpl as unknown as typeof fetch, {}, clock);
    for (let i = 0; i < 9; i++) await v.read(IMAGE);
    expect(v.status().mode).toBe('model');
    await v.read(IMAGE);
    expect(v.status()).toMatchObject({ mode: 'gemini_only', reason: 'unstable' });
    expect(v.available).toBe(false);
    clock.t += 6 * 3_600_000 + 1;
    expect(v.available).toBe(true);
    await v.read(IMAGE); // 아직 죽어 있다
    expect(v.available).toBe(false);
    clock.t += 6 * 3_600_000 + 1;
    ok = true;
    expect(await v.read(IMAGE)).not.toBeNull();
    expect(v.status()).toMatchObject({ mode: 'model', reason: null });
  });

  it('하루 한 번 모델 목록 확인: 사라지거나 유료가 되면 끄고, 다시 무료가 되면 켠다', async () => {
    let models: unknown[] = [{ id: 'nvidia/nemotron-3.5-super-vl:free', pricing: { prompt: '0.0000004', completion: '0.000001' } }];
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: models }), { status: 200 }));
    const v = verifierWith(fetchImpl as unknown as typeof fetch);
    await v.checkFree();
    expect(v.status()).toMatchObject({ mode: 'gemini_only', reason: 'paid' });
    models = [{ id: 'other/model', pricing: { prompt: '0', completion: '0' } }];
    await v.checkFree();
    expect(v.status().mode).toBe('gemini_only');
    models = [{ id: 'nvidia/nemotron-3.5-super-vl:free', pricing: { prompt: '0', completion: '0' } }];
    await v.checkFree();
    expect(v.status()).toMatchObject({ mode: 'model', reason: null });
  });
});

// -----------------------------------------------------------------------------
// 검증 순서
// -----------------------------------------------------------------------------
const analysisOf = (l: RawLabel, top: Record<string, unknown> = {}, over: Record<string, unknown> = {}): FoodAnalysis => {
  const r = validateFoodAnalysis({
    image_type: 'label',
    is_food: true,
    list_total_kcal: null,
    items: [{ from_label: true, label: l, name: '과자', generic_name: null, category: '디저트/간식', count: null, grams_each: null, estimated_grams: null, grams_confidence: 'high', reference: null, per_100g: null, ...over }],
    ...top,
  });
  if (!r.ok) throw new Error(r.reason);
  return r.value;
};
/** 검증 모델 흉내: 부를 때마다 차례로 답한다 (null = 실패) */
const fakeVerifier = (answers: Array<RawLabel | null>, available = true) => {
  const read = vi.fn(async (_image: AnalysisImage) => answers.shift() ?? null);
  return { verifier: { available, read } as unknown as LabelVerifier, read };
};
const noBudget = () => new GeminiKeyPool([]);
const tuning = { stallTimeoutMs: 1000, hedgeAfterMs: 0, minAttemptMs: 10, acquireWaitMs: 100 };

describe('1차 분석 뒤의 확인', () => {
  beforeEach(() => __resetGeminiStateForTests());

  it('두 모델이 읽은 숫자가 같으면 통과', async () => {
    const { verifier, read } = fakeVerifier([TRUE_LABEL]);
    const r = await verifyFirstPass(analysisOf(TRUE_LABEL), [IMAGE], { verifier, pool: noBudget(), remainingMs: 20_000 });
    expect(read).toHaveBeenCalledTimes(1);
    expect(r.pending).toBeNull();
    expect(r.items[0]).toMatchObject({ verify: 'ok', compared: true, estimated_grams: 55, nutrition: { kcal: 263 } });
  });

  it('다르면 표 안의 근거로 값을 정하고, 정해진 값으로 다시 계산해 내보낸다 (사용자에게 묻지 않는다)', async () => {
    const { verifier } = fakeVerifier([TRUE_LABEL]);
    const first = analysisOf(MISREAD);
    expect(first.items[0]!.nutrition!.kcal).toBe(285);
    const r = await verifyFirstPass(first, [IMAGE], { verifier, pool: noBudget(), remainingMs: 20_000 });
    expect(r.pending).toBeNull();
    expect(r.items[0]).toMatchObject({ verify: 'resolved_by_evidence', compared: true, estimated_grams: 55, grams_confidence: 'high', note: null });
    expect(r.items[0]!.label!.options.map((o) => o.per.kcal)).toEqual([263, 789]);
    expect(Math.abs(r.items[0]!.nutrition!.carbs_g - 31.6)).toBeLessThanOrEqual(0.1);
  });

  it('근거로 갈리지 않으면 표 영역을 확대한 사진을 요청한다 (위치와 갈리지 않은 칸을 남긴다)', async () => {
    const a = label({ per_serving: col(255, 43.4, 12.2, 10.3), bbox: [0.2, 0.3, 0.8, 0.7] });
    const { verifier } = fakeVerifier([label({ per_serving: col(255, 43.4, 12.2, 10.2) })]);
    const r = await verifyFirstPass(analysisOf(a, { image_type: 'nutrition_screen' }), [IMAGE], { verifier, pool: noBudget(), remainingMs: 20_000 });
    expect(r.pending).toMatchObject({ item: 0, image: 0, bbox: [0.2, 0.3, 0.8, 0.7], undecided: ['per_serving.fat_g'] });
    expect(r.items[0]!.nutrition!.fat_g).toBe(10.3); // 그때까지는 처음 읽은 값
  });

  it('표 위치가 쓸 수 없는 값이면 확대를 요청하지 않고 지금 값으로 끝낸다', async () => {
    const a = label({ per_serving: col(255, 43.4, 12.2, 10.3), bbox: [0.8, 0.3, 0.2, 0.7] });
    const { verifier } = fakeVerifier([label({ per_serving: col(255, 43.4, 12.2, 10.2) })]);
    const r = await verifyFirstPass(analysisOf(a), [IMAGE], { verifier, pool: noBudget(), remainingMs: 20_000 });
    expect(r.pending).toBeNull();
    expect(r.items[0]).toMatchObject({ verify: 'unresolved', nutrition: { fat_g: 10.3 } });
  });

  it('검증 모델에는 영양성분만 찍힌 사진만 보낸다: 2장이면 표가 있는 사진, 음식이 함께 찍힌 사진은 보내지 않는다', async () => {
    const food: AnalysisImage = { data: Buffer.from('food'), mimeType: 'image/jpeg' };
    const table: AnalysisImage = { data: Buffer.from('table'), mimeType: 'image/png' };
    const two = fakeVerifier([TRUE_LABEL]);
    await verifyFirstPass(analysisOf({ ...TRUE_LABEL, image: 2 }, { image_type: 'food', image_types: ['food', 'label'] }, { estimated_grams: 60, reference: '손' }), [food, table], { verifier: two.verifier, pool: noBudget(), remainingMs: 20_000 });
    expect(two.read).toHaveBeenCalledTimes(1);
    expect(two.read.mock.calls[0]![0]).toBe(table);

    const mixed = fakeVerifier([TRUE_LABEL]);
    const r = await verifyFirstPass(analysisOf(TRUE_LABEL, { image_type: 'mixed' }), [IMAGE], { verifier: mixed.verifier, pool: noBudget(), remainingMs: 20_000 });
    expect(mixed.read).not.toHaveBeenCalled();
    expect(r.items[0]!.verify).toBe('ok');
    expect(r.items[0]!.compared).toBeFalsy(); // 통과했지만 대조한 것은 아니다
  });

  it('검증 모델을 쓰지 못할 때(Gemini 만으로): 서버 검산에 신호가 없으면 통과, 있으면 확대해서 다시 읽는다', async () => {
    const off = fakeVerifier([], false);
    const budget = new GeminiKeyPool(['k1']);
    const clean = await verifyFirstPass(analysisOf(TRUE_LABEL), [IMAGE], { verifier: off.verifier, pool: budget, remainingMs: 20_000 });
    expect(clean).toMatchObject({ pending: null, items: [{ verify: 'ok' }] });
    const risky = await verifyFirstPass(analysisOf(MISREAD), [IMAGE], { verifier: off.verifier, pool: budget, remainingMs: 20_000 });
    expect(risky.pending).toMatchObject({ item: 0, other: null, undecided: [] });
    expect(off.read).not.toHaveBeenCalled();
    // 다시 읽을 방법이 없으면(검증 모델도, Gemini 의 남은 예산도 없다) 지금 값으로 끝낸다
    const stuck = await verifyFirstPass(analysisOf(MISREAD), [IMAGE], { verifier: off.verifier, pool: noBudget(), remainingMs: 20_000 });
    expect(stuck).toMatchObject({ pending: null, items: [{ verify: 'unresolved' }] });
  });

  it('검증 모델이 잠깐 실패하면 그 사진만 서버 검산으로 판정한다', async () => {
    const { verifier } = fakeVerifier([null]);
    const r = await verifyFirstPass(analysisOf(TRUE_LABEL), [IMAGE], { verifier, pool: noBudget(), remainingMs: 20_000 });
    expect(r).toMatchObject({ pending: null, items: [{ verify: 'ok' }] });
  });

  it('메뉴 목록처럼 항목이 여러 개면 검증 모델을 부르지 않는다 (합계 검산만)', async () => {
    const row = (name: string, kcal: number) => ({ from_label: true, label: label({ serving_name: null, per_serving: col(kcal) }), name, generic_name: name, category: '중식', count: null, grams_each: null, estimated_grams: null, grams_confidence: 'high', reference: null, per_100g: { carbs: 10, protein: 3, fat: 2 } });
    const v = validateFoodAnalysis({ image_type: 'menu_kcal', is_food: true, list_total_kcal: 728, items: [row('짬뽕', 595), row('만두', 133)] });
    if (!v.ok) throw new Error(v.reason);
    const { verifier, read } = fakeVerifier([TRUE_LABEL]);
    const r = await verifyFirstPass(v.value, [IMAGE], { verifier, pool: noBudget(), remainingMs: 20_000 });
    expect(read).not.toHaveBeenCalled();
    expect(r.items.map((i) => i.verify)).toEqual(['ok', 'ok']);
  });
});

describe('확대한 사진을 받은 뒤', () => {
  beforeEach(() => __resetGeminiStateForTests());
  const A = label({ per_serving: col(255, 43.4, 12.2, 10.3) });
  const B = label({ per_serving: col(255, 43.4, 12.2, 10.8) });
  const item = () => analysisOf(A, { image_type: 'nutrition_screen' }).items[0]!;
  const pending = (over: Partial<PendingCloseup> = {}): PendingCloseup => ({ item: 0, image: 0, bbox: [0.2, 0.3, 0.8, 0.7], first: A, other: B, undecided: ['per_serving.fat_g'], ...over });
  const geminiAnswers = (answer: unknown) => vi.fn(async (_u: string, init: RequestInit) => sse(answerChunks(answer), init.signal));

  it('검증 모델이 확대한 사진에서 읽은 값이 두 후보 중 하나와 같으면 그 값', async () => {
    const other = fakeVerifier([label({ per_serving: col(255, 43.4, 12.2, 10.8) })]);
    const r1 = await verifyCloseup(item(), pending(), IMAGE, { verifier: other.verifier, pool: noBudget(), remainingMs: 10_000 });
    expect(r1.item).toMatchObject({ verify: 'resolved_by_closeup', nutrition: { fat_g: 10.8, kcal: 255 } });
    expect(r1.attempts).toBe(0);
    const mine = fakeVerifier([label({ per_serving: col(255, 43.4, 12.2, 10.3) })]);
    const r2 = await verifyCloseup(item(), pending(), IMAGE, { verifier: mine.verifier, pool: noBudget(), remainingMs: 10_000 });
    expect(r2.item).toMatchObject({ verify: 'resolved_by_closeup', nutrition: { fat_g: 10.3 } });
  });

  it('검증 모델로도 갈리지 않으면 Gemini 에게 확대한 사진으로 그 칸만 묻는다 (남은 예산이 있을 때만)', async () => {
    const { verifier } = fakeVerifier([null]);
    const fetchImpl = geminiAnswers({ ...B, bbox: [0, 0, 1, 1] });
    const r = await verifyCloseup(item(), pending(), IMAGE, { verifier, pool: new GeminiKeyPool(['k1']), fetchImpl, tuning, remainingMs: 10_000 });
    expect(r.item).toMatchObject({ verify: 'resolved_by_gemini', nutrition: { fat_g: 10.8 } });
    expect(r.attempts).toBe(1);
    const body = JSON.parse(fetchImpl.mock.calls[0]![1].body as string);
    expect(body.contents[0].parts[0].text).toContain('지방');
    expect(body.contents[0].parts[0].text).not.toContain('탄수화물');
  });

  it('끝내 갈리지 않으면: 확대한 사진에서 읽은 값 → 없으면 처음 읽은 값. 어떤 경우에도 값은 채워진다', async () => {
    const third = fakeVerifier([label({ per_serving: col(255, 43.4, 12.2, 10.5) })]);
    const r1 = await verifyCloseup(item(), pending(), IMAGE, { verifier: third.verifier, pool: noBudget(), remainingMs: 10_000 });
    expect(r1.item).toMatchObject({ verify: 'unresolved', nutrition: { fat_g: 10.5 } });
    const none = fakeVerifier([null]);
    const r2 = await verifyCloseup(item(), pending(), IMAGE, { verifier: none.verifier, pool: noBudget(), remainingMs: 10_000 });
    expect(r2.item).toMatchObject({ verify: 'unresolved', nutrition: { fat_g: 10.3, kcal: 255 } });
  });

  it('Gemini 만으로 확인할 때: 확대한 사진에서 다시 읽은 값이 근거에 더 맞으면 그 값, 같으면 통과', async () => {
    const off = fakeVerifier([], false);
    const target = analysisOf(MISREAD).items[0]!;
    const fixed = await verifyCloseup(target, pending({ first: MISREAD, other: null, undecided: [] }), IMAGE, {
      verifier: off.verifier, pool: new GeminiKeyPool(['k1']), fetchImpl: geminiAnswers({ ...TRUE_LABEL, bbox: [0, 0, 1, 1] }), tuning, remainingMs: 10_000,
    });
    expect(fixed.item).toMatchObject({ verify: 'resolved_by_gemini' });
    expect(fixed.item.label!.options.map((o) => o.per.kcal)).toEqual([263, 789]);

    __resetGeminiStateForTests();
    const same = await verifyCloseup(target, pending({ first: MISREAD, other: null, undecided: [] }), IMAGE, {
      verifier: off.verifier, pool: new GeminiKeyPool(['k1']), fetchImpl: geminiAnswers({ ...MISREAD, bbox: [0, 0, 1, 1] }), tuning, remainingMs: 10_000,
    });
    expect(same.item).toMatchObject({ verify: 'ok', nutrition: { kcal: 285 } });
  });
});

describe('표가 사진의 아주 작은 부분일 때: 처음 읽은 값 전체를 믿지 않는다', () => {
  beforeEach(() => __resetGeminiStateForTests());
  // 실제 모델에서 나온 답: 숫자끼리는 맞지만(% 값까지 지어냈다) 표의 값이 아니다
  const TINY = [0.62, 0.58, 0.79, 0.69];
  const INVENTED = label({ serving_grams: 55, total_grams: 145, per_serving: col(281, 31.6, 4.8, 17.7), per_total: col(741, 83.4, 12.6, 46.7), check: check({ sodium_mg: 284, sugar_g: 1.7, sat_fat_g: 4.8, carbs_pct: 10, protein_pct: 11, fat_pct: 34 }), bbox: TINY });

  it('두 모델이 다르게 읽었으면, 근거로 갈렸더라도 확대한 사진을 요청한다', async () => {
    const { verifier } = fakeVerifier([{ ...TRUE_LABEL, per_serving: col(263, 31.6, 5.8, 12.7) }]);
    const r = await verifyFirstPass(analysisOf(INVENTED), [IMAGE], { verifier, pool: noBudget(), remainingMs: 20_000 });
    expect(r.pending).toMatchObject({ distrust: true, bbox: TINY });
  });

  it('두 모델이 똑같이 읽었으면 통과한다', async () => {
    const { verifier } = fakeVerifier([{ ...TRUE_LABEL }]);
    const r = await verifyFirstPass(analysisOf({ ...TRUE_LABEL, bbox: TINY }), [IMAGE], { verifier, pool: noBudget(), remainingMs: 20_000 });
    expect(r).toMatchObject({ pending: null, items: [{ verify: 'ok' }] });
  });

  it('확대한 사진에서 읽은 값을 기준으로 삼는다: 지어낸 값과 그 검산용 값은 남지 않는다', async () => {
    const { verifier } = fakeVerifier([{ ...TRUE_LABEL, serving_name: '1봉지' }]);
    const target = analysisOf(INVENTED).items[0]!;
    const pending: PendingCloseup = { item: 0, image: 0, bbox: TINY as [number, number, number, number], first: INVENTED, other: label({ per_serving: col(270, 30, 5, 13) }), undecided: ['per_serving.kcal'], distrust: true };
    const r = await verifyCloseup(target, pending, IMAGE, { verifier, pool: noBudget(), remainingMs: 10_000 });
    expect(r.item).toMatchObject({ verify: 'resolved_by_closeup', estimated_grams: 55 });
    expect(r.item.label!.options.map((o) => [o.grams, o.per.kcal, o.per.fat])).toEqual([[55, 263, 12.7], [165, 789, 38.1]]);
  });
});

describe('줄마다의 열량과 전체 합계를 함께 맞춘다 (fitToTotals)', () => {
  const kcalOf = (m: { carbs: number; protein: number; fat: number }) => m.carbs * 4 + m.protein * 4 + m.fat * 9;
  const sumOf = (list: Array<{ carbs: number; protein: number; fat: number }>, k: 'carbs' | 'protein' | 'fat') => Math.round(list.reduce((s, m) => s + m[k], 0) * 10) / 10;

  it('탄·단·지마다 더하면 합계와 정확히 같고, 줄마다 4·탄 + 4·단 + 9·지 가 그 줄의 열량과 같다', () => {
    const rows = [
      { kcal: 600, prior: { carbs: 80, protein: 30, fat: 15 } }, // 면 요리
      { kcal: 300, prior: { carbs: 20, protein: 8, fat: 20 } }, // 튀김
      { kcal: 100, prior: { carbs: 20, protein: 2, fat: 1 } }, // 반찬
    ];
    const totals = { carbs: 130, protein: 40, fat: 35.6 }; // 520 + 160 + 320.4 = 1000.4kcal
    const fitted = fitToTotals(rows, totals);
    expect([sumOf(fitted, 'carbs'), sumOf(fitted, 'protein'), sumOf(fitted, 'fat')]).toEqual([130, 40, 35.6]);
    fitted.forEach((m, i) => expect(Math.abs(kcalOf(m) - rows[i]!.kcal)).toBeLessThanOrEqual(2));
    // 처음 추정의 성격은 남는다: 튀김은 지방의 몫이 가장 크다
    expect((fitted[1]!.fat * 9) / kcalOf(fitted[1]!)).toBeGreaterThan((fitted[0]!.fat * 9) / kcalOf(fitted[0]!));
  });

  it('추정이 없는 줄(0 · 0 · 0)이 있어도, 어떤 영양소가 0 인 추정만 있어도 합계를 채운다', () => {
    const fitted = fitToTotals(
      [
        { kcal: 500, prior: { carbs: 0, protein: 0, fat: 0 } },
        { kcal: 500, prior: { carbs: 50, protein: 10, fat: 0 } },
      ],
      { carbs: 100, protein: 50, fat: 44.4 },
    );
    expect([sumOf(fitted, 'carbs'), sumOf(fitted, 'protein'), sumOf(fitted, 'fat')]).toEqual([100, 50, 44.4]);
    fitted.forEach((m) => expect(Math.abs(kcalOf(m) - 500)).toBeLessThanOrEqual(3));
  });

  it('합계가 0 이거나 줄이 없으면 0', () => {
    expect(fitToTotals([], { carbs: 1, protein: 1, fat: 1 })).toEqual([]);
    expect(fitToTotals([{ kcal: 100, prior: { carbs: 1, protein: 1, fat: 1 } }], { carbs: 0, protein: 0, fat: 0 })).toEqual([{ carbs: 0, protein: 0, fat: 0 }]);
  });

  it('종류별 일반 비율은 모든 종류에 있고, 열량의 100% 를 나눈다', () => {
    for (const c of CATEGORIES) {
      const r = categoryRatio(c);
      expect(Math.round(r.carbs * 4 + r.protein * 4 + r.fat * 9), c).toBe(100);
      expect(Math.min(r.carbs, r.protein, r.fat), c).toBeGreaterThan(0);
    }
  });
});

describe('서로 다른 제품의 표 2장: 표마다 따로 확인한다', () => {
  beforeEach(() => __resetGeminiStateForTests());
  const A: AnalysisImage = { data: Buffer.from('label-a'), mimeType: 'image/jpeg' };
  const B: AnalysisImage = { data: Buffer.from('label-b'), mimeType: 'image/png' };
  const LATTE = label({ serving_name: '1회 제공량', per_serving: col(255, 43.4, 12.2, 10.3), bbox: [0.2, 0.3, 0.8, 0.7] });
  const two = (a: RawLabel, b: RawLabel, over: Array<Record<string, unknown>> = [{}, {}]) => {
    const row = (l: RawLabel, name: string, x: Record<string, unknown>) => ({ from_label: true, label: l, name, generic_name: null, category: '기타', count: null, grams_each: null, estimated_grams: null, grams_confidence: 'high', reference: null, per_100g: null, ...x });
    const r = validateFoodAnalysis({ image_type: 'label', image_types: ['label', 'nutrition_screen'], is_food: true, list_total_kcal: null, items: [row(a, '과자', over[0]!), row(b, '라떼', over[1]!)] });
    if (!r.ok) throw new Error(r.reason);
    return r.value;
  };

  it('각 표가 있는 사진을 따로 보내 대조하고, 숫자를 섞지 않는다', async () => {
    const read = vi.fn(async (image: AnalysisImage) => (image === A ? TRUE_LABEL : LATTE));
    const verifier = { available: true, read } as unknown as LabelVerifier;
    const r = await verifyFirstPass(two({ ...MISREAD, image: 1 }, { ...LATTE, image: 2 }), [A, B], { verifier, pool: noBudget(), remainingMs: 20_000 });
    expect(read.mock.calls.map((c) => c[0])).toEqual([A, B]);
    expect(r.pending).toBeNull();
    expect(r.items.map((i) => [i.name, i.nutrition!.kcal, i.verify])).toEqual([['과자', 263, 'resolved_by_evidence'], ['라떼', 255, 'ok']]);
  });

  it('모델이 사진 번호를 label 이 아니라 source_image 에만 적어도 맞는 사진을 쓴다', async () => {
    const read = vi.fn(async (image: AnalysisImage) => (image === A ? TRUE_LABEL : LATTE));
    await verifyFirstPass(two(TRUE_LABEL, LATTE, [{ source_image: 1 }, { source_image: 2 }]), [A, B], { verifier: { available: true, read } as unknown as LabelVerifier, pool: noBudget(), remainingMs: 20_000 });
    expect(read.mock.calls.map((c) => c[0])).toEqual([A, B]);
  });

  it('둘 다 갈리면 확대한 사진을 차례로 요청한다', async () => {
    const other = { ...LATTE, per_serving: col(255, 43.4, 12.2, 10.2) };
    const read = vi.fn(async () => other);
    const r = await verifyFirstPass(two({ ...LATTE, image: 1 }, { ...LATTE, image: 2 }), [A, B], { verifier: { available: true, read } as unknown as LabelVerifier, pool: noBudget(), remainingMs: 20_000 });
    expect(r.pending).toMatchObject({ item: 0, image: 0, next: [{ item: 1, image: 1 }] });
  });
});
