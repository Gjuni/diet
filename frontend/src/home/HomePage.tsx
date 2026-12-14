import { useEffect, useState } from 'react';
import { useApi } from '../api/hooks';
import type { HomeToday } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { ButtonLink, Card, ErrorNotice, IconCoin, IconDumbbell, Row, Rows } from '../design';
import { formatDateKo, formatDateLong } from '../lib/date';
import { fmtKRW, fmtSigned, n0, n1 } from '../lib/format';
import { useServerTime } from '../time/ServerTime';
import { HomeLoading } from './HomeLoading';

/** 대시보드로 들어올 때 로딩 화면을 보여 주는 가장 짧은 시간 (그림이 번쩍하고 사라지지 않게) */
const LOADING_MIN_MS = 500;

/**
 * 홈(대시보드): 오늘 하루를 두 장으로 요약한다 (짠 = 쓴 돈, 핏 = 먹고 움직인 것).
 * 숫자는 각 공간 화면과 같은 집계에서 나온다 (GET /api/home/today).
 * 들어올 때 공책과 덤벨의 짧은 로딩 화면이 먼저 보이고, 자료가 오면 두 장이 나온다.
 */
export function HomePage() {
  const { me } = useAuth();
  const { today } = useServerTime();
  const res = useApi<HomeToday>('/home/today', [today]);
  const [held, setHeld] = useState(true);
  useEffect(() => {
    const t = window.setTimeout(() => setHeld(false), LOADING_MIN_MS);
    return () => window.clearTimeout(t);
  }, []);
  const showLoading = !res.error && (res.loading || held);
  const h = showLoading ? null : res.data;

  return (
    <>
      <div>
        <h1>{formatDateLong(today)}</h1>
        <p className="sub small">{me?.user.nickname}님의 오늘</p>
      </div>
      {res.error && <ErrorNotice message={res.error} onRetry={res.reload} />}
      {showLoading && <HomeLoading />}

      {h?.money && (
        <Card data-space="money" aria-label="짠: 오늘 쓴 돈">
          <div className="split">
            <span className="tag tag--accent">
              <IconCoin size={16} />짠
            </span>
            <ButtonLink to="/money/calendar" variant="ghost" size="sm">
              달력 보기
            </ButtonLink>
          </div>
          <div>
            <h2 className="sub" style={{ fontWeight: 500 }}>
              오늘 쓴 돈
            </h2>
            <p className="figure figure--lg">{fmtKRW(h.money.today_expense)}</p>
          </div>
          <Rows>
            {h.money.today_income > 0 && <Row label="오늘 들어온 돈" tone="income" value={fmtSigned('income', h.money.today_income)} />}
            <Row label="이번 달 지출" tone="expense" value={fmtSigned('expense', h.money.month_expense)} />
            <Row label="이번 달 수입" tone="income" value={fmtSigned('income', h.money.month_income)} />
          </Rows>
          <ButtonLink to="/money/calendar" variant="primary" block>
            지출 기록
          </ButtonLink>
        </Card>
      )}

      {h && (
        <Card data-space="fit" aria-label="핏: 오늘 먹고 움직인 것">
          <div className="split">
            <span className="tag tag--accent">
              <IconDumbbell size={16} />핏
            </span>
            <ButtonLink to={`/fit/day/${today}`} variant="ghost" size="sm">
              오늘 기록 보기
            </ButtonLink>
          </div>
          <div className="stack stack--tight">
            <div>
              <h2 className="sub" style={{ fontWeight: 500 }}>
                오늘 먹은 칼로리
              </h2>
              <p className="home-figure">
                <span className="figure figure--lg">{n0(h.fit.kcal)}</span>
                <span className="home-figure__unit num">{h.fit.target_kcal ? `/ ${n0(h.fit.target_kcal)} kcal` : 'kcal'}</span>
              </p>
            </div>
            {h.fit.target_kcal && (
              <div
                className={`meter${h.fit.kcal > h.fit.target_kcal ? ' meter--over' : ''}`}
                role="progressbar"
                aria-label="목표 칼로리 대비 섭취"
                aria-valuemin={0}
                aria-valuemax={h.fit.target_kcal}
                aria-valuenow={Math.min(Math.round(h.fit.kcal), h.fit.target_kcal)}
                aria-valuetext={`${n0(h.fit.kcal)} / ${n0(h.fit.target_kcal)} kcal`}
              >
                <div className="meter__fill" style={{ width: `${Math.min(100, (h.fit.kcal / h.fit.target_kcal) * 100)}%` }} />
              </div>
            )}
          </div>
          <Rows>
            <Row label="운동" text={h.fit.workout_sets === 0} value={h.fit.workout_sets > 0 ? `${h.fit.workout_sets}세트` : h.fit.exercised ? '했어요' : '아직'} />
            <Row
              label={h.fit.latest_weight_date && h.fit.latest_weight_date !== today ? `체중 (${formatDateKo(h.fit.latest_weight_date, false)})` : '체중'}
              text={h.fit.latest_weight_kg === null}
              value={h.fit.latest_weight_kg === null ? '기록 없음' : `${n1(h.fit.latest_weight_kg)}kg`}
            />
          </Rows>
          <div className="grid-2">
            <ButtonLink to="/fit/meal/new" variant="primary">
              식단 기록
            </ButtonLink>
            <ButtonLink to="/fit/workout" variant="secondary">
              운동 기록
            </ButtonLink>
          </div>
        </Card>
      )}
    </>
  );
}
