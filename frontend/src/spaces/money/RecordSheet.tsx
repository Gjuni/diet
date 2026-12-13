import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../../api/client';
import type { MoneyKind, MoneyRecord } from '../../api/types';
import { appendDigits, BottomSheet, Button, Chips, ConfirmButton, dropLastDigit, Field, NumberPad, SegmentedControl, useToast } from '../../design';
import { useTheme } from '../../design/theme';
import { formatDateKo, isValidTime, kstIso } from '../../lib/date';
import { useServerTime } from '../../time/ServerTime';
import { categoryColor, KIND_LABEL, readLastCategory, rememberLastCategory } from './moneyUtil';
import { useMoney } from './MoneyLayout';

const MAX_AMOUNT = 100_000_000_000;
// 큰 금액부터 (5만 → 1만 → 5천 → 1천)
const QUICK = [
  [50_000, '+5만'],
  [10_000, '+1만'],
  [5_000, '+5천'],
  [1_000, '+1천'],
] as const;

/**
 * 수입·지출 입력 시트 (추가 / 수정).
 *  - 지출 1건은 탭 3번이면 된다: ＋ → 빠른 금액(+1만) → 저장. 종류는 지출, 카테고리는 마지막에 쓴 것이 미리 골라져 있다.
 *  - 금액은 숫자판으로 넣는다 (OS 키보드를 띄우지 않아 시트가 가려지지 않는다). 금액은 항상 원 단위 정수.
 *  - 날짜·시각·메모는 접어 둔다. 대부분은 "지금"이라 손댈 필요가 없다.
 */
export function RecordSheet({ record, defaultDate, onClose }: { record: MoneyRecord | null; defaultDate?: string; onClose: () => void }) {
  const { categories, categoriesReady, changed } = useMoney();
  const { today, nowKst } = useServerTime();
  const { resolved } = useTheme();
  const toast = useToast();

  const [kind, setKind] = useState<MoneyKind>(record?.kind ?? 'expense');
  const [amount, setAmount] = useState(record?.amount ?? 0);
  const [picked, setPicked] = useState<Partial<Record<MoneyKind, number>>>(() =>
    record ? { [record.kind]: record.category.id } : readLastCategory(),
  );
  const [date, setDate] = useState(record?.local_date ?? defaultDate ?? today);
  const [time, setTime] = useState(record?.time_kst ?? nowKst().time);
  const [memo, setMemo] = useState(record?.memo ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const options = useMemo(() => {
    const list = categories.filter((c) => c.kind === kind);
    // 수정 중인 기록이 삭제된 카테고리를 쓰고 있으면 그 카테고리도 고를 수 있게 남겨 둔다.
    if (record && record.kind === kind && record.category.deleted && !list.some((c) => c.id === record.category.id)) {
      return [{ id: record.category.id, name: `${record.category.name} (삭제됨)`, color: record.category.color }, ...list];
    }
    return list;
  }, [categories, kind, record]);

  const categoryId = options.some((c) => c.id === picked[kind]) ? picked[kind]! : (options[0]?.id ?? null);

  const save = async () => {
    setError(null);
    if (amount <= 0) return setError('금액을 입력해 주세요.');
    if (categoryId === null) return setError('카테고리를 먼저 만들어 주세요.');
    if (!date || date > today) return setError('오늘까지의 날짜만 기록할 수 있어요.');
    if (!isValidTime(time)) return setError('시각을 다시 입력해 주세요.');
    setBusy(true);
    try {
      const body = { kind, category_id: categoryId, amount, memo: memo.trim() || null, occurred_at: kstIso(date, time) };
      if (record) await api(`/money/records/${record.id}`, { method: 'PATCH', body });
      else await api('/money/records', { method: 'POST', body });
      rememberLastCategory(kind, categoryId);
      changed();
      toast(`${KIND_LABEL[kind]}을 저장했어요`);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!record) return;
    try {
      await api(`/money/records/${record.id}`, { method: 'DELETE' });
      changed();
      toast('기록을 삭제했어요');
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <BottomSheet
      title={record ? `${KIND_LABEL[record.kind]} 수정` : '수입·지출 추가'}
      onClose={onClose}
      footer={
        <Button variant="primary" block disabled={busy} onClick={save}>
          {busy ? '저장하는 중' : '저장'}
        </Button>
      }
    >
      <SegmentedControl
        label="종류"
        block
        value={kind}
        onChange={setKind}
        options={[
          { value: 'expense', label: '지출' },
          { value: 'income', label: '수입' },
        ]}
      />

      <div>
        <div className={`amount ${kind}`} aria-live="polite">
          <span className="amount__sign" aria-hidden="true">
            {kind === 'income' ? '+' : '−'}
          </span>
          <span className={`amount__value${amount === 0 ? ' amount__value--empty' : ''}`}>{amount.toLocaleString('ko-KR')}</span>
          <span className="amount__unit">원</span>
          <span className="sr-only">
            {KIND_LABEL[kind]} {amount.toLocaleString('ko-KR')}원
          </span>
        </div>
        <div className="quick" role="group" aria-label="빠른 금액 더하기">
          {QUICK.map(([q, label]) => (
            <button key={q} type="button" className="quick__btn" onClick={() => setAmount((a) => Math.min(MAX_AMOUNT, a + q))}>
              {label}
            </button>
          ))}
          <button type="button" className="quick__btn quick__btn--clear" onClick={() => setAmount(0)} disabled={amount === 0}>
            지우기
          </button>
        </div>
      </div>

      {categoriesReady && options.length === 0 ? (
        <p className="notice">
          {KIND_LABEL[kind]} 카테고리가 없어요.{' '}
          <Link to="/money/settings" onClick={onClose}>
            카테고리 만들기
          </Link>
        </p>
      ) : (
        <Chips
          label={`${KIND_LABEL[kind]} 카테고리`}
          scroll
          value={categoryId === null ? null : String(categoryId)}
          onChange={(v) => setPicked((p) => ({ ...p, [kind]: Number(v) }))}
          options={options.map((c) => ({ value: String(c.id), label: c.name, dot: categoryColor(c.color, resolved) }))}
          trailing={
            <Link to="/money/settings" className="chip chip--link" onClick={onClose}>
              편집
            </Link>
          }
        />
      )}

      <NumberPad onDigits={(d) => setAmount((a) => appendDigits(a, d, MAX_AMOUNT))} onBackspace={() => setAmount(dropLastDigit)} />

      <details className="more" open={!!record}>
        <summary>
          <span>날짜와 메모</span>
          <span className="sub num">
            {date === today ? '오늘' : formatDateKo(date)} {time}
          </span>
        </summary>
        <div className="stack" style={{ paddingTop: 'var(--space-3)' }}>
          <div className="grid-2">
            <Field label="날짜">
              <input className="input" type="date" max={today} value={date} onChange={(e) => setDate(e.target.value)} />
            </Field>
            <Field label="시각">
              <input className="input" type="time" value={time} onChange={(e) => setTime(e.target.value)} />
            </Field>
          </div>
          <Field label="메모 (선택)">
            <input className="input" maxLength={100} value={memo} onChange={(e) => setMemo(e.target.value)} enterKeyHint="done" />
          </Field>
        </div>
      </details>

      {error && (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      )}
      {record && (
        <ConfirmButton confirmLabel="한 번 더 누르면 삭제해요" onConfirm={remove}>
          이 기록 삭제
        </ConfirmButton>
      )}
    </BottomSheet>
  );
}
