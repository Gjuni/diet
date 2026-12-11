import { useEffect, useState, type ReactNode } from 'react';
import { Button } from './Button';

/**
 * 되돌릴 수 없는 일(삭제 등)을 위한 두 번 누르기 버튼.
 * 한 번 누르면 무엇이 일어나는지 다시 말해 주고, 4초 안에 한 번 더 누르면 실행한다.
 * 줄마다 삭제 버튼을 늘어놓지 않기 위해, 수정 시트 안에서만 쓴다.
 */
export function ConfirmButton({
  children,
  confirmLabel,
  onConfirm,
  disabled,
  block = true,
  quiet = false,
}: {
  children: ReactNode;
  /** 두 번째에 보여 줄 문구 (예: "한 번 더 누르면 삭제해요") */
  confirmLabel: string;
  onConfirm: () => void | Promise<void>;
  disabled?: boolean;
  block?: boolean;
  /** 작은 글자 버튼으로 (카드마다 하나씩 놓일 때 화면이 삭제 버튼으로 채워지지 않게) */
  quiet?: boolean;
}) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), 4000);
    return () => window.clearTimeout(t);
  }, [armed]);

  return (
    <Button
      variant={quiet && !armed ? 'ghost' : 'danger'}
      size={quiet ? 'sm' : 'md'}
      block={quiet ? false : block}
      disabled={disabled || busy}
      aria-live="polite"
      onClick={async () => {
        if (!armed) {
          setArmed(true);
          return;
        }
        setBusy(true);
        try {
          await onConfirm();
        } finally {
          setBusy(false);
          setArmed(false);
        }
      }}
    >
      {armed ? confirmLabel : children}
    </Button>
  );
}
