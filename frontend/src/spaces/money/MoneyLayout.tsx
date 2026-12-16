import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useApi } from '../../api/hooks';
import { paths } from '../../api/paths';
import type { FixedExpense, MoneyCategory, MoneyRecord } from '../../api/types';
import { activeSlot, IconCalendar, IconChart, IconList, IconPlus, TabBar, useTabSwipe, type TabSlot } from '../../design';
import { RecordSheet } from './RecordSheet';
import { ScanSheet } from './ScanSheet';

interface MoneyCtx {
  categories: MoneyCategory[];
  categoriesReady: boolean;
  reloadCategories: () => void;
  /** 기록이 바뀔 때마다 1씩 늘어난다 → 화면들이 이 값을 보고 다시 불러온다 */
  revision: number;
  changed: () => void;
  openNew: (date?: string) => void;
  openEdit: (record: MoneyRecord) => void;
  /** 입력 시트를 "고정 지출" 칸으로 연다. 항목을 주면 그것을 고친다 */
  openFixed: (item?: FixedExpense) => void;
  /** 사진에서 가져오기. fixed: 고정 지출 칸에서 올렸다, date: 사진에 날짜가 없을 때 쓸 날 */
  openScan: (files: File[], opts: { fixed: boolean; date?: string }) => void;
}

const Ctx = createContext<MoneyCtx | null>(null);

export function useMoney(): MoneyCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('MoneyLayout 안에서만 쓸 수 있습니다.');
  return c;
}

type SheetState =
  | { mode: 'new'; date?: string }
  | { mode: 'edit'; record: MoneyRecord }
  | { mode: 'fixed'; item?: FixedExpense }
  | { mode: 'scan'; files: File[]; fixed: boolean; date?: string }
  | null;

/** 옆으로 밀어 넘길 수 있는 화면들의 칸 번호 (셋째 칸은 화면이 아니라 "추가" 버튼이다) */
const PAGE_SLOTS = [0, 1, 3];

/** 짠 공간의 틀: 하단 탭바(달력 / 내역 / 추가 / 통계)와 기록 입력 시트(수입 · 지출 · 고정 지출)를 모든 화면이 함께 쓴다. */
export function MoneyLayout() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const cats = useApi<{ categories: MoneyCategory[] }>(paths.moneyCategories);
  const [revision, setRevision] = useState(0);
  const [sheet, setSheet] = useState<SheetState>(null);

  const changed = useCallback(() => setRevision((r) => r + 1), []);
  const openNew = useCallback((date?: string) => setSheet({ mode: 'new', date }), []);
  const openEdit = useCallback((record: MoneyRecord) => setSheet({ mode: 'edit', record }), []);
  const openFixed = useCallback((item?: FixedExpense) => setSheet({ mode: 'fixed', item }), []);
  const openScan = useCallback((files: File[], opts: { fixed: boolean; date?: string }) => setSheet({ mode: 'scan', files, ...opts }), []);

  const value = useMemo<MoneyCtx>(
    () => ({
      categories: cats.data?.categories ?? [],
      categoriesReady: cats.data !== null,
      reloadCategories: cats.reload,
      revision,
      changed,
      openNew,
      openEdit,
      openFixed,
      openScan,
    }),
    [cats.data, cats.reload, revision, changed, openNew, openEdit, openFixed, openScan],
  );

  const slots = useMemo<TabSlot[]>(
    () => [
      { to: '/money/calendar', label: '달력', icon: <IconCalendar /> },
      { to: '/money/records', label: '내역', icon: <IconList /> },
      { label: '추가', icon: <IconPlus size={18} />, ariaLabel: '수입·지출 추가', onClick: () => openNew() },
      { to: '/money/stats', label: '통계', icon: <IconChart /> },
    ],
    [openNew],
  );
  const slot = activeSlot(slots, pathname);
  const swipe = useTabSwipe(PAGE_SLOTS, slot, (to) => {
    const next = slots[to];
    if (next && 'to' in next) navigate(next.to);
  });

  return (
    <Ctx.Provider value={value}>
      <div ref={swipe.pageRef} className="tabpage" {...swipe.pageProps}>
        <Outlet />
      </div>
      <TabBar label="짠 메뉴" pathname={pathname} slots={slots} navRef={swipe.navRef} />
      {sheet?.mode === 'scan' && (
        <ScanSheet
          files={sheet.files}
          fixed={sheet.fixed}
          date={sheet.date}
          onClose={() => setSheet(null)}
          onManual={() => setSheet(sheet.fixed ? { mode: 'fixed' } : { mode: 'new', date: sheet.date })}
        />
      )}
      {sheet && sheet.mode !== 'scan' && (
        <RecordSheet
          key={sheet.mode === 'edit' ? `edit-${sheet.record.id}` : sheet.mode === 'fixed' ? `fixed-${sheet.item?.id ?? 'new'}` : 'new'}
          record={sheet.mode === 'edit' ? sheet.record : null}
          defaultDate={sheet.mode === 'new' ? sheet.date : undefined}
          fixed={sheet.mode === 'fixed' ? (sheet.item ?? 'new') : undefined}
          onClose={() => setSheet(null)}
        />
      )}
    </Ctx.Provider>
  );
}
