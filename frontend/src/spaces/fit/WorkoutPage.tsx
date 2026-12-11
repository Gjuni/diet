import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useApi } from '../../api/hooks';
import type { Exercise, WorkoutCategory, WorkoutDayResponse, WorkoutSession } from '../../api/types';
import { Button, Card, Chips, EmptyState, ErrorNotice, IconButton, IconChevronLeft, IconChevronRight, IconPlus, Loading, Row, Rows } from '../../design';
import { addDays, formatDateLong, isValidDate } from '../../lib/date';
import { n0 } from '../../lib/format';
import { useServerTime } from '../../time/ServerTime';
import { useFit } from './FitLayout';
import { SessionSheet } from './SessionSheet';
import { ExerciseSheet, WorkoutCategorySheet } from './WorkoutManageSheets';
import { MEASURE_LABEL, sessionSummary } from './workoutUtil';

type Sheet =
  | { kind: 'new'; exercise: Exercise }
  | { kind: 'edit'; session: WorkoutSession }
  | { kind: 'category'; category: WorkoutCategory | null }
  | { kind: 'exercise'; exercise: Exercise | null }
  | null;

/** 운동 기록: 종목 고르기 → 세트 입력. 날짜는 기본이 오늘이고, 지난 날짜도 기록할 수 있다. */
export function WorkoutPage() {
  const { today } = useServerTime();
  const { revision } = useFit();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const paramDate = params.get('date') ?? undefined;
  const date = isValidDate(paramDate) && paramDate <= today ? paramDate : today;
  const go = (d: string) => navigate(d === today ? '/fit/workout' : `/fit/workout?date=${d}`, { replace: true });

  const day = useApi<WorkoutDayResponse>(`/workouts/days/${date}`, [revision]);
  const tree = useApi<{ categories: WorkoutCategory[] }>('/workouts/categories');
  const [pickedCategory, setPickedCategory] = useState<number | null>(null);
  const [editMode, setEditMode] = useState(false);
  const [sheet, setSheet] = useState<Sheet>(null);

  const categories = tree.data?.categories ?? [];
  const category = categories.find((c) => c.id === pickedCategory) ?? categories[0] ?? null;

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

      {day.error && <ErrorNotice message={day.error} onRetry={day.reload} />}
      <Card flush aria-label="이날 한 운동" className={day.stale ? 'is-stale' : undefined}>
        {day.loading ? (
          <Loading />
        ) : !day.data || day.data.sessions.length === 0 ? (
          <EmptyState title={date === today ? '오늘은 아직 운동 기록이 없어요' : '이날은 운동 기록이 없어요'}>아래에서 종목을 고르면 세트를 적을 수 있어요.</EmptyState>
        ) : (
          <>
            <div style={{ padding: 'var(--space-3) var(--space-4) 0' }}>
              <Rows>
                <Row label="세트" value={`${day.data.totals.sets}세트`} />
                {day.data.totals.volume_kg > 0 && <Row label="볼륨 (무게 × 횟수)" value={`${n0(day.data.totals.volume_kg)}kg`} />}
              </Rows>
            </div>
            <ul className="list" style={{ borderTop: '1px solid var(--color-border)' }}>
              {day.data.sessions.map((s) => (
                <li key={s.id}>
                  <button type="button" className="list-item" onClick={() => setSheet({ kind: 'edit', session: s })}>
                    <span className="list-item__main">
                      <span className="list-item__title">
                        {s.exercise.name}
                        {s.exercise.deleted && <span className="sub small"> (삭제된 종목)</span>}
                      </span>
                      <span className="list-item__meta">{sessionSummary(s)}</span>
                    </span>
                    <span className="small sub num">{s.time_kst}</span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>

      <section className="stack" aria-label="종목 고르기">
        <div className="split">
          <h2>{editMode ? '고칠 종목을 누르세요' : '종목 고르기'}</h2>
          <Button variant="ghost" size="sm" aria-pressed={editMode} onClick={() => setEditMode((v) => !v)}>
            {editMode ? '편집 끝내기' : '종목 편집'}
          </Button>
        </div>
        {tree.error && <ErrorNotice message={tree.error} onRetry={tree.reload} />}
        {tree.loading && <Loading />}
        {tree.data && categories.length === 0 && (
          <EmptyState
            title="운동 카테고리가 없어요"
            action={
              <Button size="sm" onClick={() => setSheet({ kind: 'category', category: null })}>
                카테고리 추가
              </Button>
            }
          >
            가슴, 등, 하체처럼 나눠 두면 종목을 빨리 찾을 수 있어요.
          </EmptyState>
        )}
        {category && (
          <>
            <Chips
              label="운동 카테고리"
              scroll
              value={String(category.id)}
              onChange={(v) => setPickedCategory(Number(v))}
              options={categories.map((c) => ({ value: String(c.id), label: c.name }))}
              trailing={
                editMode ? (
                  <button type="button" className="chip chip--link" onClick={() => setSheet({ kind: 'category', category: null })}>
                    카테고리 추가
                  </button>
                ) : undefined
              }
            />
            <div className="exercise-grid">
              {category.exercises.map((e) => (
                <button key={e.id} type="button" className="exercise" onClick={() => setSheet(editMode ? { kind: 'exercise', exercise: e } : { kind: 'new', exercise: e })}>
                  {e.name}
                  <small>{MEASURE_LABEL[e.measure]}</small>
                </button>
              ))}
              {(editMode || category.exercises.length === 0) && (
                <button type="button" className="exercise" style={{ borderStyle: 'dashed', alignItems: 'center', color: 'var(--color-text-sub)' }} onClick={() => setSheet({ kind: 'exercise', exercise: null })}>
                  <span className="cluster">
                    <IconPlus size={18} /> 종목 추가
                  </span>
                </button>
              )}
            </div>
            {editMode && (
              <Button variant="secondary" size="sm" onClick={() => setSheet({ kind: 'category', category })}>
                '{category.name}' 카테고리 수정
              </Button>
            )}
          </>
        )}
      </section>

      {sheet?.kind === 'new' && <SessionSheet exercise={sheet.exercise} date={date} session={null} onClose={() => setSheet(null)} />}
      {sheet?.kind === 'edit' && (
        <SessionSheet key={sheet.session.id} exercise={sheet.session.exercise} date={sheet.session.local_date} session={sheet.session} onClose={() => setSheet(null)} />
      )}
      {sheet?.kind === 'category' && (
        <WorkoutCategorySheet
          category={sheet.category}
          onClose={() => setSheet(null)}
          onDone={(id) => {
            if (id !== undefined) setPickedCategory(id);
            tree.reload();
          }}
        />
      )}
      {sheet?.kind === 'exercise' && category && (
        <ExerciseSheet exercise={sheet.exercise} categoryId={category.id} categories={categories} onClose={() => setSheet(null)} onDone={tree.reload} />
      )}
    </>
  );
}
