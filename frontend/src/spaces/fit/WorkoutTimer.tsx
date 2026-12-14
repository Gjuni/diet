import { useEffect, useState } from 'react';
import { api, errorMessage } from '../../api/client';
import type { WorkoutBurn, WorkoutSummary } from '../../api/types';
import { Button, Card, ConfirmButton, IconEdit, useToast } from '../../design';
import { fmtDuration, n0 } from '../../lib/format';
import { useServerTime } from '../../time/ServerTime';
import { useFit } from './FitLayout';

const pad = (n: number) => String(n).padStart(2, '0');
/** 운동 시간 표기: 분 단위로 반올림하고, 아주 짧아도 1분으로 적는다 */
const minutesText = (sec: number) => fmtDuration(Math.max(60, Math.round(sec / 60) * 60));
/** 경과 시간 표기: 12:05, 1:02:09 */
export function clockText(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
}

/**
 * 운동 타이머: "운동 시작"을 누르면 시간을 재고, 같은 자리의 버튼이 "운동 종료"로 바뀐다.
 * 종료를 누르면 서버가 그날 운동을 정리한다 (시간·세트·총 볼륨은 기록에서, 소모 칼로리는 공식으로 계산하고 코치는 한마디만 쓴다).
 */
export function WorkoutTimerCard({
  active,
  canStart,
  onLongStop,
}: {
  active: { started_at: string; local_date: string } | null;
  canStart: boolean;
  /** 종료했는데 너무 길게 재졌다(종료를 잊었을 가능성) → 운동 시간을 고치는 시트를 연다. 인자는 잰 시간(초) */
  onLongStop?: (measuredSec: number) => void;
}) {
  const { nowMs } = useServerTime();
  const { changed } = useFit();
  const toast = useToast();
  const [busy, setBusy] = useState<'start' | 'stop' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, setTick] = useState(0);

  // 운동 중에는 1초마다 다시 그린다
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [active]);

  const run = async (kind: 'start' | 'stop') => {
    setError(null);
    setBusy(kind);
    try {
      if (kind === 'start') {
        await api('/workouts/timer/start', { method: 'POST' });
      } else {
        const r = await api<{ summary: WorkoutSummary; timer_sec: number; long: boolean }>('/workouts/timer/stop', { method: 'POST' });
        if (r.long && onLongStop) onLongStop(r.timer_sec);
        else toast(`운동 끝! ${minutesText(r.summary.duration_sec)} 동안 약 ${n0(r.summary.kcal)}kcal 를 썼어요`);
      }
      changed();
    } catch (e) {
      setError(errorMessage(e));
      changed(); // 다른 기기에서 이미 시작/종료했을 수 있다 → 실제 상태로 맞춘다
    } finally {
      setBusy(null);
    }
  };

  if (!active && !canStart) return null;

  const elapsed = active ? (nowMs() - Date.parse(active.started_at)) / 1000 : 0;

  return (
    <Card aria-label="운동 타이머">
      {active ? (
        <>
          <div className="split">
            <div>
              <p className="small sub">운동 중</p>
              <p className="figure figure--lg timer__clock" role="timer" aria-live="off">
                {clockText(elapsed)}
              </p>
            </div>
            <Button variant="primary" disabled={busy !== null} onClick={() => void run('stop')}>
              {busy === 'stop' ? '정리하는 중' : '운동 종료'}
            </Button>
          </div>
          {busy === 'stop' ? (
            <p className="cluster small sub" role="status">
              <span className="spinner spinner--sm" aria-hidden="true" />
              코치가 오늘 운동을 정리하고 있어요
            </p>
          ) : (
            <div className="split">
              <p className="small sub">종목을 추가해 무게와 횟수를 적어 주세요. 운동 종료를 누르면 세트·총 볼륨·소모 칼로리를 정리해 드려요.</p>
              <ConfirmButton
                quiet
                confirmLabel="한 번 더 누르면 취소해요"
                onConfirm={async () => {
                  try {
                    await api('/workouts/timer', { method: 'DELETE' });
                    changed();
                    toast('운동 시작을 취소했어요');
                  } catch (e) {
                    setError(errorMessage(e));
                  }
                }}
              >
                시작 취소
              </ConfirmButton>
            </div>
          )}
        </>
      ) : (
        <>
          <Button variant="primary" block disabled={busy !== null} onClick={() => void run('start')}>
            {busy === 'start' ? '시작하는 중' : '운동 시작'}
          </Button>
          <p className="small sub">시작을 누르면 시간을 재요. 끝나고 운동 종료를 누르면 세트·총 볼륨·소모 칼로리를 정리해 드려요.</p>
        </>
      )}
      {error && (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      )}
    </Card>
  );
}

/**
 * 소모 칼로리가 어떻게 나왔는지: 서버가 준 내역을 그대로 적는다 (합이 위의 값과 같다).
 * 식의 근거는 docs/DECISIONS.md 19장 에 있다.
 */
