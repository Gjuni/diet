import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { clock } from '../src/lib/time.js';
import { processPasswordReset } from '../src/services/authService.js';
import { email as emailSchema } from '../src/lib/validate.js';
import { issueRefreshToken, rotateRefreshToken } from '../src/services/refreshTokens.js';
import { MemoryRefreshRepo } from './helpers/memoryRefreshRepo.js';
import { startTestApp } from './helpers/testApp.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

const NOW = '2026-11-20T03:00:00Z';
const realNow = clock.now;
let db: TestDb;
let app: Awaited<ReturnType<typeof startTestApp>>;

beforeAll(async () => {
  clock.now = () => new Date(NOW);
  db = await createTestDb();
  app = await startTestApp();
}, 60_000);

afterAll(async () => {
  clock.now = realNow;
  await app.close();
  await db.end();
});

const login = (email: string, password: string) => app.call('POST', '/auth/login', { body: { email, password } });

describe('계정 잠금: 남이 잠가 두어도 주인은 메일로 받은 임시 비밀번호로 들어올 수 있다', () => {
  it('틀린 비밀번호 5번이면 잠기고, 잠긴 동안에는 맞는 비밀번호도 거부되지만 임시 비밀번호는 통한다', async () => {
    const victim = await app.signup('피해자');
    for (let i = 0; i < 5; i++) expect((await login(victim.email, `wrong-password-${i}`)).status).toBe(i < 4 ? 401 : 423);
    const locked = await login(victim.email, 'maple-river-4821');
    expect(locked.status).toBe(423);
    expect(locked.body.error.code).toBe('ACCOUNT_LOCKED');

    // 임시 비밀번호 요청: 테스트에서는 메일을 콘솔로 내보내므로 거기서 읽는다
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    expect(await processPasswordReset(victim.email, null)).toBe('sent');
    const mail = info.mock.calls.map((c) => String(c[0])).find((t) => t.includes('임시 비밀번호:'))!;
    info.mockRestore();
    const temp = /임시 비밀번호: (\S+)/.exec(mail)![1]!;

    // 잠긴 상태에서도 임시 비밀번호로는 들어올 수 있다 (비밀번호 변경 전용 토큰만 받는다)
    const viaTemp = await login(victim.email, temp);
    expect(viaTemp.status).toBe(200);
    expect(viaTemp.body).toMatchObject({ password_change_required: true });
    expect(viaTemp.body.access_token).toBeUndefined();

    // 그 토큰으로 비밀번호를 바꾸면 잠금이 풀리고 새 비밀번호로 로그인된다
    const changed = await app.call('POST', '/auth/password/change', { token: viaTemp.body.password_change_token, body: { new_password: 'brand-new-password-77' } });
    expect(changed.status).toBe(200);
    expect((await login(victim.email, 'brand-new-password-77')).status).toBe(200);
  });

  it('잠긴 동안 틀린 값은 계속 거부된다 (임시 비밀번호가 없으면 그대로 423)', async () => {
    const other = await app.signup('다른사람');
    for (let i = 0; i < 5; i++) await login(other.email, `wrong-password-${i}`);
    expect((await login(other.email, 'still-wrong-password')).status).toBe(423);
  });
});

describe('이메일: 정규화한 뒤에 형식을 검사한다', () => {
  const signup = (email: string) => app.call('POST', '/auth/signup', { body: { email, password: 'maple-river-4821', nickname: '테스터' } });

  it('전각 문자로 쉼표·@ 를 숨겨 받는 사람을 여러 명으로 만들 수 없다', async () => {
    for (const bad of ['victim＠example.com，attacker@evil.example', 'a@x.com,b@y.com', 'a@x.com;b@y.com', '"a b"@x.com', 'a@x.com <b@y.com>', 'no-at-sign.example']) {
      expect(emailSchema.safeParse(bad).success, bad).toBe(false);
    }
    expect(emailSchema.parse('  Ｕser.Name+tag＠Example.COM ')).toBe('user.name+tag@example.com');
    // 가입 API 도 같은 검사를 거친다
    expect((await signup('victim＠example.com，attacker@evil.example')).status).toBe(400);
  });

  it('전각·대문자로 적은 평범한 주소는 정규화해서 받는다', async () => {
    const tag = Date.now().toString(36);
    const r = await signup(`Ｎormal-${tag}＠Example.COM`);
    expect(r.status).toBe(201);
    expect(r.body.user.email).toBe(`normal-${tag}@example.com`);
    expect((await login(`normal-${tag}@example.com`, 'maple-river-4821')).status).toBe(200);
  });
});

describe('회원 탈퇴: 비밀번호를 확인하는 요청은 횟수를 제한한다', () => {
  it('15분에 10번을 넘으면 429 (훔친 토큰으로 비밀번호를 계속 넣어 보지 못한다)', async () => {
    const user = await app.signup('탈퇴시도');
    const u = app.as(user);
    // 비밀번호 변경과 같은 한도(15분에 10번)를 쓴다. 이 파일의 앞선 테스트가 이미 몇 번 썼을 수 있다.
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await u.del('/me', {})).status);
    expect(statuses.at(-1)).toBe(429);
    expect(statuses.filter((x) => x === 400).length).toBeGreaterThanOrEqual(5);
    expect(statuses.every((x) => x === 400 || x === 429)).toBe(true);
    const blocked = await u.del('/me', { password: 'maple-river-4821' });
    expect(blocked.status).toBe(429);
    // 계정은 그대로다
    expect((await u.get('/me')).status).toBe(200);
  });
});

