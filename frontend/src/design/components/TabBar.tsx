import type { ReactNode } from 'react';
import { NavLink } from 'react-router-dom';

export interface TabItem {
  to: string;
  label: string;
  icon: ReactNode;
  /** 이 탭이 켜져 보여야 하는 다른 경로 (예: 달력 탭 ← 일별 상세) */
  match?: (pathname: string) => boolean;
}

/**
 * 하단 탭바: 탭 3개 + 그 공간에서 가장 자주 쓰는 입력 버튼.
 * 입력 버튼은 두 공간에서 같은 자리(세 번째 칸)에 크게 둔다.
 */
export function TabBar({
  label,
  pathname,
  tabs,
  action,
}: {
  label: string;
  pathname: string;
  /** 정확히 3개: [첫째, 둘째, 넷째 칸] */
  tabs: [TabItem, TabItem, TabItem];
  action: ReactNode;
}) {
  const tab = (t: TabItem) => {
    const active = t.match ? t.match(pathname) : pathname === t.to || pathname.startsWith(`${t.to}/`);
    return (
      <li key={t.to}>
        <NavLink to={t.to} className="tabbar__tab" aria-current={active ? 'page' : undefined}>
          {t.icon}
          <span>{t.label}</span>
        </NavLink>
      </li>
    );
  };
  return (
    <nav className="tabbar" aria-label={label}>
      <ul className="tabbar__list">
        {tab(tabs[0])}
        {tab(tabs[1])}
        <li style={{ display: 'grid' }}>{action}</li>
        {tab(tabs[2])}
      </ul>
    </nav>
  );
}
