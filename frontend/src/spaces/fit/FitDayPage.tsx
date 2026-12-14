import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { errorMessage, put } from '../../api/client';
import { useApi } from '../../api/hooks';
import type { DayResponse, MealItem, WorkoutDayResponse } from '../../api/types';
import { ButtonLink, Card, EmptyState, ErrorNotice, Field, IconButton, IconChevronLeft, IconChevronRight, Loading } from '../../design';
import { addDays, formatDateLong, isValidDate } from '../../lib/date';
import { fmtDuration, n0 } from '../../lib/format';
import { useServerTime } from '../../time/ServerTime';
import { useFit } from './FitLayout';
import { IntakeCard } from './IntakeCard';
import { EditItemSheet, MealCard } from './MealCard';
import { sessionLine } from './workoutUtil';

/** 시간 표기: 분 단위로 반올림하고, 아주 짧아도 1분으로 적는다 */
const minutes = (sec: number) => fmtDuration(Math.max(60, Math.round(sec / 60) * 60));

/** 일별 상세: 섭취 요약, 체중, 식사, 운동 세션 */
export function FitDayPage() {
  const { date } = useParams();
  const { today } = useServerTime();
  const { revision } = useFit();
  const navigate = useNavigate();
  const valid = isValidDate(date);
  const isFuture = valid && date > today;
  const usable = valid && !isFuture;

  const day = useApi<DayResponse>(usable ? `/days/${date}` : null, [revision]);
  const workouts = useApi<WorkoutDayResponse>(usable ? `/workouts/days/${date}` : null, [revision]);
  const [editing, setEditing] = useState<MealItem | null>(null);

  if (!usable) {
    return (
      <EmptyState
        title={isFuture ? '아직 오지 않은 날이에요' : '날짜를 찾을 수 없어요'}
        action={
          <ButtonLink to="/fit/calendar" variant="secondary" size="sm">
            달력으로 가기
          </ButtonLink>
        }
      >
        오늘까지의 날짜만 기록할 수 있어요.
      </EmptyState>
    );
  }
  const d = date;
  const isToday = d === today;

  return (
    <>
      <div className="split">
        <IconButton label="전날" onClick={() => navigate(`/fit/day/${addDays(d, -1)}`)}>
          <IconChevronLeft />
        </IconButton>
        <div className="cluster" style={{ justifyContent: 'center' }}>
          <h1>{formatDateLong(d)}</h1>
          {isToday && <span className="tag tag--weak">오늘</span>}
        </div>
        <IconButton label="다음 날" disabled={d >= today} onClick={() => navigate(`/fit/day/${addDays(d, 1)}`)}>
          <IconChevronRight />
        </IconButton>
      </div>

      {day.error && <ErrorNotice message={day.error} onRetry={day.reload} />}
      {day.loading && <Loading />}

      {day.data && (
        <div className={day.stale ? 'stack is-stale' : 'stack'}>
          <IntakeCard totals={day.data.totals} targets={day.data.targets} />

          <WeightCard key={d} date={d} serverValue={day.data.daily_log.weight_kg} />

          <section className="stack stack--tight" aria-label="식사">
            <div className="split">
              <h2>식사</h2>
              <ButtonLink to={`/fit/meal/new?date=${d}`} variant="ghost" size="sm">
                식사 추가
              </ButtonLink>
            </div>
            {day.data.meals.length === 0 ? (
              <Card>
                <EmptyState title="아직 기록한 식사가 없어요">사진 한 장이면 칼로리와 탄단지를 적어 드려요.</EmptyState>
              </Card>
            ) : (
              day.data.meals.map((m) => <MealCard key={m.id} meal={m} date={d} onEditItem={setEditing} />)
            )}
          </section>

          <section className="stack stack--tight" aria-label="운동 기록">
            <div className="split">
              <h2>운동 기록</h2>
              <ButtonLink to={`/fit/workout?date=${d}`} variant="ghost" size="sm">
                운동 기록하기
              </ButtonLink>
            </div>
            <Card flush>
              {workouts.loading ? (
                <Loading />
              ) : workouts.error ? (
                <div style={{ padding: 'var(--space-4)' }}>
                  <ErrorNotice message={workouts.error} onRetry={workouts.reload} />
                </div>
              ) : !workouts.data || workouts.data.sessions.length === 0 ? (
                <EmptyState title="기록한 운동이 없어요" />
              ) : (
                <ul className="list">
                  {workouts.data.burn && (
                    <li className="list-item" style={{ cursor: 'default' }}>
                      <span className="list-item__main">
                        <span className="list-item__title">운동 정리</span>
                        <span className="list-item__meta">
                          {/* 운동 시간 · (근력) 세트 · 총 볼륨 · (유산소) 시간 · 소모 칼로리 — 있는 것만 적는다 */}
                          {[
                            workouts.data.summary && minutes(workouts.data.summary.duration_sec),
                            workouts.data.burn.strength && `${workouts.data.burn.strength.sets}세트`,
                            workouts.data.totals.volume_kg > 0 && `총 볼륨 ${n0(workouts.data.totals.volume_kg)}kg`,
                            workouts.data.burn.cardio && `유산소 ${minutes(workouts.data.burn.cardio.sec)}`,
                            `약 ${n0(workouts.data.burn.kcal)}kcal 소모`,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      </span>
                    </li>
                  )}
                  {workouts.data.sessions.map((s) => (
                    <li key={s.id}>
                      <Link to={`/fit/workout?date=${d}`} className="list-item" style={{ color: 'inherit', textDecoration: 'none' }}>
                        <span className="list-item__main">
                          <span className="list-item__title">
                            {s.exercise.name}
                            <span className="tag exercise-tag">{s.exercise.category_name}</span>
                          </span>
                          <span className="list-item__meta">{sessionLine(s)}</span>
                        </span>
                        <span className="small sub num">{s.time_kst}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </section>
        </div>
      )}

      {editing && <EditItemSheet item={editing} onClose={() => setEditing(null)} />}
    </>
  );
}

const weightText = (v: number | null) => (v === null ? '' : String(v));

/** 입력값 해석: 빈 칸 = 기록 삭제(null), 20~300kg 밖이면 'invalid' */
function parseWeight(text: string): number | null | 'invalid' {
  const t = text.trim();
  if (t === '') return null;
  const v = Number(t.replace(',', '.'));
  return Number.isFinite(v) && v >= 20 && v <= 300 ? Math.round(v * 10) / 10 : 'invalid';
}

/**
 * 체중: 저장 버튼 없이 입력하면 저장된다.
 *  - 입력을 멈추고 잠깐 뒤, 또는 칸을 벗어날 때(Enter 포함) 저장한다.
 *  - 입력 도중의 값(예: 70 을 치려고 7 까지 친 상태)은 저장하지도, 오류로 띄우지도 않는다. 칸을 벗어날 때만 확인한다.
 *  - 칸을 비우는 것은 지우는 중일 수 있으므로, 칸을 벗어날 때만 기록을 지운다.
 */
function WeightCard({ date, serverValue }: { date: string; serverValue: number | null }) {
  const { changed } = useFit();
  const [text, setText] = useState(() => weightText(serverValue));
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const saved = useRef(serverValue); // 서버에 마지막으로 저장된 값
  const latest = useRef(text);
  const focused = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // 서버 값이 바뀌면(다른 기기에서 수정 등) 입력 중이 아닐 때만 칸에 반영한다
  useEffect(() => {
    saved.current = serverValue;
    if (!focused.current) {
      latest.current = weightText(serverValue);
      setText(latest.current);
    }
  }, [serverValue]);

  const commit = async (value: string, leaving: boolean) => {
    const v = parseWeight(value);
    if (v === 'invalid') {
      if (leaving) setError('체중은 20~300kg 사이로 입력해 주세요.');
      return;
    }
    if (v === null && !leaving) return;
    setError(null);
    if (v === saved.current) return;
    setStatus('saving');
    try {
      const r = await put<{ weight_kg: number | null }>(`/days/${date}/weight`, { weight_kg: v });
      saved.current = r.weight_kg;
      setStatus('saved');
      changed();
    } catch (e) {
      setStatus('idle');
      setError(errorMessage(e));
    }
  };
  const commitRef = useRef(commit);
  commitRef.current = commit;

  // 화면을 떠날 때 아직 저장하지 않은 입력이 있으면 저장한다
  useEffect(
    () => () => {
      if (timer.current !== undefined) {
        clearTimeout(timer.current);
        void commitRef.current(latest.current, true);
      }
    },
    [],
  );

  const onChange = (value: string) => {
    latest.current = value;
    setText(value);
    setError(null);
    setStatus('idle');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = undefined;
      void commit(value, false);
    }, 900);
  };

  const onBlur = async () => {
    focused.current = false;
    clearTimeout(timer.current);
    timer.current = undefined;
    await commit(latest.current, true);
    // 저장된 값의 표기로 맞춘다 (예: 70.55 → 70.6)
    if (parseWeight(latest.current) !== 'invalid') {
      latest.current = weightText(saved.current);
      setText(latest.current);
    }
  };

  return (
    <Card aria-label="체중">
      <Field
        label="체중"
        unit="kg"
        error={error}
        hint={status === 'saving' ? '저장하는 중' : status === 'saved' ? '저장했어요' : '입력하면 자동으로 저장돼요'}
      >
        <input
          className="input"
          inputMode="decimal"
          value={text}
          onFocus={() => {
            focused.current = true;
          }}
          onChange={(e) => onChange(e.target.value)}
          onBlur={() => void onBlur()}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          enterKeyHint="done"
        />
      </Field>
    </Card>
  );
}
