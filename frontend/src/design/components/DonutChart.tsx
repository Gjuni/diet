import type { ReactNode } from 'react';

export interface DonutSegment {
  name: string;
  value: number;
  color: string;
}

const R = 46;
const STROKE = 16;
const C = 2 * Math.PI * R;
const GAP = 2; // 조각 사이는 선을 긋지 않고 2px 틈으로 나눈다

/**
 * 도넛 차트 (SVG 직접 구현). 전체에서 차지하는 몫을 한눈에 볼 때만 쓴다.
 *  - 조각은 6개까지. 그 이상은 쓰는 쪽에서 '기타'로 묶어 넘긴다.
 *  - 옆 목록이 범례이자 표다: 이름·값·비중을 글자로 적는다 (색만으로 구분하지 않는다).
 */
export function DonutChart({
  segments,
  format,
  center,
  ariaLabel,
}: {
  segments: DonutSegment[];
  format: (v: number) => string;
  /** 가운데에 적는 글 (합계 등) */
  center?: ReactNode;
  ariaLabel: string;
}) {
  const total = segments.reduce((a, s) => a + s.value, 0);
  let offset = 0;
  return (
    <div className="donut">
      <svg viewBox="0 0 124 124" role="img" aria-label={ariaLabel}>
        <g transform="rotate(-90 62 62)">
          {total <= 0 ? (
            <circle cx={62} cy={62} r={R} fill="none" stroke="var(--color-sunken)" strokeWidth={STROKE} />
          ) : (
            segments
              .filter((s) => s.value > 0)
              .map((s) => {
                const len = (s.value / total) * C;
                const dash = Math.max(0.5, len - (segments.length > 1 ? GAP : 0));
                const el = (
                  <circle
                    key={s.name}
                    cx={62}
                    cy={62}
                    r={R}
                    fill="none"
                    stroke={s.color}
                    strokeWidth={STROKE}
                    strokeDasharray={`${dash} ${C - dash}`}
                    strokeDashoffset={-offset}
                  />
                );
                offset += len;
                return el;
              })
          )}
        </g>
        {center && (
          <foreignObject x={24} y={40} width={76} height={44}>
            <div style={{ display: 'grid', placeItems: 'center', height: '100%', textAlign: 'center', lineHeight: 1.2 }}>{center}</div>
          </foreignObject>
        )}
      </svg>
      <ul className="donut__list">
        {segments.map((s) => (
          <li key={s.name} className="donut__row">
            <span className="dot" style={{ ['--dot' as string]: s.color }} aria-hidden="true" />
            <span className="donut__name">{s.name}</span>
            <span className="donut__pct">{total > 0 ? `${Math.round((s.value / total) * 1000) / 10}%` : '0%'}</span>
            <span className="donut__val">{format(s.value)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 도넛 조각은 6개까지: 값이 큰 순서로 5개를 남기고 나머지는 '기타'로 묶는다. */
const MAX_SEGMENTS = 6;

export function foldSegments(segments: DonutSegment[]): DonutSegment[] {
  const sorted = [...segments].filter((s) => s.value > 0).sort((a, b) => b.value - a.value);
  if (sorted.length <= MAX_SEGMENTS) return sorted;
  const head = sorted.slice(0, MAX_SEGMENTS - 1);
  const rest = sorted.slice(MAX_SEGMENTS - 1);
  return [...head, { name: `기타 ${rest.length}개`, value: rest.reduce((a, s) => a + s.value, 0), color: 'var(--chart-other)' }];
}
