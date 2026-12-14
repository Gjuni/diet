import { describe, expect, it } from 'vitest';
import type { WorkoutSession } from '../api/types';
import { clockText } from './fit/WorkoutTimer';
import { choseong, findExerciseByName, matchScore, sessionLine, setGroups, setText, suggestExercises } from './fit/workoutUtil';
import { CATEGORY_PALETTE, categoryColor } from './money/moneyUtil';

describe('카테고리 색', () => {
  it('어두운 테마에서는 같은 색상의 어두운 바탕용 단계로 바뀐다', () => {
    for (const c of CATEGORY_PALETTE) {
      expect(categoryColor(c, 'light')).toBe(c);
      expect(categoryColor(c, 'dark')).not.toBe(c);
      expect(categoryColor(c.toLowerCase(), 'dark')).toBe(categoryColor(c, 'dark'));
    }
  });
  it('팔레트 밖의 색은 그대로, 색이 없으면 중립색', () => {
    expect(categoryColor('#123ABC', 'dark')).toBe('#123ABC');
    expect(categoryColor(null, 'light')).toBe('var(--chart-other)');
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
    expect(categories.map((c) => c.name)).toEqual(['가슴', '하체']);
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
