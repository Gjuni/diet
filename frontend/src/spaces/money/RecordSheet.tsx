import { useMemo, useRef, useState, type ChangeEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../../api/client';
import type { FixedExpense, MoneyKind, MoneyRecord } from '../../api/types';
import { appendDigits, BottomSheet, Button, ConfirmButton, dropLastDigit, Field, IconCamera, IconImage, NumberPad, SegmentedControl, SwipeToDelete, useToast } from '../../design';
import { formatDateKo, isValidTime, kstIso } from '../../lib/date';
import { useServerTime } from '../../time/ServerTime';
import { FixedExpenseRow, useFixedExpenses, useRemoveFixed } from './FixedExpenses';
import { CategoryGrid } from './CategoryGrid';
import { KIND_LABEL, readLastCategory, rememberLastCategory } from './moneyUtil';
import { useMoney } from './MoneyLayout';

const MAX_AMOUNT = 100_000_000_000;
const DAYS = Array.from({ length: 31 }, (_, i) => i + 1);

/** 시트 맨 위에서 고르는 칸. 고정 지출은 카테고리 줄에 두지 않고 여기에 따로 둔다 */
type Tab = MoneyKind | 'fixed';

/**
 * 수입·지출 입력 시트 (추가 / 수정).
 *  - 종류는 지출, 카테고리는 마지막에 쓴 것이 미리 골라져 있다 → 금액만 누르고 저장하면 된다.
 *  - 금액은 숫자판으로 넣는다 (OS 키보드를 띄우지 않아 시트가 가려지지 않는다). 금액은 항상 원 단위 정수.
 *  - 금액을 치기 전에는 금액 줄의 왼쪽에 "촬영"과 "앨범"이 있다: 영수증·통장 내역·고정 지출 메모를 읽어 온다 (ScanSheet).
 *    금액을 치기 시작하면 그 자리가 "지우기"로 바뀐다 → 자리가 늘지 않고, 손으로 적는 순서도 그대로다.
 *  - 날짜·시각·메모는 접어 둔다. 대부분은 "지금"이라 손댈 필요가 없다.
 *  - 고정 지출(매달 나가는 돈)은 자주 적는 것이 아니라서 카테고리 줄에 섞지 않고 맨 위의 셋째 칸으로 뒀다.
 *    그 칸에서는 지출명 · 날짜(매달 며칠) · 금액을 모두 적어야 저장된다. 저장한 것은 기억해 두었다가 매달 그날 달력에 찍고 지출로 기록한다.
 *    아래에 저장해 둔 것이 나온다: 누르면 그 값으로 채워져 고칠 수 있고, 왼쪽으로 밀면 휴지통이 나와 지울 수 있다.
 */
export function RecordSheet({
  record,
  defaultDate,
  fixed,
  onClose,
}: {
  record: MoneyRecord | null;
  defaultDate?: string;
  /** "고정 지출" 칸으로 연다. 항목을 주면 그것을 고친다 */
  fixed?: FixedExpense | 'new';
  onClose: () => void;
}) {
  const { categories, categoriesReady, changed, openScan } = useMoney();
  const { today, nowKst } = useServerTime();
  const toast = useToast();

  const opened = fixed && fixed !== 'new' ? fixed : null;
  const [tab, setTab] = useState<Tab>(record?.kind ?? (fixed ? 'fixed' : 'expense'));
  const [amount, setAmount] = useState(record?.amount ?? opened?.amount ?? 0);
  const [picked, setPicked] = useState<Partial<Record<MoneyKind, number>>>(() =>
    record ? { [record.kind]: record.category.id } : readLastCategory(),
  );
  const [date, setDate] = useState(record?.local_date ?? defaultDate ?? today);
  const [time, setTime] = useState(record?.time_kst ?? nowKst().time);
  const [memo, setMemo] = useState(record?.memo ?? '');
  // 고정 지출 칸: 고치는 중인 항목(없으면 새로 적는 중), 지출명, 매달 며칠
  const [item, setItem] = useState<FixedExpense | null>(opened);
  const [name, setName] = useState(opened?.name ?? '');
  const [day, setDay] = useState(opened?.day ?? Number(today.slice(8)));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const isFixed = tab === 'fixed';
  const cameraInput = useRef<HTMLInputElement>(null);
  const albumInput = useRef<HTMLInputElement>(null);
  const canScan = !record && !item && amount === 0;
  const onPhotos = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = ''; // 같은 사진을 다시 고를 수 있게
    if (files.length > 0) openScan(files, { fixed: isFixed, date: defaultDate });
  };
  const kind: MoneyKind = isFixed ? 'expense' : tab;
  const saved = useFixedExpenses(isFixed);

  const options = useMemo(() => {
    // "고정 지출" 카테고리는 고르는 줄에 넣지 않는다 (맨 위의 "고정 지출" 칸에서 적는다)
    const list = categories.filter((c) => c.kind === kind && !c.is_fixed);
    // 수정 중인 기록이 지금 쓰는 카테고리(삭제된 카테고리, 고정 지출)는 그대로 둘 수 있게 남겨 둔다
    if (record && record.kind === kind && !list.some((c) => c.id === record.category.id)) {
      return [{ id: record.category.id, name: record.category.deleted ? `${record.category.name} (삭제됨)` : record.category.name, color: record.category.color }, ...list];
    }
    return list;
  }, [categories, kind, record]);

  const categoryId = options.some((c) => c.id === picked[kind]) ? picked[kind]! : (options[0]?.id ?? null);

  const choose = (next: FixedExpense | null) => {
    setItem(next);
    setName(next?.name ?? '');
    setDay(next?.day ?? Number(today.slice(8)));
    setAmount(next?.amount ?? 0);
    setError(null);
  };

  const run = async (work: () => Promise<void>, done: string) => {
    setError(null);
    setBusy(true);
    try {
      await work();
      changed();
      toast(done);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const saveFixed = () => {
    const trimmed = name.trim();
    if (!trimmed) return setError('지출명을 입력해 주세요.');
    if (amount <= 0) return setError('금액을 입력해 주세요.');
    const body = { name: trimmed, amount, day };
    return run(() => (item ? api(`/money/fixed/${item.id}`, { method: 'PATCH', body }) : api('/money/fixed', { method: 'POST', body })), '고정 지출을 저장했어요');
  };

  const save = () => {
    if (isFixed) return saveFixed();
    if (amount <= 0) return setError('금액을 입력해 주세요.');
    if (categoryId === null) return setError('카테고리를 먼저 만들어 주세요.');
    if (!date || date > today) return setError('오늘까지의 날짜만 기록할 수 있어요.');
    if (!isValidTime(time)) return setError('시각을 다시 입력해 주세요.');
    const body = { kind, category_id: categoryId, amount, memo: memo.trim() || null, occurred_at: kstIso(date, time) };
    return run(async () => {
      if (record) await api(`/money/records/${record.id}`, { method: 'PATCH', body });
      else await api('/money/records', { method: 'POST', body });
      rememberLastCategory(kind, categoryId);
    }, `${KIND_LABEL[kind]}을 저장했어요`);
  };

  /** 저장해 둔 고정 지출을 지운다 (휴지통을 누르고 확인했을 때). 시트는 열어 둔다 → 이어서 다른 것도 지울 수 있다 */
  const removeSaved = useRemoveFixed();
  const removeFixed = async (target: FixedExpense): Promise<boolean> => {
    const ok = await removeSaved(target);
    // 고치던 것을 지웠으면 새로 적는 칸으로 돌아간다
    if (ok && item?.id === target.id) choose(null);
    return ok;
  };

  const amountPad = <NumberPad onDigits={(d) => setAmount((a) => appendDigits(a, d, MAX_AMOUNT))} onBackspace={() => setAmount(dropLastDigit)} />;

  return (
    <BottomSheet
      title={record ? `${KIND_LABEL[record.kind]} 수정` : isFixed ? (item ? '고정 지출 수정' : '고정 지출 추가') : '수입·지출 추가'}
      onClose={onClose}
      footer={
        <Button variant="primary" block disabled={busy} onClick={() => void save()}>
          {busy ? '저장하는 중' : '저장'}
        </Button>
      }
    >
      <SegmentedControl<Tab>
        label="종류"
        block
        value={tab}
        onChange={(t) => {
          setTab(t);
          setError(null);
        }}
        options={[
          { value: 'expense', label: '지출' },
          { value: 'income', label: '수입' },
          // 이미 있는 기록을 고칠 때는 고정 지출로 바꿀 수 없다 (새로 추가할 때만 고른다)
          ...(record ? [] : [{ value: 'fixed' as const, label: '고정 지출' }]),
        ]}
      />

      {/* 기기의 카메라를 쓴다: 앱 안 카메라(동영상 화면)보다 글자가 훨씬 또렷하다 */}
      <input ref={cameraInput} type="file" accept="image/*" capture="environment" hidden onChange={onPhotos} />
      <input ref={albumInput} type="file" accept="image/*" multiple hidden onChange={onPhotos} />

      {isFixed && (
        <div className="grid-2">
          <Field label="지출명">
            <input className="input" maxLength={20} value={name} onChange={(e) => setName(e.target.value)} enterKeyHint="done" />
          </Field>
          <Field label="날짜">
            <select className="input" value={day} onChange={(e) => setDay(Number(e.target.value))}>
              {DAYS.map((d) => (
                <option key={d} value={d}>
                  매달 {d}일
                </option>
              ))}
            </select>
          </Field>
        </div>
      )}

      <div>
        <div className={`amount ${kind}`} aria-live="polite">
          {canScan && (
            <span className="amount__photo">
              <button type="button" onClick={() => cameraInput.current?.click()} aria-label="영수증이나 내역 촬영">
                <IconCamera size={20} />
                촬영
              </button>
              <button type="button" onClick={() => albumInput.current?.click()} aria-label="앨범에서 영수증이나 내역 고르기">
                <IconImage size={20} />
                앨범
              </button>
            </span>
          )}
          {amount > 0 && (
            <button type="button" className="amount__clear" onClick={() => setAmount(0)}>
              지우기
            </button>
          )}
          <span className="amount__sign" aria-hidden="true">
            {kind === 'income' ? '+' : '−'}
          </span>
          <span className={`amount__value${amount === 0 ? ' amount__value--empty' : ''}`}>{amount.toLocaleString('ko-KR')}</span>
          <span className="amount__unit">원</span>
          <span className="sr-only">
            {isFixed ? '고정 지출' : KIND_LABEL[kind]} {amount.toLocaleString('ko-KR')}원
          </span>
        </div>
      </div>

      {isFixed ? (
        <>
          {amountPad}
          {saved.length > 0 && (
            <section className="fixed-saved" aria-label="저장해 둔 고정 지출">
              <h3>저장해 둔 고정 지출</h3>
              <ul className="list">
                {saved.map((it) => (
                  <li key={it.id}>
                    <SwipeToDelete label={it.name} onDelete={() => removeFixed(it)}>
                      <FixedExpenseRow item={it} pressed={item?.id === it.id} onClick={() => choose(item?.id === it.id ? null : it)} />
                    </SwipeToDelete>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      ) : (
        <>
          {categoriesReady && options.length === 0 ? (
            <p className="notice">
              {KIND_LABEL[kind]} 카테고리가 없어요.{' '}
              <Link to="/money/settings" onClick={onClose}>
                카테고리 만들기
              </Link>
            </p>
          ) : (
            <CategoryGrid
              key={kind}
              label={`${KIND_LABEL[kind]} 카테고리`}
              options={options}
              value={categoryId}
              onChange={(id) => setPicked((p) => ({ ...p, [kind]: id }))}
              onEdit={onClose}
            />
          )}

          {amountPad}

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
        </>
      )}

      {error && (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      )}
      {record && (
        <>
          <ConfirmButton confirmLabel="한 번 더 누르면 삭제해요" onConfirm={() => run(() => api(`/money/records/${record.id}`, { method: 'DELETE' }), '기록을 삭제했어요')}>
            {record.fixed_id === null ? '이 기록 삭제' : '이 기록만 삭제'}
          </ConfirmButton>
          {/* 고정 지출에서 나온 기록: 더는 고정 지출이 아니면 기억해 둔 지출명까지 지운다 (다음 달부터 기록하지 않는다) */}
          {record.fixed_id !== null && (
            <ConfirmButton
              confirmLabel="한 번 더 누르면 삭제해요"
              onConfirm={() => run(() => api(`/money/records/${record.id}?fixed=1`, { method: 'DELETE' }), '고정 지출을 삭제했어요')}
            >
              고정 지출까지 삭제
            </ConfirmButton>
          )}
        </>
      )}
    </BottomSheet>
  );
}
