import { useCallback, useEffect, useState } from 'react';
import { errorMessage, get } from './client';

export interface ApiState<T> {
  /** 이 주소로 마지막에 받은 값. 같은 주소를 다시 불러오는 동안에는 이전 값을 유지한다 (깜빡임 없음). */
  data: T | null;
  error: string | null;
  /** 처음 불러오는 중 (아직 보여 줄 값이 없음) */
  loading: boolean;
  /** 값은 있지만 새로 받아 오는 중 */
  stale: boolean;
  reload: () => void;
}

/**
 * GET 한 번. path 가 바뀌거나 reload() / deps 가 바뀌면 다시 받는다.
 * path 가 null 이면 요청하지 않는다. 화면을 떠나면 진행 중인 요청을 취소한다.
 * 다른 주소(다른 달, 다른 날)의 값은 절대 보여 주지 않는다.
 */
export function useApi<T>(path: string | null, deps: unknown[] = []): ApiState<T> {
  const [entry, setEntry] = useState<{ path: string; data: T } | null>(null);
  const [failure, setFailure] = useState<{ path: string; message: string } | null>(null);
  const [fetching, setFetching] = useState<string | null>(path);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (path === null) {
      setFetching(null);
      return;
    }
    const ctrl = new AbortController();
    setFetching(path);
    get<T>(path, ctrl.signal)
      .then((data) => {
        setEntry({ path, data });
        setFailure(null);
        setFetching(null);
      })
      .catch((e) => {
        if ((e as Error).name === 'AbortError') return;
        setFailure({ path, message: errorMessage(e) });
        setFetching(null);
      });
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, tick, ...deps]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  const data = entry && entry.path === path ? entry.data : null;
  const error = failure && failure.path === path ? failure.message : null;
  // 주소가 바뀐 직후(아직 effect 가 돌기 전)도 "불러오는 중"으로 본다.
  const busy = path !== null && (fetching === path || (data === null && error === null));
  return { data, error, loading: busy && data === null, stale: busy && data !== null, reload };
}
