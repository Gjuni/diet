import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { activeSlot, IconCalendar, IconCamera, IconChart, IconDumbbell, TabBar, useTabSwipe, type TabItem } from '../../design';
import { BrandLoading, useEntryHold } from '../../layout/BrandLoading';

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

const TABS: TabItem[] = [
  { to: '/fit/calendar', label: '달력', icon: <IconCalendar />, match: (p) => p === '/fit/calendar' || p.startsWith('/fit/day/') },
  { to: '/fit/workout', label: '운동', icon: <IconDumbbell /> },
  { to: '/fit/meal/new', label: '식단', icon: <IconCamera /> },
  { to: '/fit/stats', label: '통계', icon: <IconChart /> },
];
const ORDER = TABS.map((_, i) => i);

/** 핏 공간의 틀: 하단 탭바(달력 / 운동 / 식단 / 통계). 지금 있는 탭이 강조되고, 화면을 옆으로 밀어 이웃 탭으로 넘어간다. */
export function FitLayout() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [revision, setRevision] = useState(0);
  const changed = useCallback(() => setRevision((r) => r + 1), []);
  const value = useMemo(() => ({ revision, changed }), [revision, changed]);
  const slot = activeSlot(TABS, pathname);
  const swipe = useTabSwipe(ORDER, slot, (to) => navigate(TABS[to]!.to));
  // 핏으로 막 들어왔을 때만 잠깐 로딩 화면을 보여 준다 (그 사이 아래 화면은 자료를 받아 온다)
  const entering = useEntryHold();

  return (
    <Ctx.Provider value={value}>
      {entering && <BrandLoading label="핏을 여는 중" />}
      <div ref={swipe.pageRef} className="tabpage" {...swipe.pageProps}>
        <Outlet />
      </div>
      <TabBar label="핏 메뉴" pathname={pathname} slots={TABS} navRef={swipe.navRef} />
    </Ctx.Provider>
  );
}
