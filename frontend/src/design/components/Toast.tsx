import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';

interface ToastItem {
  id: number;
  message: string;
}

const ToastContext = createContext<((message: string) => void) | null>(null);

/**
 * 토스트: 방금 한 일의 결과를 짧게 알린다 ("저장했어요").
 * role=status(aria-live=polite) 라 스크린리더가 읽되, 하던 일을 끊지 않는다.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);

  const toast = useCallback((message: string) => {
    const id = ++seq.current;
    // 한 번에 두 개까지만 보여 준다.
    setItems((prev) => [...prev.slice(-1), { id, message }]);
    window.setTimeout(() => setItems((prev) => prev.filter((t) => t.id !== id)), 2800);
  }, []);

  const value = useMemo(() => toast, [toast]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toast-region" role="status" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className="toast">
            {t.message}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): (message: string) => void {
  const c = useContext(ToastContext);
  if (!c) throw new Error('ToastProvider 가 필요합니다.');
  return c;
}
