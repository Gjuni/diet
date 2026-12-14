import { useState } from 'react';
import { api, errorMessage } from '../../api/client';
import { useApi } from '../../api/hooks';
import type { FixedExpense } from '../../api/types';
import { BottomSheet, Button, ConfirmButton, Field, IconPlus, useToast } from '../../design';
import { fmtKRW } from '../../lib/format';
import { useMoney } from './MoneyLayout';

type Editing = { mode: 'new' } | { mode: 'edit'; item: FixedExpense } | null;

/**
 * "고정 지출" 카테고리 안의 목록: 매달 며칠에 얼마가 빠져나가는지 (월세, 통신비, 구독료 …).
 * 카테고리 화면에서 "고정 지출" 줄 바로 아래에 붙는다. 카테고리는 지울 수 없지만 이 안의 줄은 눌러서 고치거나 지운다.
 * 달력에는 그날에 점이 찍히고, 그날이 되면 지출로 자동 기록된다.
 */
export function FixedExpenseList() {
  const { revision } = useMoney();
  const { data } = useApi<{ items: FixedExpense[] }>('/money/fixed', [revision]);
  const [editing, setEditing] = useState<Editing>(null);

  return (
    <>
      <ul className="list fixed-list" aria-label="고정 지출 목록">
        {(data?.items ?? []).map((it) => (
          <li key={it.id}>
            <button type="button" className="list-item fixed-item" onClick={() => setEditing({ mode: 'edit', item: it })}>
              <span className="fixed-item__day">{it.day}일</span>
              <span className="list-item__main">
                <span className="list-item__title">{it.name}</span>
              </span>
              <span className="list-item__value">{fmtKRW(it.amount)}</span>
            </button>
          </li>
        ))}
        <li>
          <button type="button" className="list-item fixed-item fixed-item--add" onClick={() => setEditing({ mode: 'new' })}>
            <IconPlus size={18} />
            고정 지출 추가
          </button>
        </li>
      </ul>
      {editing && <FixedExpenseSheet key={editing.mode === 'edit' ? editing.item.id : 'new'} item={editing.mode === 'edit' ? editing.item : null} onClose={() => setEditing(null)} />}
    </>
  );
}

const DAYS = Array.from({ length: 31 }, (_, i) => i + 1);

function FixedExpenseSheet({ item, onClose }: { item: FixedExpense | null; onClose: () => void }) {
  const { changed } = useMoney();
  const toast = useToast();
  const [name, setName] = useState(item?.name ?? '');
  const [amount, setAmount] = useState(item ? String(item.amount) : '');
  const [day, setDay] = useState(item?.day ?? 1);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const won = Number(amount);

  const save = async () => {
    const trimmed = name.trim();
    if (!trimmed) return setError('이름을 입력해 주세요.');
    if (!(won > 0)) return setError('금액을 입력해 주세요.');
    setError(null);
    setBusy(true);
    try {
      const body = { name: trimmed, amount: won, day };
      if (item) await api(`/money/fixed/${item.id}`, { method: 'PATCH', body });
      else await api('/money/fixed', { method: 'POST', body });
      changed();
      toast('고정 지출을 저장했어요');
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      title={item ? '고정 지출 수정' : '고정 지출 추가'}
      onClose={onClose}
      footer={
        <Button variant="primary" block disabled={busy} onClick={() => void save()}>
          {busy ? '저장하는 중' : '저장'}
        </Button>
      }
    >
      <Field label="이름">
        <input className="input" maxLength={20} value={name} onChange={(e) => setName(e.target.value)} enterKeyHint="next" />
      </Field>
      <div className="grid-2">
        <Field label="금액" unit="원">
          <input className="input" inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d]/g, '').slice(0, 12))} enterKeyHint="done" />
        </Field>
        <Field label="매달">
          <select className="input" value={day} onChange={(e) => setDay(Number(e.target.value))}>
            {DAYS.map((d) => (
              <option key={d} value={d}>
                {d}일
              </option>
            ))}
          </select>
        </Field>
      </div>
      {error && (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      )}
      {item && (
        <ConfirmButton
          confirmLabel="한 번 더 누르면 삭제해요"
          onConfirm={async () => {
            try {
              await api(`/money/fixed/${item.id}`, { method: 'DELETE' });
              changed();
              toast('고정 지출을 삭제했어요');
              onClose();
            } catch (e) {
              setError(errorMessage(e));
            }
          }}
        >
          이 고정 지출 삭제
        </ConfirmButton>
      )}
    </BottomSheet>
  );
}
