import { useRef, useState } from 'react';
import { api, errorMessage } from '../../api/client';
import type { Measure, WorkoutSession } from '../../api/types';
import { BottomSheet, Button, ConfirmButton, Field, IconButton, IconClose, IconPlus, useToast } from '../../design';
import { isValidTime } from '../../lib/date';
import { fmtDuration, n0 } from '../../lib/format';
import { useServerTime } from '../../time/ServerTime';
import { useFit } from './FitLayout';
import { LEAVE_HINT, leaveSaving, toInt } from './workoutUtil';

interface Draft {
  weight: string;
  reps: string;
  min: string;
  sec: string;
}

const blank = (): Draft => ({ weight: '', reps: '', min: '', sec: '' });
const isBlank = (d: Draft) => !d.weight.trim() && !d.reps.trim() && !d.min.trim() && !d.sec.trim();
const toNum = (v: string) => Number(v.replace(',', '.'));

function draftsOf(session: WorkoutSession): Draft[] {
  return session.sets.map((s) => ({
    weight: s.weight_kg === null ? '' : String(s.weight_kg),
    reps: s.reps === null ? '' : String(s.reps),
    min: s.duration_sec === null ? '' : String(Math.floor(s.duration_sec / 60)),
    sec: s.duration_sec === null || s.duration_sec % 60 === 0 ? '' : String(s.duration_sec % 60),
  }));
}

/** 입력한 줄을 서버 형식으로. 빈 줄은 건너뛰고, 잘못된 줄이 있으면 무엇을 고쳐야 하는지 알려 준다. */
function toPayload(measure: Measure, drafts: Draft[]): { sets: Array<Record<string, number>>; error: string | null } {
  const sets: Array<Record<string, number>> = [];
  for (const [i, d] of drafts.entries()) {
    if (isBlank(d)) continue;
    const n = i + 1;
    if (measure === 'duration') {
      const total = (toNum(d.min) || 0) * 60 + (toNum(d.sec) || 0);
      if (!Number.isInteger(total) || total < 1 || total > 86_400) return { sets, error: `${n}세트: 시간은 1초 이상 24시간 이하로 적어 주세요.` };
      sets.push({ duration_sec: total });
      continue;
    }
    const reps = toNum(d.reps);
    if (!Number.isInteger(reps) || reps < 1 || reps > 1000) return { sets, error: `${n}세트: 횟수는 1~1000 사이 정수로 적어 주세요.` };
    if (measure === 'reps') {
      sets.push({ reps });
      continue;
    }
    const weight = toNum(d.weight);
    if (!(weight > 0 && weight <= 1000)) return { sets, error: `${n}세트: 무게는 0보다 크고 1000kg 이하로 적어 주세요.` };
    sets.push({ weight_kg: weight, reps });
  }
  if (sets.length === 0) return { sets, error: '세트를 1개 이상 적어 주세요.' };
  return { sets, error: null };
}

/** 운동 세션 입력 시트 (추가 / 수정). 수정은 세트 전체를 새로 보낸다. 저장을 누르지 않고 닫아도 적은 것은 저장된다. */
export function SessionSheet({
  exercise,
  date,
  session,
  kcalPerMin,
  onClose,
}: {
  exercise: { id: number; name: string; measure: Measure };
  date: string;
  session: WorkoutSession | null;
  /** 시간으로 적는 종목: 1분의 소모 칼로리 (서버가 내 체중으로 계산). 적은 시간의 소모 칼로리를 미리 보여 준다 */
  kcalPerMin?: number | null;
  onClose: () => void;
}) {
  const { today, nowKst } = useServerTime();
  const { changed } = useFit();
  const toast = useToast();
  const measure = exercise.measure;
  const [drafts, setDrafts] = useState<Draft[]>(() => (session ? draftsOf(session) : [blank()]));
  const [time, setTime] = useState(session?.time_kst ?? (date === today ? nowKst().time : '12:00'));
  const [memo, setMemo] = useState(session?.memo ?? '');
  /** 시간으로 적는 종목만: 기계나 워치에 찍힌 칼로리 (비우면 시간으로 계산한 값을 쓴다) */
  const [kcal, setKcal] = useState(session?.kcal_input == null ? '' : String(session.kcal_input));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 닫을 때 저장할지: 열었을 때와 달라졌는지로 본다 (새 기록은 아무것도 적지 않았으면 그냥 닫는다)
  const typed = JSON.stringify([drafts, time, memo, kcal]);
  const opened = useRef(typed).current;
  const dirty = typed !== opened && !(session === null && drafts.every(isBlank));
  const [warnedAt, setWarnedAt] = useState<string | null>(null);
  const warned = warnedAt === typed;

  const update = (i: number, patch: Partial<Draft>) => setDrafts((prev) => prev.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  // 새 세트는 빈칸으로 만든다 (앞 세트의 값을 가져오지 않는다 — 한 것만 적는다)
  const addSet = () => setDrafts((prev) => (prev.length >= 50 ? prev : [...prev, blank()]));
  const removeSet = (i: number) => setDrafts((prev) => (prev.length === 1 ? [blank()] : prev.filter((_, j) => j !== i)));

  const preview = toPayload(measure, drafts);
  const volume = preview.sets.reduce((a, s) => a + (s.weight_kg ?? 0) * (s.reps ?? 0), 0);
  const totalSec = preview.sets.reduce((a, s) => a + (s.duration_sec ?? 0), 0);
  const typedKcal = toInt(kcal);
  const estimate = measure === 'duration' && kcalPerMin != null && totalSec > 0 ? Math.round((kcalPerMin * totalSec) / 60) : null;

  const save = async (): Promise<boolean> => {
    const fail = (message: string) => {
      setError(message);
      return false;
    };
    setError(null);
    const { sets, error: bad } = toPayload(measure, drafts);
    if (bad) return fail(bad);
    if (!isValidTime(time)) return fail('시각을 다시 입력해 주세요.');
    if (typedKcal !== null && !(typedKcal >= 1 && typedKcal <= 5000)) return fail('칼로리는 1~5000 사이로 적어 주세요.');
    setBusy(true);
    try {
      const memoValue = memo.trim() || null;
      // 시간으로 적는 종목만 칼로리를 보낸다 (비웠으면 null → 적어 둔 값을 지운다)
      const kcalValue = measure === 'duration' ? { kcal: typedKcal } : {};
      if (session) await api(`/workouts/sessions/${session.id}`, { method: 'PATCH', body: { time, memo: memoValue, sets, ...kcalValue } });
      else await api('/workouts/sessions', { method: 'POST', body: { exercise_id: exercise.id, date, time, memo: memoValue, sets, ...kcalValue } });
      changed();
      toast('운동을 저장했어요');
      onClose();
      return true;
    } catch (e) {
      return fail(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      title={exercise.name}
      onClose={() => leaveSaving({ dirty, busy, warned, save, close: onClose, warn: () => setWarnedAt(typed) })}
      footer={
        <Button variant="primary" block disabled={busy} onClick={() => void save()}>
          {busy ? '저장하는 중' : '저장'}
        </Button>
      }
    >
      <div className="sets">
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
            : `${preview.sets.length}세트${measure === 'weight_reps' ? `, 볼륨 ${n0(volume)}kg` : ''}`}
        </p>
      </div>
      <div className="grid-2">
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
          <input className="input" maxLength={200} value={memo} onChange={(e) => setMemo(e.target.value)} enterKeyHint="done" />
        </Field>
      )}
      {error && (
        <p className="notice notice--error" role="alert">
          {error}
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
