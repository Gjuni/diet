import { useLayoutEffect } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigationType } from 'react-router-dom';
import { useWarmUp } from '../api/warm';
import { useAuth } from '../auth/AuthContext';
import { IconCoin, IconDumbbell, IconGear } from '../design';
import { useServerTime } from '../time/ServerTime';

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
  // 다른 화면으로 넘어가면(하단 탭 · 공간 전환 · 화면 안의 이동) 맨 위에서 시작한다.
  // 아래로 내려 둔 채 탭을 누르면 새 화면이 그 높이에서 열리던 것을 막는다. 뒤로 가기는 브라우저가 보던 자리를 되찾게 둔다.
  // (같은 화면에서 달·날짜만 바뀌는 것은 주소의 ? 뒤만 바뀌므로 여기에 걸리지 않는다)
  const navigation = useNavigationType();
  useLayoutEffect(() => {
    if (navigation !== 'POP') window.scrollTo(0, 0);
  }, [pathname]);

  // 탭을 누르기 전에 그 화면의 값을 받아 둔다 → 눌렀을 때 기다리지 않는다
  useWarmUp(useServerTime().today, moneyEnabled, space);
  // 공간 전환의 선택 표시: 칸 수와 고른 칸 번호를 넘기면 바탕이 그 칸으로 미끄러져 간다
  const spaces: Space[] = moneyEnabled ? ['money', 'fit'] : ['fit'];
  const spaceIndex = spaces.indexOf(space);

  return (
    <div className={`shell${space === 'none' ? '' : ' shell--tabbed'}`}>
      <header className="topbar">
        <Link to="/" className="topbar__home" aria-label="대시보드로 가기" aria-current={pathname === '/' ? 'page' : undefined}>
          <img src="/icons/icon-192.png" width={36} height={36} alt="" />
          <span className="topbar__home-label">대시보드</span>
        </Link>
        <nav
          className="seg seg--space seg--thumb"
          aria-label="공간 전환"
          style={{
            ['--seg-count' as string]: spaces.length,
            ['--seg-index' as string]: Math.max(0, spaceIndex),
            ['--seg-thumb' as string]: space === 'money' ? 'var(--color-money)' : 'var(--color-fit)',
          }}
          data-none={spaceIndex < 0 ? 'true' : undefined}
        >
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