function BurnDetails({ burn }: { burn: WorkoutBurn }) {
  const s = burn.strength;
  const c = burn.cardio;
  return (
    <details className="calc">
      <summary>소모 칼로리 계산 방법</summary>
      <dl className="calc__rows">
        {s && (
          <div>
            <dt>
              근력 {s.sets}세트 × 세트당 {s.base_per_set}kcal
              {s.big_sets > 0 && <small>스쿼트·데드리프트 {s.big_sets}세트는 1.6배로 세요</small>}
            </dt>
            <dd>{n0(s.base_kcal)}kcal</dd>
          </div>
        )}
        {s && s.from_profile && s.volume_kg > 0 && (
          <div>
            <dt>
              총 볼륨 {n0(s.volume_kg)}kg
              <small>무게 × 횟수 1,000kg 마다 2.461kcal</small>
            </dt>
            <dd>{n0(s.volume_kcal)}kcal</dd>
          </div>
        )}
        {c && (
          <div>
            <dt>
              시간으로 적은 종목 {minutesText(c.sec)}
              <small>{c.entered_kcal > 0 ? `직접 적은 ${n0(c.entered_kcal)}kcal 포함. 나머지는 ` : ''}(종목의 운동 강도 MET − 1) × 체중 × 시간</small>
            </dt>
            <dd>{n0(c.kcal)}kcal</dd>
          </div>
        )}
      </dl>
      <p className="small sub">
        가만히 있어도 쓰는 열량은 뺀, 운동으로 더 쓴 열량이에요.{' '}
        {s && (s.from_profile ? '세트당 기본 소모는 내 키·나이·체중으로 정해요. ' : '프로필이 없어 세트당 기본 소모를 평균값으로 어림했어요. ')}
        근력 운동 중 산소 섭취량을 잰 연구(Lytle 외, 2019)의 예측식을 썼고, 그 연구에서도 운동 한 번에 ±30kcal 쯤 오차가 있었어요.
      </p>
    </details>
  );
}

/**
 * 그날의 운동 정리: (운동 시간) / 세트 / 총 볼륨 / 소모 칼로리 + 코치의 한마디.
 * 세트·볼륨·소모 칼로리는 지금의 기록으로 계산한 값이다. summary 가 없으면(타이머를 쓰지 않은 날) 운동 시간과 한마디가 없다.
 */
export function WorkoutSummaryCard({
  summary,
  totals,
  exercises,
  burn,
  date,
  onEditDuration,
}: {
  summary: WorkoutSummary | null;
  totals: { sets: number; volume_kg: number };
  /** 그날 한 종목 수 */
  exercises: number;
  burn: WorkoutBurn | null;
  date: string;
  /** 운동 시간 고치기(또는 적기) 시트를 연다 */
  onEditDuration: () => void;
}) {
  const { changed } = useFit();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  // 운동 종료 뒤에 기록을 고쳤으면 코치의 한마디가 예전 기록 이야기일 수 있다
  const stale = !!summary && (summary.total_sets !== totals.sets || Math.round(summary.volume_kg) !== Math.round(totals.volume_kg));

  const recalc = async () => {
    setBusy(true);
    try {
      await api(`/workouts/days/${date}/summary`, { method: 'POST' });
      changed();
      toast('운동 정리를 다시 받았어요');
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card aria-label="운동 정리" title={summary ? '운동 정리' : '기록 정리'}>
      <dl className="summary-grid">
        {summary ? (
          <div>
            <dt>운동 시간</dt>
            <dd>
              <button type="button" className="summary-grid__edit" aria-label={`운동 시간 ${minutesText(summary.duration_sec)}, 고치기`} onClick={onEditDuration}>
                {minutesText(summary.duration_sec)}
                <IconEdit size={16} />
              </button>
            </dd>
          </div>
        ) : (
          <div>
            <dt>종목</dt>
            <dd>
              {exercises}
              <small>개</small>
            </dd>
          </div>
        )}
        {/* 근력 운동을 한 날에만 세트·총 볼륨을, 시간으로 적은 종목이 있는 날에만 그 시간을 보여 준다 */}
        {(burn?.strength || !burn?.cardio) && (
          <>
            <div>
              <dt>세트</dt>
              <dd>
                {burn?.strength?.sets ?? totals.sets}
                <small>세트</small>
              </dd>
            </div>
            <div>
              <dt>총 볼륨 (무게 × 횟수)</dt>
              <dd>
                {n0(totals.volume_kg)}
                <small>kg</small>
              </dd>
            </div>
          </>
        )}
        {burn?.cardio && (
          <div>
            <dt>유산소·시간 종목</dt>
            <dd>{minutesText(burn.cardio.sec)}</dd>
          </div>
        )}
        <div>
          <dt>소모 칼로리 (추정)</dt>
          <dd>
            <small>약 </small>
            {n0(burn?.kcal ?? summary?.kcal ?? 0)}
            <small>kcal</small>
          </dd>
        </div>
      </dl>
      {summary?.note && !stale && (
        <p className="coach-note" role="note" style={{ margin: 0 }}>
          <strong>코치</strong>
          {summary.note}
        </p>
      )}
      {stale && (
        <div className="split">
          <p className="small sub">운동 종료 뒤에 기록이 바뀌었어요.</p>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => void recalc()}>
            {busy ? '받는 중' : '코치 한마디 다시 받기'}
          </Button>
        </div>
      )}
      {!summary && (
        <div className="split">
          <span />
          <Button variant="ghost" size="sm" onClick={onEditDuration}>
            운동 시간 적기
          </Button>
        </div>
      )}
      {burn && <BurnDetails burn={burn} />}
    </Card>
  );
}
