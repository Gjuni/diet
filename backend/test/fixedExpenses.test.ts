import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clock } from '../src/lib/time.js';
import { pool, query } from '../src/db.js';
import { dueDateIn, linkFixedRecords } from '../src/services/fixedExpenses.js';
import { startTestApp, type TestUser } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

// 서버 시각: 2026-11-20 (금) 12:00 KST 에서 시작하고, 테스트가 날짜를 옮긴다
let now = new Date('2026-11-20T03:00:00Z');
const goTo = (date: string) => {
  now = new Date(`${date}T12:00:00+09:00`);
};
const realNow = clock.now;

let db: TestDb;
let app: Awaited<ReturnType<typeof startTestApp>>;
let alice: TestUser;

type Cat = { id: number; kind: string; name: string; is_fixed: boolean };
type Item = { id: number; name: string; amount: number; day: number };

const calendar = async (u: TestUser, month: string) => (await app.as(u).get(`/money/calendar?month=${month}`)).body as { totals: { expense: number }; days: Array<{ date: string; expense: number }>; fixed: Array<{ date: string; name: string }> };
/** 달력에 점이 찍히는 날: 'YYYY-MM-DD 이름' */
const dots = async (u: TestUser, month: string) => (await calendar(u, month)).fixed.map((f) => `${f.date} ${f.name}`);
const records = async (u: TestUser, month: string) =>
  ((await app.as(u).get(`/money/records?month=${month}`)).body.records as Array<{ id: number; amount: number; memo: string; local_date: string; fixed_id: number | null; category: { name: string } }>).map((r) => ({
    id: r.id,
    fixedId: r.fixed_id,
    line: `${r.local_date} ${r.memo} ${r.amount} [${r.category.name}]`,
  }));
const lines = async (u: TestUser, month: string, name?: string) => (await records(u, month)).map((r) => r.line).filter((l) => !name || l.includes(name));
const items = async (u: TestUser) => (await app.as(u).get('/money/fixed')).body.items as Item[];
const itemId = async (u: TestUser, name: string) => (await items(u)).find((i) => i.name === name)!.id;

beforeAll(async () => {
  clock.now = () => now;
  db = await createTestDb();
  app = await startTestApp();
  alice = await app.signup('앨리스');
}, 60_000);

afterAll(async () => {
  clock.now = realNow;
  await app.close();
  await db.end();
});

describe('고정 지출 카테고리', () => {
  it('카테고리 목록에 "고정 지출"이 하나 있고, 지울 수 없다 (다른 카테고리는 지울 수 있다)', async () => {
    const a = app.as(alice);
    const cats = (await a.get('/money/categories')).body.categories as Cat[];
    const fixed = cats.filter((c) => c.is_fixed);
    expect(fixed).toHaveLength(1);
    expect(fixed[0]).toMatchObject({ kind: 'expense', name: '고정 지출' });
    expect(cats.filter((c) => !c.is_fixed).map((c) => c.name)).toEqual(['식비', '교통비', '쇼핑', '카페', '용돈', '월급']);

    const del = await a.del(`/money/categories/${fixed[0]!.id}`);
    expect(del.status).toBe(409);
    expect(del.body.error.code).toBe('CATEGORY_PROTECTED');
    // 다시 읽어도 하나뿐이다
    expect(((await a.get('/money/categories')).body.categories as Cat[]).filter((c) => c.is_fixed)).toHaveLength(1);
    expect((await a.del(`/money/categories/${cats.find((c) => c.name === '카페')!.id}`)).status).toBe(200);
  });
});

