import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query, queryOne } from '../src/db.js';
import { clock } from '../src/lib/time.js';
import { getAnalysisJobs } from '../src/services/analysisJobs.js';
import { ANALYSIS_VERSION, validateFoodAnalysis } from '../src/services/foodAnalysis.js';
import { __resetGeminiStateForTests } from '../src/services/gemini.js';
import { answerChunks, errorResponse, sse } from './helpers/fakeGemini.js';
import { startTestApp, type TestUser } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

// 서버 시각: 2026-12-15 (화) 21:00 KST
const now = new Date('2026-12-15T12:00:00Z');
const realNow = clock.now;
const DATE = '2026-12-15';
const at = (time: string) => `${DATE}T${time}:00+09:00`;

let db: TestDb;
let app: Awaited<ReturnType<typeof startTestApp>>;
let alice: TestUser;
let bob: TestUser;

type Item = {
  id: string;
  name: string;
  amount_unit: 'g' | 'serving';
  grams: number | null;
  needs_grams: boolean;
  servings: number | null;
  serving_name: string | null;
  per_serving: { carbs: number; protein: number; fat: number; kcal: number | null } | null;
  carbs_g: number | null;
  protein_g: number | null;
  fat_g: number | null;
  kcal: number | null;
};
type Meal = { id: string; items: Item[]; totals: { kcal: number; carbs_g: number } };

const latte = (over: Record<string, unknown> = {}) => ({
  name: '미숫가루라떼',
  category: '음료',
  amount_unit: 'serving',
  servings: 1,
  serving_name: '1회 제공량',
  per_serving: { carbs: 43.4, protein: 12.2, fat: 10.3, kcal: 255 },
  ...over,
});
const rice = { name: '쌀밥', category: '한식', grams: 200, per_100g: { carbs: 30, protein: 3, fat: 0.5 } };
const save = (u: TestUser, time: string, items: unknown[], extra: Record<string, unknown> = {}) =>
  app.as(u).post('/meals', { eaten_at: at(time), source: 'manual', items, ...extra });

beforeAll(async () => {
  clock.now = () => now;
  db = await createTestDb();
  app = await startTestApp();
  alice = await app.signup('앨리스');
  bob = await app.signup('밥');
}, 60_000);

afterAll(async () => {
  clock.now = realNow;
  await app.close();
  await db.end();
});

