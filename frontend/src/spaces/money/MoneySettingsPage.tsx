import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, errorMessage, put } from '../../api/client';
import type { MoneyCategory, MoneyKind } from '../../api/types';
import { BottomSheet, Button, Card, ConfirmButton, EmptyState, Field, IconChevronLeft, IconChevronRight, IconPlus, Loading, SegmentedControl, useToast } from '../../design';
import { useTheme } from '../../design/theme';
import { FixedExpenseList } from './FixedExpenses';
import { ColorSwatches } from './ColorSwatches';
import { categoryColor, KIND_LABEL } from './moneyUtil';
import { SortableList } from './SortableList';
import { useMoney } from './MoneyLayout';

type Editing = { mode: 'new'; kind: MoneyKind } | { mode: 'edit'; category: MoneyCategory } | null;

/** 카테고리와 색 관리. 지운 카테고리는 지난 기록에 이름이 그대로 남는다. 고정 지출은 목록과 따로 아래 칸에 있다. */
export function MoneySettingsPage() {
  const { categories, categoriesReady, reloadCategories, resumeScan } = useMoney();
  const toast = useToast();
  const { resolved } = useTheme();
  const [kind, setKind] = useState<MoneyKind>('expense');
  const [editing, setEditing] = useState<Editing>(null);
  // "고정 지출"은 자주 적는 카테고리가 아니라서 목록에 섞지 않고 아래에 따로 둔다
  // 끌어 놓은 순서는 저장을 기다리지 않고 바로 보인다 (저장에 실패하면 원래대로)
  const [moved, setMoved] = useState<{ ids: number[]; from: MoneyCategory[] } | null>(null);
  const saved = categories.filter((c) => c.kind === kind && !c.is_fixed);
  const list = moved && moved.from === categories && moved.ids.length === saved.length ? moved.ids.flatMap((id) => saved.find((c) => c.id === id) ?? []) : saved;
  const reorder = async (next: MoneyCategory[]) => {
    const ids = next.map((c) => c.id);
    setMoved({ ids, from: categories });
    try {
      await put('/money/categories/order', { kind, ids });
      reloadCategories();
    } catch (e) {
      setMoved(null);
      toast(errorMessage(e));
    }
  };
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
      {resumeScan && (
        <Button variant="primary" block onClick={resumeScan}>
          가져오던 내역으로 돌아가기
        </Button>
      )}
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
          <SortableList items={list} render={row} onReorder={(next) => void reorder(next)} />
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
  const { categories, reloadCategories, changed } = useMoney();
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

  // 고정 지출은 목록에 없다. 이미 맨 앞이면 옮길 것이 없다
  const others = categories.filter((c) => c.kind === kind && !c.is_fixed && c.id !== current?.id);
  const canLead = !!current && !current.is_fixed && others.length > 0 && others[0]!.sort_order < current.sort_order;

  const save = async (lead = false) => {
    const trimmed = name.trim();
    if (!trimmed) return setError('카테고리 이름을 입력해 주세요.');
    setError(null);
    setBusy(true);
    try {
      if (current) await api(`/money/categories/${current.id}`, { method: 'PATCH', body: { name: trimmed, ...(color ? { color } : {}) } });
      else await api('/money/categories', { method: 'POST', body: { kind, name: trimmed, ...(color ? { color } : {}) } });
      if (lead && current) await put('/money/categories/order', { kind, ids: [current.id] });
      done(lead ? '맨 앞에 두었어요' : '카테고리를 저장했어요');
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
        <Button variant="primary" block disabled={busy} onClick={() => void save()}>
          {busy ? '저장하는 중' : '저장'}
        </Button>
      }
    >
      <Field label="이름" error={error}>
        <input className="input" maxLength={20} value={name} onChange={(e) => setName(e.target.value)} enterKeyHint="done" />
      </Field>
      <ColorSwatches label={current ? '색' : '색 (고르지 않으면 자동으로 정해요)'} value={color} used={categories.map((c) => c.color)} onChange={setColor} />
      {canLead && (
        <Button variant="secondary" block disabled={busy} onClick={() => void save(true)}>
          맨 앞으로
        </Button>
      )}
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
