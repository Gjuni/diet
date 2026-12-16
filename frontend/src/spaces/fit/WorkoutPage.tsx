import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, errorMessage } from '../../api/client';
import { useApi } from '../../api/hooks';
import { paths } from '../../api/paths';
import type { CatalogGroup, Exercise, WorkoutCategory, WorkoutDayResponse, WorkoutSession } from '../../api/types';
import { Button, Card, EmptyState, ErrorNotice, IconButton, IconChevronLeft, IconChevronRight, IconPlus, Loading, useToast } from '../../design';
import { addDays, formatDateLong, isValidDate } from '../../lib/date';
import { useServerTime } from '../../time/ServerTime';
import { CardioSheet, DurationSheet } from './CardioSheet';
import { ExercisePicker } from './ExercisePicker';
import { useFit } from './FitLayout';
import { SessionSheet } from './SessionSheet';
import { CatalogSheet, ExerciseSheet, WorkoutCategorySheet } from './WorkoutManageSheets';
import { WorkoutSummaryCard, WorkoutTimerCard } from './WorkoutTimer';
import { setGroups } from './workoutUtil';

type Sheet =
  | { kind: 'new'; exercise: Exercise }
  | { kind: 'edit'; session: WorkoutSession }
  /** 종목 추가 칸에 적은 이름으로 새 종목 만들기 → 만들면 바로 세트 입력으로 이어진다 */
  | { kind: 'create'; name: string }
  /** 종목 관리 (전체 종목 목록) 와 거기서 여는 수정 시트 */
  | { kind: 'catalog' }
  | { kind: 'category'; category: WorkoutCategory | null }
  | { kind: 'exercise'; exercise: Exercise | null; categoryId: number }
  /** 유산소 기록: 종류와 시간만 적는다 */
  | { kind: 'cardio' }
  /** 운동 시간 고치기. measuredSec 이 있으면 방금 잰 시간이 너무 길어서(종료를 잊음) 연 것이다 */
  | { kind: 'duration'; measuredSec: number | null }
  | null;

/**
 * 운동 기록: 날짜마다 그날 한 종목만 보인다.
 *  - 오늘은 "운동 시작"으로 시간을 재고, "운동 종료"를 누르면 그날 운동이 정리된다(세트, 총 볼륨, 소모 칼로리).
 *  - 한 종목은 크게, 세트마다 무엇을 했는지 보여 준다. 합계(세트·볼륨·칼로리)는 맨 끝의 운동 정리에만 둔다.
 *  - "오늘 한 운동" 제목 바로 아래에 종목 검색 칸, 그 아래에 그날 한 운동 목록, 목록 맨 아래에 유산소 버튼을 둔다.
 *    검색 칸을 누르면 찾기 화면이 된다: 이름을 치면 예전에 했던 종목을 찾아 주고, 없으면 그 이름으로 새 종목을 만든다.
 *    부위를 눌러 추천 종목에서 고를 수도 있다. "유산소"는 종류와 시간만 적는다 (세트·무게가 없다).
 *  - 운동 종료를 잊었거나 시작을 누르지 않은 날은 운동 정리에서 운동 시간을 고친다.
 *  - 전체 종목 목록(이름 바꾸기·삭제·카테고리)은 "종목 관리"에 따로 둔다. 날마다 같은 목록이 쌓여 보이지 않게 하기 위해서다.
 */
