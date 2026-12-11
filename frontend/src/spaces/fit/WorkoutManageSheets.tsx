import { useState } from 'react';
import { api, errorMessage } from '../../api/client';
import type { Exercise, Measure, WorkoutCategory } from '../../api/types';
import { BottomSheet, Button, ConfirmButton, Field, SegmentedControl, useToast } from '../../design';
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
  categoryId,
  categories,
  onClose,
  onDone,
}: {
  exercise: Exercise | null;
  categoryId: number;
  categories: WorkoutCategory[];
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [name, setName] = useState(exercise?.name ?? '');
  const [category, setCategory] = useState(exercise?.category_id ?? categoryId);
  const [measure, setMeasure] = useState<Measure>(exercise?.measure ?? 'weight_reps');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const trimmed = name.trim();
    if (!trimmed) return setError('종목 이름을 입력해 주세요.');
    setError(null);
    setBusy(true);
    try {
      if (exercise) {
        const body: Record<string, unknown> = { name: trimmed, category_id: category };
        if (measure !== exercise.measure) body.measure = measure;
        await api(`/workouts/exercises/${exercise.id}`, { method: 'PATCH', body });
      } else {
        await api('/workouts/exercises', { method: 'POST', body: { category_id: category, name: trimmed, measure } });
      }
      toast('종목을 저장했어요');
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
      title={exercise ? '종목 수정' : '종목 추가'}
      onClose={onClose}
      footer={
        <Button variant="primary" block disabled={busy} onClick={save}>
          {busy ? '저장하는 중' : '저장'}
        </Button>
      }
    >
      <Field label="이름" error={error}>
        <input className="input" maxLength={30} value={name} onChange={(e) => setName(e.target.value)} enterKeyHint="done" />
      </Field>
      <Field label="카테고리">
        <select className="input" value={category} onChange={(e) => setCategory(Number(e.target.value))}>
          {categories.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </Field>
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
