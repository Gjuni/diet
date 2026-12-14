import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../../api/client';
import type { MoneyCategory, MoneyKind } from '../../api/types';
import { BottomSheet, Button, Card, ConfirmButton, EmptyState, Field, IconChevronLeft, IconChevronRight, IconPlus, Loading, SegmentedControl, useToast } from '../../design';
import { useTheme } from '../../design/theme';
import { FixedExpenseList } from './FixedExpenses';
import { CATEGORY_PALETTE, categoryColor, KIND_LABEL } from './moneyUtil';
import { useMoney } from './MoneyLayout';

type Editing = { mode: 'new'; kind: MoneyKind } | { mode: 'edit'; category: MoneyCategory } | null;

/** 카테고리와 색 관리. 지운 카테고리는 지난 기록에 이름이 그대로 남는다. 고정 지출은 목록과 따로 아래 칸에 있다. */
export function MoneySettingsPage() {
  const { categories, categoriesReady } = useMoney();
  const { resolved } = useTheme();
  const [kind, setKind] = useState<MoneyKind>('expense');
  const [editing, setEditing] = useState<Editing>(null);
  // "고정 지출"은 자주 적는 카테고리가 아니라서 목록에 섞지 않고 아래에 따로 둔다
  const list = categories.filter((c) => c.kind === kind && !c.is_fixed);
  const fixed = kind === 'expense' ? categories.find((c) => c.is_fixed) : undefined;
  const row = (c: MoneyCategory) => (
    <button type="button" className="list-item" onClick={() => setEditing({ mode: 'edit', category: c })}>
      <span className="avatar" style={{ ['--dot' as string]: categoryColor(c.color, resolved) }} aria-hidden="true">
        {[...c.name][0]}
      </span>
      <span className="list-item__main">
        <span className="list-item__title">{c.name}</span>
      </span>
      <IconChevronRight size={20} style={{ color: 'var(--color-text-sub)' }} />
    </button>
  );

  return (
    <>
      <div className="page__head">
        <Link to="/money/calendar" className="icon-btn" aria-label="달력으로 돌아가기">
          <IconChevronLeft />
        </Link>
        <h1 className="grow">카테고리</h1>
      </div>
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
      <Card flush aria-label={`${KIND_LABEL[kind]} 카테고리`}>
        {!categoriesReady ? (
          <Loading />
        ) : list.length === 0 ? (
          <EmptyState title={`${KIND_LABEL[kind]} 카테고리가 없어요`}>카테고리가 있어야 기록을 남길 수 있어요.</EmptyState>
        ) : (
          <ul className="list">
            {list.map((c) => (
              <li key={c.id}>{row(c)}</li>
            ))}
          </ul>
        )}
      </Card>
      <Button variant="secondary" block onClick={() => setEditing({ mode: 'new', kind })}>
        <IconPlus size={20} />
        {KIND_LABEL[kind]} 카테고리 추가
      </Button>
      {/* 고정 지출: 카테고리(이름·색만 고칠 수 있고 지울 수 없다)와 그 안에 저장해 둔 것(월세, 통신비 … 고치거나 지울 수 있다) */}
      {fixed && (
        <Card flush aria-label="고정 지출">
          {row(fixed)}
          <FixedExpenseList />
        </Card>
      )}
      {editing && <CategorySheet key={editing.mode === 'edit' ? editing.category.id : 'new'} editing={editing} onClose={() => setEditing(null)} />}
    </>
  );
}

function CategorySheet({ editing, onClose }: { editing: NonNullable<Editing>; onClose: () => void }) {
  const { reloadCategories, changed } = useMoney();
  const { resolved } = useTheme();
  const toast = useToast();
  const current = editing.mode === 'edit' ? editing.category : null;
  const kind = current?.kind ?? (editing as { kind: MoneyKind }).kind;
  const [name, setName] = useState(current?.name ?? '');
  // 새 카테고리는 색을 고르지 않으면 서버가 아직 쓰지 않은 색을 배정한다.
  const [color, setColor] = useState<string | null>(current?.color?.toUpperCase() ?? null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const done = (message: string) => {
    reloadCategories();
    changed();
    toast(message);
    onClose();
  };

  const save = async () => {
    const trimmed = name.trim();
    if (!trimmed) return setError('카테고리 이름을 입력해 주세요.');
    setError(null);
    setBusy(true);
    try {
      if (current) await api(`/money/categories/${current.id}`, { method: 'PATCH', body: { name: trimmed, ...(color ? { color } : {}) } });
      else await api('/money/categories', { method: 'POST', body: { kind, name: trimmed, ...(color ? { color } : {}) } });
      done('카테고리를 저장했어요');
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      title={current ? '카테고리 수정' : `${KIND_LABEL[kind]} 카테고리 추가`}
      onClose={onClose}
      footer={
        <Button variant="primary" block disabled={busy} onClick={save}>
          {busy ? '저장하는 중' : '저장'}
        </Button>
      }
    >
      <Field label="이름" error={error}>
        <input className="input" maxLength={20} value={name} onChange={(e) => setName(e.target.value)} enterKeyHint="done" />
      </Field>
      <div className="field">
        <span className="field__label" id="color-label">
          색 {current ? '' : '(고르지 않으면 자동으로 정해요)'}
        </span>
        <div className="swatches" role="radiogroup" aria-labelledby="color-label">
          {CATEGORY_PALETTE.map((c, i) => (
            <button
              key={c}
              type="button"
              role="radio"
              className="swatch"
              aria-checked={color === c}
              aria-label={`색 ${i + 1}`}
              style={{ ['--dot' as string]: categoryColor(c, resolved) }}
              onClick={() => setColor(c)}
            />
          ))}
        </div>
      </div>
      {current && !current.is_fixed && (
        <>
          <p className="small sub">지워도 이 카테고리로 남긴 기록은 그대로 보여요. 새 기록에는 고를 수 없게 돼요.</p>
          <ConfirmButton
            confirmLabel="한 번 더 누르면 삭제해요"
            onConfirm={async () => {
              try {
                await api(`/money/categories/${current.id}`, { method: 'DELETE' });
                done('카테고리를 삭제했어요');
              } catch (e) {
                setError(errorMessage(e));
              }
            }}
          >
            이 카테고리 삭제
          </ConfirmButton>
        </>
      )}
    </BottomSheet>
  );
}
