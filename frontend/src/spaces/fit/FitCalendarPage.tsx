import { useEffect, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { prefetch, useApi } from '../../api/hooks';
import { paths } from '../../api/paths';
import type { CalendarResponse } from '../../api/types';
import { ButtonLink, Calendar, Card, ErrorNotice, MonthNav, Row, Rows } from '../../design';
import { addMonths, isValidMonth } from '../../lib/date';
import { n0, n1 } from '../../lib/format';
import { useServerTime } from '../../time/ServerTime';
import { useFit } from './FitLayout';

/** 월 달력: 칸마다 섭취 kcal, 운동한 날(주황 네모), 체중 잰 날(보라 동그라미). 날짜를 누르면 그날 상세로 간다. */
export function FitCalendarPage() {
  const { today } = useServerTime();
  const { revision } = useFit();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const currentMonth = today.slice(0, 7);
  const month = isValidMonth(params.get('m')) && params.get('m')! <= currentMonth ? params.get('m')! : currentMonth;
  const res = useApi<CalendarResponse>(paths.fitCalendar(month), [revision, today]);
  // 이 달을 받고 나면 이전 달의 값도 받아 둔다 → 달을 넘길 때 기다리지 않는다
  const loaded = res.data !== null;
  useEffect(() => {
    if (loaded) prefetch(paths.fitCalendar(addMonths(month, -1)));
  }, [loaded, month, revision]);
  const byDate = useMemo(() => new Map((res.data?.days ?? []).map((d) => [d.date, d])), [res.data]);
  const recorded = res.data?.days.filter((d) => d.meal_count > 0) ?? [];
  const avg = recorded.length ? recorded.reduce((a, d) => a + (d.kcal ?? 0), 0) / recorded.length : null;

  return (
    <>
      <MonthNav month={month} currentMonth={currentMonth} onChange={(m) => setParams(m === currentMonth ? {} : { m }, { replace: true })} />
      {res.error && <ErrorNotice message={res.error} onRetry={res.reload} />}

      <Card aria-label="이 달의 요약" className={res.stale ? 'is-stale' : undefined}>
        <Rows>
          <Row label="운동한 날" value={res.data ? `${res.data.exercise_count}일` : '…'} />
          <Row label="하루 평균 섭취" text={avg === null} value={res.data ? (avg === null ? '기록 없음' : `${n0(avg)} kcal`) : '…'} />
          <Row label="하루 목표" value={res.data?.target_kcal ? `${n0(res.data.target_kcal)} kcal` : '…'} />
        </Rows>
      </Card>

      <Card flush aria-label="달력">
        <Calendar
          month={month}
          today={today}
          onSelect={(date) => navigate(`/fit/day/${date}`)}
          describe={(date) => {
            const d = byDate.get(date);
            if (!d || !d.has_record) return '기록 없음';
            return [d.meal_count > 0 && `${n0(d.kcal)}kcal`, d.exercised && '운동함', d.weight_kg !== null && `체중 ${n1(d.weight_kg)}kg`]
              .filter(Boolean)
              .join(', ');
          }}
          renderCell={(date) => {
            const d = byDate.get(date);
            if (!d || !d.has_record) return null;
            return (
              <>
                <span className="cal__line">{d.meal_count > 0 ? n0(d.kcal) : ''}</span>
                <span className="cal__marks">
                  {d.exercised && <span className="cal__mark-workout" />}
                  {d.weight_kg !== null && <span className="cal__mark-weight" />}
                </span>
              </>
            );
          }}
        />
        <div className="legend-marks" aria-hidden="true">
          <span>숫자 = 섭취 kcal</span>
          <span>
            <i className="cal__mark-workout" />
            운동한 날
          </span>
          <span>
            <i className="cal__mark-weight" />
            체중 잰 날
          </span>
        </div>
      </Card>

      <ButtonLink to={`/fit/day/${today}`} variant="secondary" block>
        오늘 기록 보기
      </ButtonLink>
    </>
  );
}
