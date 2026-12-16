import { ApiError } from '../api/client';

/** 잠시 뒤에 다시 보내면 되는 실패: 연결이 끊김, 서버·중계 서버가 잠깐 응답하지 않음, 요청이 몰림 */
export function isPassing(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  // 하루 한도·사진 형식처럼 이유가 있는 거절(서버가 붙인 코드)은 다시 보내도 같다
  return err.code === 'NETWORK' || err.code === 'RATE_LIMITED' || err.code === 'AI_BUSY' || /^HTTP_(429|50[0234])$/.test(err.code);
}

const aborted = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

/** ms 만큼 쉰다. 취소되면 바로 끝낸다 */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(aborted());
    const onAbort = () => {
      clearTimeout(timer);
      reject(aborted());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 잠깐의 실패를 화면에 내보내지 않고 조금 쉬었다 다시 보낸다 (1초, 2초, 4초, 그 뒤로 8초 간격, forMs 동안).
 * 휴대폰에서 다른 앱에 다녀오면 기다리던 요청이 끊긴다 → 돌아와서 이어서 묻는다.
 * 여러 번 보내도 되는 요청에만 쓴다 (조회, 같은 사진이면 같은 작업을 돌려주는 사진 분석 접수).
 */
export async function patient<T>(send: () => Promise<T>, opts: { signal?: AbortSignal; forMs?: number; firstMs?: number } = {}): Promise<T> {
  const until = Date.now() + (opts.forMs ?? 90_000);
  let wait = opts.firstMs ?? 1_000;
  for (;;) {
    try {
      return await send();
    } catch (err) {
      if (opts.signal?.aborted || !isPassing(err) || Date.now() + wait > until) throw err;
      await pause(wait, opts.signal);
      wait = Math.min(8_000, wait * 2);
    }
  }
}
