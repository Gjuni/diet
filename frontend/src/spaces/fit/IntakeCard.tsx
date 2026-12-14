import type { DayResponse, DayTotals } from '../../api/types';
import { Card } from '../../design';
import { n0, n1 } from '../../lib/format';
import { MACRO_COLOR } from './macroColor';

const MACROS = [
  ['탄수화물', 'carbs_g', MACRO_COLOR.carbs],
  ['단백질', 'protein_g', MACRO_COLOR.protein],
  ['지방', 'fat_g', MACRO_COLOR.fat],
] as const;

/** 하루 섭취 요약: 칼로리(목표 대비)와 탄수화물·단백질·지방 */
export function IntakeCard({ totals: t, targets: tg, title = '섭취' }: { totals: DayTotals; targets: DayResponse['targets']; title?: string }) {
  const over = !!tg && t.kcal > tg.kcal;
  return (
    <Card aria-label="섭취 요약">
      <div className="split" style={{ alignItems: 'flex-end' }}>
        <div>
          <h2>{title}</h2>
          <p className="home-figure">
            <span className="figure figure--lg">{n0(t.kcal)}</span>
            <span className="home-figure__unit">{tg ? `/ ${n0(tg.kcal)} kcal` : 'kcal'}</span>
          </p>
        </div>
        {tg && <p className={`small ${over ? 'expense' : 'sub'} num`}>{over ? `${n0(t.kcal - tg.kcal)} kcal 넘었어요` : `${n0(tg.kcal - t.kcal)} kcal 남았어요`}</p>}
      </div>
      {tg && (
        <div
          className={`meter${over ? ' meter--over' : ''}`}
          role="progressbar"
          aria-label="목표 칼로리 대비 섭취"
          aria-valuemin={0}
          aria-valuemax={tg.kcal}
          aria-valuenow={Math.min(Math.round(t.kcal), tg.kcal)}
          aria-valuetext={`${n0(t.kcal)} / ${n0(tg.kcal)} kcal`}
        >
          <div className="meter__fill" style={{ width: `${Math.min(100, (t.kcal / tg.kcal) * 100)}%` }} />
        </div>
      )}
      <div className="macros">
        {MACROS.map(([name, key, color]) => {
          const target = tg?.[key];
          return (
            <div className="macro" key={key}>
              <span className="sub">{name}</span>
              <div className="meter meter--thin" aria-hidden="true">
                <div className="meter__fill" style={{ width: target ? `${Math.min(100, (t[key] / target) * 100)}%` : '0%', background: color }} />
              </div>
              <span className="macro__val">
                {n1(t[key])}
                <span className="small sub" style={{ fontWeight: 400 }}>
                  {target ? ` / ${n0(target)}g` : 'g'}
                </span>
              </span>
            </div>
          );
        })}
      </div>
      {tg && (
        <p className="small sub">
          목표는 하루 {n0(tg.kcal)} kcal 를 탄수화물 {tg.macro_ratio.carbs} : 단백질 {tg.macro_ratio.protein} : 지방 {tg.macro_ratio.fat} 로 나눈 값이에요. 설정에서 바꿀 수 있어요.
        </p>
      )}
      {t.items_missing_grams > 0 && <p className="notice notice--warn">먹은 양(g)을 적지 않은 음식 {t.items_missing_grams}개는 합계에서 빠져 있어요.</p>}
    </Card>
  );
}
