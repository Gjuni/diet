import { useState } from 'react';
import { api, errorMessage } from '../../api/client';
import { useApi } from '../../api/hooks';
import { FIRST_RANGE, paths } from '../../api/paths';
import type { Adjustment, MacroRatioStats, StatRange, WeeklyCalories, WeightStats, WorkoutStatsResponse } from '../../api/types';
import { BarChart, Card, ChartFrame, ConfirmButton, DonutChart, EmptyState, ErrorNotice, LineChart, Loading, Row, Rows, SegmentedControl, useToast } from '../../design';
import { useAuth } from '../../auth/AuthContext';
import { formatDateKo, formatDateShort } from '../../lib/date';
import { fmtDuration, n0, n1, signed } from '../../lib/format';
import { useServerTime } from '../../time/ServerTime';
import { useFit } from './FitLayout';
import { MACRO_COLOR } from './macroColor';
import { onAxis, weightAxis } from './weightAxis';

type WeightRange = '1w' | '1m' | '3m' | 'all';
type MacroRange = 'week' | '1m' | '3m';

const WEIGHT_RANGES: Array<{ value: WeightRange; label: string }> = [
  { value: '1w', label: '1주' },
  { value: '1m', label: '1개월' },
  { value: '3m', label: '3개월' },
  { value: 'all', label: '전체' },
];
const MACRO_RANGES: Array<{ value: MacroRange; label: string }> = [
  { value: 'week', label: '이번 주' },
  { value: '1m', label: '1개월' },
  { value: '3m', label: '3개월' },
];
const WORKOUT_RANGES: Array<{ value: StatRange; label: string }> = [
  { value: '1w', label: '1주' },
  { value: '1m', label: '1개월' },
  { value: '3m', label: '3개월' },
  { value: '1y', label: '1년' },
];

const kg = (v: number) => `${n1(v)}kg`;

/** 체중·칼로리·운동 통계와 주간 칼로리 조정 내역 */
export function FitStatsPage() {
  return (
    <>
      <div className="page__head">
        <h1>통계</h1>
      </div>
      <WeightSection />
      <WeeklyCaloriesSection />
      <MacroSection />
      <WorkoutSection />
      <AdjustmentSection />
    </>
  );
}

function WeightSection() {
  const { today } = useServerTime();
  const { revision } = useFit();
  const [range, setRange] = useState<WeightRange>(FIRST_RANGE.weight);
  const res = useApi<WeightStats>(paths.weightStats(range), [revision, today]);
  const w = res.data;
  const axis = weightAxis(w?.from ?? today, w?.to ?? today);

  return (
    <Card>
      <ChartFrame
        title="체중"
        legend={[
          { name: '체중', color: 'var(--color-fit-line)' },
          { name: '7일 평균', color: 'var(--color-text-sub)' },
        ]}
        table={{ head: ['날짜', '체중', '7일 평균'], rows: (w?.points ?? []).map((p) => [formatDateKo(p.date), kg(p.weight_kg), kg(p.ma7)]) }}
        controls={<SegmentedControl label="기간" block value={range} onChange={setRange} options={WEIGHT_RANGES} />}
      >
        {res.error && <ErrorNotice message={res.error} onRetry={res.reload} />}
        {res.loading && <Loading />}
        {w && (
          <div className={res.stale ? 'stack is-stale' : 'stack'}>
            {/*
              가로축은 달력의 하루하루다 (기록한 날만 늘어놓지 않는다): 날짜 간격이 실제와 같고, 점이 자기 날짜 바로 위에 찍힌다.
              오늘은 굵게 적고, 오늘 오른쪽의 빈 날에 마지막 체중을 적는다 (점을 잇는 선과 겹치지 않는다).
            */}
            <LineChart
              ariaLabel={w.latest_weight_kg === null ? '체중 기록이 없습니다' : `체중 변화. 최근 체중 ${kg(w.latest_weight_kg)}`}
              labels={axis.dates.map((d) => formatDateKo(d))}
              tickLabels={axis.dates.map((d) => formatDateShort(d))}
              ticks={axis.ticks}
              series={[
                { name: '체중', color: 'var(--color-fit-line)', values: onAxis(axis.dates, w.points, (p) => p.weight_kg) },
                { name: '7일 평균', color: 'var(--color-text-sub)', values: onAxis(axis.dates, w.points, (p) => p.ma7), quiet: true },
              ]}
              format={kg}
              tickFormat={(v) => n1(v)}
              endLabel="beside"
              refLine={w.goal_weight_kg !== null && w.points.length > 0 ? { value: w.goal_weight_kg, label: `목표 ${kg(w.goal_weight_kg)}` } : null}
            />
            <Rows>
              {w.goal_weight_kg !== null && <Row label="목표 체중" value={kg(w.goal_weight_kg)} />}
              <Row label="시작 체중 대비" text={w.change_from_start_kg === null} value={w.change_from_start_kg === null ? '기록 없음' : `${signed(w.change_from_start_kg)}kg`} />
              <Row label="최근 2주 추세" text={w.trend_kg_per_week === null} value={w.trend_kg_per_week === null ? '아직 계산할 수 없어요' : `주당 ${signed(w.trend_kg_per_week, 2)}kg`} />
            </Rows>
            {w.trend_kg_per_week === null && <p className="small sub">추세는 최근 2주 안에 7일 이상 떨어진 체중 기록이 2개 이상 있어야 계산돼요.</p>}
          </div>
        )}
      </ChartFrame>
    </Card>
  );
}