describe('제공량 단위로 기록한 음식 (g 이 적혀 있지 않은 영양성분)', () => {
  it('"1회 제공량 × 1" 로 저장된다: g 없이 표기 열량이 합계에 그대로 들어가고, "g 입력 필요"가 아니다', async () => {
    const res = await save(alice, '08:00', [latte(), rice]);
    expect(res.status).toBe(201);
    const meal = res.body.meal as Meal;
    expect(meal.items[0]).toMatchObject({
      amount_unit: 'serving',
      grams: null,
      needs_grams: false,
      servings: 1,
      serving_name: '1회 제공량',
      per_serving: { carbs: 43.4, protein: 12.2, fat: 10.3, kcal: 255 },
      carbs_g: 43.4,
      protein_g: 12.2,
      fat_g: 10.3,
      kcal: 255,
    });
    expect(meal.items[1]).toMatchObject({ amount_unit: 'g', grams: 200, per_serving: null, kcal: 273 });
    expect(meal.totals.kcal).toBe(528);
    const day = (await app.as(alice).get(`/days/${DATE}`)).body as { totals: { kcal: number; items_missing_grams?: number }; summary?: unknown };
    expect(day.totals.kcal).toBe(528);
    const missing = await queryOne<{ n: number }>(db, `SELECT items_missing_grams AS n FROM v_daily_nutrition WHERE user_id = $1 AND local_date = $2`, [alice.id, DATE]);
    expect(Number(missing!.n)).toBe(0);
  });

  it('개수를 고치면 그 배수가 된다 (0.5 단위도 어긋나지 않는다). 이름만 고치면 먹은 양은 그대로', async () => {
    const meal = (await save(alice, '10:00', [latte({ name: '초코파이', serving_name: '1개', per_serving: { carbs: 9, protein: 1, fat: 3.5, kcal: 70 } })])).body.meal as Meal;
    const id = meal.items[0]!.id;
    const twice = await app.as(alice).patch(`/meal-items/${id}`, { servings: 2 });
    expect(twice.body.item).toMatchObject({ servings: 2, carbs_g: 18, protein_g: 2, fat_g: 7, kcal: 140 });
    const half = await app.as(alice).patch(`/meal-items/${id}`, { servings: 1.5 });
    expect(half.body.item).toMatchObject({ servings: 1.5, carbs_g: 13.5, protein_g: 1.5, fat_g: 5.3, kcal: 105 });
    const renamed = await app.as(alice).patch(`/meal-items/${id}`, { name: '초코파이 情' });
    expect(renamed.body.item).toMatchObject({ name: '초코파이 情', amount_unit: 'serving', servings: 1.5, serving_name: '1개', kcal: 105 });
  });

  it('열량이 적혀 있지 않은 제공량은 탄·단·지로 계산한다', async () => {
    const meal = (await save(alice, '10:30', [latte({ per_serving: { carbs: 10, protein: 5, fat: 2 } })])).body.meal as Meal;
    expect(meal.items[0]).toMatchObject({ carbs_g: 10, protein_g: 5, fat_g: 2, kcal: 78 });
  });

  it('g 을 아는 사용자는 g 단위로 바꿀 수 있고, 다시 제공량 단위로도 바꿀 수 있다', async () => {
    const meal = (await save(alice, '11:00', [latte()])).body.meal as Meal;
    const id = meal.items[0]!.id;
    // 100g당 값 없이 단위만 바꿀 수는 없다
    expect((await app.as(alice).patch(`/meal-items/${id}`, { amount_unit: 'g', grams: 300 })).status).toBe(400);
    const g = await app.as(alice).patch(`/meal-items/${id}`, { amount_unit: 'g', grams: 300, per_100g: { carbs: 14.5, protein: 4.1, fat: 3.4, kcal: 85 } });
    expect(g.body.item).toMatchObject({ amount_unit: 'g', grams: 300, grams_source: 'user', servings: null, serving_name: null, per_serving: null, kcal: 255 });
    const back = await app.as(alice).patch(`/meal-items/${id}`, latte({ name: undefined, category: undefined, servings: 2 }));
    expect(back.body.item).toMatchObject({ amount_unit: 'serving', grams: null, servings: 2, kcal: 510 });
  });

  it('잘못된 값은 받지 않는다: 개수 0·음수·100 이상, 제공량의 값 없음, 12자를 넘는 이름. 제어문자는 걸러 낸다', async () => {
    for (const bad of [{ servings: 0 }, { servings: -1 }, { servings: 100 }, { per_serving: null }, { per_serving: { carbs: -1, protein: 0, fat: 0 } }, { serving_name: '가'.repeat(13) }]) {
      expect((await save(alice, '12:00', [latte(bad)])).status, JSON.stringify(bad)).toBe(400);
    }
    const meal = (await save(alice, '12:10', [latte({ serving_name: '1회\n제공량\u0007' })])).body.meal as Meal;
    expect(meal.items[0]!.serving_name).toBe('1회 제공량');
    // 이름을 주지 않으면 "1인분"
    const unnamed = (await save(alice, '12:20', [latte({ serving_name: null })])).body.meal as Meal;
    expect(unnamed.items[0]!.serving_name).toBe('1인분');
  });

  it('g 단위 음식은 지금까지와 같다 (g 없이 저장하면 "g 입력 필요")', async () => {
    const meal = (await save(alice, '13:00', [{ ...rice, grams: null }])).body.meal as Meal;
    expect(meal.items[0]).toMatchObject({ amount_unit: 'g', grams: null, needs_grams: true, kcal: null });
    expect((await save(alice, '13:10', [{ name: '쌀밥', category: '한식', grams: 100 }])).status).toBe(400); // 100g당 값이 없다
  });
});

