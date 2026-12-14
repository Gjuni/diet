import { afterEach, describe, expect, it, vi } from 'vitest';
import { cacheGeneration, clearCache, onCacheCleared, readCache, writeCache } from './cache';

const put = (path: string, data: unknown) => writeCache(path, data, cacheGeneration());

afterEach(() => {
  vi.useRealTimers();
  clearCache();
});

describe('받아 둔 값', () => {
  it('넣은 값을 주소로 꺼낸다. 다른 주소의 값은 나오지 않는다', () => {
    put('/money/calendar?month=2026-12', { a: 1 });
    expect(readCache('/money/calendar?month=2026-12')?.data).toEqual({ a: 1 });
    expect(readCache('/money/calendar?month=2026-11')).toBeNull();
  });

  it('가계부를 바꾸면 가계부와 대시보드의 값만 비운다', () => {
    put('/money/records?month=2026-12', 1);
    put('/home/today', 2);
    put('/days/2026-12-14', 3);
    clearCache('/money/records');
    expect(readCache('/money/records?month=2026-12')).toBeNull();
    expect(readCache('/home/today')).toBeNull();
    expect(readCache('/days/2026-12-14')?.data).toBe(3);
  });

  it('식단·운동·체중을 바꾸면 가계부의 값만 남긴다', () => {
    for (const written of ['/meals', '/meal-items/abc', '/days/2026-12-14/weight', '/workouts/sessions']) {
      put('/money/records?month=2026-12', 1);
      put('/home/today', 2);
      put('/days/2026-12-14', 3);
      put('/stats/weight?range=1w', 4);
      clearCache(written);
      expect(readCache('/money/records?month=2026-12')?.data).toBe(1);
      expect(readCache('/home/today')).toBeNull();
      expect(readCache('/days/2026-12-14')).toBeNull();
      expect(readCache('/stats/weight?range=1w')).toBeNull();
    }
  });

  it('그 밖의 것(프로필·설정)을 바꾸거나 주소 없이 부르면 전부 비운다', () => {
    put('/money/records?month=2026-12', 1);
    put('/days/2026-12-14', 3);
    clearCache('/me/target');
    expect(readCache('/money/records?month=2026-12')).toBeNull();
    expect(readCache('/days/2026-12-14')).toBeNull();
    put('/home/today', 2);
    clearCache();
    expect(readCache('/home/today')).toBeNull();
  });

  it('비우기 전에 보낸 요청의 응답은 넣지 않는다 (바뀌기 전의 값일 수 있다)', () => {
    const sentAt = cacheGeneration();
    clearCache('/money/records'); // 응답이 오기 전에 저장이 끝났다
    writeCache('/money/calendar?month=2026-12', { old: true }, sentAt);
    expect(readCache('/money/calendar?month=2026-12')).toBeNull();
  });

  it('10분이 지난 값은 쓰지 않는다', () => {
    vi.useFakeTimers();
    put('/home/today', 1);
    vi.advanceTimersByTime(9 * 60_000);
    expect(readCache('/home/today')?.ageMs).toBe(9 * 60_000);
    vi.advanceTimersByTime(2 * 60_000);
    expect(readCache('/home/today')).toBeNull();
  });

  it('비울 때마다 듣고 있는 쪽에 알린다 (그만 듣기 전까지)', () => {
    const heard = vi.fn();
    const off = onCacheCleared(heard);
    clearCache('/money/fixed');
    clearCache();
    expect(heard).toHaveBeenCalledTimes(2);
    off();
    clearCache();
    expect(heard).toHaveBeenCalledTimes(2);
  });
});