function WeeklyCaloriesSection() {
  const { today } = useServerTime();
  const { revision } = useFit();
  const res = useApi<WeeklyCalories>(paths.weeklyCalories, [revision, today]);
  const c = res.data;
  return (
    <Card>
      <ChartFrame
        title="이번 주 섭취 칼로리"
        summary="월요일부터 일요일까지"
        table={{ head: ['요일', '섭취'], rows: (c?.days ?? []).map((d) => [`${d.weekday}요일`, d.is_future ? '아직' : d.has_record ? `${n0(d.kcal)} kcal` : '기록 없음']) }}
      >
        {res.error && <ErrorNotice message={res.error} onRetry={res.reload} />}
        {res.loading && <Loading />}
        {c && (
          <div className={res.stale ? 'stack is-stale' : 'stack'}>
            <BarChart
              ariaLabel={`이번 주 요일별 섭취 칼로리. 합계 ${n0(c.total_kcal)} kcal`}
              groups={c.days.map((d) => ({ label: d.weekday, title: `${formatDateKo(d.date)}`, values: [d.kcal], muted: d.is_future }))}
              series={[{ name: '섭취', color: 'var(--color-fit-line)' }]}
              format={(v) => n0(v)}
              refLine={c.target_kcal ? { value: c.target_kcal, label: `목표 ${n0(c.target_kcal)}` } : null}
            />
            <Rows>
              <Row label="주간 합계" value={`${n0(c.total_kcal)} kcal`} />
              <Row label={`하루 평균 (기록한 ${c.recorded_days}일)`} text={!c.recorded_days} value={c.recorded_days ? `${n0(c.avg_kcal)} kcal` : '기록 없음'} />
            </Rows>
          </div>
        )}
      </ChartFrame>
    </Card>
  );
}

function MacroSection() {
  const { today } = useServerTime();
  const { revision } = useFit();
  const [range, setRange] = useState<MacroRange>(FIRST_RANGE.macro);
  const res = useApi<MacroRatioStats>(paths.macroRatio(range), [revision, today]);
  const m = res.data;
  // 비율은 kcal 기준 (탄수화물·단백질 4kcal/g, 지방 9kcal/g)
  const segments = m
    ? [
        { name: '탄수화물', value: m.totals.carbs_g * 4, color: MACRO_COLOR.carbs },
        { name: '단백질', value: m.totals.protein_g * 4, color: MACRO_COLOR.protein },
        { name: '지방', value: m.totals.fat_g * 9, color: MACRO_COLOR.fat },
      ]
    : [];
  return (
    <Card title="탄단지 비율">
      <SegmentedControl label="기간" block value={range} onChange={setRange} options={MACRO_RANGES} />
      {res.error && <ErrorNotice message={res.error} onRetry={res.reload} />}
      {res.loading && <Loading />}
      {m && (
        <div className={res.stale ? 'stack is-stale' : 'stack'}>
          {m.actual_ratio === null ? (
            <EmptyState title="이 기간에는 식사 기록이 없어요" />
          ) : (
            <DonutChart ariaLabel="섭취한 칼로리의 탄수화물·단백질·지방 비율" segments={segments} format={(v) => `${n0(v)} kcal`} />
          )}
          {m.target_ratio && (
            <p className="small sub num">
              목표 비율: 탄수화물 {m.target_ratio.carbs}%, 단백질 {m.target_ratio.protein}%, 지방 {m.target_ratio.fat}%
            </p>
          )}
          {m.items_missing_grams > 0 && <p className="small sub">먹은 양을 적지 않은 음식 {m.items_missing_grams}개는 계산에서 빠졌어요.</p>}
        </div>
      )}
    </Card>
  );
}

