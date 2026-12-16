import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { isValidDate } from '../../lib/date';
import { useServerTime } from '../../time/ServerTime';
import { activeSlot, IconCalendar, IconCamera, IconChart, IconDumbbell, TabBar, useTabSwipe, type TabItem } from '../../design';

interface FitCtx {
  /** 식사·운동·체중이 바뀔 때마다 1씩 늘어난다 → 화면들이 이 값을 보고 다시 불러온다 */
  revision: number;
  changed: () => void;
}

const Ctx = createContext<FitCtx | null>(null);

export function useFit(): FitCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('FitLayout 안에서만 쓸 수 있습니다.');
  return c;
}

/** 지난 날짜의 기록 화면(/fit/day/날짜)에서는 운동·식단 탭이 그 날짜로 열린다. 그 밖에는 오늘 */
export function fitTabs(pathname: string, today: string): TabItem[] {
  const day = /^\/fit\/day\/([^/]+)$/.exec(pathname)?.[1];
  const at = isValidDate(day) && day < today ? `?date=${day}` : '';
  return [
    { to: '/fit/calendar', label: '달력', icon: <IconCalendar />, match: (p) => p === '/fit/calendar' || p.startsWith('/fit/day/') },
    { to: `/fit/workout${at}`, label: '운동', icon: <IconDumbbell />, match: (p) => p === '/fit/workout' },
    { to: `/fit/meal/new${at}`, label: '식단', icon: <IconCamera />, match: (p) => p === '/fit/meal/new' },
    { to: '/fit/stats', label: '통계', icon: <IconChart /> },
  ];
}
const ORDER = [0, 1, 2, 3];

/** 핏 공간의 틀: 하단 탭바(달력 / 운동 / 식단 / 통계). 지금 있는 탭이 강조되고, 화면을 옆으로 밀어 이웃 탭으로 넘어간다. */
export function FitLayout() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [revision, setRevision] = useState(0);
  const changed = useCallback(() => setRevision((r) => r + 1), []);
  const value = useMemo(() => ({ revision, changed }), [revision, changed]);
  const { today } = useServerTime();
  const tabs = useMemo(() => fitTabs(pathname, today), [pathname, today]);
  const slot = activeSlot(tabs, pathname);
  const swipe = useTabSwipe(ORDER, slot, (to) => navigate(tabs[to]!.to));

  return (
    <Ctx.Provider value={value}>
      <div ref={swipe.pageRef} className="tabpage" {...swipe.pageProps}>
        <Outlet />
      </div>
      <TabBar label="핏 메뉴" pathname={pathname} slots={tabs} navRef={swipe.navRef} />
    </Ctx.Provider>
  );
}
