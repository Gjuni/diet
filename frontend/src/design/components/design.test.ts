import { describe, expect, it } from 'vitest';
import { gutterFor, labelEvery, niceTicks } from './chartUtils';
import { foldSegments } from './DonutChart';
import { appendDigits, dropLastDigit } from './NumberPad';

describe('NumberPad: 금액은 항상 정수', () => {
  it('숫자를 이어 붙이고, 00 키도 한 번에 붙는다', () => {
    let v = 0;
    for (const k of ['1', '2', '00', '0']) v = appendDigits(v, k, 100_000_000_000);
    expect(v).toBe(12_000);
    expect(Number.isInteger(v)).toBe(true);
  });

  it('0 에서 0 / 00 을 눌러도 0 이고, 앞자리에 0 이 붙지 않는다', () => {
    expect(appendDigits(0, '0', 1e11)).toBe(0);
    expect(appendDigits(0, '00', 1e11)).toBe(0);
    expect(appendDigits(0, '5', 1e11)).toBe(5);
  });

  it('상한을 넘는 입력은 무시한다', () => {
    expect(appendDigits(99_999_999_999, '9', 100_000_000_000)).toBe(99_999_999_999);
    expect(appendDigits(10_000_000_000, '0', 100_000_000_000)).toBe(100_000_000_000);
  });

  it('지우기는 마지막 자리 하나', () => {
    expect(dropLastDigit(12_345)).toBe(1_234);
    expect(dropLastDigit(7)).toBe(0);
    expect(dropLastDigit(0)).toBe(0);
  });
});

describe('차트 눈금', () => {
  it('1·2·2.5·5 배수의 깔끔한 눈금으로 범위를 덮는다', () => {
    expect(niceTicks(0, 1330).ticks).toEqual([0, 500, 1000, 1500]);
    expect(niceTicks(0, 3_000_000).ticks).toEqual([0, 1_000_000, 2_000_000, 3_000_000]);
    const w = niceTicks(60.8, 63.1);
    expect(w.min).toBeLessThanOrEqual(60.8);
    expect(w.max).toBeGreaterThanOrEqual(63.1);
    expect(w.ticks.every((t) => Number.isFinite(t))).toBe(true);
  });

  it('음수 범위와 값이 하나뿐인 경우도 처리한다', () => {
    const s = niceTicks(-103_350, 0);
    expect(s.min).toBeLessThanOrEqual(-103_350);
    expect(s.ticks).toContain(0);
    const one = niceTicks(5, 5);
    expect(one.max).toBeGreaterThan(one.min);
    expect(niceTicks(Number.NaN, 1).ticks).toEqual([0, 1]);
  });

  it('가로축 라벨은 폭에 맞게 건너뛰고, 세로축 자리는 가장 긴 눈금에 맞춘다', () => {
    expect(labelEvery(7, 300)).toBe(2);
    expect(labelEvery(30, 300)).toBe(6);
    expect(labelEvery(1, 300)).toBe(1);
    expect(gutterFor(['₩750만', '₩0'])).toBeGreaterThan(gutterFor(['65', '60']));
  });
});

describe('도넛 조각 묶기', () => {
  const seg = (name: string, value: number) => ({ name, value, color: '#000000' });
  it('6개 이하면 값이 큰 순서로 그대로', () => {
    expect(foldSegments([seg('a', 1), seg('b', 3), seg('c', 0)]).map((s) => s.name)).toEqual(['b', 'a']);
  });
  it('7개 이상이면 큰 5개 + 기타로 묶고 합계는 변하지 않는다', () => {
    const input = [10, 20, 30, 40, 50, 60, 70, 80].map((v, i) => seg(`c${i}`, v));
    const out = foldSegments(input);
    expect(out).toHaveLength(6);
    expect(out.at(-1)).toMatchObject({ name: '기타 3개', value: 60 });
    expect(out.reduce((a, s) => a + s.value, 0)).toBe(360);
  });
});
