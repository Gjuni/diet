import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { Link, Outlet, useLocation } from 'react-router-dom';
import { IconCalendar, IconCamera, IconChart, IconDumbbell, TabBar } from '../../design';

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

/** 핏 공간의 틀: 하단 탭바(달력 / 운동 / 식단 / 통계). 식단 버튼은 짠 공간의 입력 버튼과 같은 자리에 둔다. */
export function FitLayout() {
  const { pathname } = useLocation();
  const [revision, setRevision] = useState(0);
  const changed = useCallback(() => setRevision((r) => r + 1), []);
  const value = useMemo(() => ({ revision, changed }), [revision, changed]);

  return (
    <Ctx.Provider value={value}>
      <Outlet />
      <TabBar
        label="핏 메뉴"
        pathname={pathname}
        tabs={[
          { to: '/fit/calendar', label: '달력', icon: <IconCalendar />, match: (p) => p === '/fit/calendar' || p.startsWith('/fit/day/') },
          { to: '/fit/workout', label: '운동', icon: <IconDumbbell /> },
          { to: '/fit/stats', label: '통계', icon: <IconChart /> },
        ]}
        action={
          <Link to="/fit/meal/new" className="tabbar__action" aria-label="식단 (오늘 섭취 보기, 사진으로 기록)" aria-current={pathname === '/fit/meal/new' ? 'page' : undefined}>
            <IconCamera size={28} />
          </Link>
        }
      />
    </Ctx.Provider>
  );
}
