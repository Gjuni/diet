import { useEffect, useState } from 'react';
import { api, errorMessage } from '../../api/client';
import type { Meal, MealItem, MealSlot, MealTotals } from '../../api/types';
import { BottomSheet, Button, Card, ConfirmButton, SwipeToDelete, useToast } from '../../design';
import { SLOT_LABEL, SLOTS } from '../../lib/constants';
import { isValidTime, kstIso } from '../../lib/date';
import { n0, n1 } from '../../lib/format';
import { useFit } from './FitLayout';
import { draftFromMealItem, draftToPatch, evaluateDraft, ItemEditor, servingAmountText, type DraftItem } from './ItemEditor';

/**
 * 끼니 합계 한 줄. 음식 줄과 같은 짜임이라 위의 음식 값과 세로로 맞는다: 왼쪽에 탄·단·지, 오른쪽에 kcal.
 * 값은 받은 그대로 적는다 (저장된 끼니는 서버가 계산한 값, 저장 전 확인 화면은 입력값으로 미리 계산한 값).
 */
export function MealTotal({ title = '합계', totals, boxed }: { title?: string; totals: MealTotals; boxed?: boolean }) {
  return (
    <div className={`list-item meal__total${boxed ? ' meal__total--box' : ''}`}>
      <span className="list-item__main">
        <span className="list-item__title">{title}</span>
        <span className="list-item__meta">
          탄 {n1(totals.carbs_g)}g · 단 {n1(totals.protein_g)}g · 지 {n1(totals.fat_g)}g
        </span>
      </span>
      <span className="list-item__value">
        {n0(totals.kcal)}
        <span className="list-item__unit"> kcal</span>
      </span>
    </div>
  );
}

/**
 * 식사 1건: 먹은 시각·끼니를 바로 고치고, 음식을 누르면 수정 시트가 열린다. 맨 아래에 이 끼니의 합계를 적는다.
 * 시각이 같은 식사는 한 칸으로 합쳐진다. 음식 줄을 왼쪽으로 밀면 휴지통이 나오고, 누르면 묻고 그 음식만 지운다 (합쳐진 칸에서 하나씩 덜어 내기 쉽게).
 */
export function MealCard({ meal, date, onEditItem }: { meal: Meal; date: string; onEditItem: (it: MealItem) => void }) {
  const { changed } = useFit();
  const toast = useToast();
  const [time, setTime] = useState(meal.time_kst);
  const coach = meal.coach;
  const [pollTick, setPollTick] = useState(0);

  // 코치가 살펴보는 중이면 끝날 때까지 기다렸다가 다시 불러온다
  useEffect(() => {
    if (coach?.status !== 'pending') return;
    const ctrl = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    api(`/meals/${meal.id}/coach?wait=20`, { signal: ctrl.signal })
      .then(() => {
        changed();
        // 아직 끝나지 않았으면(대기 시간만 지남) 조금 뒤에 다시 기다린다
        retry = setTimeout(() => setPollTick((t) => t + 1), 1500);
      })
      .catch(() => undefined);
    return () => {
      ctrl.abort();
      clearTimeout(retry);
    };
  }, [meal.id, coach?.status, pollTick, changed]);

  const patchMeal = async (body: { eaten_at?: string; meal_slot?: MealSlot }) => {
    try {
      // 시각을 다른 식사와 같게 고치면 서버가 두 칸을 합친다 (이 칸의 음식이 그 칸 뒤에 붙는다)
      const res = await api<{ merged_into: string | null }>(`/meals/${meal.id}`, { method: 'PATCH', body });
      changed();
      if (res.merged_into) toast('같은 시각의 식사와 한 칸으로 합쳤어요');
    } catch (e) {
      toast(errorMessage(e));
    }
  };

  /** 음식 하나를 지운다 (줄을 밀어 나온 휴지통을 누르고 확인했을 때). 마지막 음식을 지우면 서버가 이 식사도 함께 지운다 */
  const removeItem = async (it: MealItem): Promise<boolean> => {
    try {
      await api(`/meal-items/${it.id}`, { method: 'DELETE' });
      changed();
      toast('음식을 삭제했어요');
      return true;
    } catch (e) {
      toast(errorMessage(e));
      return false;
    }
  };

  return (
    <Card flush className="meal" data-slot={meal.meal_slot} aria-label={`${SLOT_LABEL[meal.meal_slot]} ${meal.time_kst}`}>
      <div className="meal__head">
        <input
          className="input"
          type="time"
          value={time}
          aria-label="먹은 시각"
          onChange={(e) => setTime(e.target.value)}
          onBlur={() => time !== meal.time_kst && isValidTime(time) && patchMeal({ eaten_at: kstIso(date, time) })}
        />
        <select className="input slot-select" value={meal.meal_slot} aria-label="끼니" onChange={(e) => patchMeal({ meal_slot: e.target.value as MealSlot })}>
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
            <SwipeToDelete label={it.name} onDelete={() => removeItem(it)}>
              <button type="button" className="list-item" onClick={() => onEditItem(it)}>
                <span className="list-item__main">
                  <span className="list-item__title">{it.name}</span>
                  <span className="list-item__meta">
                    {it.needs_grams
                      ? '먹은 양을 적으면 합계에 들어가요'
                      : `${it.amount_unit === 'serving' ? servingAmountText(it.serving_name, it.servings) : `${n1(it.grams)}g`}, 탄 ${n1(it.carbs_g)} 단 ${n1(it.protein_g)} 지 ${n1(it.fat_g)}`}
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
            </SwipeToDelete>
          </li>
        ))}
      </ul>
      <MealTotal totals={meal.totals} />
      {coach?.status === 'pending' && (
        <p className="coach-note coach-note--pending" role="status">
          <span className="spinner spinner--sm" aria-hidden="true" />
          코치가 이 끼니를 살펴보는 중이에요
        </p>
      )}
      {coach?.status === 'done' && coach.level === 'adjust' && coach.note && (
        <p className="coach-note" role="note">
          <strong>코치</strong>
          {coach.note}
        </p>
      )}
      <div className="meal__foot">
        <span>{meal.source === 'ai' ? 'AI 사진 분석' : '직접 입력'}</span>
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

export function EditItemSheet({ item, onClose }: { item: MealItem; onClose: () => void }) {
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
      await api(`/meal-items/${item.id}`, { method: 'PATCH', body: draftToPatch(draft) });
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
