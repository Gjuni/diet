import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, refreshSession, setAccessToken, setAuthLostHandler } from '../api/client';
import { prefetch } from '../api/hooks';
import { paths } from '../api/paths';
import type { LoginResponse, MeResponse, SessionResponse, SignupResponse } from '../api/types';
import { discardMealSession } from '../spaces/fit/mealSession';

type Status = 'loading' | 'anon' | 'authed';

interface AuthCtx {
  status: Status;
  me: MeResponse | null;
  /** 임시 비밀번호 로그인 후 받은 비밀번호 변경 전용 토큰 (메모리에만 보관) */
  passwordChangeToken: string | null;
  /** weak_password = 로그인은 됐지만 지금의 비밀번호 기준에 맞지 않는다 (바꾸라고 알린다) */
  login: (email: string, password: string) => Promise<'ok' | 'password_change_required' | 'weak_password'>;
  /** approval_required = 가입은 됐지만 관리자가 승인해야 들어올 수 있다 */
  signup: (email: string, password: string, nickname: string) => Promise<'ok' | 'approval_required'>;
  completePasswordChange: (newPassword: string) => Promise<void>;
  logout: () => Promise<void>;
  logoutAll: () => Promise<void>;
  reloadMe: () => Promise<MeResponse | null>;
  setMe: (me: MeResponse) => void;
  clearSession: () => void;
}

const Ctx = createContext<AuthCtx | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [me, setMe] = useState<MeResponse | null>(null);
  const [passwordChangeToken, setPasswordChangeToken] = useState<string | null>(null);

  const clearSession = useCallback(() => {
    discardMealSession(); // 적던 식사 기록을 이 기기에 남기지 않는다
    setAccessToken(null);
    setMe(null);
    setStatus('anon');
  }, []);

  const reloadMe = useCallback(async () => {
    const data = await api<MeResponse>('/me');
    setMe(data);
    setStatus('authed');
    return data;
  }, []);

  const startSession = useCallback(
    async (s: SessionResponse) => {
      setAccessToken(s.access_token);
      setPasswordChangeToken(null);
      prefetch(paths.home);
      await reloadMe();
    },
    [reloadMe],
  );

  // 앱 시작: httpOnly 쿠키의 refresh token 으로 세션 복구
  useEffect(() => {
    setAuthLostHandler(clearSession);
    (async () => {
      const s = await refreshSession().catch(() => null);
      if (!s) {
        setStatus('anon');
        return;
      }
      // 내 정보를 받는 동안 첫 화면(대시보드)의 값도 함께 받기 시작한다 → 왕복 한 번을 줄인다
      prefetch(paths.home);
      try {
        await reloadMe();
      } catch {
        clearSession();
      }
    })();
  }, [clearSession, reloadMe]);

  const value = useMemo<AuthCtx>(
    () => ({
      status,
      me,
      passwordChangeToken,
      async login(email, password) {
        const r = await api<LoginResponse>('/auth/login', { method: 'POST', body: { email, password }, auth: false });
        if (r.password_change_required && r.password_change_token) {
          setPasswordChangeToken(r.password_change_token);
          return 'password_change_required';
        }
        await startSession(r as SessionResponse);
        return r.password_change_recommended ? 'weak_password' : 'ok';
      },
      async signup(email, password, nickname) {
        const r = await api<SignupResponse>('/auth/signup', { method: 'POST', body: { email, password, nickname }, auth: false });
        if (r.approval_required || !r.access_token) return 'approval_required';
        await startSession(r as SessionResponse);
        return 'ok';
      },
      async completePasswordChange(newPassword) {
        if (!passwordChangeToken) throw new Error('다시 로그인해 주세요.');
        const r = await api<SessionResponse>('/auth/password/change', {
          method: 'POST',
          body: { new_password: newPassword },
          token: passwordChangeToken,
        });
        await startSession(r);
      },
      async logout() {
        await api('/auth/logout', { method: 'POST', auth: false }).catch(() => undefined);
        clearSession();
      },
      async logoutAll() {
        await api('/auth/logout-all', { method: 'POST' });
        clearSession();
      },
      reloadMe,
      setMe,
      clearSession,
    }),
    [status, me, passwordChangeToken, startSession, reloadMe, clearSession],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('AuthProvider 가 필요합니다.');
  return c;
}
