import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { IconCoin, IconDumbbell, IconGear } from '../design';

export type Space = 'money' | 'fit' | 'none';

export function spaceOf(pathname: string): Space {
  if (pathname === '/money' || pathname.startsWith('/money/')) return 'money';
  if (pathname === '/fit' || pathname.startsWith('/fit/')) return 'fit';
  return 'none';
}

/**
 * 상단 바: [앱 아이콘 + "대시보드" = 홈] ............ [짠 | 핏 공간 전환] [설정]
 * 공간 전환은 화면 이동이므로 링크다. 고른 공간은 그 공간의 대표색으로 채워진다.
 * 가계부 공간을 끄면 '짠' 진입점은 보이지 않는다.
 */
export function AppShell() {
  const { pathname } = useLocation();
  const { me } = useAuth();
  const space = spaceOf(pathname);
  const moneyEnabled = me?.settings.money_enabled ?? true;

  return (
    <div className={`shell${space === 'none' ? '' : ' shell--tabbed'}`}>
      <header className="topbar">
        <Link to="/" className="topbar__home" aria-label="대시보드로 가기" aria-current={pathname === '/' ? 'page' : undefined}>
          <img src="/icons/icon-192.png" width={36} height={36} alt="" />
          <span className="topbar__home-label">대시보드</span>
        </Link>
        <nav className="seg seg--space" aria-label="공간 전환">
          {moneyEnabled && (
            <NavLink
              to="/money"
              className="seg__opt"
              style={{ ['--seg-color' as string]: 'var(--color-money)' }}
              aria-current={space === 'money' ? 'true' : undefined}
            >
              <IconCoin size={18} />짠
            </NavLink>
          )}
          <NavLink
            to="/fit"
            className="seg__opt"
            style={{ ['--seg-color' as string]: 'var(--color-fit)' }}
            aria-current={space === 'fit' ? 'true' : undefined}
          >
            <IconDumbbell size={18} />핏
          </NavLink>
        </nav>
        <Link to="/settings" className="icon-btn" aria-label="설정" title="설정" aria-current={pathname === '/settings' ? 'page' : undefined}>
          <IconGear />
        </Link>
      </header>
      <main className="page">
        <Outlet />
      </main>
    </div>
  );
}
