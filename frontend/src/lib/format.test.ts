import { describe, expect, it } from 'vitest';
import { fmtDuration, fmtKRW, fmtKRWShort, fmtKRWTiny, fmtSigned } from './format';

describe('금액 표기 (이전 짠핏 utils/format.js 와 같은 규칙)', () => {
  it('fmtKRW: 정확한 금액, 음수는 부호를 앞에', () => {
    expect(fmtKRW(1_234_567)).toBe('₩1,234,567');
    expect(fmtKRW(0)).toBe('₩0');
    expect(fmtKRW(-5_000)).toBe('-₩5,000');
    expect(fmtKRW(null)).toBe('₩0');
    expect(fmtKRW(99_999_999_999)).toBe('₩99,999,999,999');
  });

  it('fmtKRWShort: 만 / 억 단위로 줄인다', () => {
    expect(fmtKRWShort(9_999)).toBe('₩9,999');
    expect(fmtKRWShort(10_000)).toBe('₩1만');
    expect(fmtKRWShort(12_300)).toBe('₩1.2만');
    expect(fmtKRWShort(340_000_000)).toBe('₩3.4억');
    expect(fmtKRWShort(-108_650)).toBe('-₩10.9만');
  });

  it('fmtKRWTiny: 달력 칸용 (0 은 빈 문자열, ₩ 없음)', () => {
    expect(fmtKRWTiny(0)).toBe('');
    expect(fmtKRWTiny(900)).toBe('900');
    expect(fmtKRWTiny(8_900)).toBe('9천');
    expect(fmtKRWTiny(23_400)).toBe('2.3만');
    expect(fmtKRWTiny(3_000_000)).toBe('300만');
    expect(fmtKRWTiny(25_000_000)).toBe('2.5천만');
  });

  it('fmtSigned: 색만으로 구분하지 않도록 수입 +, 지출 − 부호를 붙인다', () => {
    expect(fmtSigned('income', 50_000)).toBe('+₩50,000');
    expect(fmtSigned('expense', 4_500)).toBe('−₩4,500');
  });
});

describe('운동 시간 표기', () => {
  it('초 → 시간·분·초', () => {
    expect(fmtDuration(45)).toBe('45초');
    expect(fmtDuration(1800)).toBe('30분');
    expect(fmtDuration(95)).toBe('1분 35초');
    expect(fmtDuration(3600)).toBe('1시간');
    expect(fmtDuration(3900)).toBe('1시간 5분');
  });
});
