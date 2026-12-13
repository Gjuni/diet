import { useState } from 'react';
import { api, errorMessage } from '../../api/client';
import type { Exercise, Measure, WorkoutCategory } from '../../api/types';
import { BottomSheet, Button, Chips, ConfirmButton, EmptyState, Field, IconPlus, SegmentedControl, useToast } from '../../design';
import { MEASURE_LABEL } from './workoutUtil';

/** 운동 카테고리 추가 / 이름 바꾸기 / 삭제 */
export function WorkoutCategorySheet({ category, onClose, onDone }: { category: WorkoutCategory | null; onClose: () => void; onDone: (selectId?: number) => void }) {
  const toast = useToast();
  const [name, setName] = useState(category?.name ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const trimmed = name.trim();
    if (!trimmed) return setError('카테고리 이름을 입력해 주세요.');
    setError(null);
    setBusy(true);
    try {
      if (category) {
        await api(`/workouts/categories/${category.id}`, { method: 'PATCH', body: { name: trimmed } });
        onDone(category.id);
      } else {
        const r = await api<{ category: WorkoutCategory }>('/workouts/categories', { method: 'POST', body: { name: trimmed } });
        onDone(r.category.id);
      }
      toast('카테고리를 저장했어요');
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      title={category ? '운동 카테고리 수정' : '운동 카테고리 추가'}
      onClose={onClose}
      footer={
        <Button variant="primary" block disabled={busy} onClick={save}>
          {busy ? '저장하는 중' : '저장'}
        </Button>
      }
    >
      <Field label="이름" error={error} hint="예: 가슴, 등, 하체, 유산소">
        <input className="input" maxLength={20} value={name} onChange={(e) => setName(e.target.value)} enterKeyHint="done" />
      </Field>
      {category && (
        <>
          <p className="small sub">지우면 이 카테고리의 종목 {category.exercises.length}개도 함께 숨겨져요. 지난 운동 기록은 그대로 남아요.</p>
          <ConfirmButton
            confirmLabel="한 번 더 누르면 삭제해요"
            onConfirm={async () => {
              try {
                await api(`/workouts/categories/${category.id}`, { method: 'DELETE' });
                toast('카테고리를 삭제했어요');
                onDone();
                onClose();
              } catch (e) {
                setError(errorMessage(e));
              }
            }}
          >
            이 카테고리 삭제
          </ConfirmButton>
        </>
      )}
    </BottomSheet>
  );
}

const MEASURES: Measure[] = ['weight_reps', 'reps', 'duration'];

/** 종목 추가 / 수정 / 삭제 */
export function ExerciseSheet({
  exercise,
  initialName,
  categoryId,
  categories,
  onClose,
  onDone,
  onCreated,
}: {
  exercise: Exercise | null;
  /** 새 종목일 때 미리 채워 둘 이름 (종목 추가 칸에 적은 것) */
  initialName?: string;
  categoryId: number;
  categories: WorkoutCategory[];
  onClose: () => void;
  onDone: () => void;
  /** 새 종목을 만든 직후 (바로 세트 입력으로 이어 갈 때) */
  onCreated?: (exercise: Exercise) => void;
}) {
  const toast = useToast();
  const [name, setName] = useState(exercise?.name ?? initialName ?? '');
  const [category, setCategory] = useState(exercise?.category_id ?? categoryId);
  /** null 이 아니면 "새 카테고리"를 고른 상태 (적은 이름으로 카테고리를 만들어 그 안에 넣는다) */
  const [newCategory, setNewCategory] = useState<string | null>(null);
  const [measure, setMeasure] = useState<Measure>(exercise?.measure ?? 'weight_reps');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const trimmed = name.trim();
    if (!trimmed) return setError('종목 이름을 입력해 주세요.');
    if (newCategory !== null && !newCategory.trim()) return setError('새 카테고리 이름을 입력해 주세요.');
    setError(null);
    setBusy(true);
    try {
      let categoryIdToUse = category;
      if (newCategory !== null) {
        const r = await api<{ category: WorkoutCategory }>('/workouts/categories', { method: 'POST', body: { name: newCategory.trim() } });
        categoryIdToUse = r.category.id;
        setCategory(categoryIdToUse);
        setNewCategory(null);
      }
      if (exercise) {
        const body: Record<string, unknown> = { name: trimmed, category_id: categoryIdToUse };
        if (measure !== exercise.measure) body.measure = measure;
        await api(`/workouts/exercises/${exercise.id}`, { method: 'PATCH', body });
        toast('종목을 저장했어요');
      } else {
        const r = await api<{ exercise: Exercise }>('/workouts/exercises', { method: 'POST', body: { category_id: categoryIdToUse, name: trimmed, measure } });
        if (onCreated) onCreated(r.exercise);
        else toast('종목을 저장했어요');
      }
      onDone();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      title={exercise ? '종목 수정' : '새 종목'}
      onClose={onClose}
      footer={
        <Button variant="primary" block disabled={busy} onClick={save}>
          {busy ? '저장하는 중' : onCreated ? '만들고 세트 적기' : '저장'}
        </Button>
      }
    >
      {exercise && <p className="notice">이름을 바꾸면 지난 날짜의 기록에도 바뀐 이름으로 보여요. 다른 운동을 했다면 고치지 말고 그날에 새 종목을 추가해 주세요.</p>}
      <Field label="이름" error={error}>
        <input className="input" maxLength={30} value={name} onChange={(e) => setName(e.target.value)} enterKeyHint="done" />
      </Field>
      <div className="field">
        <span className="field__label">카테고리</span>
        <Chips
          label="카테고리"
          value={newCategory !== null ? 'new' : String(category)}
          onChange={(v) => {
            if (v === 'new') setNewCategory('');
            else {
              setNewCategory(null);
              setCategory(Number(v));
            }
          }}
          options={[...categories.map((c) => ({ value: String(c.id), label: c.name })), { value: 'new', label: '+ 새 카테고리' }]}
        />
        {newCategory !== null && (
          <input className="input" aria-label="새 카테고리 이름" placeholder="예: 어깨, 팔, 유산소" maxLength={20} value={newCategory} onChange={(e) => setNewCategory(e.target.value)} />
        )}
        <p className="field__hint">기록에서 종목 이름 옆에 이 카테고리가 함께 보여요.</p>
      </div>
      <div className="field">
        <span className="field__label">세트에 적는 값</span>
        <SegmentedControl label="세트에 적는 값" block value={measure} onChange={setMeasure} options={MEASURES.map((m) => ({ value: m, label: MEASURE_LABEL[m] }))} />
        {exercise && <p className="field__hint">이미 기록이 있는 종목은 이 값을 바꿀 수 없어요. 새 종목을 만들어 주세요.</p>}
      </div>
      {exercise && (
        <ConfirmButton
          confirmLabel="한 번 더 누르면 삭제해요"
          onConfirm={async () => {
            try {
              await api(`/workouts/exercises/${exercise.id}`, { method: 'DELETE' });
              toast('종목을 삭제했어요');
              onDone();
              onClose();
            } catch (e) {
              setError(errorMessage(e));
            }
          }}
        >
          이 종목 삭제
        </ConfirmButton>
      )}
    </BottomSheet>
  );
}

/**
 * 종목 관리: 지금까지 만든 종목 전체. 이름 바꾸기·삭제·카테고리 정리만 여기서 한다.
 * (운동을 기록할 때는 이 목록을 펼쳐 보여 주지 않는다 → 날마다 같은 목록이 쌓여 보이지 않는다)
 */
export function CatalogSheet({
  categories,
  pickedCategory,
  onPickCategory,
  onEditCategory,
  onEditExercise,
  onClose,
}: {
  categories: WorkoutCategory[];
  pickedCategory: number | null;
  onPickCategory: (id: number) => void;
  onEditCategory: (category: WorkoutCategory | null) => void;
  onEditExercise: (exercise: Exercise | null, categoryId: number) => void;
  onClose: () => void;
}) {
  const category = categories.find((c) => c.id === pickedCategory) ?? categories[0] ?? null;
  return (
    <BottomSheet title="종목 관리" onClose={onClose}>
      <p className="small sub">고칠 종목을 누르세요. 종목을 지워도 지난 운동 기록은 그대로 남아요.</p>
      {!category ? (
        <EmptyState
          title="운동 카테고리가 없어요"
          action={
            <Button size="sm" onClick={() => onEditCategory(null)}>
              카테고리 추가
            </Button>
          }
        >
          가슴, 등, 하체처럼 나눠 두면 종목을 정리하기 쉬워요.
        </EmptyState>
      ) : (
        <>
          <Chips
            label="운동 카테고리"
            scroll
            value={String(category.id)}
            onChange={(v) => onPickCategory(Number(v))}
            options={categories.map((c) => ({ value: String(c.id), label: c.name }))}
            trailing={
              <button type="button" className="chip chip--link" onClick={() => onEditCategory(null)}>
                카테고리 추가
              </button>
            }
          />
          <div className="exercise-grid">
            {category.exercises.map((e) => (
              <button key={e.id} type="button" className="exercise" onClick={() => onEditExercise(e, category.id)}>
                {e.name}
                <small>
                  {MEASURE_LABEL[e.measure]}
                  {e.session_count ? `, ${e.session_count}번 기록` : ''}
                </small>
              </button>
            ))}
            <button type="button" className="exercise" style={{ borderStyle: 'dashed', alignItems: 'center', color: 'var(--color-text-sub)' }} onClick={() => onEditExercise(null, category.id)}>
              <span className="cluster">
                <IconPlus size={18} /> 종목 추가
              </span>
            </button>
          </div>
          <Button variant="secondary" size="sm" onClick={() => onEditCategory(category)}>
            '{category.name}' 카테고리 수정
          </Button>
        </>
      )}
    </BottomSheet>
  );
}
