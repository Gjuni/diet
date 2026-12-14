import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Space } from '../layout/AppShell';

export type ThemeChoice = 'system' | 'light' | 'dark';
const KEY = 'jjanfit.theme';
/**
 * 주소창·상태 표시줄 색(theme-color) = 상단 바의 색. 공간 안에서는 그 공간의 옅은 색이다.
 * tokens.css 의 --color-bg / --color-money-wash / --color-fit-wash 와 같은 값 (`npm run check:contrast` 가 맞는지 본다).
 */
const THEME_COLOR = {
  light: { none: '#F3EEE4', money: '#DAEFE1', fit: '#FBE3D0' },
  dark: { none: '#111315', money: '#12271F', fit: '#2B1C12' },
} as const;

function readChoice(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

interface ThemeCtx {
  choice: ThemeChoice;
  /** 실제로 적용된 테마 */
  resolved: 'light' | 'dark';
  setChoice: (c: ThemeChoice) => void;
}

const Ctx = createContext<ThemeCtx | null>(null);

/**
 * 테마: 기기 설정 따르기 / 밝게 / 어둡게. 선택은 이 기기(localStorage)에만 저장한다.
 * <html data-theme> 로 적용한다. 주소창 색(theme-color)은 useThemeColor 가 공간에 맞춰 정한다.
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [choice, setChoiceState] = useState<ThemeChoice>(readChoice);
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const resolved = choice === 'system' ? (systemDark ? 'dark' : 'light') : choice;

  useEffect(() => {
    document.documentElement.dataset.theme = resolved;
  }, [resolved]);

  const setChoice = useCallback((c: ThemeChoice) => {
    setChoiceState(c);
    try {
      if (c === 'system') localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, c);
    } catch {
      // 저장소를 쓸 수 없으면 이번 방문 동안만 적용된다.
    }
  }, []);

  const value = useMemo(() => ({ choice, resolved, setChoice }), [choice, resolved, setChoice]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useTheme(): ThemeCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('ThemeProvider 가 필요합니다.');
  return c;
}

/** 주소창·상태 표시줄 색을 지금 테마와 공간에 맞춘다 */
export function useThemeColor(space: Space): void {
  const { resolved } = useTheme();
  useEffect(() => {
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLOR[resolved][space]);
  }, [resolved, space]);
}
