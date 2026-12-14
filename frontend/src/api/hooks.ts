import { useCallback, useEffect, useRef, useState } from 'react';
import { cacheGeneration, onCacheCleared, readCache, writeCache } from './cache';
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

/** 방금 받은 값이면 화면을 열 때 다시 받지 않는다 (미리 받아 둔 직후에 같은 요청을 또 보내지 않게) */
const FRESH_MS = 5_000;
/** 같은 주소로 가고 있는 요청. 화면과 미리 받기가 같은 것을 원하면 요청은 한 번만 간다 */
const inflight = new Map<string, Promise<unknown>>();
// 무언가를 저장한 뒤에는, 그 전에 보낸 요청(바뀌기 전의 값이 올 수 있다)에 올라타지 않고 새로 보낸다
onCacheCleared(() => inflight.clear());

function load<T>(path: string): Promise<T> {
  const running = inflight.get(path);
  if (running) return running as Promise<T>;
  const startedAt = cacheGeneration();
  const p = get<T>(path)
    .then((data) => {
      writeCache(path, data, startedAt);
      return data;
    })
    .finally(() => {
      if (inflight.get(path) === p) inflight.delete(path);
    });
  inflight.set(path, p);
  return p;
}

/** 곧 열 화면의 값을 미리 받아 둔다. 이미 받아 둔 것은 건너뛰고, 실패하면 조용히 넘어간다 (그 화면이 열릴 때 다시 받는다) */
export function prefetch(path: string): void {
  if (readCache(path) || inflight.has(path)) return;
  load(path).catch(() => undefined);
}

/**
 * GET 한 번. path 가 바뀌거나 reload() / deps 가 바뀌면 다시 받는다.
 * path 가 null 이면 요청하지 않는다. 다른 주소(다른 달, 다른 날)의 값은 절대 보여 주지 않는다.
 *
 * 화면을 열 때(또는 주소가 바뀔 때) 받아 둔 값(api/cache.ts)이 있으면 기다리지 않고 바로 보여 준다:
 *  - 방금 받은 값이면 그대로 쓴다.
 *  - 조금 지난 값이면 먼저 보여 주고 뒤에서 조용히 다시 받아 바꾼다 (다른 기기에서 바꾼 것이 따라온다).
 * 같은 주소인데 deps 가 바뀌었거나 reload() 를 불렀으면 받아 둔 값을 믿지 않고 반드시 다시 받는다.
 * 저장·삭제를 하면 받아 둔 값이 비워지므로, 바뀌기 전의 값이 보이는 일은 없다.
 */
export function useApi<T>(path: string | null, deps: unknown[] = []): ApiState<T> {
  const [entry, setEntry] = useState<{ path: string; data: T } | null>(null);
  const [failure, setFailure] = useState<{ path: string; message: string } | null>(null);
  const [fetching, setFetching] = useState<string | null>(() => (path !== null && !readCache(path) ? path : null));
  const [tick, setTick] = useState(0);
  const lastPath = useRef<string | null>(null);

  useEffect(() => {
    if (path === null) {
      lastPath.current = null;
      setFetching(null);
      return;
    }
    // 같은 주소로 다시 도는 것 = deps 가 바뀌었거나 reload() → 반드시 다시 받는다
    const forced = lastPath.current === path;
    lastPath.current = path;
    const hit = forced ? null : readCache<T>(path);
    if (hit) {
      setEntry({ path, data: hit.data });
      setFailure(null);
      setFetching(null);
      if (hit.ageMs < FRESH_MS) return;
    } else {
      setFetching(path);
    }
    let alive = true;
    load<T>(path)
      .then((data) => {
        if (!alive) return;
        setEntry({ path, data });
        setFailure(null);
        setFetching(null);
      })
      .catch((e) => {
        // 받아 둔 값을 보여 주고 있을 때 조용히 다시 받다가 실패한 것은 알리지 않는다 (보이는 값은 그대로 쓸 수 있다)
        if (!alive || hit) return;
        setFailure({ path, message: errorMessage(e) });
        setFetching(null);
      });
    return () => {
      alive = false;
    };
  }, [path, tick, ...deps]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  // 주소가 막 바뀐 순간(아직 effect 가 돌기 전)에도 받아 둔 값이 있으면 그것부터 보여 준다
  const data = path === null ? null : entry && entry.path === path ? entry.data : (readCache<T>(path)?.data ?? null);
  const error = failure && failure.path === path ? failure.message : null;
  // 주소가 바뀐 직후(아직 effect 가 돌기 전)도 "불러오는 중"으로 본다.
  const busy = path !== null && (fetching === path || (data === null && error === null));
  return { data, error, loading: busy && data === null, stale: busy && data !== null, reload };
}
