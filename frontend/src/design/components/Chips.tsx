import type { ReactNode } from 'react';
import { useRovingRadio, type Option } from './SegmentedControl';

/** 여러 개 중 하나를 고르는 칩 묶음 (카테고리 등). 색 점은 dot 으로 넘긴다. */
export function Chips<T extends string>({
  options,
  value,
  onChange,
  label,
  scroll,
  trailing,
}: {
  options: Array<Option<T> & { dot?: string | null }>;
  value: T | null;
  onChange: (v: T) => void;
  label: string;
  /** 한 줄로 두고 가로로 민다 */
  scroll?: boolean;
  /** 칩 뒤에 붙는 것 (예: "편집" 링크) */
  trailing?: ReactNode;
}) {
  const { refs, onKeyDown, tabStop } = useRovingRadio(options, (value ?? '') as T, onChange);
  return (
    <div className={`chips${scroll ? ' chips--scroll' : ''}`} role="radiogroup" aria-label={label} onKeyDown={onKeyDown}>
      {options.map((o, i) => (
        <button
          key={o.value}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          className="chip"
          aria-checked={o.value === value}
          tabIndex={o.value === tabStop ? 0 : -1}
          onClick={() => onChange(o.value)}
        >
          {o.dot !== undefined && <span className="dot" style={o.dot ? { ['--dot' as string]: o.dot } : undefined} aria-hidden="true" />}
          {o.label}
        </button>
      ))}
      {trailing}
    </div>
  );
}
