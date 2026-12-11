import { describe, expect, it } from 'vitest';
import type { WorkoutSession } from '../api/types';
import { sessionSummary, setText } from './fit/workoutUtil';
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

  it('세션 요약: 세트가 모두 같으면 그대로, 다르면 "외"', () => {
    const base = { id: 1, performed_at: '', time_kst: '', local_date: '', memo: null, volume_kg: 0 };
    const exercise = { id: 1, name: '스쿼트', measure: 'weight_reps' as const, deleted: false, category_id: 1, category_name: '하체' };
    const same: WorkoutSession = { ...base, exercise, sets: [1, 2, 3].map((n) => ({ set_no: n, weight_kg: 60, reps: 10, duration_sec: null })) };
    expect(sessionSummary(same)).toBe('3세트, 60kg × 10회');
    const mixed: WorkoutSession = { ...same, sets: [...same.sets, { set_no: 4, weight_kg: 65, reps: 8, duration_sec: null }] };
    expect(sessionSummary(mixed)).toBe('4세트, 60kg × 10회 외');
  });
});
