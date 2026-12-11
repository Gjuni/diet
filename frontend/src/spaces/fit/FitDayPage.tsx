import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, errorMessage, put } from '../../api/client';
import { useApi } from '../../api/hooks';
import type { DayResponse, Meal, MealItem, MealSlot, WorkoutDayResponse } from '../../api/types';
import { BottomSheet, Button, ButtonLink, Card, ConfirmButton, EmptyState, ErrorNotice, Field, IconButton, IconChevronLeft, IconChevronRight, Loading, Switch, useToast } from '../../design';
import { SLOT_LABEL, SLOTS } from '../../lib/constants';
import { addDays, formatDateLong, isValidDate, isValidTime, kstIso } from '../../lib/date';
import { n0, n1 } from '../../lib/format';
import { useServerTime } from '../../time/ServerTime';
import { useFit } from './FitLayout';
import { draftFromMealItem, draftToPayload, evaluateDraft, ItemEditor, type DraftItem } from './ItemEditor';
import { sessionSummary } from './workoutUtil';

const MACROS = [
  ['탄수화물', 'carbs_g'],
  ['단백질', 'protein_g'],
  ['지방', 'fat_g'],
] as const;

/** 일별 상세: 섭취 요약, 운동 여부·체중, 식사, 운동 세션 */
export function FitDayPage() {
  const { date } = useParams();
  const { today } = useServerTime();
  const { revision, changed } = useFit();
  const toast = useToast();
  const navigate = useNavigate();
  const valid = isValidDate(date);
  const isFuture = valid && date > today;
  const usable = valid && !isFuture;

  const day = useApi<DayResponse>(usable ? `/days/${date}` : null, [revision]);
  const workouts = useApi<WorkoutDayResponse>(usable ? `/workouts/days/${date}` : null, [revision]);
  const [editing, setEditing] = useState<MealItem | null>(null);
  const [weight, setWeight] = useState('');
  const [weightError, setWeightError] = useState<string | null>(null);
  const [exercised, setExercised] = useState(false);

  // 서버 값이 오면 입력 칸에 반영한다
  useEffect(() => {
    if (!day.data) return;
    setWeight(day.data.daily_log.weight_kg === null ? '' : String(day.data.daily_log.weight_kg));
    setExercised(day.data.daily_log.exercised);
  }, [day.data]);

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

  const toggleExercise = async (checked: boolean) => {
    setExercised(checked); // 바로 반영하고, 실패하면 되돌린다
    try {
      await put(`/days/${d}/exercise`, { exercised: checked });
      changed();
    } catch (e) {
      setExercised(!checked);
      toast(errorMessage(e));
    }
  };

  const saveWeight = async () => {
    setWeightError(null);
    const v = weight.trim() === '' ? null : Number(weight.replace(',', '.'));
    if (v !== null && (!Number.isFinite(v) || v < 20 || v > 300)) return setWeightError('체중은 20~300kg 사이로 입력해 주세요.');
    try {
      const r = await put<{ weight_kg: number | null }>(`/days/${d}/weight`, { weight_kg: v });
      changed();
      toast(r.weight_kg === null ? '체중 기록을 지웠어요' : `체중 ${n1(r.weight_kg)}kg 을 저장했어요`);
    } catch (e) {
      setWeightError(errorMessage(e));
    }
  };

  const t = day.data?.totals;
  const tg = day.data?.targets;
  const over = !!t && !!tg && t.kcal > tg.kcal;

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

      {day.data && t && (
        <div className={day.stale ? 'stack is-stale' : 'stack'}>
          <Card aria-label="섭취 요약">
            <div className="split" style={{ alignItems: 'flex-end' }}>
              <div>
                <h2>섭취</h2>
                <p className="home-figure">
                  <span className="figure figure--lg">{n0(t.kcal)}</span>
                  <span className="home-figure__unit">{tg ? `/ ${n0(tg.kcal)} kcal` : 'kcal'}</span>
                </p>
              </div>
              {tg && <p className={`small ${over ? 'expense' : 'sub'} num`}>{over ? `${n0(t.kcal - tg.kcal)} kcal 넘었어요` : `${n0(tg.kcal - t.kcal)} kcal 남았어요`}</p>}
            </div>
            {tg && (
              <div
                className={`meter${over ? ' meter--over' : ''}`}
                role="progressbar"
                aria-label="목표 칼로리 대비 섭취"
                aria-valuemin={0}
                aria-valuemax={tg.kcal}
                aria-valuenow={Math.min(Math.round(t.kcal), tg.kcal)}
                aria-valuetext={`${n0(t.kcal)} / ${n0(tg.kcal)} kcal`}
              >
                <div className="meter__fill" style={{ width: `${Math.min(100, (t.kcal / tg.kcal) * 100)}%` }} />
              </div>
            )}
            <div>
              {MACROS.map(([name, key]) => {
                const target = tg?.[key];
                return (
                  <div className="macro" key={key}>
                    <span className="sub">{name}</span>
                    <div className="meter meter--thin" aria-hidden="true">
                      <div className="meter__fill" style={{ width: target ? `${Math.min(100, (t[key] / target) * 100)}%` : '0%', background: 'var(--color-text-sub)' }} />
                    </div>
                    <span className="macro__val">
                      {n1(t[key])}
                      <span className="small sub" style={{ fontWeight: 400 }}>
                        {target ? ` / ${n0(target)}g` : 'g'}
                      </span>
                    </span>
                  </div>
                );
              })}
            </div>
            {t.items_missing_grams > 0 && <p className="notice notice--warn">먹은 양(g)을 적지 않은 음식 {t.items_missing_grams}개는 합계에서 빠져 있어요.</p>}
          </Card>

          <Card aria-label="운동 여부와 체중">
            <Switch label={isToday ? '오늘 운동했어요' : '이날 운동했어요'} description="운동을 기록하면 자동으로 켜져요." checked={exercised} onChange={toggleExercise} />
            <div className="split" style={{ alignItems: 'flex-end' }}>
              <div className="grow">
                <Field label="체중" unit="kg" error={weightError}>
                  <input className="input" inputMode="decimal" value={weight} onChange={(e) => setWeight(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && saveWeight()} enterKeyHint="done" />
                </Field>
              </div>
              <Button onClick={saveWeight} style={weightError ? { marginBottom: 26 } : undefined}>
                체중 저장
              </Button>
            </div>
          </Card>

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
                  {workouts.data.sessions.map((s) => (
                    <li key={s.id}>
                      <Link to={`/fit/workout?date=${d}`} className="list-item" style={{ color: 'inherit', textDecoration: 'none' }}>
                        <span className="list-item__main">
                          <span className="list-item__title">{s.exercise.name}</span>
                          <span className="list-item__meta">{sessionSummary(s)}</span>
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

function MealCard({ meal, date, onEditItem }: { meal: Meal; date: string; onEditItem: (it: MealItem) => void }) {
  const { changed } = useFit();
  const toast = useToast();
  const [time, setTime] = useState(meal.time_kst);
  const mealKcal = meal.items.reduce((a, i) => a + (i.kcal ?? 0), 0);

  const patchMeal = async (body: { eaten_at?: string; meal_slot?: MealSlot }) => {
    try {
      await api(`/meals/${meal.id}`, { method: 'PATCH', body });
      changed();
    } catch (e) {
      toast(errorMessage(e));
    }
  };

  return (
    <Card flush aria-label={`${SLOT_LABEL[meal.meal_slot]} ${meal.time_kst}`}>
      <div className="meal__head">
        <input
          className="input"
          type="time"
          value={time}
          aria-label="먹은 시각"
          onChange={(e) => setTime(e.target.value)}
          onBlur={() => time !== meal.time_kst && isValidTime(time) && patchMeal({ eaten_at: kstIso(date, time) })}
        />
        <select className="input" value={meal.meal_slot} aria-label="끼니" onChange={(e) => patchMeal({ meal_slot: e.target.value as MealSlot })}>
          {SLOTS.map((s) => (
            <option key={s} value={s}>
              {SLOT_LABEL[s]}
            </option>
          ))}
        </select>
      </div>
      <ul className="list" style={{ borderTop: '1px solid var(--color-border)' }}>
        {meal.items.map((it) => (
          <li key={it.id}>
            <button type="button" className="list-item" onClick={() => onEditItem(it)}>
              <span className="list-item__main">
                <span className="list-item__title">{it.name}</span>
                <span className="list-item__meta">
                  {it.needs_grams ? '먹은 양을 적으면 합계에 들어가요' : `${n1(it.grams)}g, 탄 ${n1(it.carbs_g)} 단 ${n1(it.protein_g)} 지 ${n1(it.fat_g)}`}
                </span>
              </span>
              {it.needs_grams ? (
                <span className="tag tag--warn">g 입력 필요</span>
              ) : (
                <span className="list-item__value">
                  {n0(it.kcal)}
                  <span className="list-item__unit"> kcal</span>
                </span>
              )}
            </button>
          </li>
        ))}
      </ul>
      <div className="meal__foot">
        <span>
          {meal.source === 'ai' ? 'AI 사진 분석' : '직접 입력'}, 합계 <span className="num">{n0(mealKcal)}</span> kcal
        </span>
        <ConfirmButton
          quiet
          confirmLabel="한 번 더 누르면 삭제해요"
          onConfirm={async () => {
            try {
              await api(`/meals/${meal.id}`, { method: 'DELETE' });
              changed();
              toast('식사를 삭제했어요');
            } catch (e) {
              toast(errorMessage(e));
            }
          }}
        >
          식사 삭제
        </ConfirmButton>
      </div>
    </Card>
  );
}

function EditItemSheet({ item, onClose }: { item: MealItem; onClose: () => void }) {
  const { changed } = useFit();
  const toast = useToast();
  const [draft, setDraft] = useState<DraftItem>(() => draftFromMealItem(item));
  const [err, setErr] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setTried(true);
    setErr(null);
    if (evaluateDraft(draft).error) return;
    setBusy(true);
    try {
      const p = draftToPayload(draft, 'manual');
      await api(`/meal-items/${item.id}`, { method: 'PATCH', body: { name: p.name, category: p.category, grams: p.grams, per_100g: p.per_100g, note: p.note } });
      changed();
      toast('음식을 저장했어요');
      onClose();
    } catch (x) {
      setErr(errorMessage(x));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      title="음식 수정"
      onClose={onClose}
      footer={
        <Button variant="primary" block onClick={save} disabled={busy}>
          {busy ? '저장하는 중' : '저장'}
        </Button>
      }
    >
      <ItemEditor draft={draft} onChange={setDraft} showError={tried} />
      {err && (
        <p className="notice notice--error" role="alert">
          {err}
        </p>
      )}
      <ConfirmButton
        confirmLabel="한 번 더 누르면 삭제해요"
        onConfirm={async () => {
          try {
            await api(`/meal-items/${item.id}`, { method: 'DELETE' });
            changed();
            toast('음식을 삭제했어요');
            onClose();
          } catch (x) {
            setErr(errorMessage(x));
          }
        }}
      >
        이 음식 삭제
      </ConfirmButton>
    </BottomSheet>
  );
}
