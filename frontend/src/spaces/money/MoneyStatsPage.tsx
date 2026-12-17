import { useState } from 'react';
import { useApi } from '../../api/hooks';
import { FIRST_RANGE, paths } from '../../api/paths';
import type { MoneyKind, MoneyStatsResponse, StatRange } from '../../api/types';
import { BarChart, Card, ChartFrame, DonutChart, EmptyState, ErrorNotice, foldSegments, LineChart, Loading, Row, Rows, SegmentedControl } from '../../design';
import { useTheme } from '../../design/theme';
import { formatDateKo, formatDateShort } from '../../lib/date';
import { fmtKRW, fmtKRWShort, fmtSigned } from '../../lib/format';
import { useServerTime } from '../../time/ServerTime';
import { categoryColor, KIND_LABEL } from './moneyUtil';
import { useMoney } from './MoneyLayout';

const RANGES: Array<{ value: StatRange; label: string }> = [
  { value: '1w', label: '1주' },
  { value: '1m', label: '1개월' },
  { value: '3m', label: '3개월' },
  { value: '1y', label: '1년' },
];

type Point = MoneyStatsResponse['series'][number];

/** 구간 라벨: 일 = 11/15, 주 = 그 주의 시작일, 월 = 11월 */
function shortLabel(p: Point, bucket: MoneyStatsResponse['bucket']): string {
  return bucket === 'month' ? `${Number(p.start.slice(5, 7))}월` : formatDateShort(p.start);
}

function longLabel(p: Point, bucket: MoneyStatsResponse['bucket']): string {
  if (bucket === 'day') return formatDateKo(p.start);
  if (bucket === 'month') return `${Number(p.start.slice(0, 4))}년 ${Number(p.start.slice(5, 7))}월`;
  return `${formatDateShort(p.start)} ~ ${formatDateShort(p.end)}`;
}

/** 기간별 통계: 합계, 수입·지출, 누적 잔액 추이, 카테고리별 비중. 숫자는 모두 서버가 계산한 값이다. */
export function MoneyStatsPage() {
  const { today } = useServerTime();
  const { revision } = useMoney();
  const { resolved } = useTheme();
  const [range, setRange] = useState<StatRange>(FIRST_RANGE.moneyStats);
  const [kind, setKind] = useState<MoneyKind>('expense');
  const res = useApi<MoneyStatsResponse>(paths.moneyStats(range), [revision, today]);
  const s = res.data;

  const shares = s?.by_category[kind] ?? [];
  const segments = foldSegments(shares.map((c) => ({ name: c.deleted ? `${c.name} (삭제됨)` : c.name, value: c.amount, color: categoryColor(c.color, resolved) })));

  return (
    <>
      <div className="page__head">
        <h1>통계</h1>
      </div>
      <SegmentedControl label="기간" block value={range} onChange={setRange} options={RANGES} />
      {res.error && <ErrorNotice message={res.error} onRetry={res.reload} />}
      {res.loading && <Loading />}

      {s && (
        <div className={res.stale ? 'stack is-stale' : 'stack'}>
          <Card aria-label="기간 합계">
            <p className="small sub num">
              {formatDateKo(s.from, false)} ~ {formatDateKo(s.to, false)}
            </p>
            <Rows>
              <Row label="수입" tone="income" value={fmtSigned('income', s.totals.income)} />
              <Row label="지출" tone="expense" value={fmtSigned('expense', s.totals.expense)} />
              <Row label="남은 돈" value={fmtKRW(s.totals.balance)} />
            </Rows>
          </Card>

          {s.record_count === 0 ? (
            <EmptyState title="이 기간에는 기록이 없어요">아래 ＋ 버튼으로 기록하면 여기에 흐름이 그려져요.</EmptyState>
          ) : (
            <>
              <Card>
                <ChartFrame
                  title="수입과 지출"
                  legend={[
                    { name: '수입', color: 'var(--color-income)', shape: 'box' },
                    { name: '지출', color: 'var(--color-expense)', shape: 'box' },
                  ]}
                  table={{
                    head: ['구간', '수입', '지출'],
                    rows: s.series.map((p) => [longLabel(p, s.bucket), fmtKRW(p.income), fmtKRW(p.expense)]),
                  }}
                >
                  <BarChart
                    height={192} // 제목이 한 줄뿐이라 제목 위에서 아낀 만큼 위로 크다
                    ariaLabel={`구간별 수입과 지출. 수입 합계 ${fmtKRW(s.totals.income)}, 지출 합계 ${fmtKRW(s.totals.expense)}`}
                    groups={s.series.map((p) => ({ label: shortLabel(p, s.bucket), title: longLabel(p, s.bucket), values: [p.income, p.expense] }))}
                    series={[
                      { name: '수입', color: 'var(--color-income)' },
                      { name: '지출', color: 'var(--color-expense)' },
                    ]}
                    format={fmtKRW}
                    tickFormat={fmtKRWShort}
                  />
                </ChartFrame>
              </Card>

              <Card>
                <ChartFrame
                  title="잔액 추이"
                  summary="기간 첫날부터 쌓은 수입 − 지출"
                  table={{ head: ['구간', '잔액'], rows: s.series.map((p) => [longLabel(p, s.bucket), fmtKRW(p.balance)]) }}
                >
                  <LineChart
                    ariaLabel={`잔액 추이. 기간 끝 잔액 ${fmtKRW(s.totals.balance)}`}
                    labels={s.series.map((p) => longLabel(p, s.bucket))}
                    tickLabels={s.series.map((p) => shortLabel(p, s.bucket))}
                    series={[{ name: '잔액', color: 'var(--color-money-line)', values: s.series.map((p) => p.balance) }]}
                    format={fmtKRW}
                    tickFormat={fmtKRWShort}
                    includeZero
                  />
                </ChartFrame>
              </Card>

              <Card title="카테고리별 비중" action={<SegmentedControl label="종류" value={kind} onChange={setKind} options={[{ value: 'expense', label: '지출' }, { value: 'income', label: '수입' }]} />}>
                {segments.length === 0 ? (
                  <EmptyState title={`이 기간에는 ${KIND_LABEL[kind]} 기록이 없어요`} />
                ) : (
                  <DonutChart
                    ariaLabel={`${KIND_LABEL[kind]} 카테고리별 비중`}
                    segments={segments}
                    format={fmtKRWShort}
                    center={
                      <>
                        <span className="small sub">{KIND_LABEL[kind]}</span>
                        <span className="figure" style={{ fontSize: 15 }}>
                          {fmtKRWShort(s.totals[kind])}
                        </span>
                      </>
                    }
                  />
                )}
              </Card>
            </>
          )}
        </div>
      )}
    </>
  );
}
