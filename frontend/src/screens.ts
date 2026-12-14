import { createElement, lazy, type ComponentType } from 'react';

/**
 * 따로 받는 화면 (통계 · 관리자). 처음 들어갈 때 화면 코드를 받는다.
 *
 * preload() 로 미리 받아 두면 열 때 기다리지 않는다.
 * React.lazy 는 코드가 이미 와 있어도 처음 그릴 때 한 번은 "불러오는 중"으로 빠지고, 그러면 React 가 내용을 0.3초 뒤에야 보여 준다.
 * 그래서 미리 받은 뒤에는 lazy 를 거치지 않고 받아 둔 화면을 바로 그린다.
 */
function lazyScreen(factory: () => Promise<ComponentType>) {
  let ready: ComponentType | null = null;
  let loading: Promise<{ default: ComponentType }> | null = null;
  const load = () =>
    (loading ??= factory().then(
      (screen) => {
        ready = screen;
        return { default: screen };
      },
      (err) => {
        loading = null; // 받다가 실패했으면 다음에 다시 받는다
        throw err;
      },
    ));
  const Lazy = lazy(load);
  const Screen = () => createElement(ready ?? Lazy);
  return Object.assign(Screen, { preload: () => void load().catch(() => undefined) });
}

export const MoneyStatsScreen = lazyScreen(() => import('./spaces/money/MoneyStatsPage').then((m) => m.MoneyStatsPage));
export const FitStatsScreen = lazyScreen(() => import('./spaces/fit/FitStatsPage').then((m) => m.FitStatsPage));
// 관리자 화면은 관리자만 쓴다 → 미리 받지 않는다
export const AdminScreen = lazyScreen(() => import('./admin/AdminPage').then((m) => m.AdminPage));
export const AdminLoginScreen = lazyScreen(() => import('./admin/AdminPage').then((m) => m.AdminLoginPage));