// -----------------------------------------------------------------------------
// 분석 작업과 저장
// -----------------------------------------------------------------------------
const analysed = () => {
  const r = validateFoodAnalysis({
    image_type: 'nutrition_screen',
    is_food: true,
    list_total_kcal: null,
    items: [
      {
        from_label: true,
        label: { serving_name: '1회 제공량', serving_grams: null, total_grams: null, per_serving: { kcal: 255, carbs_g: 43.42, protein_g: 12.18, fat_g: 10.27 }, per_total: null, per_100: null, check: null, legible: true, bbox: [0.2, 0.3, 0.8, 0.7] },
        name: '미숫가루라떼', generic_name: null, category: '음료', count: null, grams_each: null, estimated_grams: null, grams_confidence: 'high', reference: null, per_100g: { carbs: 43.4, protein: 12.2, fat: 10.3 }, note: '사진 속 메모 '.repeat(40),
      },
    ],
  });
  if (!r.ok) throw new Error(r.reason);
  return { ...r.value, model: 'test-model' };
};
/** 분석이 끝난 작업을 DB 에 직접 만든다 (AI 를 부르지 않는다) */
async function insertJob(userId: string, status: string, result: unknown): Promise<string> {
  const id = crypto.randomUUID();
  const final = status === 'succeeded';
  await query(
    db,
    `INSERT INTO food_analysis_jobs (id, user_id, local_date, status, image_sha256, image_bytes, image_mime, image_count, prompt_version, result, attempts, image_purged_at, finished_at, expires_at, created_at)
     VALUES ($1, $2, $3, $4, $5, 1000, 'image/jpeg', 1, $6, $7, 1, $8, $9, $10, $11)`,
    [id, userId, DATE, status, crypto.randomBytes(32).toString('hex'), ANALYSIS_VERSION, result ? JSON.stringify(result) : null, status === 'queued' ? null : now, final ? now : null, new Date(now.getTime() + 60_000), now],
  );
  return id;
}

describe('분석 결과로 저장할 때', () => {
  it('AI 원본은 서버가 작업 결과에서 붙인다 (이름·양·읽은 숫자·자료·검증 상태만). 클라이언트가 보낸 원본은 받지 않는다', async () => {
    const jobId = await insertJob(alice.id, 'succeeded', analysed());
    const view = (await app.as(alice).get(`/meals/analyze/${jobId}`)).body.job;
    // 화면으로는 AI 원본과 검증 기록이 나가지 않는다
    expect(view.status).toBe('succeeded');
    expect(view.result.items[0]).toMatchObject({ name: '미숫가루라떼', amount_unit: 'serving', nutrition: { kcal: 255 } });
    expect(view.result.items[0]).not.toHaveProperty('ai_raw');
    expect(view.result.items[0]).not.toHaveProperty('verify');
    expect(view.result.items[0]).not.toHaveProperty('compared');

    const res = await app.as(alice).post('/meals', {
      eaten_at: at('15:00'),
      source: 'ai',
      analysis_job_id: jobId,
      items: [
        { ...latte(), analysis_index: 0, ai_raw: { injected: 'x'.repeat(3000) } },
        { ...rice, analysis_index: 7 }, // 분석 결과에 없는 번호
        { ...rice, name: '직접 추가한 반찬' },
      ],
    });
    expect(res.status).toBe(201);
    const rows = await query<{ name: string; ai_raw: Record<string, unknown> | null }>(db, `SELECT name, ai_raw FROM meal_items WHERE meal_id = $1 ORDER BY position`, [res.body.meal.id]);
    expect(Object.keys(rows[0]!.ai_raw!).sort()).toEqual(['estimated_grams', 'food_db', 'label', 'name', 'verify']);
    expect(rows[0]!.ai_raw).toMatchObject({ name: '미숫가루라떼', verify: 'ok', label: { per_serving: { kcal: 255 } } });
    expect(JSON.stringify(rows[0]!.ai_raw)).not.toMatch(/injected|사진 속 메모/);
    expect(rows[1]!.ai_raw).toBeNull();
    expect(rows[2]!.ai_raw).toBeNull();
  });

  it('저장하는 순간 분석 결과를 비운다. 집계에 쓰는 행은 남고, 같은 사진을 다시 올리면 새로 분석하게 된다', async () => {
    const jobId = await insertJob(alice.id, 'succeeded', analysed());
    expect((await save(alice, '16:00', [{ ...latte(), analysis_index: 0 }], { source: 'ai', analysis_job_id: jobId })).status).toBe(201);
    const row = await queryOne<{ status: string; result: unknown; verify: string | null; attempts: number }>(db, `SELECT status, result, verify, attempts FROM food_analysis_jobs WHERE id = $1`, [jobId]);
    expect(row).toMatchObject({ status: 'succeeded', result: null, attempts: 1 });
    expect((await app.as(alice).get(`/meals/analyze/${jobId}`)).body.job).toMatchObject({ status: 'succeeded', result: null });
    // 결과가 비워진 작업으로 한 번 더 저장해도 된다 (AI 원본만 붙지 않는다)
    expect((await save(alice, '16:10', [{ ...latte(), analysis_index: 0 }], { source: 'ai', analysis_job_id: jobId })).status).toBe(201);
  });

  it('남의 분석 작업, 끝나지 않은 작업으로는 저장할 수 없다', async () => {
    const mine = await insertJob(alice.id, 'succeeded', analysed());
    expect((await save(bob, '17:00', [latte()], { source: 'ai', analysis_job_id: mine })).body.error.code).toBe('INVALID_ANALYSIS_JOB');
    const waiting = await insertJob(alice.id, 'needs_closeup', { ...analysed(), pending: null });
    expect((await save(alice, '17:10', [latte()], { source: 'ai', analysis_job_id: waiting })).body.error.code).toBe('INVALID_ANALYSIS_JOB');
  });
});

