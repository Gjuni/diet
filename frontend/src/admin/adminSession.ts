import { useSyncExternalStore } from 'react';

/**
 * 관리자 로그인 상태. 토큰은 메모리에만 둔다 (저장하지 않는다 → 새로 고치면 다시 로그인).
 * 관리자 로그인 화면(/adminLogin)과 관리자 화면(/admin)이 함께 쓴다. 일반 계정의 로그인 상태와는 아무 관계가 없다.
 */
let token: string | null = null;
const listeners = new Set<() => void>();

export const adminSession = {
  get: () => token,
  set(next: string | null) {
    token = next;
    for (const l of listeners) l();
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

export const useAdminToken = () => useSyncExternalStore(adminSession.subscribe, adminSession.get);
