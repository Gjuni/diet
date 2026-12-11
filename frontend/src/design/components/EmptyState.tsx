import type { ReactNode } from 'react';

/** 빈 화면은 다음에 할 일을 알려 준다. */
export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <p className="empty__title">{title}</p>
      {children && <p className="small">{children}</p>}
      {action}
    </div>
  );
}

/** 불러오는 중. 스크린리더에도 알린다. */
export function Loading({ label = '불러오는 중' }: { label?: string }) {
  return (
    <div className="loading" role="status">
      <span className="spinner" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

export function ErrorNotice({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="notice notice--error split" role="alert">
      <span>{message}</span>
      {onRetry && (
        <button type="button" className="btn btn--ghost btn--sm" onClick={onRetry}>
          다시 시도
        </button>
      )}
    </div>
  );
}
