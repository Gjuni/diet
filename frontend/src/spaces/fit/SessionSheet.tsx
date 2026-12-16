import { useRef, useState } from 'react';
import { api, errorMessage } from '../../api/client';
import type { Measure, PreviousBest, WorkoutSession } from '../../api/types';
import { BottomSheet, Button, ConfirmButton, Field, IconButton, IconClose, IconPlus, useToast } from '../../design';
import { SAVE_TEXT, useAutoSave } from '../../lib/autoSave';
import { isValidTime } from '../../lib/date';
import { fmtDuration, n0 } from '../../lib/format';
import { useServerTime } from '../../time/ServerTime';
import { useFit } from './FitLayout';
import { useSheetClose } from './useSheetClose';
import { bestText, LEAVE_HINT, setsToSave, toInt, type SetDraft } from './workoutUtil';

const blank = (): SetDraft => ({ weight: '', reps: '', min: '', sec: '' });

function draftsOf(session: WorkoutSession): SetDraft[] {
  return session.sets.map((s) => ({
    weight: s.weight_kg === null ? '' : String(s.weight_kg),
    reps: s.reps === null ? '' : String(s.reps),
    min: s.duration_sec === null ? '' : String(Math.floor(s.duration_sec / 60)),
    sec: s.duration_sec === null || s.duration_sec % 60 === 0 ? '' : String(s.duration_sec % 60),
  }));
}

/** 서버로 보내는 값 (세트는 전체를 새로 보낸다) */
interface SessionValue {
  time: string;
  memo: string | null;
  sets: Array<Record<string, number>>;
  /** 시간으로 적는 종목만: 직접 적은 칼로리. 비웠으면 null → 적어 둔 값을 지운다 */
  kcal?: number | null;
}

/**
 * 운동 세션 입력 시트 (추가 / 수정). 저장 버튼이 없다: 체중 칸처럼 적으면 바로 저장된다.
 *  - 횟수를 적지 않은 세트는 기록하지 않는다. 처음 저장할 때 기록이 만들어지고, 그 뒤로는 같은 기록을 고친다.
 *  - 세트 칸 위에 "이전 최대 60kg × 6회": 이 종목에서 그날 전에 든 가장 무거운 세트.
 */
