import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { BrandLoading } from '../layout/BrandLoading';
import { useAuth } from './AuthContext';

/** 로그인 여부를 확인하는 동안: 공책과 덤벨의 간단한 로딩 화면 */
export function Splash() {
  return <BrandLoading label="짠핏을 여는 중" />;
}

/** 로그인 + 프로필이 있어야 들어갈 수 있는 화면 */
export function RequireApp({ children }: { children: ReactNode }) {
  const { status, me } = useAuth();
  const loc = useLocation();
  if (status === 'loading') return <Splash />;
  if (status === 'anon') return <Navigate to="/login" replace state={{ from: loc.pathname }} />;
  if (!me?.profile) return <Navigate to="/setup" replace />;
  return <>{children}</>;
}

/** 가입 직후: 로그인은 했지만 아직 프로필이 없는 상태 */
export function RequireAuthNoProfile({ children }: { children: ReactNode }) {
  const { status, me } = useAuth();
  if (status === 'loading') return <Splash />;
  if (status === 'anon') return <Navigate to="/login" replace />;
  if (me?.profile) return <Navigate to="/" replace />;
  return <>{children}</>;
}

export function GuestOnly({ children }: { children: ReactNode }) {
  const { status } = useAuth();
  if (status === 'loading') return <Splash />;
  if (status === 'authed') return <Navigate to="/" replace />;
  return <>{children}</>;
}

/** 가계부 공간을 끈 사용자가 주소로 직접 들어오면 홈으로 보낸다 */
export function RequireMoney({ children }: { children: ReactNode }) {
  const { me } = useAuth();
  if (me && !me.settings.money_enabled) return <Navigate to="/" replace />;
  return <>{children}</>;
}
