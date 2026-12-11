import { useState, type FormEvent } from 'react';
import type { ActivityLevel, GoalType, Profile, Sex } from '../api/types';
import { Button, Field, SegmentedControl } from '../design';
import { ACTIVITY_LABEL, GOAL_LABEL } from '../lib/constants';

export interface ProfileFormValue {
  sex: Sex;
  birth_date: string;
  height_cm: number;
  start_weight_kg: number;
  goal_weight_kg: number;
  activity_level: ActivityLevel;
  goal_type: GoalType;
  recalculate_target?: boolean;
}

const num = (v: string) => Number(v.replace(',', '.'));

/** 프로필 입력/수정 폼 (가입 직후 설정 화면과 설정 페이지에서 공용) */
export function ProfileForm({
  initial,
  submitLabel,
  showRecalc,
  onSubmit,
}: {
  initial?: Profile | null;
  submitLabel: string;
  showRecalc?: boolean;
  onSubmit: (v: ProfileFormValue) => Promise<void>;
}) {
  const [sex, setSex] = useState<Sex>(initial?.sex ?? 'female');
  const [birth, setBirth] = useState(initial?.birth_date ?? '');
  const [height, setHeight] = useState(initial ? String(initial.height_cm) : '');
  const [start, setStart] = useState(initial ? String(initial.start_weight_kg) : '');
  const [goalW, setGoalW] = useState(initial ? String(initial.goal_weight_kg) : '');
  const [activity, setActivity] = useState<ActivityLevel>(initial?.activity_level ?? 'light');
  const [goal, setGoal] = useState<GoalType>(initial?.goal_type ?? 'lose');
  const [recalc, setRecalc] = useState(!initial);
  const [errors, setErrors] = useState<{ birth?: string; height?: string; start?: string; goalW?: string; form?: string }>({});
  const [busy, setBusy] = useState(false);

  const changedCalc =
    !!initial &&
    (sex !== initial.sex ||
      birth !== initial.birth_date ||
      num(height) !== initial.height_cm ||
      num(start) !== initial.start_weight_kg ||
      activity !== initial.activity_level ||
      goal !== initial.goal_type);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const h = num(height);
    const s = num(start);
    const g = num(goalW);
    const next: typeof errors = {};
    if (!birth) next.birth = '생년월일을 입력해 주세요.';
    if (!(h >= 100 && h <= 250)) next.height = '키는 100~250cm 사이로 입력해 주세요.';
    if (!(s >= 20 && s <= 300)) next.start = '체중은 20~300kg 사이로 입력해 주세요.';
    if (!(g >= 20 && g <= 300)) next.goalW = '체중은 20~300kg 사이로 입력해 주세요.';
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setBusy(true);
    try {
      await onSubmit({
        sex,
        birth_date: birth,
        height_cm: h,
        start_weight_kg: s,
        goal_weight_kg: g,
        activity_level: activity,
        goal_type: goal,
        recalculate_target: initial ? recalc || changedCalc : true,
      });
    } catch (x) {
      setErrors({ form: (x as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="stack" onSubmit={submit} noValidate>
      <div className="field">
        <span className="field__label">성별</span>
        <SegmentedControl
          label="성별"
          block
          value={sex}
          onChange={setSex}
          options={[
            { value: 'female', label: '여성' },
            { value: 'male', label: '남성' },
          ]}
        />
      </div>
      <Field label="생년월일" error={errors.birth}>
        <input className="input" type="date" autoComplete="bday" value={birth} onChange={(e) => setBirth(e.target.value)} />
      </Field>
      <div className="grid-2">
        <Field label="키" unit="cm" error={errors.height}>
          <input className="input" inputMode="decimal" value={height} onChange={(e) => setHeight(e.target.value)} />
        </Field>
        <Field label="시작 체중" unit="kg" error={errors.start}>
          <input className="input" inputMode="decimal" value={start} onChange={(e) => setStart(e.target.value)} />
        </Field>
      </div>
      <Field label="목표 체중" unit="kg" error={errors.goalW}>
        <input className="input" inputMode="decimal" value={goalW} onChange={(e) => setGoalW(e.target.value)} />
      </Field>
      <Field label="활동 수준">
        <select className="input" value={activity} onChange={(e) => setActivity(e.target.value as ActivityLevel)}>
          {(Object.keys(ACTIVITY_LABEL) as ActivityLevel[]).map((k) => (
            <option key={k} value={k}>
              {ACTIVITY_LABEL[k]}
            </option>
          ))}
        </select>
      </Field>
      <div className="field">
        <span className="field__label">목표</span>
        <SegmentedControl
          label="목표"
          block
          value={goal}
          onChange={setGoal}
          options={(Object.keys(GOAL_LABEL) as GoalType[]).map((k) => ({ value: k, label: GOAL_LABEL[k] }))}
        />
      </div>
      {showRecalc && initial && (
        <label className="check">
          <input type="checkbox" checked={recalc || changedCalc} onChange={(e) => setRecalc(e.target.checked)} disabled={changedCalc} />
          <span>
            바뀐 정보로 목표 칼로리 다시 계산하기
            {changedCalc && <span className="sub small"> (계산에 쓰는 항목이 바뀌어 자동으로 다시 계산해요)</span>}
          </span>
        </label>
      )}
      {errors.form && (
        <p className="notice notice--error" role="alert">
          {errors.form}
        </p>
      )}
      <Button type="submit" variant="primary" block disabled={busy}>
        {busy ? '저장하는 중' : submitLabel}
      </Button>
    </form>
  );
}
