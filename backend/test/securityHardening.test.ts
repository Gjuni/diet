import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { query, queryOne } from '../src/db.js';
import { HttpError } from '../src/lib/errors.js';
import { hashPassword } from '../src/lib/password.js';
import { cleanup } from '../src/jobs/scheduler.js';
import { login, loginThrottle } from '../src/services/authService.js';
import { startTestApp, type TestUser } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

const PASSWORD = 'maple-river-4821';
const mutable = config as unknown as { signupRequiresApproval: boolean; signupPendingLimit: number };
const from = (ip: string) => ({ ip, userAgent: 'test' });
const status = async (p: Promise<unknown>) => p.then(() => 200, (e: unknown) => (e instanceof HttpError ? e.status : 500));

let db: TestDb;
let app: Awaited<ReturnType<typeof startTestApp>>;
let alice: TestUser;
const realSleep = loginThrottle.sleep;

beforeAll(async () => {
  db = await createTestDb();
  app = await startTestApp();
  alice = await app.signup('앨리스');
}, 60_000);

afterEach(() => {
  loginThrottle.sleep = realSleep;
  mutable.signupRequiresApproval = false;
  mutable.signupPendingLimit = 200;
});

afterAll(async () => {
  await app.close();
  await db.end();
});

describe('로그인 잠금은 틀린 쪽의 접속 IP 에만 걸린다', () => {
  const ATTACKER = '198.51.100.23';
  const OWNER = '203.0.113.5';

  it('남이 틀린 비밀번호를 다섯 번 넣어도 계정 주인은 자기 자리에서 로그인할 수 있다', async () => {
    for (let i = 0; i < 4; i++) expect(await status(login({ email: alice.email, password: 'wrong-guess-000' }, from(ATTACKER)))).toBe(401);
    expect(await status(login({ email: alice.email, password: 'wrong-guess-000' }, from(ATTACKER)))).toBe(423);
    // 그 IP 에서는 맞는 비밀번호도 받지 않는다 (지금까지와 같다)
    expect(await status(login({ email: alice.email, password: PASSWORD }, from(ATTACKER)))).toBe(423);
    // 주인은 잠기지 않았다
    const mine = await login({ email: alice.email, password: PASSWORD }, from(OWNER));
    expect(mine.kind).toBe('session');
    // 주인이 로그인해도 공격자의 잠금은 풀리지 않는다
    expect(await status(login({ email: alice.email, password: PASSWORD }, from(ATTACKER)))).toBe(423);
  });

  it('주인이 한두 번 틀린 것은 로그인에 성공하면 지워진다 (다른 IP 의 실패와 섞이지 않는다)', async () => {
    expect(await status(login({ email: alice.email, password: 'oops-typo-111' }, from(OWNER)))).toBe(401);
    expect((await login({ email: alice.email, password: PASSWORD }, from(OWNER))).kind).toBe('session');
    const rows = await query<{ ip: string }>(db, `SELECT ip FROM login_failures WHERE user_id = $1`, [alice.id]);
    expect(rows.map((r) => r.ip)).toEqual([ATTACKER]);
  });

  it('여러 IP 에서 대입하면(1시간 30회 초과) 계정을 잠그지 않고 응답만 늦춘다', async () => {
    const sleep = vi.fn(async () => undefined);
    loginThrottle.sleep = sleep;
    expect((await login({ email: alice.email, password: PASSWORD }, from(OWNER))).kind).toBe('session');
    expect(sleep).not.toHaveBeenCalled();
    for (let i = 0; i < 8; i++) {
      await query(db, `INSERT INTO login_failures (user_id, ip, count, window_start) VALUES ($1, $2, 5, now())`, [alice.id, `192.0.2.${i + 1}`]);
    }
    // 실패 45회(공격자 5 + 40) → (45 − 30) × 250ms = 3.75초. 늦어질 뿐, 주인은 로그인된다
    expect((await login({ email: alice.email, password: PASSWORD }, from(OWNER))).kind).toBe('session');
    expect(sleep).toHaveBeenCalledWith(3_750);
    await query(db, `INSERT INTO login_failures (user_id, ip, count, window_start) VALUES ($1, '192.0.2.99', 400, now())`, [alice.id]);
    await login({ email: alice.email, password: PASSWORD }, from(OWNER));
    expect(sleep).toHaveBeenLastCalledWith(5_000); // 5초를 넘기지 않는다
    await query(db, `DELETE FROM login_failures WHERE ip LIKE '192.0.2.%'`);
  });
});

