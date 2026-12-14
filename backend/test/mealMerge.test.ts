import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clock } from '../src/lib/time.js';
import { startTestApp, type TestUser } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

// 서버 시각: 2026-11-20 (금) 21:00 KST
const now = new Date('2026-11-20T12:00:00Z');
const realNow = clock.now;
const DATE = '2026-11-20';
/** KST 시각 → ISO */
const at = (time: string, date = DATE) => `${date}T${time}:00+09:00`;

let db: TestDb;
let app: Awaited<ReturnType<typeof startTestApp>>;
let alice: TestUser;

type Meal = { id: string; time_kst: string; meal_slot: string; items: Array<{ name: string }>; totals: { kcal: number } };
const food = (name: string, grams = 100) => ({ name, category: '한식', grams, per_100g: { carbs: 20, protein: 5, fat: 2 } });
const add = (u: TestUser, time: string, slot: string, names: string[], date = DATE) =>
  app.as(u).post('/meals', { eaten_at: at(time, date), meal_slot: slot, source: 'manual', items: names.map((n) => food(n)) });
const day = async (u: TestUser, date = DATE) => (await app.as(u).get(`/days/${date}`)).body as { meals: Meal[]; totals: { kcal: number } };
/** '17:36 dinner: 김밥, 라면' */
const cards = async (u: TestUser, date = DATE) => (await day(u, date)).meals.map((m) => `${m.time_kst} ${m.meal_slot}: ${m.items.map((i) => i.name).join(', ')}`);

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

describe('식사: 같은 시각이면 한 칸으로 합친다', () => {
  it('시각을 다른 식사와 같게 고치면 그 칸에 합쳐진다 (음식은 뒤에 붙고, 합계는 그대로, 원래 칸은 없어진다)', async () => {
    const a = app.as(alice);
    const early = (await add(alice, '17:36', 'dinner', ['김밥'])).body.meal as Meal;
    const late = (await add(alice, '19:00', 'snack', ['라면', '만두'])).body.meal as Meal;
    const before = await day(alice);
    expect(await cards(alice)).toEqual(['17:36 dinner: 김밥', '19:00 snack: 라면, 만두']);

    const res = await a.patch(`/meals/${late.id}`, { eaten_at: at('17:36') });
    expect(res.status).toBe(200);
    expect(res.body.merged_into).toBe(early.id);
    expect(res.body.meal.id).toBe(early.id);
    expect((res.body.meal as Meal).items.map((i) => i.name)).toEqual(['김밥', '라면', '만두']);
    // 끼니 구분은 원래 그 시각에 있던 칸의 것
    expect(await cards(alice)).toEqual(['17:36 dinner: 김밥, 라면, 만두']);
    expect((await day(alice)).totals.kcal).toBe(before.totals.kcal);
    // 없어진 칸은 더 고칠 수 없다
    expect((await a.patch(`/meals/${late.id}`, { meal_slot: 'lunch' })).status).toBe(404);
  });

  it('시각이 다르면 합치지 않는다. 끼니 구분만 고칠 때도 합치지 않는다', async () => {
    const a = app.as(alice);
    const other = (await add(alice, '12:10', 'lunch', ['비빔밥'])).body.meal as Meal;
    const moved = await a.patch(`/meals/${other.id}`, { eaten_at: at('17:35') });
    expect(moved.body.merged_into).toBeNull();
    expect(await cards(alice)).toEqual(['17:35 dinner: 비빔밥', '17:36 dinner: 김밥, 라면, 만두']);
    expect((await a.patch(`/meals/${other.id}`, { meal_slot: 'snack' })).body.merged_into).toBeNull();
    expect(await cards(alice)).toEqual(['17:35 snack: 비빔밥', '17:36 dinner: 김밥, 라면, 만두']);
  });

  it('새로 저장하는 식사도 같은 시각의 칸이 있으면 그 칸에 붙는다', async () => {
    const res = await add(alice, '17:36', 'snack', ['과일']);
    expect(res.status).toBe(201);
    expect(res.body.merged).toBe(true);
    expect((res.body.meal as Meal).items.map((i) => i.name)).toEqual(['김밥', '라면', '만두', '과일']);
    expect(await cards(alice)).toEqual(['17:35 snack: 비빔밥', '17:36 dinner: 김밥, 라면, 만두, 과일']);
    // 시각이 다른 새 식사는 새 칸
    expect((await add(alice, '08:00', 'breakfast', ['토스트'])).body.merged).toBe(false);
    expect(await cards(alice)).toHaveLength(3);
  });

  it('다른 날의 같은 시각, 다른 사람의 같은 시각과는 합치지 않는다', async () => {
    const bob = await app.signup('밥');
    expect((await add(bob, '17:36', 'dinner', ['피자'])).body.merged).toBe(false);
    expect((await add(alice, '17:36', 'dinner', ['죽'], '2026-11-19')).body.merged).toBe(false);
    expect(await cards(bob)).toEqual(['17:36 dinner: 피자']);
    expect(await cards(alice, '2026-11-19')).toEqual(['17:36 dinner: 죽']);
    expect((await cards(alice)).find((c) => c.startsWith('17:36'))).toBe('17:36 dinner: 김밥, 라면, 만두, 과일');
    // 날짜를 넘겨 같은 시각의 칸으로 옮겨도 합쳐진다 (어제 17:36 → 오늘 17:36)
    const y = (await day(alice, '2026-11-19')).meals[0]!;
    const res = await app.as(alice).patch(`/meals/${y.id}`, { eaten_at: at('17:36') });
    expect(res.body).toMatchObject({ moved_from: '2026-11-19' });
    expect(res.body.merged_into).not.toBeNull();
    expect(await cards(alice, '2026-11-19')).toEqual([]);
    expect((await cards(alice)).find((c) => c.startsWith('17:36'))).toBe('17:36 dinner: 김밥, 라면, 만두, 과일, 죽');
  });
});
