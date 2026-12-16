import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '../api/client';

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

/**
 * 적으면 저장되는 칸의 저장 순서를 맡는다 (체중 칸과 같은 방식).
 *  - 손을 멈추고 delayMs 가 지나면 저장한다. flush 를 부르면(칸을 떠날 때, 닫을 때, 화면을 가릴 때) 바로 저장한다.
 *  - 저장은 한 번에 하나씩: 저장하는 사이에 더 적으면, 끝난 뒤 마지막 값으로 한 번 더 저장한다 (먼저 보낸 것이 나중 것을 덮지 않는다).
 *  - 이미 저장한 값과 같으면 보내지 않는다. 실패한 값은 들고 있다가 다음에 다시 보낸다.
 */
export class AutoSaver<T> {
  private savedKey: string | null;
  private next: { value: T; key: string } | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<boolean> | null = null;
  /** 기다리지 말고 남은 것까지 모두 저장하라는 뜻 (칸을 떠날 때·닫을 때) */
  private now = false;

  constructor(
    private readonly opts: { initial: T | null; delayMs: number; save: (value: T) => Promise<void>; onStatus: (status: SaveStatus, error: string | null) => void },
  ) {
    this.savedKey = opts.initial === null ? null : JSON.stringify(opts.initial);
  }

  /** 지금 적혀 있는 값. null = 아직 저장할 것이 없다 (기다리던 저장도 그만둔다) */
  update(value: T | null): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const key = value === null ? null : JSON.stringify(value);
    if (value === null || key === null || (key === this.savedKey && !this.running)) {
      this.next = null;
      return;
    }
    if (this.next?.key !== key) this.next = { value, key };
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run();
    }, this.opts.delayMs);
  }

  /** 남은 것을 바로 저장한다. 저장하지 못한 것이 남지 않았으면 true */
  flush(): Promise<boolean> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.now = true;
    return this.run();
  }

  private run(): Promise<boolean> {
    this.running ??= this.drain().finally(() => {
      this.running = null;
      this.now = false;
    });
    return this.running;
  }

  private async drain(): Promise<boolean> {
    let sent = false;
    while (this.next) {
      const job = this.next;
      if (job.key === this.savedKey) {
        this.next = null;
        break;
      }
      this.opts.onStatus('saving', null);
      try {
        await this.opts.save(job.value);
      } catch (e) {
        this.opts.onStatus('error', errorMessage(e));
        return false; // 값은 들고 있다 → 다음 입력이나 flush 에서 다시 보낸다
      }
      sent = true;
      this.savedKey = job.key;
      if (this.next === job) this.next = null;
      // 저장하는 사이에 더 적는 중이면 손을 멈출 때까지 기다린다 (그 저장은 타이머가 한다)
      else if (this.timer !== undefined && !this.now) break;
    }
    if (sent) this.opts.onStatus('saved', null);
    return true;
  }
}

/**
 * 적으면 저장되는 시트. value 가 바뀌면 잠시 뒤 저장하고, 화면을 떠나거나 가릴 때(다른 앱으로 갈 때) 남은 것을 저장한다.
 * value 는 매번 새로 만들어도 된다 (내용이 같으면 보내지 않는다).
 */
export function useAutoSave<T>(value: T | null, opts: { initial: T | null; save: (value: T) => Promise<void>; delayMs?: number }) {
  const [state, setState] = useState<{ status: SaveStatus; error: string | null }>({ status: 'idle', error: null });
  const save = useRef(opts.save);
  save.current = opts.save;
  const ref = useRef<AutoSaver<T> | null>(null);
  ref.current ??= new AutoSaver<T>({
    initial: opts.initial,
    delayMs: opts.delayMs ?? 900,
    save: (v) => save.current(v),
    onStatus: (status, error) => setState({ status, error }),
  });
  const saver = ref.current;
  const key = value === null ? null : JSON.stringify(value);
  const latest = useRef(value);
  latest.current = value;

  useEffect(() => {
    saver.update(latest.current);
  }, [saver, key]);

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') void saver.flush();
    };
    document.addEventListener('visibilitychange', onHide);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      void saver.flush();
    };
  }, [saver]);

  return { ...state, flush: () => saver.flush() };
}

/** 저장 상태 한 줄 (체중 칸과 같은 말) */
export const SAVE_TEXT: Record<SaveStatus, string> = { idle: '입력하면 자동으로 저장돼요', saving: '저장하는 중', saved: '저장했어요', error: '저장하지 못했어요' };
