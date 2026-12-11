import { useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useApi } from '../../api/hooks';
import type { MoneyCalendarResponse, MoneyRecordsResponse } from '../../api/types';
import { Button, Calendar, Card, EmptyState, ErrorNotice, Loading, MonthNav, Row, Rows } from '../../design';
import { formatDateLong, isValidDate, isValidMonth } from '../../lib/date';
import { fmtKRW, fmtKRWShort, fmtKRWTiny, fmtSigned } from '../../lib/format';
import { useServerTime } from '../../time/ServerTime';
import { useMoney } from './MoneyLayout';
import { RecordList } from './RecordList';

/** 전월 대비 한 줄. 이번 달은 "지난달 같은 날까지"와 비교한다 (월 중간에 전월 전체와 비교하면 늘 덜 쓴 것처럼 보인다). */
function compareLine(c: MoneyCalendarResponse): string | null {
  const base = c.prev_same_period ?? c.prev;
  if (c.totals.expense === 0 && base.expense === 0) return null;
  const diff = c.totals.expense - base.expense;
  const versus = c.prev_same_period ? `지난달 ${Number(c.prev_same_period.through.slice(8))}일까지보다` : '전월보다';
  if (diff === 0) return `${versus.replace('보다', '와')} 지출이 같아요.`;
  return `${versus} ${fmtKRWShort(Math.abs(diff))} ${diff < 0 ? '덜' : '더'} 썼어요.`;
}

export function MoneyCalendarPage() {
  const { today } = useServerTime();
  const { revision, openNew } = useMoney();
  const [params, setParams] = useSearchParams();
  const currentMonth = today.slice(0, 7);
  const month = isValidMonth(params.get('m')) && params.get('m')! <= currentMonth ? params.get('m')! : currentMonth;

  const cal = useApi<MoneyCalendarResponse>(`/money/calendar?month=${month}`, [revision, today]);
  const list = useApi<MoneyRecordsResponse>(`/money/records?month=${month}`, [revision, today]);

  const byDate = useMemo(() => new Map((cal.data?.days ?? []).map((d) => [d.date, d])), [cal.data]);

  // 고른 날: 주소의 d → 이번 달이면 오늘 → 지난 달이면 기록이 있는 마지막 날
  const paramDate = params.get('d') ?? undefined;
  const selected =
    isValidDate(paramDate) && paramDate.slice(0, 7) === month && paramDate <= today
      ? paramDate
      : month === currentMonth
        ? today
        : (cal.data?.days.at(-1)?.date ?? null);

  const setMonth = (m: string) => setParams(m === currentMonth ? {} : { m }, { replace: true });
  const select = (date: string) => setParams(month === currentMonth ? { d: date } : { m: month, d: date }, { replace: true });

  const dayRecords = selected ? (list.data?.records.filter((r) => r.local_date === selected) ?? []) : [];
  const daySum = selected ? byDate.get(selected) : undefined;
  const line = cal.data ? compareLine(cal.data) : null;

  return (
    <>
      <MonthNav month={month} currentMonth={currentMonth} onChange={setMonth} />
      {cal.error && <ErrorNotice message={cal.error} onRetry={cal.reload} />}

      <Card aria-label="이 달의 합계" className={cal.stale ? 'is-stale' : undefined}>
        <Rows>
          <Row label="수입" tone="income" value={cal.data ? fmtSigned('income', cal.data.totals.income) : '…'} />
          <Row label="지출" tone="expense" value={cal.data ? fmtSigned('expense', cal.data.totals.expense) : '…'} />
          <Row label="남은 돈" value={cal.data ? fmtKRW(cal.data.totals.balance) : '…'} />
        </Rows>
        {line && <p className="small sub">{line}</p>}
      </Card>

      <Card flush aria-label="달력">
        <Calendar
          month={month}
          today={today}
          selected={selected}
          onSelect={select}
          describe={(date) => {
            const d = byDate.get(date);
            if (!d) return '기록 없음';
            return [d.income > 0 && `수입 ${fmtKRW(d.income)}`, d.expense > 0 && `지출 ${fmtKRW(d.expense)}`].filter(Boolean).join(', ');
          }}
          renderCell={(date) => {
            const d = byDate.get(date);
            if (!d) return null;
            return (
              <>
                {d.income > 0 && <span className="cal__line income">+{fmtKRWTiny(d.income)}</span>}
                {d.expense > 0 && <span className="cal__line expense">−{fmtKRWTiny(d.expense)}</span>}
              </>
            );
          }}
        />
      </Card>

      {selected && (
        <Card flush aria-label={`${formatDateLong(selected)} 내역`}>
          <div className="list-head">
            <h2 style={{ color: 'var(--color-text)' }}>{formatDateLong(selected)}</h2>
            {daySum && (
              <span className="num">
                {daySum.income > 0 && <span className="income">{fmtSigned('income', daySum.income)} </span>}
                {daySum.expense > 0 && <span className="expense">{fmtSigned('expense', daySum.expense)}</span>}
              </span>
            )}
          </div>
          {list.loading ? (
            <Loading />
          ) : list.error ? (
            <div style={{ padding: 'var(--space-4)' }}>
              <ErrorNotice message={list.error} onRetry={list.reload} />
            </div>
          ) : dayRecords.length === 0 ? (
            <EmptyState
              title="이날은 기록이 없어요"
              action={
                <Button variant="secondary" size="sm" onClick={() => openNew(selected)}>
                  이날 기록 추가
                </Button>
              }
            />
          ) : (
            <RecordList records={dayRecords} />
          )}
        </Card>
      )}
      {!selected && !cal.loading && (
        <EmptyState title="이 달에는 기록이 없어요">달력에서 날짜를 고르면 그날 기록을 추가할 수 있어요.</EmptyState>
      )}
    </>
  );
}
