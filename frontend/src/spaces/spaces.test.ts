import { describe, expect, it } from 'vitest';
import { onAxis, weightAxis } from './fit/weightAxis';
import type { WorkoutSession } from '../api/types';
import { fitTabs } from './fit/FitLayout';
import { clockText } from './fit/WorkoutTimer';
import { choseong, findExerciseByName, matchScore, sessionLine, setGroups, setText, suggestExercises } from './fit/workoutUtil';
import { CATEGORY_PALETTE, categoryColor, contrast, dayListScroll, fitColors, MAX_MY_COLORS, moveItem, myColors, pickColor, visibleCategories } from './money/moneyUtil';

describe('카테고리 색', () => {
  it('어두운 테마에서는 같은 색상의 어두운 바탕용 단계로 바뀐다', () => {
    for (const c of CATEGORY_PALETTE) {
      expect(categoryColor(c, 'light')).toBe(c);
      expect(categoryColor(c, 'dark')).not.toBe(c);
      expect(categoryColor(c.toLowerCase(), 'dark')).toBe(categoryColor(c, 'dark'));
    }
  });
  it('직접 고른 색은 보이는 한 그대로, 색이 없으면 중립색', () => {
    expect(categoryColor('#123ABC', 'light')).toBe('#123ABC');
    expect(categoryColor('#FFC9D6', 'light')).toBe('#FFC9D6'); // 파스텔
    expect(categoryColor('#5AA9E6', 'dark')).toBe('#5AA9E6');
    expect(categoryColor(null, 'light')).toBe('var(--chart-other)');
  });
  it('바탕에 묻히는 색만 보일 만큼 밝기를 옮긴다 (흰색은 밝은 화면에서, 남색·검정은 어두운 화면에서)', () => {
    for (const c of ['#FFFFFF', '#FFFDE7', '#F3EEE4']) {
      expect(contrast(categoryColor(c, 'light'), '#FDFBF6')).toBeGreaterThanOrEqual(1.3);
      expect(categoryColor(c, 'dark')).toBe(c);
    }
    for (const c of ['#000000', '#101A4A', '#1B1E22']) {
      expect(contrast(categoryColor(c, 'dark'), '#1B1E22')).toBeGreaterThanOrEqual(2.2);
      expect(categoryColor(c, 'light')).toBe(c);
    }
  });
});

describe('직접 추가한 카테고리 색', () => {
  it('카테고리에 쓰는 색과 이 기기에서 추가한 색을 겹치지 않게 보여 준다. 기본 6색은 빼고', () => {
    expect(myColors(['#F47230', '#5aa9e6', null, '#5AA9E6'], null, ['#AA66CC', '#5AA9E6', '#00B894'])).toEqual(['#5AA9E6', '#AA66CC']);
  });
  it('지운 색은 카테고리에 쓰고 있어도 나오지 않는다. 지금 고치는 카테고리의 색이면 보인다', () => {
    expect(myColors(['#5AA9E6', '#AA66CC'], null, [], ['#5AA9E6'])).toEqual(['#AA66CC']);
    expect(myColors(['#5AA9E6', '#AA66CC'], '#5AA9E6', [], ['#5AA9E6'])).toEqual(['#5AA9E6', '#AA66CC']);
  });
  it('계속 추가해도 정해 둔 수를 넘지 않는다', () => {
    let list: string[] = [];
    for (let i = 0; i < 30; i++) {
      const hex = `#00${(16 + i).toString(16).toUpperCase()}FF`;
      list = fitColors(pickColor(list, null, hex).list, ['#0010FF'], hex);
    }
    expect(list).toHaveLength(MAX_MY_COLORS);
    expect(list[0]).toBe('#0010FF'); // 쓰고 있는 색은 남는다
    expect(list.at(-1)).toBe('#002DFF');
  });
  it('자리가 모자라면 쓰지 않는 오래된 색부터 뺀다. 쓰고 있는 색과 지금 색은 남는다', () => {
    const saved = Array.from({ length: MAX_MY_COLORS }, (_, i) => `#0000${(16 + i).toString(16).toUpperCase()}`);
    const list = myColors(['#ABCDEF', '#FEDCBA'], '#FEDCBA', saved);
    expect(list).toHaveLength(MAX_MY_COLORS);
    expect(list.slice(0, 2)).toEqual(['#ABCDEF', '#FEDCBA']);
    expect(list).not.toContain(saved[0]);
    expect(list).toContain(saved.at(-1));
  });
  it('색을 움직이는 동안에는 새 칸 하나만 바뀌고, 다시 열면 칸이 하나 더 생긴다', () => {
    let s = pickColor(['#AA66CC'], null, '#111111');
    s = pickColor(s.list, s.live, '#222222');
    s = pickColor(s.list, s.live, '#333333');
    expect(s.list).toEqual(['#AA66CC', '#333333']);
    expect(pickColor(s.list, null, '#444444').list).toEqual(['#AA66CC', '#333333', '#444444']);
  });
  it('이미 있는 색을 지나가거나 골라도 원래 칸은 사라지지 않는다', () => {
    let s = pickColor(['#AA66CC'], null, '#111111');
    s = pickColor(s.list, s.live, '#AA66CC');
    expect(s).toEqual({ list: ['#AA66CC'], live: null });
    s = pickColor(s.list, s.live, '#222222');
    expect(s.list).toEqual(['#AA66CC', '#222222']);
    expect(pickColor(s.list, s.live, '#F47230').list).toEqual(['#AA66CC']);
  });
});

