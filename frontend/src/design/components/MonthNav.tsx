import { addMonths, formatMonthKo } from '../../lib/date';
import { IconButton } from './Button';
import { IconChevronLeft, IconChevronRight } from './Icons';

/** ‹ 2026년 12월 › — 다음 달 버튼은 이번 달에서 멈춘다 (미래 달에는 기록할 수 없다). */
export function MonthNav({
  month,
  currentMonth,
  onChange,
}: {
  month: string;
  /** 서버 기준 이번 달 */
  currentMonth: string;
  onChange: (month: string) => void;
}) {
  return (
    <div className="split">
      <IconButton label="이전 달" onClick={() => onChange(addMonths(month, -1))}>
        <IconChevronLeft />
      </IconButton>
      <div className="cluster" style={{ justifyContent: 'center' }}>
        <h1 aria-live="polite">{formatMonthKo(month)}</h1>
        {month !== currentMonth && (
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => onChange(currentMonth)}>
            이번 달로
          </button>
        )}
      </div>
      <IconButton label="다음 달" disabled={month >= currentMonth} onClick={() => onChange(addMonths(month, 1))}>
        <IconChevronRight />
      </IconButton>
    </div>
  );
}
