import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { pool, query, queryOne } from '../src/db.js';
import { formatStoredPassword, hashPassword, parseStoredPassword, verifyPassword } from '../src/lib/password.js';
import { addDays, clock } from '../src/lib/time.js';
import { base32Encode, totpCode } from '../src/lib/totp.js';
import { __resetAdminGuardForTests, adminLogin } from '../src/services/adminService.js';
import { startTestApp, type TestUser } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

// 테스트용 관리자 (vitest.config.ts): admin@example.com / admin-pass-1234
const ADMIN = { email: 'admin@example.com', password: 'admin-pass-1234' };
const PROFILE = { sex: 'male', birth_date: '1996-05-05', height_cm: 175, start_weight_kg: 80, goal_weight_kg: 72, activity_level: 'moderate', goal_type: 'lose' };

let db: TestDb;
let app: Awaited<ReturnType<typeof startTestApp>>;
let token = '';
const realNow = clock.now;
const mutable = config as unknown as { signupRequiresApproval: boolean; admin: { totpSecret: string } };

const admin = (method: string, path: string, body?: unknown) => app.call(method, `/admin${path}`, { body, token });

beforeAll(async () => {
  db = await createTestDb();
  app = await startTestApp();
}, 60_000);

afterEach(() => {
  clock.now = realNow;
  mutable.signupRequiresApproval = false;
  __resetAdminGuardForTests();
});

afterAll(async () => {
  await app.close();
  await db.end();
});

describe('관리자 로그인', () => {
  it('환경변수에 둔 이메일과 비밀번호 해시로 로그인한다. 비밀번호 자체는 어디에도 없다', async () => {
    expect(config.admin.passwordHash).not.toContain(ADMIN.password);
    const stored = parseStoredPassword(config.admin.passwordHash)!;
    expect(await verifyPassword(ADMIN.password, stored)).toBe(true);
    expect(parseStoredPassword(formatStoredPassword(await hashPassword('another-pass-9', 600_000)))).not.toBeNull();
    expect(parseStoredPassword('plain-password')).toBeNull();

    const ok = await app.call('POST', '/admin/login', { body: ADMIN });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ expires_in: 3600 });
    token = ok.body.token;
    // 이메일은 대소문자·앞뒤 공백을 가리지 않는다
    expect((await app.call('POST', '/admin/login', { body: { email: '  Admin@Example.com ', password: ADMIN.password } })).status).toBe(200);
  });

  it('틀리면 없는 주소와 똑같이 404 로 답한다. 다섯 번 연속 틀리면 그 접속 IP 를 15분 동안 받지 않는다 (맞는 비밀번호도)', async () => {
    const missing = await app.call('GET', '/no-such-route');
    for (let i = 0; i < 4; i++) {
      const r = await app.call('POST', '/admin/login', { body: { email: ADMIN.email, password: 'wrong-password' } });
      // 관리자 기능이 있다는 것을 드러내지 않는다
      expect(r.status).toBe(404);
      expect(r.body).toEqual(missing.body);
    }
    // 이메일이 틀린 것도, 잠긴 것도 같은 응답이다
    expect((await app.call('POST', '/admin/login', { body: { email: 'someone@example.com', password: ADMIN.password } })).status).toBe(404);
    const locked = await app.call('POST', '/admin/login', { body: ADMIN });
    expect(locked.status).toBe(404);
    expect(locked.body).toEqual(missing.body);
    // 다른 곳에서 접속한 관리자는 잠기지 않는다 (누가 틀린 값을 계속 넣어도 관리자를 막을 수 없다)
    expect((await adminLogin(ADMIN.email, ADMIN.password, '203.0.113.7')).token).toBeTruthy();
    const later = Date.now() + 16 * 60_000;
    clock.now = () => new Date(later);
    expect((await app.call('POST', '/admin/login', { body: ADMIN })).status).toBe(200);
  });

  it('2단계 인증을 켜면 인증 앱의 코드도 맞아야 하고, 같은 코드는 한 번만 쓸 수 있다', async () => {
    const key = Buffer.from('12345678901234567890');
    mutable.admin.totpSecret = base32Encode(key);
    try {
      const now = clock.now().getTime();
      const code = totpCode(key, Math.floor(now / 30_000));
      await expect(adminLogin(ADMIN.email, ADMIN.password, '203.0.113.8')).rejects.toMatchObject({ status: 404 });
      await expect(adminLogin(ADMIN.email, ADMIN.password, '203.0.113.8', '000000')).rejects.toMatchObject({ status: 404 });
      expect((await adminLogin(ADMIN.email, ADMIN.password, '203.0.113.8', code)).token).toBeTruthy();
      await expect(adminLogin(ADMIN.email, ADMIN.password, '203.0.113.8', code)).rejects.toMatchObject({ status: 404 });
    } finally {
      mutable.admin.totpSecret = '';
    }
  });

  it('관리자 토큰이 없으면 볼 수 없다 (없는 주소처럼 404). 일반 계정의 토큰으로도 안 된다', async () => {
    const user = await app.signup('일반');
    expect((await app.call('GET', '/admin/overview')).status).toBe(404);
    expect((await app.as(user).get('/admin/overview')).status).toBe(404);
    expect((await app.as(user).get('/admin/users')).status).toBe(404);
    expect((await app.as(user).del(`/admin/users/${user.id}`, { email: user.email })).status).toBe(404);
    // 반대로 관리자 토큰은 일반 API 에 쓸 수 없다
    expect((await app.call('GET', '/me', { token })).status).toBe(401);
  });
});

