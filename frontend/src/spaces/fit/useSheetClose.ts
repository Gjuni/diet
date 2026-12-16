import { useRef, useState } from 'react';

/**
 * 적으면 저장되는 시트를 닫을 때의 규칙 (세트 기록 · 유산소 · 운동 시간이 함께 쓴다).
 *  - 닫으면 남은 것을 저장하고 닫는다.
 *  - 저장하지 못했거나 저장할 수 없는 값이 남아 있으면 한 번은 닫지 않고 알려 준다. 그 상태에서 한 번 더 닫으면 그대로 닫는다.
 *  - 무엇이 빠졌는지는 칸을 떠난 뒤에만 알려 준다 (적는 도중에 빨갛게 만들지 않는다).
 */
export function useSheetClose({
  auto,
  problem,
  typed,
  onClose,
}: {
  auto: { error: string | null; flush: () => Promise<boolean> };
  /** 지금 적힌 값에서 저장할 수 없는 것 */
  problem: string | null;
  /** 적혀 있는 것 전부 (고치면 달라진다) */
  typed: string;
  onClose: () => void | Promise<void>;
}) {
  const [leftAt, setLeftAt] = useState<string | null>(null);
  const [warnedAt, setWarnedAt] = useState<string | null>(null);
  const warned = warnedAt === typed;
  const closing = useRef(false);

  const close = () => {
    if (closing.current) return;
    closing.current = true;
    void auto
      .flush()
      .then(async (ok) => {
        if ((!ok || problem) && !warned) {
          setLeftAt(typed);
          setWarnedAt(typed);
        } else await onClose();
      })
      .finally(() => {
        closing.current = false;
      });
  };
  const leaveField = () => {
    setLeftAt(typed);
    void auto.flush();
  };
  return { message: auto.error ?? (leftAt === typed ? problem : null), warned: warned && (problem !== null || auto.error !== null), leaveField, close };
}
