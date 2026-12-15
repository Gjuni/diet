import { describe, expect, it, vi } from 'vitest';
import { leaveSaving } from './workoutUtil';

/** 운동 기록 시트(세트 기록·유산소·운동 시간)를 저장 버튼 없이 닫을 때의 규칙 */
describe('운동 기록: 저장을 누르지 않고 닫아도 저장된다', () => {
  const run = (over: Partial<Parameters<typeof leaveSaving>[0]> = {}) => {
    const o = { dirty: true, busy: false, warned: false, save: vi.fn(async () => true), close: vi.fn(), warn: vi.fn(), ...over };
    leaveSaving(o);
    return o;
  };

  it('고친 것이 있으면 닫을 때 저장한다 (닫는 것은 저장이 끝난 뒤 저장 쪽이 한다)', async () => {
    const o = run();
    expect(o.save).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(o.warn).not.toHaveBeenCalled();
    expect(o.close).not.toHaveBeenCalled();
  });

  it('고친 것이 없으면 저장 요청 없이 그냥 닫는다', () => {
    const o = run({ dirty: false });
    expect(o.save).not.toHaveBeenCalled();
    expect(o.close).toHaveBeenCalledTimes(1);
  });

  it('저장하지 못하면 닫지 않고 알린다. 그 상태에서 한 번 더 닫으면 저장하지 않고 닫는다', async () => {
    const failed = run({ save: vi.fn(async () => false) });
    await Promise.resolve();
    await Promise.resolve();
    expect(failed.warn).toHaveBeenCalledTimes(1);
    expect(failed.close).not.toHaveBeenCalled();
    const again = run({ warned: true });
    expect(again.save).not.toHaveBeenCalled();
    expect(again.close).toHaveBeenCalledTimes(1);
  });

  it('저장하는 중에는 닫기를 여러 번 눌러도 다시 저장하지 않는다', () => {
    const o = run({ busy: true });
    expect(o.save).not.toHaveBeenCalled();
    expect(o.close).not.toHaveBeenCalled();
  });
});