describe('관리자 화면의 자료', () => {
  let alice: TestUser;
  let bob: TestUser;

  beforeAll(async () => {
    alice = await app.signup('앨리스');
    bob = await app.signup('밥');
    const a = app.as(alice);
    await a.put('/me/profile', PROFILE);
    await a.post('/meals', { eaten_at: new Date().toISOString(), meal_slot: 'lunch', source: 'manual', items: [{ name: '김밥', category: '분식', grams: 300, per_100g: { carbs: 20, protein: 4.8, fat: 4.6 } }] });
    const squat = ((await a.get('/workouts/categories')).body.categories as Array<{ exercises: Array<{ id: number; name: string }> }>).flatMap((c) => c.exercises).find((e) => e.name === '스쿼트')!.id;
    await a.post('/workouts/sessions', { exercise_id: squat, date: (await a.get('/time')).body.kst_date, sets: [{ weight_kg: 60, reps: 10 }] });
    await app.as(bob).put('/me/profile', PROFILE);
  }, 60_000);

  it('서버 여유 공간·메모리, 기록 수, AI 사용량을 본다. 키 자체는 내보내지 않는다', async () => {
    const r = await admin('GET', '/overview');
    expect(r.status).toBe(200);
    expect(r.body.server.memory.total_bytes).toBeGreaterThan(0);
    expect(r.body.server.memory.available_bytes).toBeGreaterThan(0);
    expect(r.body.server.disk).toMatchObject({ total_bytes: expect.any(Number), free_bytes: expect.any(Number) });
    expect(r.body.server.disk.free_bytes).toBeLessThanOrEqual(r.body.server.disk.total_bytes);
    expect(r.body.db.counts).toMatchObject({ meals: 1, meal_items: 1, workout_sessions: 1 });
    expect(r.body.users.total).toBeGreaterThanOrEqual(2);
    expect(r.body.ai.last_7_days).toHaveLength(7);
    expect(r.body.ai.limits_per_user).toMatchObject({ analyze: 50 });
    expect(r.body.ai.keys[0]).toMatchObject({ name: '사진 분석 키 1', requests: 0, exhausted: false });
    expect(JSON.stringify(r.body)).not.toContain('test-key');
  });

  it('영양성분 검증: 모델과 대조한 것과 서버 검산만 한 것을 나누고, 부른 횟수는 DB 에서 센다 (재시작해도 남는다)', async () => {
    const today = (await app.as(alice).get('/time')).body.kst_date as string;
    const job = (date: string, status: string, verify: string | null, by: string | null, calls: number, failed: number) =>
      query(
        pool,
        `INSERT INTO food_analysis_jobs (user_id, local_date, status, image_sha256, image_bytes, image_mime, image_purged_at, finished_at, expires_at, verify, verify_by, verify_calls, verify_failed)
         VALUES ($1, $2, $3, $4, 1000, 'image/jpeg', now(), now(), now() + interval '1 minute', $5, $6, $7, $8)`,
        [alice.id, date, status, 'a'.repeat(64), verify, by, calls, failed],
      );
    await job(today, 'succeeded', 'ok', 'model', 1, 0);
    await job(today, 'succeeded', 'resolved_by_evidence', 'model', 1, 0);
    await job(today, 'succeeded', 'resolved_by_gemini', 'model', 2, 0);
    await job(today, 'succeeded', 'ok', 'server', 0, 0); // 메뉴 목록
    await job(today, 'succeeded', 'ok', 'server', 1, 1); // 모델이 답하지 않았다
    await job(today, 'succeeded', 'ok', null, 0, 0); // 기록하기 전의 분석
    await job(today, 'canceled', null, null, 1, 0); // 부른 뒤에 취소했다
    await job(addDays(today, -1), 'succeeded', 'ok', 'model', 1, 0); // 어제
    const v = (await admin('GET', '/overview')).body.ai.label_verify;
    expect(v.model).toMatch(/:free$/);
    expect(v.paused_until).toBeNull();
    expect(v.calls_today).toEqual({ calls: 6, failed: 1 });
    expect(v.labels_today).toEqual({
      compared: { total: 3, ok: 1, by_evidence: 1, by_closeup: 1, unresolved: 0 },
      server_only: { total: 2, ok: 2, by_evidence: 0, by_closeup: 0, unresolved: 0 },
      unrecorded: 1,
    });
    await query(pool, `DELETE FROM food_analysis_jobs WHERE user_id = $1`, [alice.id]);
  });

  it('가입한 계정을 본다: 상태, 기록 수', async () => {
    const r = await admin('GET', '/users');
    const list = r.body.users as Array<Record<string, unknown>>;
    expect(list.find((u) => u.id === alice.id)).toMatchObject({ nickname: '앨리스', status: 'active', has_profile: true, meals: 1, workout_sessions: 1, money_records: 0 });
    expect(list.find((u) => u.id === bob.id)).toMatchObject({ status: 'active', meals: 0 });
    expect(JSON.stringify(r.body)).not.toContain('password');
  });

  it('기록만 지우는 기능은 없다: 그 주소는 없는 주소와 같은 답을 하고 기록은 그대로다', async () => {
    const r = await admin('POST', `/users/${alice.id}/reset-records`, { email: alice.email });
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('NOT_FOUND');
    expect((await admin('GET', '/users')).body.users.find((u: { id: string }) => u.id === alice.id)).toMatchObject({ meals: 1, workout_sessions: 1 });
  });

  it('계정 삭제: 기록이 모두 지워지고, 그 계정은 바로 로그아웃되며 다시 로그인할 수 없다', async () => {
    const b = app.as(bob);
    const today = (await b.get('/time')).body.kst_date as string;
    await b.post('/meals', { eaten_at: new Date().toISOString(), meal_slot: 'dinner', source: 'manual', items: [{ name: '라면', category: '분식', grams: 550, per_100g: { carbs: 13.7, protein: 1.7, fat: 2.3 } }] });
    const squat = ((await b.get('/workouts/categories')).body.categories as Array<{ exercises: Array<{ id: number; name: string }> }>).flatMap((c) => c.exercises).find((e) => e.name === '스쿼트')!.id;
    expect((await b.post('/workouts/sessions', { exercise_id: squat, date: today, sets: [{ weight_kg: 40, reps: 8 }] })).status).toBe(201);
    // 오늘이 기록하는 날인 고정 지출 → 가계부 기록도 하나 생긴다
    expect((await b.post('/money/fixed', { name: '구독', amount: 17_000, day: Number(today.slice(8)) })).status).toBe(201);
    const left = async (id: string) =>
      (await queryOne<{ n: number }>(
        pool,
        `SELECT (SELECT count(*) FROM meals WHERE user_id = $1)::int + (SELECT count(*) FROM workout_sessions WHERE user_id = $1)::int
              + (SELECT count(*) FROM exercises WHERE user_id = $1)::int + (SELECT count(*) FROM workout_categories WHERE user_id = $1)::int
              + (SELECT count(*) FROM money.records WHERE user_id = $1)::int + (SELECT count(*) FROM money.fixed_expenses WHERE user_id = $1)::int
              + (SELECT count(*) FROM money.categories WHERE user_id = $1)::int + (SELECT count(*) FROM user_profiles WHERE user_id = $1)::int
              + (SELECT count(*) FROM refresh_tokens WHERE user_id = $1)::int AS n`,
        [id],
      ))!.n;
    const before = await left(bob.id);
    expect(before).toBeGreaterThan(5);
    expect((await queryOne<{ n: number }>(pool, `SELECT count(*)::int AS n FROM money.records WHERE user_id = $1`, [bob.id]))!.n).toBe(1);
    // 지우는 요청에는 대상 계정의 이메일을 함께 적어야 한다 (없거나 다르면 지우지 않는다)
    expect((await admin('DELETE', `/users/${bob.id}`)).status).toBe(400);
    expect((await admin('DELETE', `/users/${bob.id}`, { email: alice.email })).body.error.code).toBe('EMAIL_MISMATCH');
    expect(await left(bob.id)).toBe(before);
    const aliceBefore = await left(alice.id);
    const r = await admin('DELETE', `/users/${bob.id}`, { email: bob.email });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ deleted: true });
    expect(await left(bob.id)).toBe(0);
    expect((await queryOne<{ n: number }>(pool, `SELECT count(*)::int AS n FROM money.fixed_expense_runs`))!.n).toBe(0);
    // 다른 계정의 기록은 그대로다
    expect(await left(alice.id)).toBe(aliceBefore);
    expect((await b.get('/me')).status).toBe(401);
    expect((await app.call('POST', '/auth/login', { body: { email: bob.email, password: 'maple-river-4821' } })).status).toBe(401);
    expect(((await admin('GET', '/users')).body.users as Array<{ id: string }>).some((u) => u.id === bob.id)).toBe(false);
    // 같은 이메일로 다시 가입할 수 있다
    expect((await app.call('POST', '/auth/signup', { body: { email: bob.email, password: 'maple-river-4821', nickname: '밥2' } })).status).toBe(201);
    // 없는 계정, 이미 지운 계정
    expect((await admin('DELETE', `/users/${bob.id}`, { email: bob.email })).status).toBe(404);
    expect((await admin('DELETE', '/users/not-a-uuid')).status).toBe(400);
  });
});