describe('지출을 적을 때 접어서 보여 주는 카테고리', () => {
  const list = Array.from({ length: 12 }, (_, i) => ({ id: i + 1 }));
  const ids = (selected: number | null) => visibleCategories(list, selected, 4).map((c) => c.id);
  it('정해 둔 순서의 앞 4개. 지금 고른 것이 뒤에 있으면 마지막 자리에 보인다', () => {
    expect(ids(null)).toEqual([1, 2, 3, 4]);
    expect(ids(2)).toEqual([1, 2, 3, 4]);
    expect(ids(9)).toEqual([1, 2, 3, 9]);
    expect(visibleCategories(list.slice(0, 3), 3, 4)).toHaveLength(3);
  });
  it('순서 옮기기', () => {
    expect(moveItem(['가', '나', '다', '라'], 3, 0)).toEqual(['라', '가', '나', '다']);
    expect(moveItem(['가', '나', '다', '라'], 0, 2)).toEqual(['나', '다', '가', '라']);
  });
});

describe('핏 하단 탭: 지난 날짜를 보다가 누르면 그 날짜로 열린다', () => {
  const to = (path: string) => fitTabs(path, '2026-12-16').map((t) => t.to);
  it('지난 날짜의 기록 화면에서만 날짜를 넘긴다', () => {
    expect(to('/fit/day/2026-12-10')).toEqual(['/fit/calendar', '/fit/workout?date=2026-12-10', '/fit/meal/new?date=2026-12-10', '/fit/stats']);
    for (const p of ['/fit/day/2026-12-16', '/fit/day/2026-12-20', '/fit/day/abc', '/fit/calendar', '/fit/workout']) expect(to(p)).toEqual(['/fit/calendar', '/fit/workout', '/fit/meal/new', '/fit/stats']);
  });
  it('날짜가 붙어도 지금 화면의 탭이 켜진다', () => {
    const on = (path: string) => fitTabs(path, '2026-12-16').findIndex((t) => (t.match ? t.match(path) : path === t.to));
    expect(['/fit/day/2026-12-10', '/fit/workout', '/fit/meal/new', '/fit/stats'].map(on)).toEqual([0, 1, 2, 3]);
  });
});

describe('짠 달력: 날짜를 누르면 그날 내역이 보이게 내린다', () => {
  // 390×844 화면: 상단 바 아래(56) ~ 하단 탭 위(780), 내역 칸은 달력 아래 700 에서 시작한다
  const view = { top: 56, bottom: 780 };

  it('내역이 짧으면 칸 전체가 보이는 자리까지만 내린다', () => {
    // 높이 170 + 아래 여백 12 = 182 가 탭 위에 다 보이려면 칸의 윗변이 598 에 와야 한다
    expect(dayListScroll({ top: 700, height: 170 }, view)).toBe(102);
  });

  it('내역이 길면 보이는 높이의 62% 만큼만 보이게 내린다 (달력 아랫줄들이 남는다)', () => {
    const by = dayListScroll({ top: 700, height: 900 }, view);
    expect(by).toBe(369);
    const top = 700 - by;
    expect(780 - top).toBeCloseTo((780 - 56) * 0.62, 0);
    expect(top).toBeGreaterThan(56 + 200); // 달력이 200px 넘게 남는다
  });

  it('이미 그만큼 보이면 움직이지 않는다. 위로 되돌리지도 않는다', () => {
    expect(dayListScroll({ top: 331, height: 900 }, view)).toBe(0);
    expect(dayListScroll({ top: 120, height: 900 }, view)).toBe(0);
    expect(dayListScroll({ top: 598, height: 170 }, view)).toBe(0);
  });

  it('칸이 상단 바 밑으로 들어가게 올리지는 않는다', () => {
    // 보이는 높이가 아주 낮아도 칸의 윗변은 상단 바 아래 8px 보다 위로 가지 않는다
    const low = { top: 56, bottom: 120 };
    expect(700 - dayListScroll({ top: 700, height: 900 }, low)).toBeGreaterThanOrEqual(56 + 8);
  });
});