describe('비밀번호 정책', () => {
  it('가입·변경에서 약한 비밀번호는 받지 않는다 (10자 미만, 흔한 것, 이메일·닉네임이 들어간 것)', async () => {
    const signup = (password: string, nickname = '새사람') => app.call('POST', '/auth/signup', { body: { email: `kimminsu${crypto.randomBytes(3).toString('hex')}@example.com`, password, nickname } });
    for (const weak of ['abcd1234', 'password2026!', '1q2w3e4r5t']) expect((await signup(weak)).body.error.code).toBe('WEAK_PASSWORD');
    expect((await signup('나는짠돌이대장이다99', '짠돌이대장')).body.error.message).toContain('이메일이나 닉네임');
    expect((await signup('겨울바다에서먹은붕어빵')).status).toBe(201);
    const changed = await app.as(alice).post('/auth/password/change', { current_password: PASSWORD, new_password: 'qwerty123456' });
    expect(changed.body.error.code).toBe('WEAK_PASSWORD');
  });

  it('정책을 강화하기 전에 만든 약한 비밀번호로도 로그인은 되고, 바꾸라는 표시가 함께 온다', async () => {
    const old = await app.signup('옛사람');
    const pw = await hashPassword('abcd1234', config.passwordIterations);
    await query(db, `UPDATE users SET password_hash = $2, password_salt = $3, password_algo = $4, password_iterations = $5 WHERE id = $1`, [old.id, pw.hash, pw.salt, pw.algo, pw.iterations]);
    const weak = await app.call('POST', '/auth/login', { body: { email: old.email, password: 'abcd1234' } });
    expect(weak.status).toBe(200);
    expect(weak.body).toMatchObject({ password_change_recommended: true, access_token: expect.any(String) });
    const strong = await app.call('POST', '/auth/login', { body: { email: alice.email, password: PASSWORD } });
    expect(strong.body).not.toHaveProperty('password_change_recommended');
  });
});

describe('승인 대기 계정', () => {
  const request = (n: number) => app.call('POST', '/auth/signup', { body: { email: `pending${n}-${crypto.randomBytes(3).toString('hex')}@example.com`, password: PASSWORD, nickname: `대기${n}` } });
  const pendingCount = async () => (await queryOne<{ n: number }>(db, `SELECT count(*)::int AS n FROM users WHERE status = 'pending'`))!.n;

  it('쌓인 수가 상한에 닿으면 가입을 받지 않는다 (이메일 가입 여부는 드러나지 않는다)', async () => {
    mutable.signupRequiresApproval = true;
    mutable.signupPendingLimit = 2;
    expect((await request(1)).status).toBe(201);
    expect((await request(2)).status).toBe(201);
    const third = await request(3);
    expect(third.status).toBe(503);
    expect(third.body.error.code).toBe('SIGNUP_PAUSED');
    expect(await pendingCount()).toBe(2);
  });

  it('7일 넘게 승인되지 않은 가입 요청은 일일 정리에서 지운다. 승인된 계정은 건드리지 않는다', async () => {
    const before = await pendingCount();
    await query(db, `UPDATE users SET created_at = now() - interval '8 days' WHERE id = (SELECT id FROM users WHERE status = 'pending' ORDER BY created_at LIMIT 1)`);
    await query(db, `UPDATE users SET created_at = now() - interval '30 days' WHERE id = $1`, [alice.id]);
    await cleanup();
    expect(await pendingCount()).toBe(before - 1);
    expect((await app.as(alice).get('/me')).status).toBe(200);
  });
});

describe('일일 정리: 쓰지 않는 분석 데이터는 들고 있지 않는다', () => {
  const insertJob = async (age: string, result: unknown) => {
    const id = crypto.randomUUID();
    await query(
      db,
      `INSERT INTO food_analysis_jobs (id, user_id, local_date, status, image_sha256, image_bytes, image_mime, result, attempts, image_purged_at, finished_at, expires_at, created_at)
       VALUES ($1, $2, current_date, 'succeeded', $3, 1000, 'image/jpeg', $4, 1, now(), now(), now() - $5::interval + interval '5 minutes', now() - $5::interval)`,
      [id, alice.id, crypto.randomBytes(32).toString('hex'), JSON.stringify(result), age],
    );
    return id;
  };

  it('저장하지 않은 분석 결과는 하루 뒤 비우고(집계용 행은 남는다), 음식에 붙여 둔 AI 원본은 30일 뒤 비운다', async () => {
    const fresh = await insertJob('2 hours', { is_food: true, items: [] });
    const old = await insertJob('25 hours', { is_food: true, items: [] });
    const meal = await app.as(alice).post('/meals', { eaten_at: new Date().toISOString(), source: 'manual', items: [{ name: '쌀밥', category: '한식', grams: 200, per_100g: { carbs: 30, protein: 3, fat: 0.5 } }] });
    const itemId = meal.body.meal.items[0].id as string;
    const other = await app.as(alice).post('/meals', { eaten_at: new Date(Date.now() - 3_600_000).toISOString(), source: 'manual', items: [{ name: '김치', category: '한식', grams: 50, per_100g: { carbs: 4, protein: 2, fat: 0.5 } }] });
    const recentId = other.body.meal.items[0].id as string;
    await query(db, `UPDATE meal_items SET ai_raw = '{"name":"쌀밥"}'::jsonb, created_at = now() - interval '31 days' WHERE id = $1`, [itemId]);
    await query(db, `UPDATE meal_items SET ai_raw = '{"name":"김치"}'::jsonb WHERE id = $1`, [recentId]);

    await cleanup();
    const jobs = await query<{ id: string; result: unknown; attempts: number }>(db, `SELECT id, result, attempts FROM food_analysis_jobs WHERE id IN ($1, $2)`, [fresh, old]);
    expect(jobs.find((j) => j.id === fresh)!.result).not.toBeNull();
    expect(jobs.find((j) => j.id === old)).toMatchObject({ result: null, attempts: 1 });
    const raws = await query<{ id: string; ai_raw: unknown }>(db, `SELECT id, ai_raw FROM meal_items WHERE id IN ($1, $2)`, [itemId, recentId]);
    expect(raws.find((r) => r.id === itemId)!.ai_raw).toBeNull();
    expect(raws.find((r) => r.id === recentId)!.ai_raw).toEqual({ name: '김치' });
  });
});