export function SessionSheet({
  exercise,
  date,
  session,
  best,
  kcalPerMin,
  onClose,
}: {
  exercise: { id: number; name: string; measure: Measure };
  date: string;
  session: WorkoutSession | null;
  /** 이 종목의 이전 최대. 처음 하는 종목이면 없다 */
  best?: PreviousBest | null;
  /** 시간으로 적는 종목: 1분의 소모 칼로리 (서버가 내 체중으로 계산). 적은 시간의 소모 칼로리를 미리 보여 준다 */
  kcalPerMin?: number | null;
  onClose: () => void;
}) {
  const { today, nowKst } = useServerTime();
  const { changed } = useFit();
  const toast = useToast();
  const measure = exercise.measure;
  const [drafts, setDrafts] = useState<SetDraft[]>(() => (session ? draftsOf(session) : [blank()]));
  const [time, setTime] = useState(session?.time_kst ?? (date === today ? nowKst().time : '12:00'));
  const [memo, setMemo] = useState(session?.memo ?? '');
  /** 시간으로 적는 종목만: 기계나 워치에 찍힌 칼로리 (비우면 시간으로 계산한 값을 쓴다) */
  const [kcal, setKcal] = useState(session?.kcal_input == null ? '' : String(session.kcal_input));

  const typedKcal = toInt(kcal);
  const { sets, error: setsError } = setsToSave(measure, drafts);
  const problem =
    setsError ??
    (!isValidTime(time) ? '시각을 다시 입력해 주세요.' : typedKcal !== null && !(typedKcal >= 1 && typedKcal <= 5000) ? '칼로리는 1~5000 사이로 적어 주세요.' : null);
  const value = ((): SessionValue | null => {
    // 고칠 것이 남아 있는 동안에는 보내지 않는다 (무게를 고치려고 잠깐 지운 세트가 기록에서 빠지지 않게. 앞서 저장한 것은 그대로다)
    if (sets.length === 0 || problem) return null;
    return { time, memo: memo.trim() || null, sets, ...(measure === 'duration' ? { kcal: typedKcal } : {}) };
  })();

  /** 고치는 중인 기록. 새 기록이면 처음 저장할 때 생긴다 */
  const savedId = useRef<number | null>(session?.id ?? null);
  const touched = useRef(false);
  const opened = useRef(session ? value : null).current;
  const auto = useAutoSave<SessionValue>(value, {
    initial: opened,
    save: async (v) => {
      if (savedId.current !== null) await api(`/workouts/sessions/${savedId.current}`, { method: 'PATCH', body: v });
      else {
        const body = { ...v, exercise_id: exercise.id, date, kcal: v.kcal ?? undefined };
        savedId.current = (await api<{ session: { id: number } }>('/workouts/sessions', { method: 'POST', body })).session.id;
      }
      touched.current = true;
    },
  });
  const [error, setError] = useState<string | null>(null);
  const { message: saveMessage, warned, leaveField, close } = useSheetClose({
    auto,
    problem,
    typed: JSON.stringify([drafts, time, memo, kcal]),
    onClose: async () => {
      // 이 시트에서 새로 만든 기록인데 세트를 모두 지웠다 → 기록도 남기지 않는다
      if (!session && savedId.current !== null && sets.length === 0) {
        await api(`/workouts/sessions/${savedId.current}`, { method: 'DELETE' }).catch(() => undefined);
      }
      if (touched.current) changed();
      onClose();
    },
  });

  const update = (i: number, patch: Partial<SetDraft>) => setDrafts((prev) => prev.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  // 새 세트는 빈칸으로 만든다 (앞 세트의 값을 가져오지 않는다 — 한 것만 적는다)
  const addSet = () => setDrafts((prev) => (prev.length >= 50 ? prev : [...prev, blank()]));
  const removeSet = (i: number) => setDrafts((prev) => (prev.length === 1 ? [blank()] : prev.filter((_, j) => j !== i)));

  const volume = sets.reduce((a, x) => a + (x.weight_kg ?? 0) * (x.reps ?? 0), 0);
  const totalSec = sets.reduce((a, x) => a + (x.duration_sec ?? 0), 0);
  const estimate = measure === 'duration' && kcalPerMin != null && totalSec > 0 ? Math.round((kcalPerMin * totalSec) / 60) : null;
  const message = error ?? saveMessage;

  return (
    <BottomSheet title={exercise.name} onClose={close}>
      {best && (
        <p className="best">
          이전 최대 <b>{bestText(best)}</b>
        </p>
      )}
      <div className="sets" onBlur={leaveField}>
        <div className={`set set-head${measure === 'reps' ? ' set--single' : ''}`} aria-hidden="true">
          <span />
          {measure === 'weight_reps' && <span>무게 (kg)</span>}
          {measure !== 'duration' && <span>횟수</span>}
          {measure === 'duration' && (
            <>
              <span>분</span>
              <span>초</span>
            </>
          )}
          <span />
        </div>
        {drafts.map((d, i) => (
          <div key={i} className={`set${measure === 'reps' ? ' set--single' : ''}`}>
            <span className="set__no">{i + 1}</span>
            {measure === 'weight_reps' && (
              <input className="input" inputMode="decimal" aria-label={`${i + 1}세트 무게 kg`} value={d.weight} onChange={(e) => update(i, { weight: e.target.value })} />
            )}
            {measure !== 'duration' && (
              <input className="input" inputMode="numeric" aria-label={`${i + 1}세트 횟수`} value={d.reps} onChange={(e) => update(i, { reps: e.target.value })} />
            )}
            {measure === 'duration' && (
              <>
                <input className="input" inputMode="numeric" aria-label={`${i + 1}세트 분`} value={d.min} onChange={(e) => update(i, { min: e.target.value })} />
                <input className="input" inputMode="numeric" aria-label={`${i + 1}세트 초`} value={d.sec} onChange={(e) => update(i, { sec: e.target.value })} />
              </>
            )}
            <IconButton label={`${i + 1}세트 빼기`} onClick={() => removeSet(i)}>
              <IconClose size={20} />
            </IconButton>
          </div>
        ))}
      </div>
      <div className="split">
        <Button size="sm" onClick={addSet} disabled={drafts.length >= 50}>
          <IconPlus size={18} /> 세트 추가
        </Button>
        <p className="small sub num" aria-live="polite">
          {measure === 'duration'
            ? `${totalSec > 0 ? fmtDuration(totalSec) : '0분'}${typedKcal !== null && Number.isFinite(typedKcal) ? `, 직접 적은 ${n0(typedKcal)}kcal` : estimate !== null ? `, 약 ${n0(estimate)}kcal` : ''}`
            : `${sets.length}세트${measure === 'weight_reps' ? `, 볼륨 ${n0(volume)}kg` : ''}`}
        </p>
      </div>
      <p className="small sub save-state" role="status">
        {SAVE_TEXT[auto.status]}
      </p>
      <div className="grid-2" onBlur={leaveField}>
        <Field label="시각">
          <input className="input" type="time" value={time} onChange={(e) => setTime(e.target.value)} />
        </Field>
        {measure === 'duration' ? (
          <Field label="칼로리 (선택)" unit="kcal">
            <input className="input" inputMode="numeric" value={kcal} onChange={(e) => setKcal(e.target.value)} enterKeyHint="done" />
          </Field>
        ) : (
          <Field label="메모 (선택)">
            <input className="input" maxLength={200} value={memo} onChange={(e) => setMemo(e.target.value)} enterKeyHint="done" />
          </Field>
        )}
      </div>
      {measure === 'duration' && (
        <Field label="메모 (선택)">
          <input className="input" maxLength={200} value={memo} onChange={(e) => setMemo(e.target.value)} onBlur={leaveField} enterKeyHint="done" />
        </Field>
      )}
      {message && (
        <p className="notice notice--error" role="alert">
          {message}
          {warned && ` ${LEAVE_HINT}`}
        </p>
      )}
      {session && (
        <ConfirmButton
          confirmLabel="한 번 더 누르면 삭제해요"
          onConfirm={async () => {
            try {
              await api(`/workouts/sessions/${session.id}`, { method: 'DELETE' });
              changed();
              toast('운동 기록을 삭제했어요');
              onClose();
            } catch (e) {
              setError(errorMessage(e));
            }
          }}
        >
          이 운동 기록 삭제
        </ConfirmButton>
      )}
    </BottomSheet>
  );
}
