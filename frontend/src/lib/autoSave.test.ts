import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { AutoSaver, type SaveStatus } from './autoSave';
import { isPassing, patient } from './patient';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('적으면 저장되는 칸 (AutoSaver)', () => {
  const make = (initial: number[] | null = null) => {
    const sent: number[][] = [];
    const statuses: SaveStatus[] = [];
    let hold: Promise<void> | null = null;
    let fail = false;
    const saver = new AutoSaver<number[]>({
      initial,
      delayMs: 900,
      save: async (v) => {
        sent.push(v);
        if (hold) await hold;
        if (fail) throw new ApiError(0, 'NETWORK', '인터넷 연결을 확인해 주세요.');
      },
      onStatus: (s) => statuses.push(s),
    });
    return { saver, sent, statuses, setHold: (p: Promise<void> | null) => (hold = p), setFail: (f: boolean) => (fail = f) };
  };

  it('손을 멈추고 0.9초 뒤에 마지막 값만 저장한다', async () => {
    const { saver, sent, statuses } = make();
    saver.update([1]);
    await vi.advanceTimersByTimeAsync(500);
    saver.update([12]);
    await vi.advanceTimersByTimeAsync(800);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toEqual([[12]]);
    expect(statuses).toEqual(['saving', 'saved']);
  });

  it('닫을 때(flush)는 기다리지 않고 저장하고, 고친 것이 없으면 보내지 않는다', async () => {
    const { saver, sent } = make([8]);
    saver.update([8]);
    expect(await saver.flush()).toBe(true);
    expect(sent).toEqual([]);
    saver.update([10]);
    expect(await saver.flush()).toBe(true);
    expect(await saver.flush()).toBe(true);
    expect(sent).toEqual([[10]]);
  });

  it('저장할 것이 없어지면(횟수를 지웠다) 기다리던 저장을 그만둔다', async () => {
    const { saver, sent } = make();
    saver.update([1]);
    saver.update(null);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await saver.flush()).toBe(true);
    expect(sent).toEqual([]);
  });

  it('저장하는 사이에 더 적으면 끝난 뒤 마지막 값으로 한 번 더 저장한다 (한 번에 하나씩 → 새 기록이 두 개 생기지 않는다)', async () => {
    const { saver, sent, setHold } = make();
    let release = () => {};
    setHold(new Promise((r) => (release = r)));
    saver.update([1]);
    await vi.advanceTimersByTimeAsync(900);
    saver.update([1, 2]);
    saver.update([1, 2, 3]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toEqual([[1]]); // 앞의 저장이 끝나기 전에는 보내지 않는다
    setHold(null);
    release();
    expect(await saver.flush()).toBe(true);
    expect(sent).toEqual([[1], [1, 2, 3]]);
  });

  it('실패한 값은 들고 있다가 다음 flush 에서 다시 보낸다', async () => {
    const { saver, sent, statuses, setFail } = make();
    setFail(true);
    saver.update([5]);
    expect(await saver.flush()).toBe(false);
    expect(statuses.at(-1)).toBe('error');
    setFail(false);
    expect(await saver.flush()).toBe(true);
    expect(sent).toEqual([[5], [5]]);
    expect(statuses.at(-1)).toBe('saved');
  });
});

describe('잠깐의 실패는 조금 쉬었다 다시 보낸다 (patient)', () => {
  it('연결이 끊기거나 서버가 잠깐 응답하지 않으면 1초, 2초 … 뒤에 다시 보낸다', async () => {
    const answers: Array<() => Promise<string>> = [
      () => Promise.reject(new ApiError(0, 'NETWORK', '')),
      () => Promise.reject(new ApiError(502, 'HTTP_502', '')),
      () => Promise.resolve('결과'),
    ];
    const send = vi.fn(() => answers.shift()!());
    const p = patient(send);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await p).toBe('결과');
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('이유가 있는 거절(하루 한도, 사진 형식)은 다시 보내지 않는다', async () => {
    for (const [status, code] of [[429, 'AI_DAILY_LIMIT'], [400, 'UNSUPPORTED_IMAGE'], [503, 'AI_QUOTA_EXHAUSTED'], [404, 'NOT_FOUND']] as const) {
      expect(isPassing(new ApiError(status, code, '')), code).toBe(false);
    }
    const send = vi.fn(() => Promise.reject(new ApiError(429, 'AI_DAILY_LIMIT', '')));
    await expect(patient(send)).rejects.toMatchObject({ code: 'AI_DAILY_LIMIT' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('정한 시간이 지나도 안 되면 마지막 오류를 알리고, 취소하면 바로 멈춘다', async () => {
    const down = vi.fn(() => Promise.reject(new ApiError(0, 'NETWORK', '인터넷 연결을 확인해 주세요.')));
    const p = patient(down, { forMs: 10_000 }).catch((e: ApiError) => e.code);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await p).toBe('NETWORK');
    const ctrl = new AbortController();
    const q = patient(down, { signal: ctrl.signal }).catch((e: Error) => e.name);
    await vi.advanceTimersByTimeAsync(100);
    ctrl.abort();
    expect(await q).toBe('AbortError');
  });
});
