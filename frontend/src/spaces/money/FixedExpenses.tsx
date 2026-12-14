import { useApi } from '../../api/hooks';
import { paths } from '../../api/paths';
import type { FixedExpense } from '../../api/types';
import { IconPlus } from '../../design';
import { fmtKRW } from '../../lib/format';
import { useMoney } from './MoneyLayout';

/** 저장해 둔 고정 지출 (날짜 순). 입력 시트의 "고정 지출" 칸과 카테고리 화면이 함께 쓴다 */
export function useFixedExpenses(enabled = true): FixedExpense[] {
  const { revision } = useMoney();
  return useApi<{ items: FixedExpense[] }>(enabled ? paths.moneyFixed : null, [revision]).data?.items ?? [];
}

/** 고정 지출 한 줄: 매달 며칠 · 지출명 · 금액 */
export function FixedExpenseRow({ item, pressed, onClick }: { item: FixedExpense; pressed?: boolean; onClick: () => void }) {
  return (
    <button type="button" className="list-item fixed-item" aria-pressed={pressed} onClick={onClick}>
      <span className="fixed-item__day">{item.day}일</span>
      <span className="list-item__main">
        <span className="list-item__title">{item.name}</span>
      </span>
      <span className="list-item__value">{fmtKRW(item.amount)}</span>
    </button>
  );
}

/**
 * 카테고리 화면의 "고정 지출" 칸에 붙는 목록: 매달 며칠에 얼마가 빠져나가는지 (월세, 통신비, 구독료 …).
 * 줄을 누르면 입력 시트의 "고정 지출" 칸이 그 값으로 열린다 (고치기 · 지우기). 맨 아래 줄은 새로 추가.
 */
export function FixedExpenseList() {
  const { openFixed } = useMoney();
  const items = useFixedExpenses();
  return (
    <ul className="list fixed-list" aria-label="고정 지출 목록">
      {items.map((it) => (
        <li key={it.id}>
          <FixedExpenseRow item={it} onClick={() => openFixed(it)} />
        </li>
      ))}
      <li>
        <button type="button" className="list-item fixed-item fixed-item--add" onClick={() => openFixed()}>
          <IconPlus size={18} />
          고정 지출 추가
        </button>
      </li>
    </ul>
  );
}