describe('운동 세트 표기', () => {
  it('측정 방식에 따라 다르게 적는다', () => {
    expect(setText('weight_reps', { set_no: 1, weight_kg: 62.5, reps: 8, duration_sec: null })).toBe('62.5kg × 8회');
    expect(setText('reps', { set_no: 1, weight_kg: null, reps: 15, duration_sec: null })).toBe('15회');
    expect(setText('duration', { set_no: 1, weight_kg: null, reps: null, duration_sec: 1800 })).toBe('30분');
  });

});

describe('종목 찾기 (운동 기록의 종목 추가 칸)', () => {
  const ex = (id: number, name: string, last_date: string | null = null, session_count = 0) => ({ id, category_id: 1, name, measure: 'weight_reps' as const, last_date, session_count });
  const categories = [
    { id: 1, name: '가슴', sort_order: 0, exercises: [ex(1, '벤치프레스', '2026-12-10', 5), ex(2, '덤벨 프레스'), ex(3, '인클라인 벤치프레스', '2026-12-12', 1)] },
    { id: 2, name: '하체', sort_order: 1, exercises: [ex(4, '스쿼트', '2026-12-11', 9), ex(5, '레그 프레스', '2026-11-01', 2)] },
  ];
  const names = (q: string, limit?: number) => suggestExercises(categories, q, limit).map((s) => s.exercise.name);

  it('검색어가 없으면 최근에 한 종목부터, 아직 안 해 본 종목은 뒤에', () => {
    expect(names('')).toEqual(['인클라인 벤치프레스', '스쿼트', '벤치프레스', '레그 프레스', '덤벨 프레스']);
    expect(names('', 2)).toEqual(['인클라인 벤치프레스', '스쿼트']);
  });

  it('이름의 일부만 쳐도 찾고, 잘 맞는 것(같음 > 시작 > 포함)을 먼저 보여 준다', () => {
    expect(names('벤치')).toEqual(['벤치프레스', '인클라인 벤치프레스']);
    expect(names('프레스')).toEqual(['인클라인 벤치프레스', '벤치프레스', '레그 프레스', '덤벨 프레스']);
    expect(names('벤치프레스')[0]).toBe('벤치프레스');
    expect(names('데드')).toEqual([]);
  });

  it('띄어쓰기와 대소문자는 무시하고, 초성만 쳐도 찾는다', () => {
    expect(names('레그프레스')).toEqual(['레그 프레스']);
    expect(names('덤벨  프')).toEqual(['덤벨 프레스']);
    expect(names('ㅅㅋ')).toEqual(['스쿼트']);
    expect(names('ㅂㅊ')).toEqual(['벤치프레스', '인클라인 벤치프레스']);
    expect(choseong('벤치 Press 12')).toBe('ㅂㅊ Press 12');
    expect(matchScore('Lat Pulldown', 'lat pull')).toBe(2);
  });

  it('같은 이름의 종목이 이미 있으면 새로 만들지 않는다', () => {
    expect(findExerciseByName(categories, ' 레그프레스 ')?.id).toBe(5);
    expect(findExerciseByName(categories, '레그')).toBeNull();
    expect(findExerciseByName(categories, '  ')).toBeNull();
  });
});

