import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query, queryOne } from '../src/db.js';

import { clock } from '../src/lib/time.js';
import { payloadHash } from '../src/services/importService.js';
import { startTestApp, type TestUser } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

// 서버 시각 고정: 2026-11-20 (금) 12:00 KST
const NOW = '2026-11-20T03:00:00Z';
const SAMPLE = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'jjanfit.v2.sample.json'), 'utf8'),
) as Record<string, any>;

let db: TestDb;
let app: Awaited<ReturnType<typeof startTestApp>>;
let alice: TestUser;
let bob: TestUser;
const realNow = clock.now;

const count = async (table: string, userId: string) =>
  (await queryOne<{ n: number }>(db, `SELECT count(*) AS n FROM ${table} WHERE user_id = $1`, [userId]))!.n;

beforeAll(async () => {
  clock.now = () => new Date(NOW);
  db = await createTestDb();
  app = await startTestApp();
  alice = await app.signup('앨리스');
  bob = await app.signup('밥');

  // 가져오기 전에 서버에 이미 있던 데이터: 11/18 체중, 샘플의 r_a7 과 완전히 같은 지출 1건
  const a = app.as(alice);
  await a.put('/days/2026-11-18/weight', { weight_kg: 61.2 });
  const cats = (await a.get('/money/categories')).body.categories as Array<{ id: number; name: string }>;
  await a.post('/money/records', {
    kind: 'expense',
    category_id: cats.find((c) => c.name === '교통비')!.id,
    amount: 1550,
    occurred_at: '2026-11-20T08:10:00+09:00',
  });
}, 60_000);

afterAll(async () => {
  clock.now = realNow;
  await app.close();
  await db.end();
});

