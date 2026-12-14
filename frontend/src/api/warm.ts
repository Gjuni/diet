import { useEffect } from 'react';
import type { Space } from '../layout/AppShell';
import { FitStatsScreen, MoneyStatsScreen } from '../screens';
import { onCacheCleared } from './cache';
import { prefetch } from './hooks';
import { FIRST_RANGE, paths } from './paths';

/**
 * 미리 받기: 탭을 누르기 전에 그 화면의 값을 받아 둔다 → 눌렀을 때 "불러오는 중" 없이 바로 보인다.
 *
 *  - 앱에 들어왔을 때: 탭마다 처음 열리는 화면의 값 (대시보드 · 달력 · 오늘 기록 · 내역).
 *  - 짠이나 핏에 들어갔을 때: 그 공간의 통계 화면 값과 화면 코드.
 *  - 무언가를 저장한 뒤: 비워진 값 가운데 위의 것만 다시 받는다 (이미 받아 둔 것은 건너뛴다).
 *
 * 요청 수를 일부러 적게 잡았다. 서버가 한 주소에서 오는 요청을 1분에 300개(nginx 는 초당 10개, 순간 40개)로 제한한다.
 */
function mainPaths(today: string, moneyEnabled: boolean): string[] {
  const month = today.slice(0, 7);
  const fit = [paths.home, paths.fitCalendar(month), paths.day(today), paths.workoutDay(today), paths.workoutCategories];
  const money = [paths.moneyCategories, paths.moneyCalendar(month), paths.moneyRecords(month)];
  return moneyEnabled ? [...fit, ...money] : fit;
}

/** 지금 있는 공간의 통계 화면: 값과 화면 코드 */
function warmStats(space: Space): void {
  if (space === 'money') {
    MoneyStatsScreen.preload();
    prefetch(paths.moneyStats(FIRST_RANGE.moneyStats));
  } else if (space === 'fit') {
    FitStatsScreen.preload();
    [paths.weightStats(FIRST_RANGE.weight), paths.weeklyCalories, paths.macroRatio(FIRST_RANGE.macro), paths.workoutStats(FIRST_RANGE.workout), paths.adjustments].forEach(prefetch);
  }
}

export function useWarmUp(today: string, moneyEnabled: boolean, space: Space): void {
  useEffect(() => {
    const main = () => mainPaths(today, moneyEnabled).forEach(prefetch);
    // 지금 보는 화면의 요청이 먼저 나가도록 한 박자 뒤에 시작한다
    const first = window.setTimeout(main, 0);
    // 저장한 뒤: 잇달아 저장하는 동안에는 기다렸다가 마지막 저장 1.2초 뒤에 한 번만
    let again = 0;
    const off = onCacheCleared(() => {
      window.clearTimeout(again);
      again = window.setTimeout(main, 1200);
    });
    return () => {
      window.clearTimeout(first);
      window.clearTimeout(again);
      off();
    };
  }, [today, moneyEnabled]);

  useEffect(() => {
    const t = window.setTimeout(() => warmStats(space), 600);
    return () => window.clearTimeout(t);
  }, [space, today]);
}
