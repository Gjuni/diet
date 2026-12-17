import { useId, useState, type ReactNode } from 'react';
import { IconButton } from './Button';
import { IconChart, IconTable } from './Icons';

export interface LegendItem {
  name: string;
  color: string;
  /** line = 선, box = 막대·조각 */
  shape?: 'line' | 'box';
}

export interface TableData {
  head: string[];
  rows: Array<Array<string | number>>;
}

/**
 * 차트 한 개의 틀: 제목, 범례(계열이 둘 이상일 때), 차트 ↔ 표 전환.
 * 표는 차트의 모든 값을 글자로 읽을 수 있는 짝이다 (색이나 툴팁에만 기대지 않는다).
 */
export function ChartFrame({
  title,
  summary,
  controls,
  legend,
  table,
  children,
}: {
  title: string;
  /** 제목 아래 한 줄 요약 (선택) */
  summary?: ReactNode;
  /** 기간 선택처럼 차트와 표 양쪽에 걸리는 조작 */
  controls?: ReactNode;
  legend?: LegendItem[];
  table: TableData;
  children: ReactNode;
}) {
  const [asTable, setAsTable] = useState(false);
  const titleId = useId();
  return (
    <section className="chart" aria-labelledby={titleId}>
      <div className={`split chart__head${summary ? '' : ' chart__head--solo'}`}>
        <div className="chart__title">
          <h2 id={titleId}>{title}</h2>
          {summary && <p className="small sub">{summary}</p>}
        </div>
        <IconButton label={asTable ? '차트로 보기' : '표로 보기'} aria-pressed={asTable} onClick={() => setAsTable((v) => !v)}>
          {asTable ? <IconChart size={20} /> : <IconTable size={20} />}
        </IconButton>
      </div>
      {controls && <div className="chart__controls">{controls}</div>}
      {asTable ? (
        <div className="table-wrap">
          <table className="table-view">
            <thead>
              <tr>
                {table.head.map((h) => (
                  <th key={h} scope="col">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((r, i) => (
                <tr key={i}>
                  {r.map((c, j) => (j === 0 ? <th key={j} scope="row">{c}</th> : <td key={j}>{c}</td>))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <>
          {legend && legend.length > 1 && (
            <ul className="legend">
              {legend.map((l) => (
                <li key={l.name} className="legend__item">
                  <span
                    className={`legend__key${l.shape === 'box' ? ' legend__key--box' : ''}`}
                    style={{ ['--key' as string]: l.color }}
                    aria-hidden="true"
                  />
                  {l.name}
                </li>
              ))}
            </ul>
          )}
          {children}
        </>
      )}
    </section>
  );
}
