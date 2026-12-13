import { useRef, type KeyboardEvent, type ReactNode } from 'react';

export interface Option<T extends string> {
  value: T;
  label: ReactNode;
}

/** 방향키로 옆 선택지로 옮기는 라디오 묶음 공통 동작 */
export function useRovingRadio<T extends string>(options: Array<Option<T>>, value: T, onChange: (v: T) => void) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const onKeyDown = (e: KeyboardEvent) => {
    const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    const i = options.findIndex((o) => o.value === value);
    const next = (Math.max(i, 0) + dir + options.length) % options.length;
    onChange(options[next]!.value);
    refs.current[next]?.focus();
  };
  // 고른 것이 없으면 첫 번째가 Tab 으로 들어오는 자리
  const tabStop = options.some((o) => o.value === value) ? value : options[0]?.value;
  return { refs, onKeyDown, tabStop };
}

/** 두세 개 중 하나를 고르는 전환 컨트롤 (기간, 수입/지출 등) */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  label,
  block,
}: {
  options: Array<Option<T>>;
  value: T;
  onChange: (v: T) => void;
  /** 무엇을 고르는지 (스크린리더용) */
  label: string;
  block?: boolean;
}) {
  const { refs, onKeyDown, tabStop } = useRovingRadio(options, value, onChange);
  const index = options.findIndex((o) => o.value === value);
  return (
    <div
      className={`seg seg--thumb${block ? ' seg--block' : ''}`}
      role="radiogroup"
      aria-label={label}
      onKeyDown={onKeyDown}
      style={{ ['--seg-count' as string]: options.length, ['--seg-index' as string]: Math.max(0, index) }}
      data-none={index < 0 ? 'true' : undefined}
    >
      {options.map((o, i) => (
        <button
          key={o.value}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          className="seg__opt"
          aria-checked={o.value === value}
          tabIndex={o.value === tabStop ? 0 : -1}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
