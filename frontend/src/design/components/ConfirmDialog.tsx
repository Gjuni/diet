import { useEffect, useId, useRef, type KeyboardEvent, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import { Button } from './Button';

/**
 * 되돌릴 수 없는 일을 하기 전에 한 번 묻는 작은 창 (화면 한가운데).
 *  - 열리면 "취소"에 초점이 간다 (실수로 Enter 를 눌러도 지워지지 않게). Tab 은 두 버튼 사이에서만 돈다.
 *  - Esc · 바깥 누르기 · 취소 = 그만두기.
 * 시트 위에서도 뜬다 (시트보다 위에 그린다. 키 입력은 여기서 멈춰 시트가 닫히지 않는다).
 * 이 창 안의 누르기·밀기는 창을 띄운 쪽(목록의 줄, 탭 화면)으로 전달하지 않는다 — React 에서는 포털 안의 이벤트도 부모로 올라간다.
 */
const stop = (e: SyntheticEvent) => e.stopPropagation();

export function ConfirmDialog({
  title,
  detail,
  confirmLabel = '삭제',
  onConfirm,
  onCancel,
}: {
  title: string;
  /** 무엇을 지우는지 (이름 한 줄) */
  detail?: string;
  confirmLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const titleId = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    cancel.current?.focus();
    return () => prev?.focus?.();
  }, []);

  const onKeyDown = (e: KeyboardEvent) => {
    // 아래에 깔린 시트가 이 키를 받아 닫히거나 초점을 옮기지 않게 여기서 멈춘다
    e.stopPropagation();
    if (e.key === 'Escape') onCancel();
    else if (e.key === 'Tab') {
      e.preventDefault();
      (document.activeElement === cancel.current ? confirm : cancel).current?.focus();
    }
  };

  return createPortal(
    <div
      className="dialog-scrim"
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onCancel();
      }}
      onKeyDown={onKeyDown}
      onClick={stop}
      onPointerDown={stop}
      onPointerMove={stop}
      onPointerUp={stop}
      onTouchStart={stop}
      onTouchMove={stop}
      onTouchEnd={stop}
    >
      <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby={titleId}>
        <h2 id={titleId}>{title}</h2>
        {detail && <p className="dialog__detail">{detail}</p>}
        <div className="dialog__actions">
          <Button ref={cancel} variant="secondary" onClick={onCancel}>
            취소
          </Button>
          <Button ref={confirm} variant="danger" onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>,
    document.getElementById('app-root') ?? document.body,
  );
}
