import type { MoneyRecord } from '../../api/types';
import { useTheme } from '../../design/theme';
import { fmtSigned } from '../../lib/format';
import { categoryColor } from './moneyUtil';
import { useMoney } from './MoneyLayout';

/** 내역 한 줄: 카테고리 표식(색 칸 + 첫 글자) + 카테고리 / 메모·시각 / 부호 붙은 금액. 누르면 수정 시트가 열린다. */
export function RecordItem({ record }: { record: MoneyRecord }) {
  const { openEdit } = useMoney();
  const { resolved } = useTheme();
  const meta = [record.memo, record.time_kst].filter(Boolean).join('  ');
  return (
    <li>
      <button type="button" className="list-item" onClick={() => openEdit(record)}>
        <span className="avatar" style={{ ['--dot' as string]: categoryColor(record.category.color, resolved) }} aria-hidden="true">
          {[...record.category.name][0]}
        </span>
        <span className="list-item__main">
          <span className="list-item__title">{record.category.name}</span>
          <span className="list-item__meta">{meta}</span>
        </span>
        <span className={`list-item__value ${record.kind}`}>{fmtSigned(record.kind, record.amount)}</span>
      </button>
    </li>
  );
}

export function RecordList({ records }: { records: MoneyRecord[] }) {
  return (
    <ul className="list">
      {records.map((r) => (
        <RecordItem key={r.id} record={r} />
      ))}
    </ul>
  );
}
