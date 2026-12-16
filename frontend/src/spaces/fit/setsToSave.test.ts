import { describe, expect, it } from 'vitest';
import { bestText, setsToSave, type SetDraft } from './workoutUtil';

const row = (weight: string, reps: string, min = '', sec = ''): SetDraft => ({ weight, reps, min, sec });

describe('운동 기록: 적은 것 가운데 저장할 세트', () => {
  it('횟수를 적지 않은 세트는 기록하지 않는다 (무게만 적은 줄은 아직 하지 않은 세트다)', () => {
    expect(setsToSave('weight_reps', [row('60', '10'), row('60', ''), row('', ''), row('62,5', '8')])).toEqual({
      sets: [{ weight_kg: 60, reps: 10 }, { weight_kg: 62.5, reps: 8 }],
      error: null,
    });
    expect(setsToSave('weight_reps', [row('60', '')])).toEqual({ sets: [], error: null });
    expect(setsToSave('reps', [row('', '15'), row('', '')])).toEqual({ sets: [{ reps: 15 }], error: null });
  });

  it('횟수는 적었는데 무게가 없거나 값이 틀린 줄은 무엇이 빠졌는지 알려 준다', () => {
    expect(setsToSave('weight_reps', [row('60', '10'), row('', '8')])).toEqual({ sets: [{ weight_kg: 60, reps: 10 }], error: '2세트: 무게를 적어 주세요.' });
    expect(setsToSave('weight_reps', [row('0', '8')]).error).toContain('0보다 크고');
    expect(setsToSave('weight_reps', [row('60', '0')]).error).toContain('1~1000');
    expect(setsToSave('weight_reps', [row('60', '1.5')]).sets).toEqual([]);
  });

  it('시간으로 적는 종목은 시간을 적지 않은 줄을 뺀다', () => {
    expect(setsToSave('duration', [row('', '', '30', ''), row('', '', '', ''), row('', '', '', '45')])).toEqual({ sets: [{ duration_sec: 1800 }, { duration_sec: 45 }], error: null });
    expect(setsToSave('duration', [row('', '', '0', '')]).error).toContain('1초 이상');
  });

  it('이전 최대는 한눈에 보이게 짧게', () => {
    expect(bestText({ weight_kg: 60, reps: 6, date: '2026-12-10' })).toBe('60kg × 6회');
    expect(bestText({ weight_kg: 62.5, reps: 1, date: '2026-12-10' })).toBe('62.5kg × 1회');
    expect(bestText({ weight_kg: null, reps: 15, date: '2026-12-10' })).toBe('15회');
  });
});
