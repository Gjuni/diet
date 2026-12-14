/**
 * 받아 둔 값 (GET 응답). 메모리에만 두고, 이 탭이 열려 있는 동안만 쓴다.
 * 화면을 오갈 때 같은 주소를 다시 열면 서버를 기다리지 않고 바로 보여 주기 위한 것이다 (api/hooks.ts 의 useApi 가 쓴다).
 *
 *  - 무언가를 저장·수정·삭제하면 그 값에 걸린 것을 비운다 → 바뀌기 전의 값을 보여 주지 않는다.
 *    가계부를 바꾸면 가계부와 대시보드만, 식단·운동·체중을 바꾸면 가계부만 빼고, 그 밖의 것(프로필·설정 등)을 바꾸면 전부 비운다.
 *  - 로그아웃·날짜가 바뀔 때는 전부 비운다 (다른 사람의 값, 어제의 "오늘"이 남지 않게).
 *  - 10분이 지난 값은 쓰지 않는다.
 */
interface Entry {
  data: unknown;
  at: number;
}

const KEEP_MS = 10 * 60_000;
const store = new Map<string, Entry>();
const listeners = new Set<() => void>();
/** 비울 때마다 1씩 는다. 비우기 전에 보낸 요청의 응답(바뀌기 전의 값일 수 있다)을 넣지 않는 데 쓴다 */
let generation = 0;

export const cacheGeneration = () => generation;

export function readCache<T>(path: string): { data: T; ageMs: number } | null {
  const hit = store.get(path);
  if (!hit) return null;
  const ageMs = Date.now() - hit.at;
  if (ageMs > KEEP_MS) {
    store.delete(path);
    return null;
  }
  return { data: hit.data as T, ageMs };
}

export function writeCache(path: string, data: unknown, startedAt: number): void {
  if (startedAt !== generation) return;
  store.set(path, { data, at: Date.now() });
}

/** 가계부만 바꾸는 요청 → 가계부와 대시보드의 값만 비우면 된다 */
const isMoneyWrite = (path: string) => path.startsWith('/money/');
/** 식단·운동·체중만 바꾸는 요청 → 가계부의 값은 그대로 둔다 */
const FIT_WRITES = ['/meals', '/meal-items/', '/days/', '/workouts/'];
const isFitWrite = (path: string) => FIT_WRITES.some((p) => path.startsWith(p));
const isMoneyKey = (key: string) => key.startsWith('/money/');

/**
 * 값을 비운다. writtenPath 를 주면 그 요청이 바꿨을 수 있는 것만, 없으면 전부.
 * 비운 뒤에는 듣고 있는 쪽(미리 받기)에 알린다.
 */
export function clearCache(writtenPath?: string): void {
  generation += 1;
  if (writtenPath && isMoneyWrite(writtenPath)) {
    for (const key of [...store.keys()]) if (isMoneyKey(key) || key.startsWith('/home/')) store.delete(key);
  } else if (writtenPath && isFitWrite(writtenPath)) {
    for (const key of [...store.keys()]) if (!isMoneyKey(key)) store.delete(key);
  } else {
    store.clear();
  }
  for (const fn of listeners) fn();
}

export function onCacheCleared(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
