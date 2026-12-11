import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useApi } from '../../api/hooks';
import type { MoneyRecord, MoneyRecordsResponse } from '../../api/types';
import { Card, EmptyState, ErrorNotice, IconButton, IconClose, IconSearch, Loading, MonthNav, Row, Rows } from '../../design';
import { formatDateLong, isValidMonth } from '../../lib/date';
import { fmtKRW, fmtSigned } from '../../lib/format';
import { useServerTime } from '../../time/ServerTime';
import { useMoney } from './MoneyLayout';
import { RecordList } from './RecordList';

function groupByDate(records: MoneyRecord[]): Array<{ date: string; records: MoneyRecord[]; income: number; expense: number }> {
  const groups: Array<{ date: string; records: MoneyRecord[]; income: number; expense: number }> = [];
  for (const r of records) {
    let g = groups[groups.length - 1];
    if (!g || g.date !== r.local_date) {
      g = { date: r.local_date, records: [], income: 0, expense: 0 };
      groups.push(g);
    }
    g.records.push(r);
    g[r.kind] += r.amount;
  }
  return groups;
}

/** 내역 목록·검색. 검색어가 있으면 전체 기간에서 메모·카테고리·금액으로 찾는다. */
export function MoneyRecordsPage() {
  const { today } = useServerTime();
  const { revision } = useMoney();
  const [params, setParams] = useSearchParams();
  const currentMonth = today.slice(0, 7);
  const month = isValidMonth(params.get('m')) && params.get('m')! <= currentMonth ? params.get('m')! : currentMonth;
  const q = (params.get('q') ?? '').slice(0, 50);

  // 입력은 바로 보여 주고, 요청은 타이핑이 멈춘 뒤에 보낸다.
  const [text, setText] = useState(q);
  useEffect(() => {
    const t = window.setTimeout(() => {
      const next = text.trim();
      if (next === q) return;
      setParams(next ? { q: next } : month === currentMonth ? {} : { m: month }, { replace: true });
    }, 300);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text]);

  const path = q ? `/money/records?q=${encodeURIComponent(q)}` : `/money/records?month=${month}`;
  const res = useApi<MoneyRecordsResponse>(path, [revision, today]);
  const groups = useMemo(() => groupByDate(res.data?.records ?? []), [res.data]);

  return (
    <>
      {q ? <h1>검색 결과</h1> : <MonthNav month={month} currentMonth={currentMonth} onChange={(m) => setParams(m === currentMonth ? {} : { m }, { replace: true })} />}

      <div className="search">
        <IconSearch size={20} />
        <input
          className="input"
          type="search"
          aria-label="내역 검색"
          placeholder="메모, 카테고리, 금액으로 찾기"
          value={text}
          maxLength={50}
          onChange={(e) => setText(e.target.value)}
          enterKeyHint="search"
        />
        {text && (
          <IconButton label="검색어 지우기" onClick={() => setText('')}>
            <IconClose size={20} />
          </IconButton>
        )}
      </div>

      {res.error && <ErrorNotice message={res.error} onRetry={res.reload} />}
      {res.loading && <Loading />}

      {res.data && (
        <div className={res.stale ? 'stack is-stale' : 'stack'}>
          <Card aria-label={q ? '검색 결과 합계' : '이 달의 합계'}>
            <Rows>
              <Row label="수입" tone="income" value={fmtSigned('income', res.data.totals.income)} />
              <Row label="지출" tone="expense" value={fmtSigned('expense', res.data.totals.expense)} />
              {!q && <Row label="남은 돈" value={fmtKRW(res.data.totals.balance)} />}
            </Rows>
            <p className="small sub" role="status">
              {q ? `'${q}' 검색 결과 ${res.data.count.toLocaleString('ko-KR')}건` : `기록 ${res.data.count.toLocaleString('ko-KR')}건`}
              {res.data.truncated && ` (최근 ${res.data.records.length.toLocaleString('ko-KR')}건만 보여요)`}
            </p>
          </Card>

          {groups.length === 0 ? (
            q ? (
              <EmptyState title={`'${q}'에 맞는 내역이 없어요`}>다른 낱말이나 금액으로 찾아보세요.</EmptyState>
            ) : (
              <EmptyState title="이 달에는 기록이 없어요">아래 ＋ 버튼으로 첫 기록을 남겨 보세요.</EmptyState>
            )
          ) : (
            <Card flush aria-label="내역">
              {groups.map((g) => (
                <section key={g.date}>
                  <div className="list-head">
                    <h3>{`${q ? `${Number(g.date.slice(0, 4))}년 ` : ''}${formatDateLong(g.date)}`}</h3>
                    <span className="num">
                      {g.income > 0 && <span className="income">{fmtSigned('income', g.income)} </span>}
                      {g.expense > 0 && <span className="expense">{fmtSigned('expense', g.expense)}</span>}
                    </span>
                  </div>
                  <RecordList records={g.records} />
                </section>
              ))}
            </Card>
          )}
        </div>
      )}
    </>
  );
}
