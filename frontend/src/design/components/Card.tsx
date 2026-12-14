import type { HTMLAttributes, ReactNode, Ref } from 'react';

type CardProps = HTMLAttributes<HTMLElement> & {
  /** 화면에서의 자리를 재야 할 때 (예: 이 칸이 보이도록 화면을 내릴 때) */
  ref?: Ref<HTMLElement>;
  /** 구역 제목. 있으면 <section> 이 이 제목으로 이름 붙는다. */
  title?: ReactNode;
  /** 제목 오른쪽에 놓는 것 (버튼, 값 등) */
  action?: ReactNode;
  /** 안쪽 여백 없이 (목록을 가장자리까지 채울 때) */
  flush?: boolean;
  children: ReactNode;
};

/** 한 덩어리로 읽어야 하는 내용을 묶는 면. 카드 안에 카드를 넣지 않는다. */
export function Card({ title, action, flush, className, children, ...rest }: CardProps) {
  return (
    <section className={['card', flush && 'card--flush', className].filter(Boolean).join(' ')} {...rest}>
      {(title || action) && (
        <div className="card__head">
          {title ? <h2>{title}</h2> : <span />}
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

/** 이름 ····· 값. 장부·영수증의 이끎줄. */
export function Row({
  label,
  value,
  tone,
  text,
}: {
  label: ReactNode;
  value: ReactNode;
  tone?: 'income' | 'expense';
  /** 값이 숫자가 아니라 말일 때 ("아직", "기록 없음"): 숫자용 굵은 글꼴 대신 본문 글꼴로 */
  text?: boolean;
}) {
  return (
    <div className="row">
      <dt className="row__label">{label}</dt>
      <span className="row__leader" aria-hidden="true" />
      <dd className={['row__value', text && 'row__value--text', tone].filter(Boolean).join(' ')}>{value}</dd>
    </div>
  );
}

export function Rows({ children }: { children: ReactNode }) {
  return <dl className="rows">{children}</dl>;
}