describe('확대한 사진을 기다리는 작업 (needs_closeup)', () => {
  const pendingResult = () => {
    const a = analysed();
    const first = a.items[0]!.ai_raw.label;
    return { ...a, pending: { item: 0, image: 0, bbox: [0.2, 0.3, 0.8, 0.7], first, other: first, undecided: ['per_serving.fat_g'] } };
  };

  it('앱에는 "어느 사진의 어느 영역"만 알려 준다. 결과와 후보 값은 아직 내보내지 않는다', async () => {
    const jobId = await insertJob(alice.id, 'needs_closeup', pendingResult());
    const job = (await app.as(alice).get(`/meals/analyze/${jobId}?wait=5`)).body.job;
    expect(job).toMatchObject({ status: 'needs_closeup', result: null, closeup: { image: 0, bbox: [0.2, 0.3, 0.8, 0.7] } });
    expect(JSON.stringify(job)).not.toContain('undecided');
  });

  it('사진 없이 부르면 그때까지의 값으로 끝낸다. 작업당 한 번만 받는다', async () => {
    const jobId = await insertJob(alice.id, 'needs_closeup', pendingResult());
    // 남의 작업은 없는 것으로 보인다
    expect((await app.call('POST', `/meals/analyze/${jobId}/closeup`, { token: bob.token })).status).toBe(404);
    const done = await app.call('POST', `/meals/analyze/${jobId}/closeup`, { token: alice.token });
    expect(done.status).toBe(200);
    expect(done.body.job).toMatchObject({ status: 'succeeded', closeup: null, result: { items: [{ name: '미숫가루라떼', nutrition: { kcal: 255 } }] } });
    const row = await queryOne<{ result: Record<string, unknown>; verify: string; verify_by: string }>(db, `SELECT result, verify, verify_by FROM food_analysis_jobs WHERE id = $1`, [jobId]);
    expect(row!.result).not.toHaveProperty('pending');
    expect(row!.verify).toBe('ok');
    expect(row!.verify_by).toBe('server');
    // 두 번째 요청: 이미 끝난 작업이므로 다시 읽지 않고 같은 결과를 돌려준다
    expect((await app.call('POST', `/meals/analyze/${jobId}/closeup`, { token: alice.token })).body.job.status).toBe('succeeded');
  });

  it('바로 보기: 준비된 예비 답이 없거나 끝난 작업이면 아무 일도 하지 않고, 남의 작업은 없는 것으로 보인다', async () => {
    const jobId = await insertJob(alice.id, 'succeeded', analysed());
    expect((await app.call('POST', `/meals/analyze/${jobId}/skip`, { token: bob.token })).status).toBe(404);
    const r = await app.call('POST', `/meals/analyze/${jobId}/skip`, { token: alice.token });
    expect(r.body.job).toMatchObject({ status: 'succeeded', skippable: false });
  });

  it('확대한 사진을 받을 차례가 아닌 작업에는 올릴 수 없다', async () => {
    const queued = await insertJob(alice.id, 'queued', null);
    const res = await app.call('POST', `/meals/analyze/${queued}/closeup`, { token: alice.token });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CLOSEUP_NOT_EXPECTED');
    await query(db, `DELETE FROM food_analysis_jobs WHERE id = $1`, [queued]);
  });

  it('확대한 사진이 오지 않으면 1분 뒤 그때까지의 값으로 끝낸다', async () => {
    const jobId = await insertJob(alice.id, 'needs_closeup', pendingResult());
    await getAnalysisJobs().sweep();
    expect((await app.as(alice).get(`/meals/analyze/${jobId}`)).body.job.status).toBe('needs_closeup');
    clock.now = () => new Date(now.getTime() + 61_000);
    try {
      await getAnalysisJobs().sweep();
    } finally {
      clock.now = () => now;
    }
    const job = (await app.as(alice).get(`/meals/analyze/${jobId}`)).body.job;
    expect(job).toMatchObject({ status: 'succeeded', result: { items: [{ nutrition: { kcal: 255 } }] } });
  });
});