describe('고정 지출: 매달 정해진 날에 지출로 기록된다', () => {
  it('그 달에 없는 날은 말일로 본다', () => {
    expect(dueDateIn('2026-11', 25)).toBe('2026-11-25');
    expect(dueDateIn('2026-11', 31)).toBe('2026-11-30');
    expect(dueDateIn('2027-02', 30)).toBe('2027-02-28');
    expect(dueDateIn('2028-02', 31)).toBe('2028-02-29');
  });

  it('아직 오지 않은 날은 달력에 점만 있고 합계에는 없다. 이번 달의 그날이 이미 지났으면 그날 날짜로, 오늘이면 오늘 바로 기록된다', async () => {
    const a = app.as(alice);
    const rent = await a.post('/money/fixed', { name: '월세', amount: 500_000, day: 25 });
    expect(rent.status).toBe(201);
    expect(rent.body.item).toEqual({ id: rent.body.item.id, name: '월세', amount: 500_000, day: 25 });

    let cal = await calendar(alice, '2026-11');
    expect(cal.totals.expense).toBe(0);
    expect(cal.fixed).toEqual([{ date: '2026-11-25', name: '월세' }]);
    expect(await lines(alice, '2026-11')).toEqual([]);

    // 이번 달 10일은 이미 지났다 → 10일 날짜의 지출로 바로 들어간다 (같은 날 이미 한 번 읽은 뒤에 등록해도 반영된다)
    const phone = await a.post('/money/fixed', { name: '통신비', amount: 55_000, day: 10 });
    cal = await calendar(alice, '2026-11');
    expect(cal.totals.expense).toBe(55_000);
    expect(cal.fixed).toEqual([
      { date: '2026-11-10', name: '통신비' },
      { date: '2026-11-25', name: '월세' },
    ]);
    const first = await records(alice, '2026-11');
    expect(first.map((r) => r.line)).toEqual(['2026-11-10 통신비 55000 [고정 지출]']);
    // 기록에는 어느 고정 지출에서 나왔는지가 붙는다
    expect(first[0]!.fixedId).toBe(phone.body.item.id);

    // 오늘(20일)이 날짜인 것은 등록하자마자 지출로 들어간다
    expect((await a.post('/money/fixed', { name: '구독', amount: 17_000, day: 20 })).status).toBe(201);
    cal = await calendar(alice, '2026-11');
    expect(cal.totals.expense).toBe(72_000);
    expect(cal.days).toEqual([expect.objectContaining({ date: '2026-11-10', expense: 55_000 }), expect.objectContaining({ date: '2026-11-20', expense: 17_000 })]);
    expect(cal.fixed).toEqual([
      { date: '2026-11-10', name: '통신비' },
      { date: '2026-11-20', name: '구독' },
      { date: '2026-11-25', name: '월세' },
    ]);
    expect(await lines(alice, '2026-11')).toEqual(['2026-11-20 구독 17000 [고정 지출]', '2026-11-10 통신비 55000 [고정 지출]']);
    expect((await items(alice)).map((i) => [i.name, i.day])).toEqual([['통신비', 10], ['구독', 20], ['월세', 25]]);
  });

  it('그날이 되면 합계에서 빠진다. 여러 번 읽어도 한 번만 기록된다', async () => {
    const a = app.as(alice);
    goTo('2026-11-24');
    expect((await calendar(alice, '2026-11')).totals.expense).toBe(72_000);

    goTo('2026-11-25');
    expect((await a.get('/home/today')).body.money).toMatchObject({ today_expense: 500_000, month_expense: 572_000 });
    for (let i = 0; i < 3; i++) expect((await calendar(alice, '2026-11')).totals.expense).toBe(572_000);
    await a.get('/money/stats?range=1m');
    expect(await lines(alice, '2026-11')).toEqual(['2026-11-25 월세 500000 [고정 지출]', '2026-11-20 구독 17000 [고정 지출]', '2026-11-10 통신비 55000 [고정 지출]']);
    // 기록된 뒤에도 그날의 점은 그대로 있다
    expect(await dots(alice, '2026-11')).toEqual(['2026-11-10 통신비', '2026-11-20 구독', '2026-11-25 월세']);
  });

  it('다음 달: 날짜가 된 것만 기록되고, 그 기록을 지워도 다시 만들지 않는다. 금액을 고치면 다음 기록부터 바뀐다', async () => {
    const a = app.as(alice);
    goTo('2026-12-10');
    expect((await calendar(alice, '2026-12')).totals.expense).toBe(55_000);
    expect(await dots(alice, '2026-12')).toEqual(['2026-12-10 통신비', '2026-12-20 구독', '2026-12-25 월세']);

    const made = await records(alice, '2026-12');
    expect(made.map((r) => r.line)).toEqual(['2026-12-10 통신비 55000 [고정 지출]']);
    expect((await a.del(`/money/records/${made[0]!.id}`)).status).toBe(200);
    expect((await calendar(alice, '2026-12')).totals.expense).toBe(0);
    expect(await lines(alice, '2026-12')).toEqual([]);

    expect((await a.patch(`/money/fixed/${await itemId(alice, '월세')}`, { amount: 550_000 })).body.item).toMatchObject({ amount: 550_000, day: 25 });
    goTo('2026-12-25');
    expect(await lines(alice, '2026-12')).toEqual(['2026-12-25 월세 550000 [고정 지출]', '2026-12-20 구독 17000 [고정 지출]']);
    // 지난달 기록은 그대로다
    expect(await lines(alice, '2026-11', '월세')).toEqual(['2026-11-25 월세 500000 [고정 지출]']);
  });

  it('31일로 등록하면 짧은 달에는 말일에 기록된다. 오래 열지 않아도 밀린 달이 채워진다', async () => {
    const a = app.as(alice);
    const saving = await a.post('/money/fixed', { name: '적금', amount: 100_000, day: 31 });
    expect(await dots(alice, '2026-12')).toContain('2026-12-31 적금');

    goTo('2027-02-28'); // 두 달 넘게 열지 않았다
    await calendar(alice, '2027-02');
    expect(await lines(alice, '2026-12', '적금')).toEqual(['2026-12-31 적금 100000 [고정 지출]']);
    expect(await lines(alice, '2027-01', '적금')).toEqual(['2027-01-31 적금 100000 [고정 지출]']);
    expect(await lines(alice, '2027-02', '적금')).toEqual(['2027-02-28 적금 100000 [고정 지출]']);

    // 지우면 앞으로 만들지 않고, 이미 만든 기록은 남는다
    expect((await a.del(`/money/fixed/${saving.body.item.id}`)).status).toBe(200);
    goTo('2027-03-31');
    expect(await lines(alice, '2027-03', '적금')).toEqual([]);
    expect(await lines(alice, '2027-02', '적금')).toHaveLength(1);
    expect((await dots(alice, '2027-03')).some((d) => d.includes('적금'))).toBe(false);
  });

  it('날짜를 바꿔도 이미 기록한 달의 점은 기록한 날에 그대로 있고, 그 달에 두 번 빠지지 않는다', async () => {
    const a = app.as(alice);
    // 2027-03-31 현재: 통신비(10일)는 3월 10일에 이미 기록됐다
    expect(await dots(alice, '2027-03')).toContain('2027-03-10 통신비');
    expect((await a.patch(`/money/fixed/${await itemId(alice, '통신비')}`, { day: 28 })).body.item).toMatchObject({ day: 28 });
    expect((await dots(alice, '2027-03')).filter((d) => d.includes('통신비'))).toEqual(['2027-03-10 통신비']);
    expect(await lines(alice, '2027-03', '통신비')).toEqual(['2027-03-10 통신비 55000 [고정 지출]']);
    // 다음 달부터는 바꾼 날짜에
    goTo('2027-04-27');
    expect(await dots(alice, '2027-04')).toContain('2027-04-28 통신비');
    expect(await lines(alice, '2027-04', '통신비')).toEqual([]);
    goTo('2027-04-28');
    expect(await lines(alice, '2027-04', '통신비')).toEqual(['2027-04-28 통신비 55000 [고정 지출]']);
  });

  it('카테고리는 지울 수 없어도 그 안의 목록과 기록은 모두 지울 수 있다', async () => {
    const a = app.as(alice);
    const fixedCat = ((await a.get('/money/categories')).body.categories as Cat[]).find((c) => c.is_fixed)!;
    const list = await items(alice);
    expect(list.map((i) => i.name).sort()).toEqual(['구독', '월세', '통신비']);
    for (const it of list) expect((await a.del(`/money/fixed/${it.id}`)).status).toBe(200);
    expect(await items(alice)).toEqual([]);
    // 목록을 다 지워도 카테고리는 남아 있고, 여전히 지울 수 없다
    expect((await a.del(`/money/categories/${fixedCat.id}`)).status).toBe(409);
    // 이 카테고리로 남은 지출 기록도 하나씩 지울 수 있다
    const april = await records(alice, '2027-04');
    expect(april.length).toBeGreaterThan(0);
    for (const r of april) expect((await a.del(`/money/records/${r.id}`)).status).toBe(200);
    expect(await lines(alice, '2027-04')).toEqual([]);
    // 목록이 없으면 달이 바뀌어도 아무것도 만들지 않는다
    goTo('2027-05-31');
    expect(await dots(alice, '2027-05')).toEqual([]);
    expect(await lines(alice, '2027-05')).toEqual([]);
  });

  it('"고정 지출" 카테고리는 직접 고를 수 없다. 고정 지출에서 나온 기록의 카테고리를 바꾸면 보통 지출이 된다', async () => {
    const a = app.as(alice);
    const cats = (await a.get('/money/categories')).body.categories as Cat[];
    const fixedCat = cats.find((c) => c.is_fixed)!;
    const food = cats.find((c) => c.name === '식비')!;
    const at = '2027-05-31T03:00:00Z';

    // 새 기록에 고정 지출 카테고리를 넣을 수 없다
    const direct = await a.post('/money/records', { kind: 'expense', category_id: fixedCat.id, amount: 1000, occurred_at: at });
    expect(direct.status).toBe(400);
    expect(direct.body.error.code).toBe('FIXED_CATEGORY');
    // 보통 기록을 고정 지출 카테고리로 옮길 수도 없다
    const plain = (await a.post('/money/records', { kind: 'expense', category_id: food.id, amount: 8000, memo: '점심', occurred_at: at })).body.record as { id: number; fixed_id: number | null };
    expect(plain.fixed_id).toBeNull();
    expect((await a.patch(`/money/records/${plain.id}`, { category_id: fixedCat.id })).body.error.code).toBe('FIXED_CATEGORY');

    // 고정 지출에서 나온 기록: 금액만 고치면 고정 지출 기록 그대로다
    const gym = (await a.post('/money/fixed', { name: '헬스장', amount: 60_000, day: 31 })).body.item as Item;
    const made = (await records(alice, '2027-05')).find((r) => r.line.includes('헬스장'))!;
    expect(made.fixedId).toBe(gym.id);
    const edited = await a.patch(`/money/records/${made.id}`, { amount: 66_000 });
    expect(edited.body.record).toMatchObject({ amount: 66_000, fixed_id: gym.id, category: { name: '고정 지출' } });
    // 카테고리를 바꾸면 보통 지출이 되고, 고정 지출 항목은 그대로 남는다
    const moved = await a.patch(`/money/records/${made.id}`, { category_id: food.id });
    expect(moved.body.record).toMatchObject({ fixed_id: null, category: { name: '식비' } });
    expect((await items(alice)).map((i) => i.name)).toEqual(['헬스장']);
    // 그 달에 다시 만들지는 않는다
    expect(await lines(alice, '2027-05', '헬스장')).toEqual(['2027-05-31 헬스장 66000 [식비]']);
    await a.del(`/money/records/${made.id}`);
    await a.del(`/money/records/${plain.id}`);
  });

  it('기록을 지울 때 고정 지출도 함께 지울 수 있다 (지난 달의 기록은 남는다)', async () => {
    const a = app.as(alice);
    // 2027-05-31 현재 '헬스장'(31일)이 있다. 다음 달에도 기록된다
    goTo('2027-06-30');
    const june = (await records(alice, '2027-06')).find((r) => r.line.includes('헬스장'))!;
    expect(june.line).toBe('2027-06-30 헬스장 60000 [고정 지출]');
    // 기록만 지우면 고정 지출은 남는다
    const only = await a.del(`/money/records/${june.id}`);
    expect(only.body).toEqual({ deleted: true, fixed_deleted: false });
    expect((await items(alice)).map((i) => i.name)).toEqual(['헬스장']);

    goTo('2027-07-31');
    const july = (await records(alice, '2027-07')).find((r) => r.line.includes('헬스장'))!;
    const both = await a.del(`/money/records/${july.id}?fixed=1`);
    expect(both.body).toEqual({ deleted: true, fixed_deleted: true });
    expect(await items(alice)).toEqual([]);
    expect(await dots(alice, '2027-07')).toEqual([]);
    goTo('2027-08-31');
    expect(await lines(alice, '2027-08')).toEqual([]);
    // 보통 기록에 ?fixed=1 을 붙여도 기록만 지워진다
    const cats = (await a.get('/money/categories')).body.categories as Cat[];
    const plain = (await a.post('/money/records', { kind: 'expense', category_id: cats.find((c) => c.name === '식비')!.id, amount: 5000, occurred_at: '2027-08-31T03:00:00Z' })).body.record as { id: number };
    expect((await a.del(`/money/records/${plain.id}?fixed=1`)).body).toEqual({ deleted: true, fixed_deleted: false });
    goTo('2027-05-31');
  });

  it('날짜를 이번 달의 지난 날로 고치면, 아직 기록하지 않은 달이면 그날 날짜로 바로 기록된다', async () => {
    const a = app.as(alice);
    goTo('2027-09-10');
    const water = (await a.post('/money/fixed', { name: '수도', amount: 20_000, day: 25 })).body.item as Item;
    expect(await lines(alice, '2027-09', '수도')).toEqual([]);
    await a.patch(`/money/fixed/${water.id}`, { day: 5 });
    expect(await lines(alice, '2027-09', '수도')).toEqual(['2027-09-05 수도 20000 [고정 지출]']);
    expect((await a.del(`/money/fixed/${water.id}`)).status).toBe(200);
    for (const r of await records(alice, '2027-09')) await a.del(`/money/records/${r.id}`);
    goTo('2027-05-31');
  });

  it('표시(fixed_id)가 생기기 전에 만들어진 기록에도 표시를 붙인다. 지출명·금액을 고친 기록은 건드리지 않는다', async () => {
    const a = app.as(alice);
    goTo('2027-10-20');
    const net = (await a.post('/money/fixed', { name: '인터넷', amount: 33_000, day: 20 })).body.item as Item;
    const tv = (await a.post('/money/fixed', { name: 'TV', amount: 11_000, day: 20 })).body.item as Item;
    const made = await records(alice, '2027-10');
    expect(made.map((r) => r.fixedId).sort()).toEqual([net.id, tv.id].sort());
    // 예전 버전이 만든 기록처럼 표시를 지운다. TV 기록은 그 뒤에 사용자가 금액을 고쳤다
    await query(pool, `UPDATE money.records SET fixed_id = NULL WHERE id = ANY($1::bigint[])`, [made.map((r) => r.id)]);
    await a.patch(`/money/records/${made.find((r) => r.line.includes('TV'))!.id}`, { amount: 12_000 });

    expect(await linkFixedRecords(pool)).toBe(1);
    const linked = await records(alice, '2027-10');
    expect(linked.find((r) => r.line.includes('인터넷'))!.fixedId).toBe(net.id);
    expect(linked.find((r) => r.line.includes('TV'))!.fixedId).toBeNull();
    // 다시 돌려도 더 바뀌지 않는다
    expect(await linkFixedRecords(pool)).toBe(0);
    for (const it of [net, tv]) await a.del(`/money/fixed/${it.id}`);
    for (const r of linked) await a.del(`/money/records/${r.id}`);
    goTo('2027-05-31');
  });

  it('잘못된 값은 받지 않고, 남의 고정 지출은 볼 수도 고칠 수도 없다', async () => {
    const a = app.as(alice);
    for (const body of [{ name: '', amount: 1000, day: 1 }, { name: '가', amount: 0, day: 1 }, { name: '가', amount: 1000, day: 0 }, { name: '가', amount: 1000, day: 32 }, { name: '가', amount: 10.5, day: 3 }]) {
      expect((await a.post('/money/fixed', body)).status).toBe(400);
    }
    const mine = (await a.post('/money/fixed', { name: '보험', amount: 30_000, day: 31 })).body.item as Item;
    const bob = await app.signup('밥');
    expect(await items(bob)).toEqual([]);
    expect((await app.as(bob).patch(`/money/fixed/${mine.id}`, { amount: 1 })).status).toBe(404);
    expect((await app.as(bob).del(`/money/fixed/${mine.id}`)).status).toBe(404);
    expect(await dots(bob, '2027-05')).toEqual([]);
    expect(await items(alice)).toEqual([mine]);
  });
});
