import { useRef, useState } from 'react';
import { api } from '../../api/client';
import type { CatalogGroup, Exercise, WorkoutCategory, WorkoutSummary } from '../../api/types';
import { BottomSheet, Button, Chips, Field } from '../../design';
import { SAVE_TEXT, useAutoSave } from '../../lib/autoSave';
import { fmtDuration, n0 } from '../../lib/format';
import { useFit } from './FitLayout';
import { useSheetClose } from './useSheetClose';
import { CARDIO_GROUP, LEAVE_HINT, normalizeName, toInt } from './workoutUtil';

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
 *  - 저장 버튼이 없다: 종류를 고르고 시간을 적으면 바로 저장된다. 종류를 바꾸면 방금 만든 기록을 그 종류로 옮긴다.
 */
export function CardioSheet({ date, categories, catalog, onClose }: { date: string; categories: WorkoutCategory[]; catalog: CatalogGroup[]; onClose: () => void }) {
  const { changed } = useFit();
  const options = cardioOptions(categories, catalog);
  const recent = [...options].filter((o) => o.lastDate).sort((a, b) => (b.lastDate ?? '').localeCompare(a.lastDate ?? ''))[0];
  const [pick, setPick] = useState<string | null>(recent?.name ?? null);
  const [min, setMin] = useState('');
  const [kcal, setKcal] = useState('');
  const [showKcal, setShowKcal] = useState(false);

  const option = options.find((o) => o.name === pick) ?? null;
  const minutes = toInt(min);
  const validMinutes = minutes !== null && Number.isFinite(minutes) && minutes >= 1 && minutes <= 1440 ? minutes : null;
  const typedKcal = toInt(kcal);
  const kcalOk = typedKcal === null || (typedKcal >= 1 && typedKcal <= 5000);
  const estimate = option?.kcalPerMin != null && validMinutes !== null ? Math.round(option.kcalPerMin * validMinutes) : null;
  const problem =
    min.trim() === '' && kcal.trim() === ''
      ? null
      : !option
        ? '종류를 골라 주세요.'
        : validMinutes === null
          ? '시간은 1분에서 1440분 사이로 적어 주세요.'
          : !kcalOk
            ? '칼로리는 1~5000 사이로 적어 주세요.'
            : null;

  /** 방금 만든 기록과 그 종류 */
  const saved = useRef<{ id: number; name: string } | null>(null);
  const touched = useRef(false);
  const value = option && validMinutes !== null && kcalOk ? { name: option.name, minutes: validMinutes, kcal: typedKcal } : null;
  const auto = useAutoSave(value, {
    initial: null,
    save: async (v) => {
      const sets = [{ duration_sec: v.minutes * 60 }];
      touched.current = true;
      if (saved.current?.name === v.name) {
        await api(`/workouts/sessions/${saved.current.id}`, { method: 'PATCH', body: { sets, kcal: v.kcal } });
        return;
      }
      const id = options.find((o) => o.name === v.name)?.id ?? (await api<{ exercise: Exercise }>('/workouts/catalog/add', { method: 'POST', body: { name: v.name } })).exercise.id;
      const before = saved.current;
      const { session } = await api<{ session: { id: number } }>('/workouts/sessions', { method: 'POST', body: { exercise_id: id, date, sets, kcal: v.kcal ?? undefined } });
      saved.current = { id: session.id, name: v.name };
      // 종류를 바꿨다: 새 기록을 만든 뒤에 앞의 것을 지운다 (순서가 반대면 중간에 끊겼을 때 기록이 사라진다)
      if (before) await api(`/workouts/sessions/${before.id}`, { method: 'DELETE' });
    },
  });
  const { message, warned, leaveField, close } = useSheetClose({
    auto,
    problem,
    typed: JSON.stringify([pick, min, kcal]),
    onClose: async () => {
      // 시간을 적었다가 모두 지웠다 → 만들어 둔 기록도 남기지 않는다
      if (saved.current && min.trim() === '' && kcal.trim() === '') await api(`/workouts/sessions/${saved.current.id}`, { method: 'DELETE' }).catch(() => undefined);
      if (touched.current) changed();
      onClose();
    },
  });

  return (
    <BottomSheet title="유산소 기록" onClose={close}>
      <Chips label="종류" options={options.map((o) => ({ value: o.name, label: o.name }))} value={pick} onChange={setPick} />
      <Field label="시간" unit="분" hint={SAVE_TEXT[auto.status]}>
        <input className="input" inputMode="numeric" value={min} onChange={(e) => setMin(e.target.value)} onBlur={leaveField} enterKeyHint="done" />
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
          <input className="input" inputMode="numeric" value={kcal} onChange={(e) => setKcal(e.target.value)} onBlur={leaveField} enterKeyHint="done" />
        </Field>
      ) : (
        <Button variant="ghost" size="sm" onClick={() => setShowKcal(true)}>
          칼로리 직접 적기
        </Button>
      )}
      {message && (
        <p className="notice notice--error" role="alert">
          {message}
          {warned && ` ${LEAVE_HINT}`}
        </p>
      )}
    </BottomSheet>
  );
}