describe('사진 올리기: 2장까지, 장당 2MB, 모두 이미지여야 한다', () => {
  const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
  const upload = async (files: Array<[string, Buffer]>, path = '/meals/analyze') => {
    const form = new FormData();
    for (const [field, data] of files) form.append(field, new Blob([data], { type: 'image/jpeg' }), 'photo.jpg');
    const res = await fetch(`${app.base}/api${path}`, { method: 'POST', headers: { authorization: `Bearer ${alice.token}`, 'x-requested-with': 'fetch' }, body: form });
    return { status: res.status, body: (await res.json()) as { error?: { code: string; message: string } } };
  };

  it('사진이 없으면 400, 3장이면 400, 2MB 를 넘으면 413', async () => {
    expect((await upload([])).body.error!.code).toBe('IMAGE_REQUIRED');
    const three = await upload([['images', JPEG], ['images', JPEG], ['images', JPEG]]);
    expect(three.status).toBe(400);
    expect(three.body.error).toMatchObject({ code: 'TOO_MANY_IMAGES', message: '사진은 2장까지 올릴 수 있어요.' });
    const big = await upload([['images', Buffer.concat([JPEG, Buffer.alloc(2 * 1024 * 1024)])]]);
    expect(big.status).toBe(413);
    expect(big.body.error!.code).toBe('FILE_TOO_LARGE');
  });

  it('두 장 모두 매직 바이트로 확인한다: 한 장이라도 이미지가 아니면 거절', async () => {
    const res = await upload([['images', JPEG], ['images', Buffer.from('<html>not an image</html>')]]);
    expect(res.status).toBe(400);
    expect(res.body.error!.code).toBe('UNSUPPORTED_IMAGE');
  });

  it('확대한 사진도 같은 규칙: 이미지가 아니면 거절한다', async () => {
    const jobId = crypto.randomUUID();
    expect((await upload([['image', Buffer.from('plain text')]], `/meals/analyze/${jobId}/closeup`)).body.error!.code).toBe('UNSUPPORTED_IMAGE');
  });
});

const realFetch = globalThis.fetch;
/** Gemini 로 가는 요청만 가로챈다 (테스트 앱으로 가는 요청은 그대로) */
const withGemini = async (answer: (n: number, init: RequestInit) => Response, run: (calls: () => number) => Promise<void>) => {
  let n = 0;
  globalThis.fetch = (async (url: string, init: RequestInit) => (String(url).includes('generativelanguage') ? answer(++n, init) : realFetch(url, init))) as typeof fetch;
  clock.now = () => new Date(); // 다시 시도하는 시간은 실제 시계로 잰다
  __resetGeminiStateForTests();
  try {
    await run(() => n);
  } finally {
    globalThis.fetch = realFetch;
    clock.now = () => now;
    __resetGeminiStateForTests();
  }
};
const photo = (tag: number) => [{ data: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, tag)]), mimeType: 'image/jpeg' }];

