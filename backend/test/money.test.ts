import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query, queryOne } from '../src/db.js';

import { clock } from '../src/lib/time.js';
import { bucketSeries } from '../src/services/moneyService.js';
import { startTestApp, type TestUser } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

// 서버 시각 고정: 2026-11-20 (금) 12:00 KST
const NOW = '2026-11-20T03:00:00Z';
const kst = (date: string, time = '12:00') => `${date}T${time}:00+09:00`;

let db: TestDb;
let app: Awaited<ReturnType<typeof startTestApp>>;
let alice: TestUser;
let bob: TestUser;
const realNow = clock.now;

type Category = { id: number; kind: 'income' | 'expense'; name: string; color: string | null };
let aliceCats: Category[];
const cat = (name: string) => aliceCats.find((c) => c.name === name)!.id;

beforeAll(async () => {
  clock.now = () => new Date(NOW);
  db = await createTestDb();
  app = await startTestApp();
  alice = await app.signup('앨리스');
  bob = await app.signup('밥');
  aliceCats = (await app.as(alice).get('/money/categories')).body.categories;
}, 60_000);

afterAll(async () => {
  clock.now = realNow;
  await app.close();
  await db.end();
});

describe('가계부 카테고리', () => {
  it('가입하면 기본 카테고리가 만들어진다 (수입 2, 지출 4 + 고정 지출, 색 포함)', () => {
    expect(aliceCats.filter((c) => c.kind === 'income').map((c) => c.name)).toEqual(['용돈', '월급']);
    // 고정 지출 카테고리는 가계부를 처음 읽을 때 함께 만들어진다 (지울 수 없다)
    expect(aliceCats.filter((c) => c.kind === 'expense').map((c) => c.name)).toEqual(['식비', '교통비', '쇼핑', '카페', '고정 지출']);
    for (const c of aliceCats) expect(c.color).toMatch(/^#[0-9A-F]{6}$/);
  });

  it('추가·수정·삭제(soft)와 이름 중복 방지', async () => {
    const a = app.as(alice);
    const created = await a.post('/money/categories', { kind: 'expense', name: ' 구독 ' });
    expect(created.status).toBe(201);
    expect(created.body.category).toMatchObject({ kind: 'expense', name: '구독' });
    // 아직 쓰지 않은 팔레트 색이 자동 배정된다
    expect(aliceCats.map((c) => c.color)).not.toContain(created.body.category.color);

    expect((await a.post('/money/categories', { kind: 'expense', name: '구독' })).body.error.code).toBe('CATEGORY_EXISTS');
    // 종류가 다르면 같은 이름을 쓸 수 있다
    expect((await a.post('/money/categories', { kind: 'income', name: '구독' })).status).toBe(201);

    const id = created.body.category.id;
    const patched = await a.patch(`/money/categories/${id}`, { name: '정기결제', color: '#123abc' });
    expect(patched.body.category).toMatchObject({ name: '정기결제', color: '#123ABC' });
    expect((await a.patch(`/money/categories/${id}`, { name: '식비' })).status).toBe(409);

    expect((await a.del(`/money/categories/${id}`)).body).toEqual({ deleted: true });
    expect((await a.del(`/money/categories/${id}`)).status).toBe(404);
    const names = (await a.get('/money/categories')).body.categories.map((c: Category) => c.name);
    expect(names).not.toContain('정기결제');
    // 지운 이름은 다시 만들 수 있다
    expect((await a.post('/money/categories', { kind: 'expense', name: '정기결제' })).status).toBe(201);
  });

  it('입력 검증: 종류·이름·색', async () => {
    const a = app.as(alice);
    expect((await a.post('/money/categories', { kind: 'saving', name: 'x' })).status).toBe(400);
    expect((await a.post('/money/categories', { kind: 'expense', name: '   ' })).status).toBe(400);
    expect((await a.post('/money/categories', { kind: 'expense', name: 'x'.repeat(21) })).status).toBe(400);
    expect((await a.post('/money/categories', { kind: 'expense', name: '색', color: 'red' })).status).toBe(400);
    expect((await a.get('/money/categories')).body.categories.map((c: Category) => c.name)).not.toContain('색');
  });
});

describe('카테고리 순서', () => {
  const names = async (u: TestUser, kind = 'expense') => (await app.as(u).get('/money/categories')).body.categories.filter((c: Category & { is_fixed: boolean }) => c.kind === kind && !c.is_fixed).map((c: Category) => c.name);

  it('보낸 순서대로 앞에 놓인다. 보내지 않은 것은 원래 순서대로 뒤에 남고, 새 카테고리는 맨 뒤에 붙는다', async () => {
    const u = await app.signup('순서');
    const a = app.as(u);
    const list: Category[] = (await a.get('/money/categories')).body.categories.filter((c: Category) => c.kind === 'expense');
    const id = (n: string) => list.find((c) => c.name === n)!.id;
    expect(await names(u)).toEqual(['식비', '교통비', '쇼핑', '카페']);
    const r = await a.put('/money/categories/order', { kind: 'expense', ids: [id('카페'), id('식비')] });
    expect(r.status).toBe(200);
    expect(await names(u)).toEqual(['카페', '식비', '교통비', '쇼핑']);
    await a.post('/money/categories', { kind: 'expense', name: '의료' });
    expect((await names(u)).at(-1)).toBe('의료');
    expect(await names(u, 'income')).toEqual(['용돈', '월급']);
  });

  it('남의 카테고리·다른 종류·빈 목록은 받지 않고, 순서도 그대로다', async () => {
    const b = app.as(bob);
    const before = await names(alice);
    expect((await b.put('/money/categories/order', { kind: 'expense', ids: [cat('카페')] })).status).toBe(404);
    expect((await app.as(alice).put('/money/categories/order', { kind: 'income', ids: [cat('카페')] })).status).toBe(404);
    expect((await app.as(alice).put('/money/categories/order', { kind: 'expense', ids: [] })).status).toBe(400);
    expect(await names(alice)).toEqual(before);
  });
});

describe('기록 쓰기: 검증', () => {
  it('미래 날짜는 403, 오늘 23:59 KST 는 허용', async () => {
    const a = app.as(alice);
    const future = await a.post('/money/records', { kind: 'expense', category_id: cat('식비'), amount: 1000, occurred_at: kst('2026-11-21', '00:00') });
    expect(future.status).toBe(403);
    expect(future.body.error.code).toBe('FUTURE_DATE');

    const ok = await a.post('/money/records', { kind: 'expense', category_id: cat('식비'), amount: 1000, occurred_at: kst('2026-11-20', '23:59') });
    expect(ok.status).toBe(201);
    expect(ok.body.record).toMatchObject({ local_date: '2026-11-20', time_kst: '23:59', amount: 1000 });
    await a.del(`/money/records/${ok.body.record.id}`);
  });

  it('KST 날짜는 서버가 계산한다 (UTC 로는 전날이어도 KST 날짜로 저장)', async () => {
    const a = app.as(alice);
    // 2026-11-19T15:30:00Z = 11/20 00:30 KST
    const r = await a.post('/money/records', { kind: 'expense', category_id: cat('카페'), amount: 4500, occurred_at: '2026-11-19T15:30:00Z' });
    expect(r.body.record).toMatchObject({ local_date: '2026-11-20', time_kst: '00:30' });
    await a.del(`/money/records/${r.body.record.id}`);
  });

  it('카테고리의 종류와 기록의 종류가 다르면 400', async () => {
    const a = app.as(alice);
    const r = await a.post('/money/records', { kind: 'expense', category_id: cat('월급'), amount: 1000, occurred_at: kst('2026-11-20') });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('CATEGORY_KIND_MISMATCH');
    const r2 = await a.post('/money/records', { kind: 'income', category_id: cat('식비'), amount: 1000, occurred_at: kst('2026-11-20') });
    expect(r2.body.error.code).toBe('CATEGORY_KIND_MISMATCH');
  });

  it('금액은 0보다 큰 원 단위 정수만 받는다', async () => {
    const a = app.as(alice);
    const post = (amount: unknown) =>
      a.post('/money/records', { kind: 'expense', category_id: cat('식비'), amount, occurred_at: kst('2026-11-20') });
    for (const bad of [0, -500, 1200.5, '1200', null, 100_000_000_001]) {
      const r = await post(bad);
      expect(r.status, `amount=${String(bad)}`).toBe(400);
      expect(r.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect((await a.get('/money/records?month=2026-11')).body.count).toBe(0);
  });

  it('로그인하지 않으면 401', async () => {
    expect((await app.call('GET', '/money/records')).status).toBe(401);
    expect((await app.call('POST', '/money/records', { body: {} })).status).toBe(401);
  });
});

describe('소유권: 남의 데이터는 없는 것으로 취급', () => {
  it('남의 기록·카테고리를 읽거나 고치거나 지울 수 없다', async () => {
    const a = app.as(alice);
    const b = app.as(bob);
    const mine = (await a.post('/money/records', { kind: 'expense', category_id: cat('쇼핑'), amount: 32_000, memo: '양말', occurred_at: kst('2026-11-18') })).body.record;

    expect((await b.get('/money/records?month=2026-11')).body.records).toEqual([]);
    expect((await b.get('/money/records?q=양말')).body.records).toEqual([]);
    expect((await b.patch(`/money/records/${mine.id}`, { amount: 1 })).status).toBe(404);
    expect((await b.del(`/money/records/${mine.id}`)).status).toBe(404);
    expect((await b.patch(`/money/categories/${cat('쇼핑')}`, { name: '탈취' })).status).toBe(404);
    expect((await b.del(`/money/categories/${cat('쇼핑')}`)).status).toBe(404);

    // 남의 카테고리로 기록을 만들 수 없다
    const stolen = await b.post('/money/records', { kind: 'expense', category_id: cat('쇼핑'), amount: 1000, occurred_at: kst('2026-11-18') });
    expect(stolen.status).toBe(400);
    expect(stolen.body.error.code).toBe('INVALID_CATEGORY');
    // 자기 기록을 남의 카테고리로 옮길 수도 없다
    const bobCats: Category[] = (await b.get('/money/categories')).body.categories;
    const bobRecord = (await b.post('/money/records', { kind: 'expense', category_id: bobCats.find((c) => c.name === '식비')!.id, amount: 7000, occurred_at: kst('2026-11-18') })).body.record;
    expect((await b.patch(`/money/records/${bobRecord.id}`, { category_id: cat('쇼핑') })).body.error.code).toBe('INVALID_CATEGORY');

    // 앨리스의 데이터는 그대로다
    const after = (await a.get('/money/records?month=2026-11')).body;
    expect(after.records).toHaveLength(1);
    expect(after.records[0]).toMatchObject({ id: mine.id, amount: 32_000, memo: '양말' });
    await a.del(`/money/records/${mine.id}`);
  });
});

describe('합계는 정수로, 서버가 계산한다', () => {
  // 11월: 수입 3,000,000 + 50,000 / 지출 8,900 + 12,345 + 1,250 + 4,500 (11/20)
  // 10월: 수입 2,900,000 / 지출 20,000 (10/05) + 300,000 (10/25)
  const NOV = [
    ['income', '월급', 3_000_000, '2026-11-10', '월급'],
    ['income', '용돈', 50_000, '2026-11-15', null],
    ['expense', '식비', 8_900, '2026-11-15', '김치찌개'],
    ['expense', '식비', 12_345, '2026-11-15', '마트'],
    ['expense', '교통비', 1_250, '2026-11-16', null],
    ['expense', '카페', 4_500, '2026-11-20', '라떼'],
  ] as const;
  const OCT = [
    ['income', '월급', 2_900_000, '2026-10-10', null],
    ['expense', '식비', 20_000, '2026-10-05', null],
    ['expense', '쇼핑', 300_000, '2026-10-25', '코트'],
  ] as const;

  beforeAll(async () => {
    const a = app.as(alice);
    for (const [kind, name, amount, date, memo] of [...NOV, ...OCT]) {
      const r = await a.post('/money/records', { kind, category_id: cat(name), amount, memo, occurred_at: kst(date) });
      expect(r.status).toBe(201);
    }
  });

  it('월별 내역 합계 = 기록 금액의 합 (부동소수점 없음)', async () => {
    const r = (await app.as(alice).get('/money/records?month=2026-11')).body;
    expect(r.count).toBe(6);
    expect(r.totals).toEqual({ income: 3_050_000, expense: 26_995, balance: 3_023_005 });
    for (const v of Object.values(r.totals)) expect(Number.isInteger(v)).toBe(true);
    const fromList = r.records.reduce((a: number, x: { kind: string; amount: number }) => a + (x.kind === 'expense' ? x.amount : 0), 0);
    expect(fromList).toBe(r.totals.expense);
    // 최신순
    expect(r.records.map((x: { local_date: string }) => x.local_date)).toEqual(
      [...r.records.map((x: { local_date: string }) => x.local_date)].sort().reverse(),
    );
  });

  it('달력: 일별 합계, 전월 전체, 전월 같은 기간(1일~20일)', async () => {
    const c = (await app.as(alice).get('/money/calendar?month=2026-11')).body;
    expect(c.days).toEqual([
      { date: '2026-11-10', income: 3_000_000, expense: 0, count: 1 },
      { date: '2026-11-15', income: 50_000, expense: 21_245, count: 3 },
      { date: '2026-11-16', income: 0, expense: 1_250, count: 1 },
      { date: '2026-11-20', income: 0, expense: 4_500, count: 1 },
    ]);
    expect(c.totals).toEqual({ income: 3_050_000, expense: 26_995, balance: 3_023_005 });
    expect(c.prev).toEqual({ month: '2026-10', income: 2_900_000, expense: 320_000, balance: 2_580_000 });
    // 오늘이 20일이므로 10/25 지출(300,000)은 같은 기간 비교에서 빠진다
    expect(c.prev_same_period).toEqual({ income: 2_900_000, expense: 20_000, balance: 2_880_000, through: '2026-10-20' });

    const past = (await app.as(alice).get('/money/calendar?month=2026-10')).body;
    expect(past.totals).toEqual({ income: 2_900_000, expense: 320_000, balance: 2_580_000 });
    expect(past.prev_same_period).toBeNull();
    expect(past.prev).toEqual({ month: '2026-09', income: 0, expense: 0, balance: 0 });
  });

  it('통계: 기간 합계 · 누적 잔액 · 카테고리 비중', async () => {
    const s = (await app.as(alice).get('/money/stats?range=1w')).body;
    // 1주 = 11/14 ~ 11/20
    expect(s).toMatchObject({ range: '1w', from: '2026-11-14', to: '2026-11-20', bucket: 'day' });
    expect(s.totals).toEqual({ income: 50_000, expense: 26_995, balance: 23_005 });
    expect(s.series).toHaveLength(7);
    expect(s.series[1]).toEqual({ start: '2026-11-15', end: '2026-11-15', income: 50_000, expense: 21_245, balance: 28_755 });
    expect(s.series.at(-1).balance).toBe(s.totals.balance);
    expect(s.by_category.expense.map((c: { name: string; amount: number; share_pct: number }) => [c.name, c.amount, c.share_pct])).toEqual([
      ['식비', 21_245, 78.7],
      ['카페', 4_500, 16.7],
      ['교통비', 1_250, 4.6],
    ]);
    expect(s.by_category.income).toEqual([expect.objectContaining({ name: '용돈', amount: 50_000, share_pct: 100, count: 1 })]);

    const year = (await app.as(alice).get('/money/stats?range=1y')).body;
    expect(year.bucket).toBe('month');
    expect(year.totals).toEqual({ income: 5_950_000, expense: 346_995, balance: 5_603_005 });
    const oct = year.series.find((p: { start: string }) => p.start === '2026-10-01');
    expect(oct).toMatchObject({ end: '2026-10-31', income: 2_900_000, expense: 320_000 });
    expect((await app.as(alice).get('/money/stats?range=2y')).status).toBe(400);
  });

  it('검색: 메모 · 카테고리 이름 · 금액, 와일드카드 문자는 글자 그대로', async () => {
    const a = app.as(alice);
    const names = async (q: string) =>
      (await a.get(`/money/records?q=${encodeURIComponent(q)}`)).body.records.map((r: { memo: string | null; amount: number }) => r.memo ?? r.amount);
    expect(await names('라떼')).toEqual(['라떼']);
    expect((await names('식비')).map(String).sort()).toEqual(['20000', '김치찌개', '마트']);
    expect(await names('12,345')).toEqual(['마트']);
    expect(await names('%')).toEqual([]);
    expect(await names('_')).toEqual([]);
    // q 만 보내면 전체 기간, month 를 함께 보내면 그 달 안에서만
    expect((await a.get(`/money/records?q=${encodeURIComponent('월급')}`)).body.count).toBe(2);
    expect((await a.get(`/money/records?month=2026-10&q=${encodeURIComponent('월급')}`)).body.count).toBe(1);
    expect((await a.get(`/money/records?q=${'가'.repeat(51)}`)).status).toBe(400);
  });

  it('수정: 종류만 바꾸면 카테고리와 어긋나 400, 함께 바꾸면 반영되고 합계가 달라진다', async () => {
    const a = app.as(alice);
    const latte = (await a.get(`/money/records?q=${encodeURIComponent('라떼')}`)).body.records[0];
    expect((await a.patch(`/money/records/${latte.id}`, { kind: 'income' })).body.error.code).toBe('CATEGORY_KIND_MISMATCH');
    expect((await a.patch(`/money/records/${latte.id}`, { occurred_at: kst('2026-11-21') })).status).toBe(403);
    expect((await a.patch(`/money/records/${latte.id}`, {})).status).toBe(400);

    const moved = await a.patch(`/money/records/${latte.id}`, { amount: 5_000, memo: '', occurred_at: kst('2026-11-19', '09:10') });
    expect(moved.body).toMatchObject({ moved_from: '2026-11-20', record: { amount: 5_000, memo: null, local_date: '2026-11-19', time_kst: '09:10' } });
    expect((await a.get('/money/records?month=2026-11')).body.totals.expense).toBe(27_495);

    const flipped = await a.patch(`/money/records/${latte.id}`, { kind: 'income', category_id: cat('용돈') });
    expect(flipped.body.record).toMatchObject({ kind: 'income', category: { name: '용돈' } });
    expect((await a.get('/money/records?month=2026-11')).body.totals).toEqual({ income: 3_055_000, expense: 22_495, balance: 3_032_505 });
  });

  it('카테고리를 지워도 지난 기록에는 이름이 남고, 새 기록에는 쓸 수 없다', async () => {
    const a = app.as(alice);
    await a.del(`/money/categories/${cat('교통비')}`);
    const records = (await a.get('/money/records?month=2026-11')).body.records;
    const bus = records.find((r: { amount: number }) => r.amount === 1_250);
    expect(bus.category).toMatchObject({ name: '교통비', deleted: true });
    expect((await a.get('/money/records?month=2026-11')).body.totals.expense).toBe(22_495);

    const reuse = await a.post('/money/records', { kind: 'expense', category_id: cat('교통비'), amount: 1_500, occurred_at: kst('2026-11-20') });
    expect(reuse.body.error.code).toBe('INVALID_CATEGORY');
    // 이미 그 카테고리를 쓰던 기록은 금액만 고칠 수 있다
    expect((await a.patch(`/money/records/${bus.id}`, { amount: 1_350 })).body.record.amount).toBe(1_350);
  });
});

describe('홈 요약과 설정', () => {
  it('홈의 지출·수입 숫자가 가계부 화면의 숫자와 같다', async () => {
    const a = app.as(alice);
    await a.post('/money/records', { kind: 'expense', category_id: cat('식비'), amount: 9_900, occurred_at: kst('2026-11-20', '08:00') });
    const home = (await a.get('/home/today')).body;
    const month = (await a.get('/money/calendar?month=2026-11')).body;
    const todayRow = month.days.find((d: { date: string }) => d.date === '2026-11-20');
    expect(home.today).toBe('2026-11-20');
    expect(home.money).toEqual({
      today_income: todayRow.income,
      today_expense: todayRow.expense,
      month_income: month.totals.income,
      month_expense: month.totals.expense,
    });
    expect(home.money.today_expense).toBe(9_900);
  });

  it('가계부 공간을 끄면 홈에서 빠지고, 기록은 남는다', async () => {
    const a = app.as(alice);
    expect((await a.get('/me')).body.settings).toEqual({ money_enabled: true });
    expect((await a.put('/me/settings', { money_enabled: 'no' })).status).toBe(400);
    expect((await a.put('/me/settings', { money_enabled: false })).body).toEqual({ settings: { money_enabled: false } });
    const home = (await a.get('/home/today')).body;
    expect(home).toMatchObject({ money_enabled: false, money: null });
    expect((await a.get('/me')).body.settings).toEqual({ money_enabled: false });
    expect((await a.get('/money/records?month=2026-11')).body.count).toBeGreaterThan(0);
    await a.put('/me/settings', { money_enabled: true });
    // 다른 사용자의 설정에는 영향이 없다
    expect((await app.as(bob).get('/me')).body.settings).toEqual({ money_enabled: true });
  });
});

describe('회원 탈퇴', () => {
  it('가계부·운동 데이터까지 모두 삭제한다', async () => {
    const carol = await app.signup('캐럴');
    const c = app.as(carol);
    const cats: Category[] = (await c.get('/money/categories')).body.categories;
    await c.post('/money/records', { kind: 'expense', category_id: cats.find((x) => x.name === '식비')!.id, amount: 1000, occurred_at: kst('2026-11-20') });
    const tree = (await c.get('/workouts/categories')).body.categories;
    await c.post('/workouts/sessions', { exercise_id: tree[0].exercises[0].id, date: '2026-11-20', sets: [{ weight_kg: 40, reps: 10 }] });
    // 운동 타이머와 운동 정리도 개인 기록이다
    await c.post('/workouts/timer/start');
    expect((await c.post('/workouts/timer/stop')).status).toBe(400); // 잰 시간이 0초라 정리는 만들지 않는다 (타이머 행은 남는다)
    await query(db, `INSERT INTO workout_summaries (user_id, local_date, duration_sec, total_sets, volume_kg, kcal, kcal_rule, source) VALUES ($1, '2026-11-20', 600, 1, 400, 50, 50, 'rule')`, [carol.id]);
    const owned = async (table: string) => (await queryOne<{ n: number }>(db, `SELECT count(*) AS n FROM ${table} WHERE user_id = $1`, [carol.id]))?.n;
    expect(await owned('workout_timers')).toBe(1);
    expect(await owned('workout_summaries')).toBe(1);

    expect((await c.del('/me', { password: 'wrong-password1' })).status).toBe(400);
    expect((await c.del('/me', { password: 'maple-river-4821' })).status).toBe(204);

    for (const table of ['money.records', 'money.categories', 'workout_sessions', 'workout_timers', 'workout_summaries', 'exercises', 'workout_categories', 'daily_logs', 'legacy_imports']) {
      const row = await queryOne<{ n: number }>(db, `SELECT count(*) AS n FROM ${table} WHERE user_id = $1`, [carol.id]);
      expect(row?.n, table).toBe(0);
    }
    expect(await query(db, `SELECT 1 FROM workout_sets ws JOIN workout_sessions s ON s.id = ws.session_id WHERE s.user_id = $1`, [carol.id])).toEqual([]);
    expect((await c.get('/money/records')).status).toBe(401);
  });
});

describe('bucketSeries (순수 함수)', () => {
  it('주 단위는 월요일 시작, 기록이 없는 구간도 0 으로 채운다', () => {
    const s = bucketSeries(
      [
        { date: '2026-11-15', income: 0, expense: 1000, count: 1 }, // 일요일
        { date: '2026-11-16', income: 5000, expense: 0, count: 1 }, // 월요일
      ],
      '2026-11-11',
      '2026-11-24',
      'week',
    );
    expect(s).toEqual([
      { start: '2026-11-11', end: '2026-11-15', income: 0, expense: 1000, balance: -1000 },
      { start: '2026-11-16', end: '2026-11-22', income: 5000, expense: 0, balance: 4000 },
      { start: '2026-11-23', end: '2026-11-24', income: 0, expense: 0, balance: 4000 },
    ]);
  });
});