function WorkoutSection() {
  const { today } = useServerTime();
  const { revision } = useFit();
  const [range, setRange] = useState<StatRange>(FIRST_RANGE.workout);
  const res = useApi<WorkoutStatsResponse>(paths.workoutStats(range), [revision, today]);
  const s = res.data;
  return (
    <Card title="운동">
      <SegmentedControl label="기간" block value={range} onChange={setRange} options={WORKOUT_RANGES} />
      {res.error && <ErrorNotice message={res.error} onRetry={res.reload} />}
      {res.loading && <Loading />}
      {s && (
        <div className={res.stale ? 'stack is-stale' : 'stack'}>
          <Rows>
            <Row label="세트를 기록한 날" value={`${s.workout_days}일`} />
            <Row label="총 세트" value={`${n0(s.total_sets)}세트`} />
            <Row label="총 볼륨 (무게 × 횟수)" value={`${n0(s.total_volume_kg)}kg`} />
          </Rows>
          {s.by_exercise.length === 0 ? (
            <EmptyState title="이 기간에는 운동 기록이 없어요" />
          ) : (
            <table className="table-view" aria-label="종목별 기록">
              <thead>
                <tr>
                  <th scope="col">종목</th>
                  <th scope="col">세트</th>
                  <th scope="col">합계</th>
                </tr>
              </thead>
              <tbody>
                {s.by_exercise.slice(0, 8).map((e) => (
                  <tr key={e.exercise_id}>
                    <th scope="row">
                      {e.name} <span className="sub">{e.category_name}</span>
                    </th>
                    <td>{e.sets}</td>
                    <td>{e.measure === 'duration' ? fmtDuration(e.total_duration_sec) : e.measure === 'reps' ? `${n0(e.total_reps)}회` : `${n0(e.volume_kg)}kg`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </Card>
  );
}

const STATUS_LABEL: Record<Adjustment['status'], string> = { applied: '적용됨', rejected: '거부함 (이전 목표 유지)', failed: '조정 실패 (목표 유지)' };

function AdjustmentSection() {
  const { reloadMe } = useAuth();
  const toast = useToast();
  const res = useApi<{ items: Adjustment[] }>(paths.adjustments);
  const items = res.data?.items ?? [];
  return (
    <Card title="주간 목표 칼로리 조정">
      <p className="small sub">매주 월요일, 정해 둔 주간 감량 칼로리 안에서 코치(AI)가 지난 2주의 식사·체중·운동 기록을 보고 이번 주에 줄일지 정해요. 감량이 순조로우면 줄이지 않고, 너무 빠르면 오히려 늘려요. 이번 주 조정은 되돌릴 수 있어요.</p>
      {res.error && <ErrorNotice message={res.error} onRetry={res.reload} />}
      {res.loading && <Loading />}
      {res.data && items.length === 0 && <EmptyState title="아직 조정 내역이 없어요">가입한 다음 주 월요일부터 조정이 시작돼요.</EmptyState>}
      {items.length > 0 && (
        <ul className="list" style={{ margin: '0 calc(var(--space-4) * -1)' }}>
          {items.slice(0, 12).map((a) => (
            <li key={a.id} style={{ padding: 'var(--space-3) var(--space-4)' }} className="stack stack--tight">
              <div className="split">
                <strong>{formatDateKo(a.week_start, false)} 주</strong>
                <span className="figure">
                  {a.adjustment_kcal > 0 ? '+' : a.adjustment_kcal < 0 ? '−' : ''}
                  {n0(Math.abs(a.adjustment_kcal))} kcal
                </span>
              </div>
              <p className="small sub num">
                {n0(a.prev_target_kcal)} → {n0(a.new_target_kcal)} kcal, {STATUS_LABEL[a.status]}
              </p>
              <p className="small">{a.reason}</p>
              {a.can_reject && (
                <ConfirmButton
                  confirmLabel="한 번 더 누르면 이전 목표로 되돌려요"
                  onConfirm={async () => {
                    try {
                      await api(`/adjustments/${a.id}/reject`, { method: 'POST' });
                      await reloadMe();
                      res.reload();
                      toast('이전 목표 칼로리로 되돌렸어요');
                    } catch (e) {
                      toast(errorMessage(e));
                    }
                  }}
                >
                  이번 주 조정 되돌리기
                </ConfirmButton>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