describe('가입 승인 (관리자가 활성으로 바꾼다)', () => {
  const newcomer = { email: `newcomer${Date.now()}@example.com`, password: 'maple-river-4821', nickname: '새사람' };
  const rowOf = async (email: string) => ((await admin('GET', '/users')).body.users as Array<{ email: string; status: string; id: string }>).find((u) => u.email === email)!;

  it('가입하면 승인 대기가 되고 로그인 상태는 만들어지지 않는다', async () => {
    mutable.signupRequiresApproval = true;
    const r = await app.call('POST', '/auth/signup', { body: newcomer });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ approval_required: true });
    expect(r.cookie).toBeNull();

    const row = await rowOf(newcomer.email);
    expect(row.status).toBe('pending');
    // 승인 대기 계정에는 아직 아무것도 만들지 않는다 (기본 카테고리는 승인할 때)
    expect((await queryOne<{ n: number }>(pool, `SELECT count(*)::int AS n FROM money.categories WHERE user_id = $1`, [row.id]))!.n).toBe(0);

    // 이미 있는 이메일로 다시 가입해도 같은 답이다 → 가입 응답으로 가입 여부를 알 수 없다. 계정은 그대로다
    const again = await app.call('POST', '/auth/signup', { body: { ...newcomer, password: 'another-long-pass-77', nickname: '다른사람' } });
    expect(again.status).toBe(201);
    expect(again.body).toEqual(r.body);
    expect((await queryOne<{ n: number }>(pool, `SELECT count(*)::int AS n FROM users WHERE email = $1`, [newcomer.email]))!.n).toBe(1);
    expect((await rowOf(newcomer.email)).id).toBe(row.id);
    expect((await admin('GET', '/overview')).body.users).toMatchObject({ pending: 1, signup_requires_approval: true });
    // 추천 코드 같은 것은 없다
    expect(JSON.stringify((await admin('GET', '/users')).body)).not.toContain('approval_code');
  });

  it('승인 전에는 비밀번호가 맞아도 로그인되지 않는다. 비밀번호가 틀리면 승인 대기인지 알려 주지 않는다', async () => {
    const pending = await app.call('POST', '/auth/login', { body: { email: newcomer.email, password: newcomer.password } });
    expect(pending.status).toBe(403);
    expect(pending.body.error.code).toBe('APPROVAL_REQUIRED');
    expect(pending.body.access_token).toBeUndefined();
    expect(pending.cookie).toBeNull();
    const wrongPw = await app.call('POST', '/auth/login', { body: { email: newcomer.email, password: 'wrong-password1' } });
    expect(wrongPw.status).toBe(401);
    expect(wrongPw.body.error.code).toBe('INVALID_CREDENTIALS');
    // 맞는 비밀번호로 여러 번 눌러 봐도 계정이 잠기지 않는다 (승인을 기다리며 다시 눌러 볼 수 있다)
    for (let i = 0; i < config.login.maxFailures + 2; i++) {
      expect((await app.call('POST', '/auth/login', { body: { email: newcomer.email, password: newcomer.password } })).status).toBe(403);
    }
  });

  it('관리자가 활성으로 바꾸면 그 뒤로 로그인된다', async () => {
    const row = await rowOf(newcomer.email);
    expect((await admin('POST', `/users/${row.id}/approve`)).body).toEqual({ approved: true });
    // 가계부·운동 기본 카테고리는 승인할 때 만들어진다
    expect((await queryOne<{ n: number }>(pool, `SELECT count(*)::int AS n FROM money.categories WHERE user_id = $1`, [row.id]))!.n).toBeGreaterThan(0);
    expect((await rowOf(newcomer.email)).status).toBe('active');
    const ok = await app.call('POST', '/auth/login', { body: { email: newcomer.email, password: newcomer.password } });
    expect(ok.status).toBe(200);
    expect(ok.body.access_token).toEqual(expect.any(String));
    expect((await app.call('GET', '/me', { token: ok.body.access_token })).status).toBe(200);
    expect((await admin('GET', '/overview')).body.users.pending).toBe(0);
    // 이미 활성인 계정을 다시 승인해도 문제없다. 없는 계정은 404
    expect((await admin('POST', `/users/${row.id}/approve`)).status).toBe(200);
    expect((await admin('POST', '/users/00000000-0000-4000-8000-000000000000/approve')).status).toBe(404);
  });

  it('승인하지 않을 사람은 지우면 된다. 승인 대기 계정은 일반 계정의 토큰으로 승인할 수 없다', async () => {
    mutable.signupRequiresApproval = true;
    const stranger = { email: `stranger${Date.now()}@example.com`, password: 'maple-river-4821', nickname: '모르는사람' };
    await app.call('POST', '/auth/signup', { body: stranger });
    const row = await rowOf(stranger.email);
    mutable.signupRequiresApproval = false;
    const member = await app.signup('회원');
    expect((await app.as(member).post(`/admin/users/${row.id}/approve`)).status).toBe(404);
    expect((await rowOf(stranger.email)).status).toBe('pending');
    expect((await admin('DELETE', `/users/${row.id}`, { email: stranger.email })).body).toEqual({ deleted: true });
    expect((await app.call('POST', '/auth/login', { body: { email: stranger.email, password: stranger.password } })).status).toBe(401);
  });
});