export function WorkoutPage() {
  const { today } = useServerTime();
  const { revision } = useFit();
  const toast = useToast();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const paramDate = params.get('date') ?? undefined;
  const date = isValidDate(paramDate) && paramDate <= today ? paramDate : today;
  const go = (d: string) => navigate(d === today ? '/fit/workout' : `/fit/workout?date=${d}`, { replace: true });

  const day = useApi<WorkoutDayResponse>(paths.workoutDay(date), [revision]);
  // 기록이 바뀌면 "마지막으로 한 날"도 바뀌므로 함께 다시 불러온다
  // 내 종목과 추천 종목(부위별)이 함께 온다
  const tree = useApi<{ categories: WorkoutCategory[]; catalog: CatalogGroup[] }>(paths.workoutCategories, [revision]);
  const [pickedCategory, setPickedCategory] = useState<number | null>(null);
  const [sheet, setSheet] = useState<Sheet>(null);

  const categories = tree.data?.categories ?? [];
  const catalog = tree.data?.catalog ?? [];
  const sessions = day.data?.sessions ?? [];
  /** 시간으로 적는 종목의 1분당 소모 칼로리 (세트 입력 시트가 미리 보여 주는 데 쓴다) */
  const kcalPerMin = (exerciseId: number) => categories.flatMap((c) => c.exercises).find((e) => e.id === exerciseId)?.kcal_per_min ?? null;
  /** 이 종목에서 이 날짜 전에 든 가장 무거운 세트 */
  const bestOf = (exerciseId: number) => day.data?.bests?.[String(exerciseId)] ?? null;
  const loggedIds = new Set(sessions.map((s) => s.exercise.id));

  /** 종목을 골랐을 때: 그날 이미 기록한 종목이면 그 기록을 열어 세트를 더 적게 하고, 아니면 새로 적는다 */
  const pick = (exercise: Exercise) => {
    const existing = [...sessions].reverse().find((s) => s.exercise.id === exercise.id);
    setSheet(existing ? { kind: 'edit', session: existing } : { kind: 'new', exercise });
  };

  /** 추천 종목을 골랐을 때: 내 종목으로 만든 뒤(이미 있으면 그대로) 세트 입력으로 넘어간다 */
  const pickPreset = async (name: string) => {
    try {
      const { exercise } = await api<{ exercise: Exercise }>('/workouts/catalog/add', { method: 'POST', body: { name } });
      tree.reload();
      pick(exercise);
    } catch (e) {
      toast(errorMessage(e));
    }
  };

  /** 새 종목 만들기. 카테고리가 하나도 없으면 "기타"를 먼저 만든다 */
  const create = async (name: string) => {
    try {
      if (categories.length === 0) {
        await api('/workouts/categories', { method: 'POST', body: { name: '기타' } });
        tree.reload();
      }
      setSheet({ kind: 'create', name });
    } catch (e) {
      toast(errorMessage(e));
    }
  };

  return (
    <>
      <div className="split">
        <IconButton label="전날" onClick={() => go(addDays(date, -1))}>
          <IconChevronLeft />
        </IconButton>
        <div style={{ textAlign: 'center' }}>
          <h1>운동 기록</h1>
          <p className="small sub">{date === today ? '오늘' : formatDateLong(date)}</p>
        </div>
        <IconButton label="다음 날" disabled={date >= today} onClick={() => go(addDays(date, 1))}>
          <IconChevronRight />
        </IconButton>
      </div>

      <WorkoutTimerCard
        active={day.data?.active_timer ?? null}
        canStart={date === today && !!day.data}
        onLongStop={(measuredSec) => setSheet({ kind: 'duration', measuredSec })}
      />

      {tree.error && <ErrorNotice message={tree.error} onRetry={tree.reload} />}
      {day.error && <ErrorNotice message={day.error} onRetry={day.reload} />}
      <section className="stack stack--tight" aria-label="이날 한 운동">
        <h2>{date === today ? '오늘 한 운동' : '이날 한 운동'}</h2>
        {/* 제목 바로 아래: 종목 검색 칸 (누르면 찾기 화면). 그 아래에 그날 한 운동 목록이 이어진다 */}
        <ExercisePicker
          categories={categories}
          catalog={catalog}
          loggedIds={loggedIds}
          onPick={pick}
          onPickPreset={(name) => void pickPreset(name)}
          onCreate={(name) => void create(name)}
        />
        <Card flush className={day.stale ? 'is-stale' : undefined}>
          {day.loading ? (
            <Loading />
          ) : !day.data || sessions.length === 0 ? (
            <EmptyState title={date === today ? '오늘은 아직 운동 기록이 없어요' : '이날은 운동 기록이 없어요'}>
              위 칸에서 종목을 검색해 추가하거나, 아래의 유산소로 기록해 보세요.
            </EmptyState>
          ) : (
            <ul className="list">
              {sessions.map((s) => (
                <li key={s.id}>
                  <button type="button" className="workout-item" onClick={() => setSheet({ kind: 'edit', session: s })}>
                    <span className="workout-item__head">
                      <span className="workout-item__name">{s.exercise.name}</span>
                      <span className="tag exercise-tag">{s.exercise.category_name}</span>
                      {s.exercise.deleted && <span className="sub small">(삭제된 종목)</span>}
                      <span className="workout-item__time num">{s.time_kst}</span>
                    </span>
                    {s.sets.length > 0 && (
                      <span className="workout-item__sets">
                        {/* 한 줄에 하나씩: 무게 × 횟수 | × N세트 (같은 세트가 이어지면 한 줄로 묶는다) */}
                        {setGroups(s).map((g, i) => (
                          <span key={i} className="workout-item__set">
                            <span className="workout-item__text">{g.text}</span>
                            <span className="workout-item__count">{g.count > 1 ? `× ${g.count}세트` : ''}</span>
                          </span>
                        ))}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>
        {/* 운동 목록 맨 아래: 유산소 기록 */}
        <Button block onClick={() => setSheet({ kind: 'cardio' })}>
          <IconPlus size={18} /> 유산소
        </Button>
      </section>

      {/*
        세트·총 볼륨·소모 칼로리는 맨 끝에, 운동이 끝난 뒤에만 보여 준다.
        운동 중(타이머가 돌고 있을 때)에는 종목만 보이고, 운동 종료를 누르면 운동 정리가 나온다.
        타이머를 쓰지 않은 날은 끝낼 것이 없으므로 기록이 있으면 바로 보여 준다.
      */}
      {day.data && sessions.length > 0 && !day.data.active_timer && (
        <WorkoutSummaryCard
          summary={day.data.summary}
          totals={day.data.totals}
          exercises={loggedIds.size}
          burn={day.data.burn}
          date={date}
          onEditDuration={() => setSheet({ kind: 'duration', measuredSec: null })}
        />
      )}

      <div className="split">
        <p className="small sub">종목 이름을 바꾸거나 지우려면</p>
        <Button variant="ghost" size="sm" onClick={() => setSheet({ kind: 'catalog' })}>
          종목 관리
        </Button>
      </div>

      {sheet?.kind === 'new' && (
        <SessionSheet key={`new-${sheet.exercise.id}`} exercise={sheet.exercise} date={date} session={null} best={bestOf(sheet.exercise.id)} kcalPerMin={sheet.exercise.kcal_per_min ?? kcalPerMin(sheet.exercise.id)} onClose={() => setSheet(null)} />
      )}
      {sheet?.kind === 'edit' && (
        <SessionSheet
          key={sheet.session.id}
          exercise={sheet.session.exercise}
          date={sheet.session.local_date}
          session={sheet.session}
          best={bestOf(sheet.session.exercise.id)}
          kcalPerMin={kcalPerMin(sheet.session.exercise.id)}
          onClose={() => setSheet(null)}
        />
      )}
      {sheet?.kind === 'cardio' && <CardioSheet date={date} categories={categories} catalog={catalog} onClose={() => setSheet(null)} />}
      {sheet?.kind === 'duration' && (
        <DurationSheet date={date} currentSec={day.data?.summary?.duration_sec ?? null} measuredSec={sheet.measuredSec} onClose={() => setSheet(null)} />
      )}
      {sheet?.kind === 'create' && categories.length > 0 && (
        <ExerciseSheet
          exercise={null}
          initialName={sheet.name}
          categoryId={categories[0]!.id}
          categories={categories}
          // 만들자마자 세트 입력으로 넘어가므로, 그 사이에 닫기가 불려도 새로 연 시트는 건드리지 않는다
          onClose={() => setSheet((s) => (s?.kind === 'create' ? null : s))}
          onDone={tree.reload}
          onCreated={(exercise) => setSheet({ kind: 'new', exercise })}
        />
      )}
      {sheet?.kind === 'catalog' && (
        <CatalogSheet
          categories={categories}
          pickedCategory={pickedCategory}
          onPickCategory={setPickedCategory}
          onEditCategory={(category) => setSheet({ kind: 'category', category })}
          onEditExercise={(exercise, categoryId) => setSheet({ kind: 'exercise', exercise, categoryId })}
          onClose={() => setSheet(null)}
        />
      )}
      {sheet?.kind === 'category' && (
        <WorkoutCategorySheet
          category={sheet.category}
          onClose={() => setSheet({ kind: 'catalog' })}
          onDone={(id) => {
            if (id !== undefined) setPickedCategory(id);
            tree.reload();
          }}
        />
      )}
      {sheet?.kind === 'exercise' && (
        <ExerciseSheet exercise={sheet.exercise} categoryId={sheet.categoryId} categories={categories} onClose={() => setSheet({ kind: 'catalog' })} onDone={tree.reload} />
      )}
    </>
  );
}
