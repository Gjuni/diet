import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { prefetch, useApi } from '../../api/hooks';
import { paths } from '../../api/paths';
import type { MoneyCalendarResponse, MoneyRecordsResponse } from '../../api/types';
import { Button, Calendar, Card, EmptyState, ErrorNotice, Loading, MonthNav, Row, Rows } from '../../design';
import { addMonths, formatDateLong, isValidDate, isValidMonth } from '../../lib/date';
import { fmtKRW, fmtKRWShort, fmtKRWTiny, fmtSigned } from '../../lib/format';
import { useServerTime } from '../../time/ServerTime';
import { useMoney } from './MoneyLayout';
import { dayListScroll } from './moneyUtil';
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

  const cal = useApi<MoneyCalendarResponse>(paths.moneyCalendar(month), [revision, today]);
  const list = useApi<MoneyRecordsResponse>(paths.moneyRecords(month), [revision, today]);

  // 이 달을 받고 나면 이전 달의 값도 받아 둔다 → 달을 넘길 때 기다리지 않는다
  const loaded = cal.data !== null && list.data !== null;
  useEffect(() => {
    if (!loaded) return;
    const prev = addMonths(month, -1);
    prefetch(paths.moneyCalendar(prev));
    prefetch(paths.moneyRecords(prev));
  }, [loaded, month, revision]);

  const byDate = useMemo(() => new Map((cal.data?.days ?? []).map((d) => [d.date, d])), [cal.data]);
  // 고정 지출이 있는 날: 달력에 점만 찍는다 (저장해 둔 지출명이 매달 그날에). 금액은 그날이 되어 지출로 기록되면 위의 합계와 그날 칸에 들어간다
  const fixedByDate = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const f of cal.data?.fixed ?? []) m.set(f.date, [...(m.get(f.date) ?? []), f.name]);
    return m;
  }, [cal.data]);

  // 고른 날: 주소의 d → 이번 달이면 오늘 → 지난 달이면 기록이 있는 마지막 날
  const paramDate = params.get('d') ?? undefined;
  const selected =
    isValidDate(paramDate) && paramDate.slice(0, 7) === month && paramDate <= today
      ? paramDate
      : month === currentMonth
        ? today
        : (cal.data?.days.at(-1)?.date ?? null);

  const setMonth = (m: string) => setParams(m === currentMonth ? {} : { m }, { replace: true });
  // 날짜를 누르면 그날 내역의 시작이 잘 보이도록 화면을 조금 내린다 (처음 열 때·달을 넘길 때는 내리지 않는다)
  const dayCard = useRef<HTMLElement>(null);
  const tapped = useRef<string | null>(null);
  const [taps, setTaps] = useState(0);
  const select = (date: string) => {
    tapped.current = date;
    setTaps((n) => n + 1); // 이미 골라져 있는 날짜(오늘)를 눌러도 내려가게
    setParams(month === currentMonth ? { d: date } : { m: month, d: date }, { replace: true });
  };
  useEffect(() => {
    // 누른 날짜의 내역이 화면에 그려진 뒤에 잰다
    if (tapped.current === null || tapped.current !== selected || !dayCard.current) return;
    tapped.current = null;
    const box = dayCard.current.getBoundingClientRect();
    const view = {
      top: document.querySelector('.topbar')?.getBoundingClientRect().bottom ?? 0,
      bottom: document.querySelector('.tabbar')?.getBoundingClientRect().top ?? window.innerHeight,
    };
    const by = dayListScroll(box, view);
    if (by < 4) return;
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollBy({ top: by, behavior: calm ? 'auto' : 'smooth' });
  }, [taps, selected]);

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
            const names = fixedByDate.get(date);
            const parts = [d && d.income > 0 && `수입 ${fmtKRW(d.income)}`, d && d.expense > 0 && `지출 ${fmtKRW(d.expense)}`, names && `고정 지출 ${names.join(', ')}`].filter(Boolean);
            return parts.length ? parts.join(', ') : '기록 없음';
          }}
          renderCell={(date) => {
            const d = byDate.get(date);
            const isFixed = fixedByDate.has(date);
            if (!d && !isFixed) return null;
            return (
              <>
                {d && d.income > 0 && <span className="cal__line income">+{fmtKRWTiny(d.income)}</span>}
                {d && d.expense > 0 && <span className="cal__line expense">−{fmtKRWTiny(d.expense)}</span>}
                {isFixed && <span className="cal__mark-fixed" />}
              </>
            );
          }}
          describeFuture={(date) => {
            const names = fixedByDate.get(date);
            return names ? `고정 지출 ${names.join(', ')}` : null;
          }}
          renderFuture={(date) => (fixedByDate.has(date) ? <span className="cal__mark-fixed" /> : null)}
        />
      </Card>

      {selected && (
        <Card flush ref={dayCard} aria-label={`${formatDateLong(selected)} 내역`}>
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