describe('POST /api/import/jjanfit — jjanfit.v2 샘플', () => {
  it('가계부·운동·체중으로 변환해 저장하고, 건너뛴 건수를 알려 준다', async () => {
    const r = await app.as(alice).post('/import/jjanfit', SAMPLE);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      already_imported: false,
      imported: { records: 8, sessions: 3, weights: 3, categories: 5, exercises: 2 },
      skipped: { future: 3, invalid: 4, duplicates: 1, weights_existing: 1 },
    });
  });

  it('수입·지출: 종류 → 카테고리, date+time → KST 시각, 삭제된 종류는 미분류', async () => {
    const a = app.as(alice);
    const nov = (await a.get('/money/records?month=2026-11')).body;
    // 기존 1건 + 가져온 11월 7건 (10/25 월급은 10월)
    expect(nov.count).toBe(8);
    expect(nov.totals).toEqual({ income: 35_000, expense: 9_500 + 4_500 + 4_500 + 23_800 + 1_550 + 12_000 + 59_000, balance: 35_000 - 114_850 });

    const by = (memoOrAmount: number) => nov.records.filter((x: { amount: number }) => x.amount === memoOrAmount);
    // 같은 시각·같은 금액의 카페 2건은 둘 다 들어온다 (payload 안의 중복은 서로 다른 기록)
    expect(by(4_500)).toHaveLength(2);
    expect(by(4_500)[0]).toMatchObject({ local_date: '2026-11-03', time_kst: '08:05', category: { name: '카페' } });
    expect(by(23_800)[0].category).toMatchObject({ name: '병원', deleted: false });
    expect(by(12_000)[0].category.name).toBe('미분류');
    // 시각이 비어 있으면 12:00
    expect(by(59_000)[0]).toMatchObject({ time_kst: '12:00', category: { name: '쇼핑' } });
    // 서버에 이미 있던 교통비 1,550원은 한 건뿐이다
    expect(by(1_550)).toHaveLength(1);
    // 미래(11/25)·금액 0·없는 날짜(2/30)는 들어오지 않는다
    expect(by(7_000)).toHaveLength(0);
    expect(by(5_000)).toHaveLength(0);

    const oct = (await a.get('/money/records?month=2026-10')).body;
    expect(oct.records).toEqual([expect.objectContaining({ kind: 'income', amount: 2_800_000, time_kst: '09:00', category: expect.objectContaining({ name: '월급' }) })]);

    const cats = (await a.get('/money/categories')).body.categories as Array<{ kind: string; name: string; color: string }>;
    expect(cats.filter((c) => c.kind === 'income').map((c) => c.name)).toEqual(['용돈', '월급', '중고거래']);
    // 고정 지출 카테고리는 가계부를 읽을 때 함께 만들어진다 (가져온 자료와는 무관)
    expect(cats.filter((c) => c.kind === 'expense').map((c) => c.name).sort()).toEqual(['식비', '교통비', '쇼핑', '카페', '병원', '미분류', '고정 지출'].sort());
    for (const c of cats) expect(c.color).toMatch(/^#[0-9A-F]{6}$/);
  });

  it('운동: 세트(w, r) → 무게·횟수, 잘못된 세트는 빼고, 세션이 생긴 날은 운동 여부가 켜진다', async () => {
    const a = app.as(alice);
    const d17 = (await a.get('/workouts/days/2026-11-17')).body;
    expect(d17.sessions.map((s: any) => [s.exercise.category_name, s.exercise.name, s.time_kst, s.sets.length, s.volume_kg])).toEqual([
      ['하체', '스쿼트', '20:10', 3, 60 * 10 + 70 * 8 + 72.5 * 5],
      ['어깨', '오버헤드 프레스', '20:40', 1, 360],
    ]);
    const d19 = (await a.get('/workouts/days/2026-11-19')).body;
    expect(d19.sessions[0]).toMatchObject({ exercise: { category_name: '미분류', name: '기타 운동' }, sets: [{ set_no: 1, weight_kg: 15, reps: 20, duration_sec: null }] });
    expect((await a.get('/workouts/days/2026-11-14')).body.sessions).toEqual([]);

    expect((await a.get('/days/2026-11-17')).body.daily_log.exercised).toBe(true);
    expect((await a.get('/days/2026-11-19')).body.daily_log.exercised).toBe(true);
    expect((await a.get('/days/2026-11-14')).body.daily_log.exercised).toBe(false);
  });

  it('체중: 같은 날짜에 이미 있으면 기존 값 유지, 소수 첫째 자리로 반올림', async () => {
    const a = app.as(alice);
    const weight = async (date: string) => (await a.get(`/days/${date}`)).body.daily_log.weight_kg;
    expect(await weight('2026-11-01')).toBe(63.4);
    expect(await weight('2026-11-08')).toBe(63); // 62.95 → 63.0
    expect(await weight('2026-11-15')).toBe(62.1);
    expect(await weight('2026-11-18')).toBe(61.2); // 기존 값 (payload 는 61.9)
    expect(await weight('2026-10-20')).toBeNull(); // 5kg 은 범위 밖
    expect(await count('daily_logs', alice.id)).toBe(6); // 11/01, 08, 15, 18 + 운동만 있는 11/17, 19
  });

  it('같은 payload 를 다시 보내면 아무것도 쓰지 않는다', async () => {
    const before = {
      records: await count('money.records', alice.id),
      sessions: await count('workout_sessions', alice.id),
      logs: await count('daily_logs', alice.id),
    };
    const again = await app.as(alice).post('/import/jjanfit', SAMPLE);
    expect(again.body).toEqual({
      already_imported: true,
      imported: { records: 0, sessions: 0, weights: 0, categories: 0, exercises: 0 },
      skipped: { future: 0, invalid: 0, duplicates: 0, weights_existing: 0 },
    });
    // 키 순서나 테마 설정만 다른 payload 도 같은 것으로 본다
    const reordered = { settings: { ...SAMPLE.settings, theme: 'light' }, weights: SAMPLE.weights, records: SAMPLE.records, workoutCats: SAMPLE.workoutCats, expenseTypes: SAMPLE.expenseTypes, incomeTypes: SAMPLE.incomeTypes };
    expect(payloadHash(reordered)).toBe(payloadHash(SAMPLE));
    expect((await app.as(alice).post('/import/jjanfit', reordered)).body.already_imported).toBe(true);

    expect({
      records: await count('money.records', alice.id),
      sessions: await count('workout_sessions', alice.id),
      logs: await count('daily_logs', alice.id),
    }).toEqual(before);
    expect(await count('legacy_imports', alice.id)).toBe(1);
  });

  it('기록을 몇 건 더한 payload 를 보내면 새 기록만 들어온다', async () => {
    const more = structuredClone(SAMPLE);
    more.records.push({ id: 'r_new1', kind: 'expense', date: '2026-11-19', time: '13:00', typeId: 'et_1', amount: 3000 });
    more.weights['2026-11-19'] = 62;
    const r = await app.as(alice).post('/import/jjanfit', more);
    expect(r.body).toEqual({
      already_imported: false,
      imported: { records: 1, sessions: 0, weights: 1, categories: 0, exercises: 0 },
      // 수입·지출 9건(가져온 8 + 원래 있던 1) + 세션 3건이 이미 있어 건너뜀
      skipped: { future: 3, invalid: 4, duplicates: 12, weights_existing: 4 },
    });
    expect(await count('money.records', alice.id)).toBe(10);
    expect(await count('workout_sessions', alice.id)).toBe(3);
    expect(await count('legacy_imports', alice.id)).toBe(2);
    const sets = await query(db, `SELECT ws.id FROM workout_sets ws JOIN workout_sessions s ON s.id = ws.session_id WHERE s.user_id = $1`, [alice.id]);
    expect(sets).toHaveLength(5);
  });

  it('가져온 뒤에도 새 기록을 PK 충돌 없이 만들 수 있다 (시퀀스 정상)', async () => {
    const a = app.as(alice);
    const tree = (await a.get('/workouts/categories')).body.categories;
    const r = await a.post('/workouts/sessions', { exercise_id: tree[0].exercises[0].id, date: '2026-11-20', sets: [{ weight_kg: 40, reps: 10 }] });
    expect(r.status).toBe(201);
    const ids = await query<{ id: number }>(db, `SELECT id FROM workout_sessions WHERE user_id = $1 ORDER BY id`, [alice.id]);
    expect(new Set(ids.map((x) => x.id)).size).toBe(4);
  });

  it('홈 요약 수치가 각 공간의 수치와 같다', async () => {
    const a = app.as(alice);
    const home = (await a.get('/home/today')).body;
    const month = (await a.get('/money/calendar?month=2026-11')).body;
    const today = month.days.find((d: { date: string }) => d.date === '2026-11-20');
    const workouts = (await a.get('/workouts/days/2026-11-20')).body;
    const day = (await a.get('/days/2026-11-20')).body;
    expect(home.money).toEqual({
      today_income: today.income,
      today_expense: today.expense,
      month_income: month.totals.income,
      month_expense: month.totals.expense,
    });
    expect(home.money).toMatchObject({ today_expense: 1_550, month_income: 35_000 });
    expect(home.fit).toMatchObject({
      kcal: day.totals.kcal,
      exercised: day.daily_log.exercised,
      workout_sessions: workouts.totals.sessions,
      workout_sets: workouts.totals.sets,
      latest_weight_kg: 62, // 방금 가져온 11/19 체중
      latest_weight_date: '2026-11-19',
    });
  });

  it('다른 사용자의 데이터에는 아무 영향이 없다', async () => {
    expect(await count('money.records', bob.id)).toBe(0);
    expect(await count('workout_sessions', bob.id)).toBe(0);
    expect(await count('daily_logs', bob.id)).toBe(0);
    // 같은 payload 라도 사용자별로 따로 판단한다
    const r = await app.as(bob).post('/import/jjanfit', SAMPLE);
    expect(r.body.already_imported).toBe(false);
    expect(r.body.imported).toMatchObject({ records: 9, sessions: 3, weights: 4 });
    expect(await count('money.records', alice.id)).toBe(10);
  });
});