describe('가져오기: 카테고리·종목 개수 한도', () => {
  it('평소 화면에서 만들 수 있는 개수를 넘으면 거부한다', async () => {
    const u = app.as(await app.signup('가져오기'));
    const types = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `t${i}`, name: `분류${i}` }));
    const base = { records: [], weights: {} };
    for (const payload of [
      { ...base, expenseTypes: types(51) },
      { ...base, incomeTypes: types(51) },
      { ...base, workoutCats: types(31).map((c) => ({ ...c, exercises: [] })) },
      { ...base, workoutCats: [{ id: 'c1', name: '가슴', exercises: types(61) }] },
    ]) {
      const r = await u.post('/import/jjanfit', payload);
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe('IMPORT_TOO_LARGE');
    }
    expect((await u.post('/import/jjanfit', { ...base, expenseTypes: types(5) })).status).toBe(200);
  });
});

describe('세션: 재사용 탐지와 수명 상한', () => {
  const cookieOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(';')[0]!).find((c) => !c.endsWith('='))!;
  const raw = (path: string, init: RequestInit = {}) =>
    fetch(`${app.base}/api${path}`, { ...init, headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch', ...(init.headers as Record<string, string>) } });

  it('폐기된 refresh token 이 다시 쓰이면, 그 계정으로 이미 발급된 access token 도 바로 무효가 된다', async () => {
    const tag = Date.now().toString(36);
    const signed = await raw('/auth/signup', { method: 'POST', body: JSON.stringify({ email: `reuse-${tag}@example.com`, password: 'maple-river-4821', nickname: '재사용' }) });
    const first = cookieOf(signed);
    // 정상 갱신 → 훔친 쪽이 가진 것과 같은 상황: 예전 쿠키(first)는 폐기됐다
    const rotated = await raw('/auth/refresh', { method: 'POST', headers: { cookie: first } });
    expect(rotated.status).toBe(200);
    const access = ((await rotated.json()) as { access_token: string }).access_token;
    expect((await raw('/me', { headers: { authorization: `Bearer ${access}` } })).status).toBe(200);

    const replay = await raw('/auth/refresh', { method: 'POST', headers: { cookie: first } });
    expect(replay.status).toBe(401);
    expect(((await replay.json()) as { error: { code: string } }).error.code).toBe('REFRESH_REUSED');
    // 갱신으로 받아 둔 access token 도 더는 통하지 않는다
    expect((await raw('/me', { headers: { authorization: `Bearer ${access}` } })).status).toBe(401);
  });

  it('처음 로그인한 지 90일이 지난 세션은 갱신해 주지 않고, 그 전의 토큰도 90일을 넘겨 살지 못한다', async () => {
    const repo = new MemoryRefreshRepo();
    const client = { userAgent: null, ip: null };
    const day = 24 * 60 * 60 * 1000;
    const t0 = new Date('2026-01-01T00:00:00Z');
    const at = (d: number) => new Date(t0.getTime() + d * day);

    let { token, record } = await issueRefreshToken(repo, 'user-1', client, t0, 30, undefined, { maxFamilyDays: 90 });
    expect(record.familyStartedAt).toEqual(t0);
    expect(record.expiresAt).toEqual(at(30));

    for (const d of [25, 50, 75]) {
      const r = await rotateRefreshToken(repo, token, client, at(d), 30, 90);
      expect(r.status, `${d}일째`).toBe('rotated');
      if (r.status !== 'rotated') return;
      expect(r.record.familyStartedAt).toEqual(t0);
      // 75일째에 받은 토큰은 30일이 아니라 상한(90일째)까지만 산다
      expect(r.record.expiresAt).toEqual(at(Math.min(d + 30, 90)));
      token = r.token;
      record = r.record;
    }
    expect((await rotateRefreshToken(repo, token, client, at(89), 30, 90)).status).toBe('rotated');
  });

  it('상한을 넘기면 만료로 처리한다 (탈취로 보지는 않는다). 상한이 0 이면 제한하지 않는다', async () => {
    const repo = new MemoryRefreshRepo();
    const client = { userAgent: null, ip: null };
    const day = 24 * 60 * 60 * 1000;
    const t0 = new Date('2026-01-01T00:00:00Z');
    // 예전에 만들어져 만료가 길게 남은 토큰이라도, 세션 시작에서 90일이 지나면 받지 않는다
    const { token } = await issueRefreshToken(repo, 'user-1', client, t0, 365);
    const late = await rotateRefreshToken(repo, token, client, new Date(t0.getTime() + 91 * day), 30, 90);
    expect(late.status).toBe('expired');
    const unlimited = await rotateRefreshToken(repo, token, client, new Date(t0.getTime() + 91 * day), 30, 0);
    expect(unlimited.status).toBe('rotated');
  });
});
