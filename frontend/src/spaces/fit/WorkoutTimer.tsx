import { useEffect, useState } from 'react';
import { api, errorMessage } from '../../api/client';
import type { WorkoutSummary } from '../../api/types';
import { Button, Card, ConfirmButton, useToast } from '../../design';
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
 * 종료를 누르면 서버가 그날 운동을 정리한다 (시간·세트·총 볼륨은 기록에서 계산, 소모 칼로리는 코치가 추정).
 */
export function WorkoutTimerCard({ active, canStart }: { active: { started_at: string; local_date: string } | null; canStart: boolean }) {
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
        const r = await api<{ summary: WorkoutSummary }>('/workouts/timer/stop', { method: 'POST' });
        toast(`운동 끝! ${minutesText(r.summary.duration_sec)} 동안 약 ${n0(r.summary.kcal)}kcal 를 썼어요`);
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
              <p className="small sub">종목을 추가해 무게와 횟수를 적고, 끝나면 운동 종료를 눌러 주세요.</p>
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
          <p className="small sub">시작을 누르면 시간을 재요. 끝나고 운동 종료를 누르면 총 볼륨과 소모 칼로리를 정리해 드려요.</p>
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

const INTENSITY_LABEL = { light: '가볍게', moderate: '보통', vigorous: '고강도' } as const;

/** 그날의 운동 정리: 운동 시간 / 총 볼륨 / 세트 / 소모 칼로리(추정) + 코치의 한마디 */
export function WorkoutSummaryCard({ summary, date }: { summary: WorkoutSummary; date: string }) {
  const { changed } = useFit();
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const recalc = async () => {
    setBusy(true);
    try {
      await api(`/workouts/days/${date}/summary`, { method: 'POST' });
      changed();
      toast('운동 정리를 다시 계산했어요');
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card aria-label="운동 정리" title="운동 정리">
      <dl className="summary-grid">
        <div>
          <dt>운동 시간</dt>
          <dd>{minutesText(summary.duration_sec)}</dd>
        </div>
        <div>
          <dt>총 볼륨</dt>
          <dd>
            {n0(summary.volume_kg)}
            <small>kg</small>
          </dd>
        </div>
        <div>
          <dt>세트</dt>
          <dd>
            {summary.total_sets}
            <small>세트</small>
          </dd>
        </div>
        <div>
          <dt>소모 칼로리</dt>
          <dd>
            <small>약 </small>
            {n0(summary.kcal)}
            <small>kcal</small>
          </dd>
        </div>
      </dl>
      {summary.note && (
        <p className="coach-note" role="note" style={{ margin: 0 }}>
          <strong>코치</strong>
          {summary.note}
        </p>
      )}
      <div className="split">
        <p className="small sub">
          총 볼륨은 무게 × 횟수를 모든 세트에 대해 더한 값이에요. 소모 칼로리는{' '}
          {summary.source === 'ai' ? `코치가 운동 내용을 보고 추정했어요${summary.intensity ? ` (강도: ${INTENSITY_LABEL[summary.intensity]})` : ''}.` : '운동 강도 × 체중 × 시간 공식으로 추정했어요.'}
        </p>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => void recalc()}>
          {busy ? '계산 중' : '다시 계산'}
        </Button>
      </div>
    </Card>
  );
}
