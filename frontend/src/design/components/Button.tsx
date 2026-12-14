import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react';
import { Link, type LinkProps } from 'react-router-dom';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';

interface StyleProps {
  variant?: Variant;
  size?: 'md' | 'sm';
  block?: boolean;
}

function classes({ variant = 'secondary', size = 'md', block }: StyleProps, extra?: string) {
  return ['btn', `btn--${variant}`, size === 'sm' && 'btn--sm', block && 'btn--block', extra].filter(Boolean).join(' ');
}

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & StyleProps & { children: ReactNode; ref?: Ref<HTMLButtonElement> };

/** 버튼. 기본은 type="button" (폼 안에서 의도치 않게 제출되지 않도록). 터치 영역 44px 이상. */
export function Button({ variant, size, block, className, type = 'button', children, ...rest }: ButtonProps) {
  return (
    <button type={type} className={classes({ variant, size, block }, className)} {...rest}>
      {children}
    </button>
  );
}

/** 다른 화면으로 이동하는 버튼 모양 링크 */
export function ButtonLink({ variant, size, block, className, children, ...rest }: LinkProps & StyleProps) {
  return (
    <Link className={classes({ variant, size, block }, className)} {...rest}>
      {children}
    </Link>
  );
}

export type IconButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> & {
  /** 아이콘만 있는 버튼은 이름이 꼭 있어야 한다 (스크린리더용) */
  label: string;
  children: ReactNode;
};

export function IconButton({ label, className, type = 'button', children, ...rest }: IconButtonProps) {
  return (
    <button type={type} className={['icon-btn', className].filter(Boolean).join(' ')} aria-label={label} title={label} {...rest}>
      {children}
    </button>
  );
}
