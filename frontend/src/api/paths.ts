/**
 * 화면이 값을 받아 오는 주소. 화면과 "미리 받기"(api/warm.ts)가 같은 주소를 써야 받아 둔 값이 쓰이므로 한곳에 둔다.
 */
export const paths = {
  home: '/home/today',
  moneyCategories: '/money/categories',
  moneyFixed: '/money/fixed',
  moneyCalendar: (month: string) => `/money/calendar?month=${month}`,
  moneyRecords: (month: string) => `/money/records?month=${month}`,
  moneyStats: (range: string) => `/money/stats?range=${range}`,
  fitCalendar: (month: string) => `/calendar?month=${month}`,
  day: (date: string) => `/days/${date}`,
  workoutDay: (date: string) => `/workouts/days/${date}`,
  workoutCategories: '/workouts/categories',
  weightStats: (range: string) => `/stats/weight?range=${range}`,
  weeklyCalories: '/stats/weekly-calories',
  macroRatio: (range: string) => `/stats/macro-ratio?range=${range}`,
  workoutStats: (range: string) => `/workouts/stats?range=${range}`,
  adjustments: '/adjustments',
} as const;

/** 통계 화면을 처음 열었을 때의 기간. 미리 받기도 이 기간으로 받는다 */
export const FIRST_RANGE = { moneyStats: '1m', weight: '1w', macro: 'week', workout: '1w' } as const;
