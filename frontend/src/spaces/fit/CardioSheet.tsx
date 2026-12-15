import { useRef, useState } from 'react';
import { api, errorMessage } from '../../api/client';
import type { CatalogGroup, Exercise, WorkoutCategory, WorkoutSummary } from '../../api/types';
import { BottomSheet, Button, Chips, Field, useToast } from '../../design';
import { fmtDuration, n0 } from '../../lib/format';
import { useFit } from './FitLayout';
import { CARDIO_GROUP, LEAVE_HINT, leaveSaving, normalizeName, toInt } from './workoutUtil';

/** 자주 쓰는 길이를 한 번에 넣는 버튼 줄 */
function QuickMinutes({ values, value, onPick }: { values: number[]; value: string; onPick: (min: number) => void }) {
  return (
    <div className="chips" role="group" aria-label="자주 쓰는 시간">
      {values.map((m) => (
        <button key={m} type="button" className="chip" aria-pressed={value.trim() === String(m)} onClick={() => onPick(m)}>
          {m}분
        </button>
      ))}
    </div>
  );
}

interface CardioOption {
  name: string;
  /** 이미 내 종목이면 그 id, 아니면 null (저장할 때 만든다) */
  id: number | null;
  kcalPerMin: number | null;
  lastDate: string | null;
}

/** 고를 수 있는 유산소: 추천 목록 순서대로, 그 뒤에 내가 따로 만든 유산소 종목 */
function cardioOptions(categories: WorkoutCategory[], catalog: CatalogGroup[]): CardioOption[] {
  const mine = categories.flatMap((c) => c.exercises.filter((e) => e.measure === 'duration').map((e) => ({ e, cardio: c.name === CARDIO_GROUP })));
  const byName = new Map(mine.map((m) => [normalizeName(m.e.name), m.e]));
  const presets = catalog.filter((g) => g.cardio).flatMap((g) => g.items);
  const taken = new Set(presets.map((p) => normalizeName(p.name)));
  const own = (e: Exercise): CardioOption => ({ name: e.name, id: e.id, kcalPerMin: e.kcal_per_min ?? null, lastDate: e.last_date ?? null });
  return [
    ...presets.map((p) => {
      const e = byName.get(normalizeName(p.name));
      return e ? own(e) : { name: p.name, id: null, kcalPerMin: p.kcal_per_min, lastDate: null };
    }),
    ...mine.filter((m) => m.cardio && !taken.has(normalizeName(m.e.name))).map((m) => own(m.e)),
  ];
}

/**
 * 유산소 기록: 종류를 고르고 시간(분)만 적는다. 소모 칼로리는 서버가 준 1분당 값으로 바로 보여 준다.
 *  - 세트·무게 같은 칸이 없다. 운동을 잘 몰라도 "걷기 30분"이면 끝난다.
 *  - 기계나 워치에 찍힌 칼로리를 쓰고 싶을 때만 칸을 펼쳐 적는다 (적으면 그 값으로 센다).
 *  - 마지막에 한 종류가 골라진 채로 열린다.
 *  - 저장을 누르지 않고 닫아도 시간을 적었으면 저장된다.
 */