describe('사진 분석은 그 사진만 본다: 전에 기록한 음식과 양을 끌어오지 않는다', () => {
  it('전에 "오뚜기밥 흰밥 105g"을 적어 둔 사용자가 밥 사진을 올려도, 사진에서 본 이름과 양 그대로다', async () => {
    // 전에 직접 적은 기록 (제품 이름, 반 공기). AI 가 예전처럼 "목록의 1번과 같다"(mine)고 답해도 쓰지 않는다
    const saved = await app.as(alice).post('/meals', { eaten_at: at('08:00'), source: 'manual', items: [{ name: '오뚜기밥 흰밥', category: '한식', grams: 105, grams_source: 'user', per_100g: { carbs: 31.4, protein: 3, fat: 0.7, kcal: 145.7 } }] });
    expect(saved.status).toBe(201);
    const RICE = {
      image_type: 'food', is_food: true, list_total_kcal: null,
      items: [{ from_label: false, label: null, name: '흰밥', generic_name: '쌀밥', category: '한식', count: null, unit: null, grams_each: null, estimated_grams: 200, grams_confidence: 'medium', reference: '밥공기', per_100g: { carbs: 35, protein: 3, fat: 0.3 }, where: [0.2, 0.2, 0.8, 0.8], left: 'full', mine: 1 }],
    };
    const sent: string[] = [];
    await withGemini(
      (_n, init) => {
        sent.push(String(init.body));
        return sse(answerChunks(RICE), init.signal);
      },
      async () => {
        const jobs = getAnalysisJobs();
        const job = await jobs.submit(alice.id, photo(9));
        let view = await jobs.waitFor(alice.id, job.id, 300);
        for (let i = 0; i < 40 && view.status !== 'succeeded'; i++) view = await jobs.waitFor(alice.id, job.id, 300);
        expect(view.status).toBe('succeeded');
        expect(view.result!.items).toHaveLength(1);
        expect(view.result!.items[0]).toMatchObject({ name: '흰밥', estimated_grams: 200, grams_confidence: 'medium', per_100g: { carbs: 35, protein: 3, fat: 0.3 } });
        expect(view.result!.items[0]).not.toHaveProperty('mine');
        // AI 에게 보낸 요청 어디에도 전에 먹은 음식의 이름이 없다
        expect(sent.length).toBeGreaterThan(0);
        expect(sent.join('\n')).not.toMatch(/오뚜기/);
      },
    );
  }, 30_000);
});

describe('AI 서버가 잠깐 붐빌 때: 실패로 끝내지 않고 사진을 든 채 다시 시도한다', () => {
  const ANSWER = {
    image_type: 'food', is_food: true, list_total_kcal: null,
    items: [{ from_label: false, label: null, name: '양갈비구이', generic_name: '양갈비구이', category: '양식', count: 6, grams_each: 50, estimated_grams: 300, grams_confidence: 'medium', reference: '접시', per_100g: { carbs: 0, protein: 25, fat: 18 } }],
  };

  it('한 번의 시도가 모두 503 으로 끝나도, 작업은 "실패"가 아니라 대기로 돌아갔다가 성공한다', async () => {
    await withGemini(
      (n, init) => (n <= 3 ? errorResponse(503, { message: 'This model is currently experiencing high demand.' }) : sse(answerChunks(ANSWER), init.signal)),
      async (calls) => {
        const jobs = getAnalysisJobs();
        const job = await jobs.submit(alice.id, photo(1));
        const seen = new Set<string>();
        let view = await jobs.waitFor(alice.id, job.id, 300);
        for (let i = 0; i < 60 && view.status !== 'succeeded'; i++) {
          seen.add(view.status);
          view = await jobs.waitFor(alice.id, job.id, 300);
        }
        expect(view.status).toBe('succeeded');
        expect(seen.has('failed')).toBe(false);
        expect(calls()).toBeGreaterThan(3);
        expect(view.result!.items[0]).toMatchObject({ name: '양갈비구이', estimated_grams: 300 });
        expect(jobs.store.has(job.id)).toBe(false); // 끝나면 사진은 바로 지운다
      },
    );
  }, 30_000);

  it('다시 시도를 기다리는 동안 취소하면 사진을 지우고 더 보내지 않는다', async () => {
    await withGemini(
      () => errorResponse(503, { message: 'high demand' }),
      async (calls) => {
        const jobs = getAnalysisJobs();
        const job = await jobs.submit(alice.id, photo(2));
        while (calls() < 3) await new Promise((r) => setTimeout(r, 50));
        await new Promise((r) => setTimeout(r, 400));
        expect((await jobs.cancel(alice.id, job.id)).status).toBe('canceled');
        expect(jobs.store.has(job.id)).toBe(false);
        const before = calls();
        await new Promise((r) => setTimeout(r, 2_500));
        expect(calls()).toBe(before);
      },
    );
  }, 30_000);
});
