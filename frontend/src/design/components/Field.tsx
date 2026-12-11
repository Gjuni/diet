import { cloneElement, useId, type ReactElement, type ReactNode } from 'react';

/**
 * 라벨 + 입력 + (도움말 | 오류). 라벨은 항상 입력 칸 밖에 보인다.
 * 오류가 있으면 입력에 aria-invalid 와 설명을 연결해 스크린리더가 읽게 한다.
 */
export function Field({
  label,
  hint,
  error,
  unit,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: string | null;
  /** 입력 칸 오른쪽에 붙는 단위 (kg, g ...) */
  unit?: string;
  children: ReactElement<Record<string, unknown>>;
}) {
  const id = useId();
  const describedBy = error ? `${id}-err` : hint ? `${id}-hint` : undefined;
  const control = cloneElement(children, {
    id,
    'aria-invalid': error ? true : undefined,
    'aria-describedby': describedBy,
  });
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      {unit ? (
        <div className="input-affix">
          {control}
          <span className="input-affix__unit" aria-hidden="true">
            {unit}
          </span>
        </div>
      ) : (
        control
      )}
      {error ? (
        <p className="field__error" id={`${id}-err`} role="alert">
          {error}
        </p>
      ) : hint ? (
        <p className="field__hint" id={`${id}-hint`}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}

/** 켜고 끄는 설정. 실제 체크박스(role=switch)라 키보드·스크린리더가 그대로 동작한다. */
export function Switch({
  label,
  description,
  checked,
  onChange,
  disabled,
}: {
  label: ReactNode;
  description?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="switch">
      <span className="grow">
        <span style={{ fontWeight: 500 }}>{label}</span>
        {description && <span className="small sub" style={{ display: 'block' }}>{description}</span>}
      </span>
      <input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}