describe('종목 한 줄 요약과 타이머 표기 (기록에서 바로 계산)', () => {
  const base = { id: 1, performed_at: '', time_kst: '', local_date: '', memo: null, kcal_input: null };
  const exercise = { id: 1, name: '스쿼트', measure: 'weight_reps' as const, deleted: false, category_id: 1, category_name: '하체' };

  it('세트 수와 내용을 적는다 (볼륨은 운동 정리에서 보여 준다). 같은 세트가 이어지면 하나로 묶는다', () => {
    const s: WorkoutSession = { ...base, exercise, volume_kg: 1800, sets: [1, 2, 3].map((n) => ({ set_no: n, weight_kg: 60, reps: 10, duration_sec: null })) };
    expect(sessionLine(s)).toBe('3세트 · 60kg × 10회');
    expect(setGroups(s)).toEqual([{ text: '60kg × 10회', count: 3 }]);
    const mixed: WorkoutSession = { ...s, volume_kg: 2320, sets: [...s.sets, { set_no: 4, weight_kg: 65, reps: 8, duration_sec: null }] };
    expect(sessionLine(mixed)).toBe('4세트 · 60kg × 10회 외');
    expect(setGroups(mixed)).toEqual([
      { text: '60kg × 10회', count: 3 },
      { text: '65kg × 8회', count: 1 },
    ]);
  });

  it('시간으로 적는 종목은 시간을, 세트가 없으면 0세트', () => {
    const run: WorkoutSession = { ...base, exercise: { ...exercise, name: '러닝', measure: 'duration' }, volume_kg: 0, sets: [{ set_no: 1, weight_kg: null, reps: null, duration_sec: 1800 }] };
    // 유산소처럼 시간을 한 번만 적은 기록은 시간만 적는다. 여러 번 나눠 적었으면 세트 수를 붙인다 (플랭크 1분 × 3)
    expect(sessionLine(run)).toBe('30분');
    const plank: WorkoutSession = { ...run, sets: [1, 2, 3].map((n) => ({ set_no: n, weight_kg: null, reps: null, duration_sec: 60 })) };
    expect(sessionLine(plank)).toBe('3세트 · 1분');
    expect(sessionLine({ ...base, exercise, volume_kg: 0, sets: [] })).toBe('0세트');
    expect(setGroups({ ...base, exercise, volume_kg: 0, sets: [] })).toEqual([]);
  });

  it('경과 시간 표기', () => {
    expect(clockText(0)).toBe('00:00');
    expect(clockText(725.9)).toBe('12:05');
    expect(clockText(3729)).toBe('1:02:09');
    expect(clockText(-5)).toBe('00:00');
  });
});

describe('체중 차트의 가로축: 달력의 하루하루를 같은 간격으로', () => {
  it('1주: 하루 간격으로 적고, 오늘은 굵게, 오른쪽 빈 날(내일)까지 적는다', () => {
    const a = weightAxis('2026-12-08', '2026-12-14');
    expect(a.dates).toEqual(['2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15']);
    expect(a.ticks).toEqual([{ index: 0 }, { index: 1 }, { index: 2 }, { index: 3 }, { index: 4 }, { index: 5 }, { index: 6, strong: true }, { index: 7 }]);
  });

  it('1개월: 오늘에서 거꾸로 7일 간격. 오늘 뒤에는 빈 날만 두고 이름은 적지 않는다', () => {
    const a = weightAxis('2026-11-15', '2026-12-14'); // 30일
    expect(a.dates).toHaveLength(35);
    expect(a.dates.at(-1)).toBe('2026-12-19');
    expect(a.ticks.map((t) => a.dates[t.index])).toEqual(['2026-11-16', '2026-11-23', '2026-11-30', '2026-12-07', '2026-12-14']);
    expect(a.ticks.at(-1)).toEqual({ index: 29, strong: true });
  });

  it('3개월은 14일 간격, 더 길면 간격을 넓힌다. 기록이 하루뿐이어도 오늘과 내일이 있다', () => {
    const q = weightAxis('2026-09-16', '2026-12-14'); // 90일
    expect(q.ticks.map((t) => q.dates[t.index]).slice(-3)).toEqual(['2026-11-16', '2026-11-30', '2026-12-14']);
    expect(weightAxis('2025-12-15', '2026-12-14').ticks.length).toBeLessThanOrEqual(7);
    expect(weightAxis('2026-12-14', '2026-12-14')).toEqual({ dates: ['2026-12-14', '2026-12-15'], ticks: [{ index: 0, strong: true }, { index: 1 }] });
  });

  it('기록은 자기 날짜의 칸에 놓이고, 기록하지 않은 날은 비어 있다', () => {
    const a = weightAxis('2026-12-10', '2026-12-14');
    const points = [{ date: '2026-12-10', weight_kg: 80.4 }, { date: '2026-12-13', weight_kg: 79.9 }];
    expect(onAxis(a.dates, points, (p) => p.weight_kg)).toEqual([80.4, null, null, 79.9, null, null]);
  });
});
