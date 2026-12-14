import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { clearCache } from '../api/cache';
import { api } from '../api/client';
import type { ServerTime } from '../api/types';
import { kstDate, kstHour, kstTime } from '../lib/date';

/**
 * 서버 시각 컨텍스트
 *  - 기기 시간을 믿지 않는다: GET /api/time 으로 서버 시각과의 차이(offset)를 구해 보정한다.
 *  - 달력의 "오늘"은 서버 KST 날짜. 앱을 켜 둔 채 자정이 지나도 30초마다 갱신되고,
 *    화면으로 돌아올 때(visibilitychange)와 5분마다 서버와 다시 맞춘다.
 */
interface Ctx {
  today: string;
  nowMs: () => number;
  nowKst: () => { time: string; hour: number };
}

const TimeContext = createContext<Ctx | null>(null);

export function ServerTimeProvider({ children }: { children: ReactNode }) {
  const offset = useRef(0);
  const [today, setToday] = useState(() => kstDate(Date.now()));

  const nowMs = useCallback(() => Date.now() + offset.current, []);

  const resync = useCallback(async () => {
    try {
      const sent = Date.now();
      const t = await api<ServerTime>('/time', { auth: false });
      const rtt = Date.now() - sent;
      offset.current = t.now_ms + rtt / 2 - Date.now();
      setToday(t.kst_date);
    } catch {
      // 오프라인이면 마지막 offset 유지
    }
  }, []);

  useEffect(() => {
    void resync();
    const tick = setInterval(() => setToday(kstDate(Date.now() + offset.current)), 30_000);
    const sync = setInterval(() => void resync(), 5 * 60_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void resync();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(tick);
      clearInterval(sync);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [resync]);

  // 날짜가 바뀌면 받아 둔 값을 버린다 (어제의 "오늘"을 보여 주지 않게)
  const seenToday = useRef(today);
  useEffect(() => {
    if (seenToday.current === today) return;
    seenToday.current = today;
    clearCache();
  }, [today]);

  const value = useMemo<Ctx>(
    () => ({
      today,
      nowMs,
      nowKst: () => {
        const ms = nowMs();
        return { time: kstTime(ms), hour: kstHour(ms) };
      },
    }),
    [today, nowMs],
  );
  return <TimeContext.Provider value={value}>{children}</TimeContext.Provider>;
}

export function useServerTime(): Ctx {
  const c = useContext(TimeContext);
  if (!c) throw new Error('ServerTimeProvider 가 필요합니다.');
  return c;
}