describe('가져오기 입력 검증과 본문 크기', () => {
  it('짠핏 데이터가 아니면 400', async () => {
    const c = app.as(await app.signup('캐럴'));
    for (const bad of [[], { hello: 'world' }, { records: 'nope' }]) {
      const r = await c.post('/import/jjanfit', bad);
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(r.body.error.code).toBe('INVALID_IMPORT');
    }
    expect((await app.call('POST', '/import/jjanfit', { body: SAMPLE })).status).toBe(401);
  });

  it('이 경로만 2MB 까지 받는다: 200kb 넘는 payload 는 통과, 2MB 초과는 413', async () => {
    const dave = await app.signup('데이브');
    const d = app.as(dave);
    const records = Array.from({ length: 4000 }, (_, i) => ({
      id: `r_bulk${i}`,
      kind: 'expense',
      date: `2026-${String((i % 10) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
      time: `${String(i % 24).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`,
      typeId: 'et_1',
      amount: 1000 + i,
    }));
    const big = { ...SAMPLE, records, weights: {} };
    expect(JSON.stringify(big).length).toBeGreaterThan(300_000);
    // 큰 본문은 로그인한 요청만 읽는다: 로그인하지 않은 요청은 본문을 읽기 전에 401
    expect((await app.call('POST', '/import/jjanfit', { body: big })).status).toBe(401);
    const ok = await d.post('/import/jjanfit', big);
    expect(ok.status).toBe(200);
    expect(ok.body.imported.records).toBe(4000);
    const sum = await queryOne<{ total: number }>(db, `SELECT sum(amount)::bigint AS total FROM money.records WHERE user_id = $1`, [dave.id]);
    expect(sum!.total).toBe(4000 * 1000 + (3999 * 4000) / 2);

    const tooBig = await d.post('/import/jjanfit', { ...SAMPLE, records: [], pad: 'x'.repeat(2_200_000) });
    expect(tooBig.status).toBe(413);
    expect(tooBig.body.error.code).toBe('PAYLOAD_TOO_LARGE');

    // 다른 API 는 여전히 200kb 제한
    const other = await d.post('/money/categories', { kind: 'expense', name: '큰본문', pad: 'x'.repeat(300_000) });
    expect(other.status).toBe(413);
  });
});
