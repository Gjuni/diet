import { useEffect, useRef, useState } from 'react';
import { api, errorMessage } from '../api/client';
import type { MeResponse, Metrics, Profile, TargetAdvice } from '../api/types';
import { BottomSheet, Button, Field } from '../design';
import { n0 } from '../lib/format';

interface Parsed {
  target_kcal: number;
  weekly_reduction_kcal: number;
  bmr_kcal: number | null;
  tdee_kcal: number | null;
}

const int = (text: string): number | null => {
  const t = text.trim().replace(/,/g, '');
  if (t === '') return null;
  return /^\d+$/.test(t) ? Number(t) : NaN;
};
const str = (v: number | null) => (v === null ? '' : String(v));

const LEVEL_LABEL: Record<TargetAdvice['level'], string> = {
  ok: '적어 주신 값은 무난해요',
  caution: '적어 주신 값에 조심할 점이 있어요',
  danger: '적어 주신 값은 권장보다 낮아요',
};

/**
 * 목표 칼로리: 하루 목표와 주간 감량 폭을 사용자가 직접 정한다. 저장하면 적은 값 그대로 쓴다.
 * 아래의 코치 추천은 다이어트가 처음인 사람을 위한 안내일 뿐, 값을 바꾸지 않는다.
 */
export function TargetSheet({
  profile,
  metrics,
  intro,
  onClose,
  onSaved,
}: {
  profile: Profile;
  metrics: Metrics;
  /** 가입 직후처럼 처음 여는 경우의 안내 한 줄 */
  intro?: string;
  onClose: () => void;
  onSaved: (me: MeResponse) => void;
}) {
  const [target, setTarget] = useState(String(profile.target_kcal));
  const [weekly, setWeekly] = useState(String(profile.weekly_reduction_kcal));
  const [bmr, setBmr] = useState(str(profile.bmr_kcal_input));
  const [tdee, setTdee] = useState(str(profile.tdee_kcal_input));
  const [errors, setErrors] = useState<{ target?: string; weekly?: string; bmr?: string; tdee?: string; form?: string }>({});
  const [busy, setBusy] = useState(false);

  const [advice, setAdvice] = useState<TargetAdvice | null>(null);
  const [adviceFor, setAdviceFor] = useState<string | null>(null);
  const [adviceError, setAdviceError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const first = useRef(true);

  /** 입력값 해석. 틀린 칸이 있으면 errors 에 담는다 */
  const read = (): { value: Parsed | null; errors: typeof errors } => {
    const e: typeof errors = {};
    const t = int(target);
    const w = int(weekly) ?? 0;
    const b = int(bmr);
    const d = int(tdee);
    if (t === null || Number.isNaN(t) || t < 800 || t > 6000) e.target = '하루 목표는 800~6,000kcal 사이의 숫자로 적어 주세요.';
    if (Number.isNaN(w) || w < 0 || w > 250) e.weekly = '주간 감량은 0~250kcal 사이로 적어 주세요.';
    if (b !== null && (Number.isNaN(b) || b < 500 || b > 5000)) e.bmr = '기초대사량은 500~5,000kcal 사이로 적어 주세요.';
    if (d !== null && (Number.isNaN(d) || d < 500 || d > 9000)) e.tdee = '활동대사량은 500~9,000kcal 사이로 적어 주세요.';
    if (!e.bmr && !e.tdee && b !== null && d !== null && d < b) e.tdee = '활동대사량은 기초대사량보다 작을 수 없어요.';
    if (Object.keys(e).length > 0) return { value: null, errors: e };
    return { value: { target_kcal: t!, weekly_reduction_kcal: w, bmr_kcal: b, tdee_kcal: d }, errors: e };
  };

  const current = read().value;
  const currentKey = current ? JSON.stringify(current) : null;

  // 코치 추천: 처음 열 때 바로, 그 뒤로는 입력을 멈추고 잠깐 뒤에 다시 묻는다
  useEffect(() => {
    if (!currentKey) return;
    const ctrl = new AbortController();
    const timer = setTimeout(
      () => {
        setLoading(true);
        setAdviceError(null);
        api<{ advice: TargetAdvice }>('/coach/target-advice', { method: 'POST', body: JSON.parse(currentKey), signal: ctrl.signal })
          .then((r) => {
            setAdvice(r.advice);
            setAdviceFor(currentKey);
            setLoading(false);
          })
          .catch((err) => {
            if ((err as Error).name === 'AbortError') return;
            setAdviceError(errorMessage(err));
            setLoading(false);
          });
      },
      first.current ? 0 : 1500,
    );
    first.current = false;
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [currentKey]);

  const save = async () => {
    const r = read();
    setErrors(r.errors);
    if (!r.value) return;
    setBusy(true);
    try {
      onSaved(await api<MeResponse>('/me/target', { method: 'PUT', body: r.value }));
    } catch (err) {
      setErrors({ form: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const useRecommended = () => {
    if (!advice) return;
    setTarget(String(advice.recommended_kcal));
    setWeekly(String(advice.recommended_weekly_reduction_kcal));
  };

  const stale = loading || (advice !== null && adviceFor !== currentKey);
  const sameAsAdvice = !!advice && !!current && current.target_kcal === advice.recommended_kcal && current.weekly_reduction_kcal === advice.recommended_weekly_reduction_kcal;

  return (
    <BottomSheet
      title="목표 칼로리"
      onClose={onClose}
      footer={
        <Button variant="primary" block onClick={save} disabled={busy}>
          {busy ? '저장하는 중' : '이 값으로 저장'}
        </Button>
      }
    >
      {intro && <p className="small sub">{intro}</p>}
      <div className="grid-2">
        <Field label="하루 목표 칼로리" unit="kcal" error={errors.target}>
          <input className="input" inputMode="numeric" value={target} onChange={(e) => setTarget(e.target.value)} />
        </Field>
        <Field label="주간 감량 칼로리" unit="kcal" error={errors.weekly}>
          <input className="input" inputMode="numeric" value={weekly} onChange={(e) => setWeekly(e.target.value)} />
        </Field>
      </div>
      <p className="small sub">
        주간 감량은 매주 월요일에 하루 목표에서 줄일 폭이에요. 0 이면 줄이지 않아요. 실제로 줄일지는 코치가 그 주의 체중 변화를 보고 이 폭 안에서 정해서, 목표가 계속 내려가기만 하지는 않아요.
      </p>

      <details className="more" open={profile.bmr_kcal_input !== null || profile.tdee_kcal_input !== null || undefined}>
        <summary>
          <span>추가 정보: 기초대사량 · 활동대사량</span>
        </summary>
        <div className="stack" style={{ paddingBottom: 'var(--space-3)' }}>
          <div className="grid-2">
            <Field label="기초대사량" unit="kcal" error={errors.bmr}>
              <input className="input" inputMode="numeric" value={bmr} placeholder={String(metrics.bmr_formula)} onChange={(e) => setBmr(e.target.value)} />
            </Field>
            <Field label="활동대사량" unit="kcal" error={errors.tdee}>
              <input className="input" inputMode="numeric" value={tdee} placeholder={String(metrics.tdee_formula)} onChange={(e) => setTdee(e.target.value)} />
            </Field>
          </div>
          <p className="small sub">
            인바디 같은 기기로 잰 값이 있으면 적어 주세요. 활동대사량은 하루에 쓰는 총 칼로리예요. 비워 두면 키·체중·나이로 계산한 값(기초 {n0(metrics.bmr_formula)}, 활동{' '}
            {n0(metrics.tdee_formula)}kcal)을 써요.
          </p>
        </div>
      </details>

      <section className={`advice${stale ? ' is-stale' : ''}`} aria-label="코치 추천" aria-busy={loading}>
        <div className="split">
          <h3>코치 추천</h3>
          {loading && (
            <span className="cluster small sub" role="status">
              <span className="spinner spinner--sm" aria-hidden="true" />
              살펴보는 중
            </span>
          )}
        </div>
        {!advice && !loading && adviceError && <p className="small sub">추천을 불러오지 못했어요. {adviceError}</p>}
        {!advice && !loading && !adviceError && !currentKey && <p className="small sub">값을 바르게 적으면 코치의 추천이 여기에 나와요.</p>}
        {advice && (
          <>
            <p className="advice__figure">
              <span>
                하루 <b>{n0(advice.recommended_kcal)}</b> kcal
              </span>
              <span>
                주간 감량 <b>{n0(advice.recommended_weekly_reduction_kcal)}</b> kcal
              </span>
            </p>
            <p className={`advice__level advice__level--${advice.level}`}>{LEVEL_LABEL[advice.level]}</p>
            <p className="advice__message">{advice.message}</p>
            {advice.source === 'rule' && <p className="small sub">지금은 AI 코치를 부를 수 없어 공식으로 계산한 추천이에요.</p>}
            {!sameAsAdvice && (
              <Button size="sm" onClick={useRecommended}>
                추천값 넣기
              </Button>
            )}
          </>
        )}
      </section>

      {errors.form && (
        <p className="notice notice--error" role="alert">
          {errors.form}
        </p>
      )}
    </BottomSheet>
  );
}
