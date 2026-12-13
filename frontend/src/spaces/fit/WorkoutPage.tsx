import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, errorMessage } from '../../api/client';
import { useApi } from '../../api/hooks';
import type { Exercise, WorkoutCategory, WorkoutDayResponse, WorkoutSession } from '../../api/types';
import { Button, Card, EmptyState, ErrorNotice, IconButton, IconChevronLeft, IconChevronRight, Loading, Row, Rows, useToast } from '../../design';
import { addDays, formatDateLong, isValidDate } from '../../lib/date';
import { n0 } from '../../lib/format';
import { useServerTime } from '../../time/ServerTime';
import { ExercisePicker } from './ExercisePicker';
import { useFit } from './FitLayout';
import { SessionSheet } from './SessionSheet';
import { CatalogSheet, ExerciseSheet, WorkoutCategorySheet } from './WorkoutManageSheets';
import { WorkoutSummaryCard, WorkoutTimerCard } from './WorkoutTimer';
import { sessionLine } from './workoutUtil';

type Sheet =
  | { kind: 'new'; exercise: Exercise }
  | { kind: 'edit'; session: WorkoutSession }
  /** 종목 추가 칸에 적은 이름으로 새 종목 만들기 → 만들면 바로 세트 입력으로 이어진다 */
  | { kind: 'create'; name: string }
  /** 종목 관리 (전체 종목 목록) 와 거기서 여는 수정 시트 */
  | { kind: 'catalog' }
  | { kind: 'category'; category: WorkoutCategory | null }
  | { kind: 'exercise'; exercise: Exercise | null; categoryId: number }
  | null;

/**
 * 운동 기록: 날짜마다 그날 한 종목만 보인다.
 *  - 오늘은 "운동 시작"으로 시간을 재고, "운동 종료"를 누르면 그날 운동이 정리된다(총 볼륨, 소모 칼로리).
 *  - 종목은 위의 칸에 이름을 적어 추가한다. 예전에 했던 종목은 치는 대로 찾아 주고, 없으면 새 종목으로 만든다.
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

  const day = useApi<WorkoutDayResponse>(`/workouts/days/${date}`, [revision]);
  // 기록이 바뀌면 "마지막으로 한 날"도 바뀌므로 함께 다시 불러온다
  const tree = useApi<{ categories: WorkoutCategory[] }>('/workouts/categories', [revision]);
  const [pickedCategory, setPickedCategory] = useState<number | null>(null);
  const [sheet, setSheet] = useState<Sheet>(null);

  const categories = tree.data?.categories ?? [];
  const sessions = day.data?.sessions ?? [];
  const loggedIds = new Set(sessions.map((s) => s.exercise.id));

  /** 종목을 골랐을 때: 그날 이미 기록한 종목이면 그 기록을 열어 세트를 더 적게 하고, 아니면 새로 적는다 */
  const pick = (exercise: Exercise) => {
    const existing = [...sessions].reverse().find((s) => s.exercise.id === exercise.id);
    setSheet(existing ? { kind: 'edit', session: existing } : { kind: 'new', exercise });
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

      <WorkoutTimerCard active={day.data?.active_timer ?? null} canStart={date === today && !!day.data} />

      {tree.error && <ErrorNotice message={tree.error} onRetry={tree.reload} />}
      <ExercisePicker categories={categories} loggedIds={loggedIds} onPick={pick} onCreate={(name) => void create(name)} />

      {day.error && <ErrorNotice message={day.error} onRetry={day.reload} />}
      <section className="stack stack--tight" aria-label="이날 한 운동">
        <h2>{date === today ? '오늘 한 운동' : '이날 한 운동'}</h2>
        <Card flush className={day.stale ? 'is-stale' : undefined}>
          {day.loading ? (
            <Loading />
          ) : !day.data || sessions.length === 0 ? (
            <EmptyState title={date === today ? '오늘은 아직 운동 기록이 없어요' : '이날은 운동 기록이 없어요'}>
              위 칸에 종목 이름을 적어 추가해 보세요. 예전에 했던 종목은 치는 대로 찾아 줘요.
            </EmptyState>
          ) : (
            <>
              <div style={{ padding: 'var(--space-3) var(--space-4) 0' }}>
                <Rows>
                  <Row label="종목" value={`${loggedIds.size}개`} />
                  <Row label="세트" value={`${day.data.totals.sets}세트`} />
                  {day.data.totals.volume_kg > 0 && <Row label="총 볼륨 (무게 × 횟수 × 세트)" value={`${n0(day.data.totals.volume_kg)}kg`} />}
                  {day.data.burn && <Row label="소모 칼로리 (추정)" value={`약 ${n0(day.data.burn.kcal)}kcal`} />}
                </Rows>
                {day.data.burn?.basis === 'sets' && (
                  <p className="small sub" style={{ paddingBottom: 'var(--space-3)' }}>
                    소모 칼로리는 세트 하나를 3분(쉬는 시간 포함)으로 보고 계산했어요. 운동 시작·종료로 시간을 재면 더 정확하게 정리해 드려요.
                  </p>
                )}
              </div>
              <ul className="list" style={{ borderTop: '1px solid var(--color-border)' }}>
                {sessions.map((s) => (
                  <li key={s.id}>
                    <button type="button" className="list-item" onClick={() => setSheet({ kind: 'edit', session: s })}>
                      <span className="list-item__main">
                        <span className="list-item__title">
                          {s.exercise.name}
                          <span className="tag exercise-tag">{s.exercise.category_name}</span>
                          {s.exercise.deleted && <span className="sub small"> (삭제된 종목)</span>}
                        </span>
                        <span className="list-item__meta">{sessionLine(s)}</span>
                      </span>
                      <span className="small sub num">{s.time_kst}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </Card>
      </section>

      {day.data?.summary && <WorkoutSummaryCard summary={day.data.summary} date={date} />}

      <div className="split">
        <p className="small sub">종목 이름을 바꾸거나 지우려면</p>
        <Button variant="ghost" size="sm" onClick={() => setSheet({ kind: 'catalog' })}>
          종목 관리
        </Button>
      </div>

      {sheet?.kind === 'new' && <SessionSheet key={`new-${sheet.exercise.id}`} exercise={sheet.exercise} date={date} session={null} onClose={() => setSheet(null)} />}
      {sheet?.kind === 'edit' && (
        <SessionSheet key={sheet.session.id} exercise={sheet.session.exercise} date={sheet.session.local_date} session={sheet.session} onClose={() => setSheet(null)} />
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