/**
 * 운동 시간 고치기: 종료를 잊어 길게 재졌거나, 시작을 누르지 않고 운동한 날에 그날의 운동 시간을 직접 적는다.
 * measuredSec 이 있으면 방금 잰 시간이 너무 길어서 연 것이다 → 잰 값을 알려 주고 칸은 비워 둔다.
 * 저장 버튼이 없다: 시간을 적으면 바로 저장된다 (저장할 때마다 운동 정리를 다시 만들므로 조금 더 기다렸다가 보낸다).
 */
export function DurationSheet({ date, currentSec, measuredSec, onClose }: { date: string; currentSec: number | null; measuredSec: number | null; onClose: () => void }) {
  const { changed } = useFit();
  const [min, setMin] = useState(measuredSec === null && currentSec ? String(Math.max(1, Math.round(currentSec / 60))) : '');
  const minutes = toInt(min);
  const valid = minutes !== null && Number.isFinite(minutes) && minutes >= 1 && minutes <= 360 ? minutes : null;
  const opened = useRef(valid).current;
  const touched = useRef(false);
  const auto = useAutoSave(valid, {
    initial: opened,
    delayMs: 1_500,
    save: async (v) => {
      await api<{ summary: WorkoutSummary }>(`/workouts/days/${date}/duration`, { method: 'PUT', body: { minutes: v } });
      touched.current = true;
    },
  });
  const { message, warned, leaveField, close } = useSheetClose({
    auto,
    problem: min.trim() !== '' && valid === null ? '운동 시간은 1분에서 360분(6시간) 사이로 적어 주세요.' : null,
    typed: min,
    onClose: () => {
      if (touched.current) changed();
      onClose();
    },
  });

  return (
    <BottomSheet title="운동 시간" onClose={close}>
      {measuredSec !== null && <p className="notice notice--warn">{fmtDuration(Math.round(measuredSec / 60) * 60)}으로 재졌어요. 실제로 운동한 시간을 적어 주세요.</p>}
      <Field label="운동한 시간" unit="분" hint={`${valid !== null && valid >= 60 ? `${fmtDuration(valid * 60)} · ` : ''}${SAVE_TEXT[auto.status]}`}>
        <input className="input" inputMode="numeric" value={min} onChange={(e) => setMin(e.target.value)} onBlur={leaveField} enterKeyHint="done" />
      </Field>
      <QuickMinutes values={[30, 45, 60, 90, 120]} value={min} onPick={(m) => setMin(String(m))} />
      {message && (
        <p className="notice notice--error" role="alert">
          {message}
          {warned && ` ${LEAVE_HINT}`}
        </p>
      )}
    </BottomSheet>
  );
}
