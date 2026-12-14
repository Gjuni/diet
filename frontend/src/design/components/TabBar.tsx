import { useEffect, useRef, type ReactNode, type RefObject, type TouchEvent } from 'react';
import { NavLink } from 'react-router-dom';

export interface TabItem {
  to: string;
  label: string;
  icon: ReactNode;
  /** 이 탭이 켜져 보여야 하는 다른 경로 (예: 달력 탭 ← 일별 상세) */
  match?: (pathname: string) => boolean;
}

/** 화면 이동이 아니라 무언가를 여는 칸 (짠의 "추가") */
export interface TabAction {
  label: string;
  icon: ReactNode;
  ariaLabel: string;
  onClick: () => void;
}

export type TabSlot = TabItem | TabAction;

const isTab = (s: TabSlot): s is TabItem => 'to' in s;
const isActive = (t: TabItem, pathname: string) => (t.match ? t.match(pathname) : pathname === t.to || pathname.startsWith(`${t.to}/`));

/** 지금 화면이 몇 번째 칸인지. 어느 탭에도 속하지 않으면 -1 */
export function activeSlot(slots: TabSlot[], pathname: string): number {
  return slots.findIndex((s) => isTab(s) && isActive(s, pathname));
}

/** 화면을 맨 위로 올린다 (움직임을 줄이도록 설정한 기기에서는 바로 올라간다) */
function scrollToTop() {
  if (window.scrollY <= 0) return;
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  window.scrollTo({ top: 0, behavior: calm ? 'auto' : 'smooth' });
}

/**
 * 하단 탭바: 칸은 모두 같은 크기이고, 지금 있는 화면의 칸만 강조한다.
 * 지금 있는 화면의 탭을 다시 누르면 맨 위로 올라간다 (길게 내려 본 뒤 한 번에 돌아오기).
 * 강조 표시(알약 모양의 바탕)는 탭을 옮길 때 그 칸으로 미끄러져 간다. 위치는 --tab-x(칸 번호, 소수 가능)로 정해지고,
 * 화면을 옆으로 미는 동안에는 useTabSwipe 가 이 값을 손가락을 따라 바꾼다.
 */
export function TabBar({ label, pathname, slots, navRef }: { label: string; pathname: string; slots: TabSlot[]; navRef?: RefObject<HTMLElement | null> }) {
  const active = activeSlot(slots, pathname);
  return (
    <nav
      ref={navRef}
      className="tabbar"
      aria-label={label}
      style={{ ['--tab-count' as string]: slots.length, ['--tab-x' as string]: Math.max(0, active) }}
      data-active={active >= 0 ? 'true' : 'false'}
    >
      <ul className="tabbar__list">
        <li className="tabbar__indicator" aria-hidden="true" />
        {slots.map((s) =>
          isTab(s) ? (
            <li key={s.to}>
              <NavLink
                to={s.to}
                className="tabbar__tab"
                aria-current={isActive(s, pathname) ? 'page' : undefined}
                onClick={() => {
                  if (pathname === s.to) scrollToTop();
                }}
              >
                {s.icon}
                <span>{s.label}</span>
              </NavLink>
            </li>
          ) : (
            <li key={s.label}>
              <button type="button" className="tabbar__tab tabbar__tab--action" aria-label={s.ariaLabel} onClick={s.onClick}>
                <span className="tabbar__ring">{s.icon}</span>
                <span>{s.label}</span>
              </button>
            </li>
          ),
        )}
      </ul>
    </nav>
  );
}

/**
 * 이 안에서 시작한 손짓은 탭 넘기기로 보지 않는다 (글자 입력, 시트, 차트 값 보기, 옆으로 넘기는 목록).
 * 화면 어디든 [data-swipe-lock] 이 있으면 그 화면에서는 아예 넘기지 않는다 (저장하지 않은 입력이 있을 때).
 */
const NO_SWIPE = 'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="slider"], .chart__plot, .chips--scroll, .picker, [data-noswipe]';

/** 손짓이 시작된 곳에서 위로 올라가며 옆으로 스크롤되는 칸이 있는지 */
function insideHorizontalScroller(el: Element | null, stop: Element): boolean {
  for (let n = el; n && n !== stop; n = n.parentElement) {
    if (n.scrollWidth > n.clientWidth + 1) {
      const o = getComputedStyle(n).overflowX;
      if (o === 'auto' || o === 'scroll') return true;
    }
  }
  return false;
}

/**
 * 화면을 옆으로 밀어 이웃 탭으로 넘어가기.
 *  - 미는 동안 탭바의 강조 표시가 손가락을 따라 이웃 칸 쪽으로 움직이고, 화면도 조금 따라온다.
 *  - 충분히 밀었거나 빠르게 튕기면 이웃 탭으로 넘어가고, 아니면 제자리로 돌아온다.
 *  - 위아래 스크롤로 시작한 손짓, 화면 가장자리에서 시작한 손짓(브라우저의 뒤로 가기)은 건드리지 않는다.
 * 움직임은 리액트 상태가 아니라 요소의 스타일을 직접 바꾼다 → 미는 동안 화면을 다시 그리지 않는다.
 *
 * @param order  넘길 수 있는 화면들의 칸 번호 (왼쪽 → 오른쪽). 예: 짠은 [0, 1, 3] (셋째 칸은 "추가" 버튼)
 * @param slot   지금 화면의 칸 번호 (-1 이면 넘기지 않는다)
 * @param onGo   넘어갈 칸 번호를 받아 화면을 옮긴다
 */
