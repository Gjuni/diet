import type { AddressInfo } from 'node:net';
import { createApp } from '../../src/app.js';

export interface TestUser {
  id: string;
  email: string;
  token: string;
}

export interface ApiResponse<T = any> {
  status: number;
  body: T;
  /** 응답이 심은 쿠키 (없으면 null) */
  cookie: string | null;
}

/** 앱을 임시 포트에 띄우고 실제 HTTP 로 호출한다 (미들웨어·검증·오류 응답 형식까지 포함해 검증). */
export async function startTestApp() {
  const server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let seq = 0;

  async function call<T = any>(method: string, path: string, opts: { token?: string; body?: unknown; form?: FormData } = {}): Promise<ApiResponse<T>> {
    const headers: Record<string, string> = { 'x-requested-with': 'fetch' };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers,
      body: opts.form ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T, cookie: res.headers.get('set-cookie') };
  }

  /** 실제 가입 API 로 사용자를 만든다 (기본 카테고리 시드 포함). */
  async function signup(nickname = '테스터'): Promise<TestUser> {
    seq += 1;
    const email = `user${seq}-${Date.now().toString(36)}@example.com`;
    const r = await call('POST', '/auth/signup', { body: { email, password: 'maple-river-4821', nickname } });
    if (r.status !== 201) throw new Error(`signup failed: ${r.status} ${JSON.stringify(r.body)}`);
    return { id: r.body.user.id, email, token: r.body.access_token };
  }

  /** 로그인한 사용자 전용 호출기 */
  function as(user: TestUser) {
    return {
      get: <T = any>(path: string) => call<T>('GET', path, { token: user.token }),
      post: <T = any>(path: string, body?: unknown) => call<T>('POST', path, { token: user.token, body }),
      put: <T = any>(path: string, body?: unknown) => call<T>('PUT', path, { token: user.token, body }),
      patch: <T = any>(path: string, body?: unknown) => call<T>('PATCH', path, { token: user.token, body }),
      del: <T = any>(path: string, body?: unknown) => call<T>('DELETE', path, { token: user.token, body }),
    };
  }

  return { base, call, signup, as, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