export function CardioSheet({ date, categories, catalog, onClose }: { date: string; categories: WorkoutCategory[]; catalog: CatalogGroup[]; onClose: () => void }) {
  const { changed } = useFit();
  const toast = useToast();
  const options = cardioOptions(categories, catalog);
  const recent = [...options].filter((o) => o.lastDate).sort((a, b) => (b.lastDate ?? '').localeCompare(a.lastDate ?? ''))[0];
  const [pick, setPick] = useState<string | null>(recent?.name ?? null);
  const [min, setMin] = useState('');
  const [kcal, setKcal] = useState('');
  const [showKcal, setShowKcal] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 닫을 때 저장할지: 시간이나 칼로리를 적었으면 저장한다
  const typed = JSON.stringify([pick, min, kcal]);
  const dirty = min.trim() !== '' || kcal.trim() !== '';
  const [warnedAt, setWarnedAt] = useState<string | null>(null);
  const warned = warnedAt === typed;

  const option = options.find((o) => o.name === pick) ?? null;
  const minutes = toInt(min);
  const validMinutes = minutes !== null && Number.isFinite(minutes) && minutes >= 1 && minutes <= 1440 ? minutes : null;
  const typedKcal = toInt(kcal);
  const estimate = option?.kcalPerMin != null && validMinutes !== null ? Math.round(option.kcalPerMin * validMinutes) : null;

  const save = async (): Promise<boolean> => {
    const fail = (message: string) => {
      setError(message);
      return false;
    };
    setError(null);
    if (!option) return fail('종류를 골라 주세요.');
    if (validMinutes === null) return fail('시간을 1분 이상으로 적어 주세요.');
    if (typedKcal !== null && !(typedKcal >= 1 && typedKcal <= 5000)) return fail('칼로리는 1~5000 사이로 적어 주세요.');
    setBusy(true);
    try {
      const id = option.id ?? (await api<{ exercise: Exercise }>('/workouts/catalog/add', { method: 'POST', body: { name: option.name } })).exercise.id;
      await api('/workouts/sessions', { method: 'POST', body: { exercise_id: id, date, sets: [{ duration_sec: validMinutes * 60 }], kcal: typedKcal ?? undefined } });
      changed();
      toast(`${option.name} ${fmtDuration(validMinutes * 60)}을 기록했어요`);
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
      title="유산소 기록"
      onClose={() => leaveSaving({ dirty, busy, warned, save, close: onClose, warn: () => setWarnedAt(typed) })}
      footer={
        <Button variant="primary" block disabled={busy} onClick={() => void save()}>
          {busy ? '저장하는 중' : '저장'}
        </Button>
      }
    >
      <Chips label="종류" options={options.map((o) => ({ value: o.name, label: o.name }))} value={pick} onChange={setPick} />
      <Field label="시간" unit="분">
        <input className="input" inputMode="numeric" value={min} onChange={(e) => setMin(e.target.value)} enterKeyHint="done" />
      </Field>
      <QuickMinutes values={[10, 20, 30, 40, 60]} value={min} onPick={(m) => setMin(String(m))} />
      <p className="estimate" aria-live="polite">
        {typedKcal !== null && Number.isFinite(typedKcal) ? (
          <>
            직접 적은 값 <b>{n0(typedKcal)}</b> kcal
          </>
        ) : (
          <>
            약 <b>{estimate === null ? '-' : n0(estimate)}</b> kcal
          </>
        )}
      </p>
      {showKcal ? (
        <Field label="칼로리 (선택)" unit="kcal">
          <input className="input" inputMode="numeric" value={kcal} onChange={(e) => setKcal(e.target.value)} enterKeyHint="done" />
        </Field>
      ) : (
        <Button variant="ghost" size="sm" onClick={() => setShowKcal(true)}>
          칼로리 직접 적기
        </Button>
      )}
      {error && (
        <p className="notice notice--error" role="alert">
          {error}
          {warned && ` ${LEAVE_HINT}`}
        </p>
      )}
    </BottomSheet>
  );
}

/**
 * 운동 시간 고치기: 종료를 잊어 길게 재졌거나, 시작을 누르지 않고 운동한 날에 그날의 운동 시간을 직접 적는다.
 * measuredSec 이 있으면 방금 잰 시간이 너무 길어서 연 것이다 → 잰 값을 알려 주고 칸은 비워 둔다.
 * 저장을 누르지 않고 닫아도 시간을 고쳤으면 저장된다.
 */
export function DurationSheet({ date, currentSec, measuredSec, onClose }: { date: string; currentSec: number | null; measuredSec: number | null; onClose: () => void }) {
  const { changed } = useFit();
  const toast = useToast();
  const [min, setMin] = useState(measuredSec === null && currentSec ? String(Math.max(1, Math.round(currentSec / 60))) : '');
  const opened = useRef(min).current;
  const dirty = min.trim() !== '' && min !== opened;
  const [warnedAt, setWarnedAt] = useState<string | null>(null);
  const warned = warnedAt === min;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const minutes = toInt(min);
  const valid = minutes !== null && Number.isFinite(minutes) && minutes >= 1 && minutes <= 360 ? minutes : null;

  const save = async (): Promise<boolean> => {
    const fail = (message: string) => {
      setError(message);
      return false;
    };
    setError(null);
    if (valid === null) return fail('운동 시간은 1분에서 360분(6시간) 사이로 적어 주세요.');
    setBusy(true);
    try {
      await api<{ summary: WorkoutSummary }>(`/workouts/days/${date}/duration`, { method: 'PUT', body: { minutes: valid } });
      changed();
      toast(`운동 시간을 ${fmtDuration(valid * 60)}으로 고쳤어요`);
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
      title="운동 시간"
      onClose={() => leaveSaving({ dirty, busy, warned, save, close: onClose, warn: () => setWarnedAt(min) })}
      footer={
        <Button variant="primary" block disabled={busy} onClick={() => void save()}>
          {busy ? '저장하는 중' : '저장'}
        </Button>
      }
    >
      {measuredSec !== null && <p className="notice notice--warn">{fmtDuration(Math.round(measuredSec / 60) * 60)}으로 재졌어요. 실제로 운동한 시간을 적어 주세요.</p>}
      <Field label="운동한 시간" unit="분" hint={valid !== null && valid >= 60 ? fmtDuration(valid * 60) : undefined}>
        <input className="input" inputMode="numeric" value={min} onChange={(e) => setMin(e.target.value)} enterKeyHint="done" />
      </Field>
      <QuickMinutes values={[30, 45, 60, 90, 120]} value={min} onPick={(m) => setMin(String(m))} />
      {error && (
        <p className="notice notice--error" role="alert">
          {error}
          {warned && ` ${LEAVE_HINT}`}
        </p>
      )}
    </BottomSheet>
  );
}