export function useTabSwipe(order: number[], slot: number, onGo: (slot: number) => void) {
  const navRef = useRef<HTMLElement | null>(null);
  const pageRef = useRef<HTMLDivElement | null>(null);
  const g = useRef<{ x: number; y: number; t: number; mode: 'pending' | 'h' | 'v'; dx: number } | null>(null);
  const prevSlot = useRef(slot);

  // 탭이 바뀌면 새 화면이 넘어온 방향에서 살짝 들어온다
  useEffect(() => {
    const el = pageRef.current;
    const from = prevSlot.current;
    prevSlot.current = slot;
    if (!el || from < 0 || slot < 0 || from === slot) return;
    el.dataset.enter = slot > from ? 'next' : 'prev';
    const done = () => delete el.dataset.enter;
    el.addEventListener('animationend', done, { once: true });
    return () => el.removeEventListener('animationend', done);
  }, [slot]);

  const at = order.indexOf(slot);
  const neighbor = (dir: 1 | -1) => (at < 0 ? undefined : order[at + dir]);

  const reset = () => {
    const nav = navRef.current;
    const page = pageRef.current;
    nav?.classList.remove('is-dragging');
    if (page) {
      page.classList.remove('is-dragging');
      page.style.transform = '';
      page.style.opacity = '';
    }
  };

  const onTouchStart = (e: TouchEvent<HTMLDivElement>) => {
    g.current = null;
    if (at < 0 || e.touches.length !== 1) return;
    const t = e.touches[0]!;
    const target = e.target as Element;
    // 화면 가장자리에서 시작한 손짓은 브라우저의 뒤로·앞으로 가기다
    if (t.clientX < 24 || t.clientX > window.innerWidth - 24) return;
    if (e.currentTarget.querySelector('[data-swipe-lock]')) return;
    if (target.closest(NO_SWIPE) || document.querySelector('[role="dialog"]') || insideHorizontalScroller(target, e.currentTarget)) return;
    g.current = { x: t.clientX, y: t.clientY, t: e.timeStamp, mode: 'pending', dx: 0 };
  };

  const onTouchMove = (e: TouchEvent<HTMLDivElement>) => {
    const s = g.current;
    const nav = navRef.current;
    const page = pageRef.current;
    if (!s || s.mode === 'v' || !nav || !page) return;
    const t = e.touches[0]!;
    const dx = t.clientX - s.x;
    const dy = t.clientY - s.y;
    if (s.mode === 'pending') {
      if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) {
        s.mode = 'v';
        return;
      }
      if (Math.abs(dx) < 12 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
      s.mode = 'h';
      nav.classList.add('is-dragging');
      page.classList.add('is-dragging');
    }
    s.dx = dx;
    const to = neighbor(dx < 0 ? 1 : -1);
    const p = Math.min(1, Math.abs(dx) / Math.max(1, page.clientWidth));
    // 이웃 탭이 없으면(맨 끝) 조금만 따라오다 만다
    const tabX = to === undefined ? slot + (dx < 0 ? 1 : -1) * p * 0.18 : slot + (to - slot) * p;
    nav.style.setProperty('--tab-x', String(tabX));
    page.style.transform = `translateX(${dx * (to === undefined ? 0.1 : 0.32)}px)`;
    page.style.opacity = String(1 - p * (to === undefined ? 0.1 : 0.4));
  };

  const onTouchEnd = (e: TouchEvent<HTMLDivElement>) => {
    const s = g.current;
    g.current = null;
    if (!s || s.mode !== 'h') return;
    const nav = navRef.current;
    const page = pageRef.current;
    const to = neighbor(s.dx < 0 ? 1 : -1);
    const width = Math.max(1, page?.clientWidth ?? 1);
    const speed = Math.abs(s.dx) / Math.max(1, e.timeStamp - s.t); // px/ms
    const go = to !== undefined && (Math.abs(s.dx) > width * 0.22 || (speed > 0.45 && Math.abs(s.dx) > 36));
    reset();
    if (go) {
      // 강조 표시는 지금 자리에서 새 칸까지 이어서 미끄러진다
      nav?.style.setProperty('--tab-x', String(to));
      onGo(to);
    } else {
      nav?.style.setProperty('--tab-x', String(slot));
    }
  };

  const onTouchCancel = () => {
    if (g.current?.mode === 'h') {
      reset();
      navRef.current?.style.setProperty('--tab-x', String(slot));
    }
    g.current = null;
  };

  return { navRef, pageRef, pageProps: { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel } };
}
