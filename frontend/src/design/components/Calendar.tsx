import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { addDays, daysInMonth, formatDateKo, weekday } from '../../lib/date';

const DOW = ['일', '월', '화', '수', '목', '금', '토'];

/**
 * 범용 월 달력. 칸 안에 무엇을 그릴지(renderCell)와 스크린리더에 읽어 줄 설명(describe)은 쓰는 쪽이 정한다.
 *  - 오늘: 테두리 원 / 고른 날: 강조색으로 채운 원 (aria-pressed)
 *  - 미래 날짜는 고를 수 없다 (서버도 미래 날짜 쓰기를 403 으로 막는다).
 *    다만 예정 표시처럼 미리 보여 줄 것이 있으면 renderFuture / describeFuture 로 그린다
 *  - 방향키로 날짜 사이를 옮긴다 (Tab 은 달력 전체에 한 번만 멈춘다)
 */
export function Calendar({
  month,
  today,
  selected,
  onSelect,
  renderCell,
  describe,
  renderFuture,
  describeFuture,
}: {
  /** 'YYYY-MM' */
  month: string;
  today: string;
  selected?: string | null;
  onSelect: (date: string) => void;
  renderCell?: (date: string) => ReactNode;
  describe?: (date: string) => string | null | undefined;
  /** 아직 오지 않은 날의 칸 (고를 수는 없다) */
  renderFuture?: (date: string) => ReactNode;
  describeFuture?: (date: string) => string | null | undefined;
}) {
  const first = `${month}-01`;
  const total = daysInMonth(month);
  const cells: Array<string | null> = [
    ...Array<null>(weekday(first)).fill(null),
    ...Array.from({ length: total }, (_, i) => addDays(first, i)),
  ];
  while (cells.length % 7 !== 0) cells.push(null);

  const refs = useRef(new Map<string, HTMLButtonElement>());
  const inMonth = (d: string) => d.slice(0, 7) === month && d <= today;
  // Tab 으로 들어올 자리: 고른 날 → 오늘 → 고를 수 있는 마지막 날
  const lastEnabled = `${month}-01` <= today ? (addDays(first, total - 1) <= today ? addDays(first, total - 1) : today) : null;
  const tabStop = selected && inMonth(selected) ? selected : inMonth(today) ? today : lastEnabled;

  const onKeyDown = (e: KeyboardEvent, date: string) => {
    const step: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    const delta = step[e.key];
    if (delta === undefined) return;
    e.preventDefault();
    const target = addDays(date, delta);
    if (inMonth(target)) refs.current.get(target)?.focus();
  };

  return (
    <div className="cal" role="group" aria-label={`${Number(month.slice(0, 4))}년 ${Number(month.slice(5))}월 달력`}>
      {DOW.map((d) => (
        <div key={d} className="cal__dow" aria-hidden="true">
          {d}
        </div>
      ))}
      {cells.map((date, i) => {
        if (!date) return <div key={`blank-${i}`} className="cal__cell" aria-hidden="true" />;
        const isFuture = date > today;
        const isToday = date === today;
        const parts = [formatDateKo(date)];
        if (isToday) parts.push('오늘');
        if (isFuture) parts.push('아직 오지 않은 날');
        const extra = isFuture ? describeFuture?.(date) : describe?.(date);
        if (extra) parts.push(extra);
        const dow = weekday(date);
        const cls = ['cal__cell', dow === 0 && 'cal__cell--sun', dow === 6 && 'cal__cell--sat', isToday && 'cal__cell--today'].filter(Boolean).join(' ');
        return (
          <button
            key={date}
            ref={(el) => {
              if (el) refs.current.set(date, el);
              else refs.current.delete(date);
            }}
            type="button"
            className={cls}
            disabled={isFuture}
            aria-pressed={selected === undefined ? undefined : selected === date}
            aria-current={isToday ? 'date' : undefined}
            aria-label={parts.join(', ')}
            tabIndex={date === tabStop ? 0 : -1}
            onClick={() => onSelect(date)}
            onKeyDown={(e) => onKeyDown(e, date)}
          >
            <span className="cal__day">{Number(date.slice(8))}</span>
            {isFuture ? renderFuture?.(date) : renderCell?.(date)}
          </button>
        );
      })}
    </div>
  );
}
