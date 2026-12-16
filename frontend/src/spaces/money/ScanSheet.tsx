import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, errorMessage } from '../../api/client';
import type { MoneyScan, ScanRow } from '../../api/types';
import { BottomSheet, Button, Field, SegmentedControl, SwipeToDelete, useToast } from '../../design';
import { useTheme } from '../../design/theme';
import { formatDateKo } from '../../lib/date';
import { fmtKRW, fmtSigned } from '../../lib/format';
import { columnPixels, darkenedBand, photosForReading, type ReadablePhoto } from '../../lib/image';
import { patient } from '../../lib/patient';
import { useServerTime } from '../../time/ServerTime';
import { useMoney } from './MoneyLayout';
import { CategoryGrid } from './CategoryGrid';
import { categoryColor, KIND_LABEL } from './moneyUtil';
import { alignBoxes, applyReread, batchOf, draftsOf, dropRepeated, inheritDates, OUT_LABEL, pickReread, problemOf, rowBand, stripView, sumsOf, typedAmount, withType, type Draft, type Gap, type Reread } from './scanUtil';

/** 한 번에 읽는 사진 수 (긴 화면 캡처는 나눠서 센다) */
export const MAX_PHOTOS = 5;
/** 동시에 읽는 사진 수 */
const AT_ONCE = 3;
/** 사진 한 장에서 다시 읽는 줄 수 */
const MAX_REREADS = 3;
const DAYS = Array.from({ length: 31 }, (_, i) => i + 1);

/** 나눈 조각이 어느 파일에서 나왔는지 (긴 캡처는 한 파일이 여러 장이 된다) */
type Piece = ReadablePhoto & { file: number };

interface Photo extends Piece {
  url: string;
  scan: MoneyScan | null;
  error: string | null;
}
const settled = (p: Photo) => p.error !== null || p.scan?.status === 'done';

/**
 * 사진에서 가져오기: 영수증 · 통장/카드 내역 · 고정 지출 메모를 읽어 내역의 초안을 만든다.
 *  - 먼저 읽은 결과를 바로 보여 주고(아직 고칠 수 없다), 금액 확인이 끝나면 고치고 저장할 수 있다.
 *  - 금액이 버튼에 가려 읽지 못했거나 빠뜨린 것 같은 줄은, 그 줄만 잘라 흐린 글자를 진하게 만들어 한 번 더 읽는다 (lookAgain). 그렇게 읽은 금액은 늘 사용자가 확인한다.
 *  - 왼쪽으로 밀면 휴지통이 나와 목록에서 지울 수 있다.
 *  - 줄을 누르면 시트의 맨 위로 올라오며 펼쳐져서 종류·금액·카테고리·날짜·메모를 고친다. 사진의 그 금액 자리를 잘라서 함께 보여 준다.
 *  - 카테고리는 "수입·지출 추가"와 같은 표에서 고른다. "편집"을 누르면 카테고리 화면에 가 있는 동안 시트를 감춰 두고(hidden), 돌아오면 보던 자리에서 이어진다.
 *  - 확인되지 않은 금액은 사진과 함께 두 값을 보여 주고, 사용자가 누르기 전에는 저장하지 않는다.
 *  - 이미 적은 내역·취소된 거래·겹친 줄은 빼 둔다 ("넣기"로 되돌린다).
 *  - 사진은 메모리에만 있고 시트를 닫으면 버린다. 서버에도 저장하지 않는다.
 */
export function ScanSheet({
  files,
  fixed,
  date,
  hidden,
  onClose,
  onManual,
  onEditCategories,
}: {
  files: File[];
  fixed: boolean;
  date?: string;
  hidden: boolean;
  onClose: () => void;
  onManual: () => void;
  onEditCategories: () => void;
}) {
  const { categories, categoriesReady, changed } = useMoney();
  const { today, nowKst } = useServerTime();
  const toast = useToast();
  const [photos, setPhotos] = useState<Photo[] | null>(null);
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [round, setRound] = useState(0);
  const ready = useRef<Piece[] | null>(null);
  const batchId = useRef(uuid());
  const defaults = useRef({ today, now: nowKst().time, date });
  /** 카테고리를 편집하러 갈 때 보던 자리 (돌아오면 쓰고 비운다) */
  const resumeAt = useRef<number | null>(null);
  /** 누른 줄이 화면에서 있던 높이 */
  const tappedAt = useRef<number | null>(null);
  const listRef = useRef<HTMLElement>(null);
  /** 다시 읽는 중인 줄, 다시 읽은 것 */
  const [looking, setLooking] = useState<string[]>([]);
  const [rereads, setRereads] = useState<Reread[]>([]);

  // 사진을 준비해 읽는다. 시트를 닫으면 멈추고, 서버에 있는 것도 바로 버리게 한다
  useEffect(() => {
    const ctrl = new AbortController();
    const ids = new Set<string>();
    const urls: string[] = [];
    const patch = (i: number, p: Partial<Photo>) => !ctrl.signal.aborted && setPhotos((list) => list?.map((x, k) => (k === i ? { ...x, ...p } : x)) ?? null);

    const ask = (path: string, opts: { method?: string; form?: FormData } = {}) => patient(() => api<{ scan: MoneyScan }>(path, { ...opts, signal: ctrl.signal }), { signal: ctrl.signal });

    /**
     * 금액을 읽지 못한 줄과 빠뜨린 것 같은 자리만 잘라 진하게 만들어 다시 읽는다.
     * 읽었지만 확인을 받아야 하는 줄은 진하게 만든 사진만 준비한다 (눈으로 견줄 수 있게)
     */
    const lookAgain = async (photo: ReadablePhoto, i: number, rows: ScanRow[], gaps: Gap[]) => {
      const lines = rows.flatMap((r): Gap[] => (r.box ? [[r.box[1], r.box[3]]] : []));
      const bandOf = (box: NonNullable<ScanRow['box']>) => {
        const target: Gap = [box[1], box[3]];
        return darkenedBand(photo.blob, ...rowBand(lines.filter((l) => l[0] !== target[0]), target)).then((blob) => {
          const closeUp = URL.createObjectURL(blob);
          urls.push(closeUp);
          return { blob, closeUp };
        });
      };
      for (const [k, row] of rows.entries()) {
        if (row.amount === null || row.sure || !row.box) continue;
        const draft = { ...draftsOf([row], i, defaults.current)[0]!, key: `${i}-${k}` };
        void bandOf(row.box).then(({ closeUp }) => !ctrl.signal.aborted && setRereads((l) => [...l, { draft, closeUp, missed: false }]), () => undefined);
      }
      const unread = rows.flatMap((row, k) => (row.amount === null && !row.skip && row.type !== 'fixed' && row.box ? [{ key: `${i}-${k}`, row, box: row.box }] : []));
      const sides = rows.flatMap((r) => (r.box ? [r.box] : []));
      const missed = gaps.map((g, k) => ({ key: `${i}-g${k}`, row: null, box: [Math.min(...sides.map((b) => b[0])), g[0], Math.max(...sides.map((b) => b[2])), g[1]] as NonNullable<ScanRow['box']> }));
      const targets = [...unread, ...missed].slice(0, MAX_REREADS);
      if (targets.length === 0) return;
      setLooking((l) => [...l, ...targets.map((t) => t.key)]);
      await Promise.all(
        targets.map(async ({ key, row, box }) => {
          try {
            const { blob, closeUp } = await bandOf(box);
            const form = new FormData();
            form.append('image', blob, 'row.jpg');
            let { scan } = await ask('/money/scans?wait=10&row=1', { method: 'POST', form });
            ids.add(scan.id);
            while (scan.status !== 'done' && scan.status !== 'failed') ({ scan } = await ask(`/money/scans/${scan.id}?wait=20&seen=${scan.status}`));
            const wanted = row && draftsOf([row], i, defaults.current)[0]!;
            const hit = pickReread(scan.rows, wanted);
            if (!row && !hit) return;
            // 잘라 낸 자리에 날짜가 없으면 바로 윗줄의 날짜다 (날짜 제목은 묶음마다 한 번만 적혀 있다)
            const above = rows.findLast((r) => r.date !== null && r.box !== null && r.box[1] < box[1]);
            const read = hit ? { ...hit, date: hit.date ?? above?.date ?? null, date_unsure: hit.date_unsure || hit.date === null } : row!;
            const draft = { ...draftsOf([{ ...read, box }], i, defaults.current)[0]!, key };
            if (!ctrl.signal.aborted) setRereads((l) => [...l, { draft, closeUp, missed: row === null }]);
          } catch {
            // 다시 읽지 못했으면 처음 읽은 그대로 둔다 (금액은 사용자가 적는다)
          } finally {
            if (!ctrl.signal.aborted) setLooking((l) => l.filter((k) => k !== key));
          }
        }),
      );
    };

    const readOne = async (photo: ReadablePhoto, i: number) => {
      const send = () => {
        const form = new FormData();
        form.append('image', photo.blob, 'ledger.jpg');
        return ask(`/money/scans?wait=10&blur=${photo.blur.toFixed(2)}${fixed ? '&fixed=1' : ''}`, { method: 'POST', form });
      };
      try {
        let { scan } = await send();
        let resent = false;
        for (;;) {
          ids.add(scan.id);
          if (scan.status === 'failed') return patch(i, { error: scan.error?.message ?? '사진을 읽지 못했어요.', scan: null });
          if (scan.status === 'done') {
            // 잘라 보여 줄 금액의 자리를 사진의 실제 줄에 맞춘다 (못 맞추면 알려 준 자리 그대로)
            const { rows, gaps } = await alignBoxes(scan.rows, (left, right) => columnPixels(photo.blob, left, right)).catch(() => ({ rows: scan.rows, gaps: [] }));
            patch(i, { scan: { ...scan, rows } });
            // 사진 전체가 흐리면 다시 잘라 봐도 같다
            if (!scan.blurry) void lookAgain(photo, i, rows, gaps);
            return;
          }
          patch(i, { scan });
          const { id, status } = scan;
          ({ scan } = await ask(`/money/scans/${id}?wait=20&seen=${status}`).catch((err: unknown) => {
            // 서버가 그 사이 다시 시작됐다 → 한 번만 처음부터
            if (!resent && err instanceof ApiError && err.status === 404) {
              resent = true;
              return send();
            }
            throw err;
          }));
        }
      } catch (err) {
        if ((err as Error).name !== 'AbortError') patch(i, { error: errorMessage(err), scan: null });
      }
    };

    void (async () => {
      try {
        ready.current ??= (await Promise.all(files.map(async (f, file) => (await photosForReading(f)).map((p) => ({ ...p, file }))))).flat();
      } catch {
        if (!ctrl.signal.aborted) setPhotos([]);
        return;
      }
      if (ctrl.signal.aborted) return;
      const list = ready.current.slice(0, MAX_PHOTOS);
      if (ready.current.length > MAX_PHOTOS) toast(`사진은 ${MAX_PHOTOS}장까지 읽어요`);
      setPhotos(
        list.map((p) => {
          const url = URL.createObjectURL(p.blob);
          urls.push(url);
          return { ...p, url, scan: null, error: null };
        }),
      );
      const queue = list.map((p, i) => [p, i] as const);
      await Promise.all(
        Array.from({ length: AT_ONCE }, async () => {
          for (let job = queue.shift(); job && !ctrl.signal.aborted; job = queue.shift()) await readOne(...job);
        }),
      );
    })();

    return () => {
      ctrl.abort();
      for (const id of ids) void api(`/money/scans/${id}`, { method: 'DELETE' }).catch(() => undefined);
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, [files, fixed, round, toast]);

  // 모두 읽었으면 초안을 만든다 (이때부터 고칠 수 있다)
  const finished = photos !== null && photos.length > 0 && photos.every(settled);
  const failed = photos?.filter((p) => p.error) ?? [];
  useEffect(() => {
    if (!finished || drafts || !photos?.some((p) => p.scan)) return;
    const groups = photos.map((p, i) => (p.scan ? draftsOf(p.scan.rows, i, defaults.current) : []));
    const list = dropRepeated(inheritDates(groups, photos.map((p) => p.file)).flat());
    setDrafts(list);
    if (list.length === 1 && problemOf(list[0]!, defaults.current.today)) setOpen(list[0]!.key);
  }, [finished, drafts, photos]);

  // 다시 읽은 줄을 넣는다 (초안이 만들어진 뒤에)
  useEffect(() => {
    if (!drafts || rereads.length === 0) return;
    setDrafts((list) => list && rereads.reduce(applyReread, list));
    setRereads([]);
  }, [drafts, rereads]);

  // 편집하러 간 사이에 지운 카테고리는 다시 고르게 한다
  useEffect(() => {
    if (!categoriesReady) return;
    const gone = (d: Draft) => d.categoryId !== null && !categories.some((c) => c.id === d.categoryId);
    setDrafts((list) => (list?.some(gone) ? list.map((d) => (gone(d) ? { ...d, categoryId: null } : d)) : list));
  }, [categories, categoriesReady, drafts]);

  const rowOf = (key: string) => document.getElementById(`scan-${key}`);
  const sheetBody = () => document.querySelector<HTMLElement>('.sheet__body');
  const editCategories = () => {
    resumeAt.current = sheetBody()?.scrollTop ?? 0;
    onEditCategories();
  };
  const toggle = (key: string) => {
    tappedAt.current = rowOf(key)?.getBoundingClientRect().top ?? null;
    setOpen((k) => (k === key ? null : key));
  };

  // 펼친 내역을 시트의 맨 위로 올린다. 마지막 내역도 올라올 수 있게 모자라는 만큼 목록 아래를 비워 둔다
  const raise = useCallback(() => {
    const [body, list, row] = [sheetBody(), listRef.current, open ? rowOf(open) : null];
    if (!body || !list) return;
    list.style.paddingBottom = '';
    if (!row) return;
    const at = () => row.getBoundingClientRect().top;
    // 위에서 다른 내역이 접히며 누른 줄이 튀지 않게, 먼저 누른 자리에 맞춘 다음 올린다
    if (tappedAt.current !== null) body.scrollTop += at() - tappedAt.current;
    tappedAt.current = null;
    const top = body.scrollTop + at() - body.getBoundingClientRect().top - 8;
    const short = body.clientHeight - (body.scrollHeight - top);
    if (short > 0) list.style.paddingBottom = `${Math.ceil(short)}px`;
    const back = resumeAt.current;
    resumeAt.current = null;
    const still = back !== null || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    body.scrollTo({ top: back ?? top, behavior: still ? 'auto' : 'smooth' });
  }, [open]);
  useLayoutEffect(() => {
    if (!hidden) raise();
  }, [hidden, raise]);

  const preview = useMemo(() => (drafts ? null : (photos ?? []).flatMap((p, i) => (p.scan ? draftsOf(p.scan.rows, i, defaults.current) : []))), [drafts, photos]);
  const rows = drafts ?? preview ?? [];
  const sums = sumsOf(rows);
  const change = useCallback((key: string, next: (d: Draft) => Draft) => {
    setError(null);
    setDrafts((list) => list?.map((d) => (d.key === key ? next(d) : d)) ?? null);
  }, []);

  /** 밀어서 지운 줄은 목록에서 없앤다 (아직 저장하지 않은 것이라 서버에는 남는 것이 없다) */
  const remove = async (key: string): Promise<boolean> => {
    if (drafts?.length === 1) onClose();
    setDrafts((list) => list?.filter((d) => d.key !== key) ?? null);
    setOpen((k) => (k === key ? null : k));
    return true;
  };

  const retry = () => {
    setLooking([]);
    setRereads([]);
    setDrafts(null);
    setPhotos(null);
    setRound((r) => r + 1);
  };

  const save = async () => {
    if (!drafts) return;
    setTried(true);
    const bad = drafts.find((d) => problemOf(d, today));
    if (bad) {
      setError(problemOf(bad, today));
      if (open === bad.key) raise();
      setOpen(bad.key);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await patient(() => api('/money/batch', { method: 'POST', body: batchOf(drafts, batchId.current) }), { forMs: 20_000 });
      changed();
      toast(`${sums.count}건을 저장했어요`);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setSaving(false);
    }
  };

  const unreadable = photos !== null && photos.length === 0;
  const allFailed = unreadable || (finished && failed.length === photos.length);
  const doing = photos?.some((p) => p.scan?.status === 'checking') ? '금액을 확인하는 중' : '사진을 읽는 중';

  if (hidden) return null;
  return (
    <BottomSheet
      title="사진에서 가져오기"
      onClose={onClose}
      footer={
        allFailed ? (
          <div className="grid-2">
            <Button onClick={unreadable ? onClose : retry}>{unreadable ? '닫기' : '다시 읽기'}</Button>
            <Button variant="primary" onClick={onManual}>
              직접 적기
            </Button>
          </div>
        ) : (
          <Button variant="primary" block disabled={!drafts || saving || sums.count === 0 || looking.length > 0} onClick={() => void save()}>
            {saving ? '저장하는 중' : drafts ? (looking.length > 0 ? '가려진 금액을 읽는 중' : `${sums.count}건 저장`) : doing}
          </Button>
        )
      }
    >
      {photos && photos.length > 0 && (
        <details className="more" open={!drafts && rows.length === 0}>
          <summary>
            <span>사진</span>
            {photos.length > 1 && <span className="sub num">{photos.length}장</span>}
          </summary>
          <div className={`scan-photos${photos.length > 1 ? ' scan-photos--many' : ''}`}>
            {photos.map((p, i) => (
              <img key={p.url} src={p.url} alt={`읽은 사진 ${i + 1}`} />
            ))}
          </div>
        </details>
      )}

      {!finished && !unreadable && (
        <div className="scan-doing" role="status">
          <span className="spinner spinner--sm" aria-hidden="true" />
          <strong>{doing}</strong>
          {photos && photos.length > 1 && (
            <span className="sub num">
              {photos.filter(settled).length}/{photos.length}
            </span>
          )}
        </div>
      )}
      {!finished && rows.length === 0 && !unreadable && <p className="small sub">사진은 외부 AI(Google)에 보내 읽고, 서버에는 저장하지 않아요.</p>}

      {unreadable && (
        <p className="notice notice--error" role="alert">
          사진을 열지 못했어요. 다른 사진을 골라 주세요.
        </p>
      )}
      {finished &&
        failed.map((p) => (
          <p key={p.url} className="notice notice--error" role="alert">
            {photos.length > 1 && `${photos.indexOf(p) + 1}번째 사진: `}
            {p.error}
          </p>
        ))}

      {drafts && photos?.some((p) => p.scan?.blurry) && drafts.some((d) => !d.out && !d.sure) && (
        <p className="notice" role="status">
          글자가 흐려서 금액을 확정하지 못했어요. 금액을 확인하거나 더 또렷한 사진을 올려 주세요.
        </p>
      )}

      {rows.length > 0 && (
        <section ref={listRef} className={`scan-list${drafts ? '' : ' is-checking'}`} aria-label="읽은 내역">
          <div className="list-head">
            <span>{rows.length}건</span>
            <span className="num">
              {sums.expense > 0 && <span className="expense">−{fmtKRW(sums.expense)}</span>} {sums.income > 0 && <span className="income">+{fmtKRW(sums.income)}</span>}
            </span>
          </div>
          <ul className="list">
            {rows.map((d) => (
              <ScanItem
                key={d.key}
                draft={d}
                photo={photos?.[d.photo] ?? null}
                locked={!drafts}
                looking={looking.includes(d.key)}
                open={!!drafts && open === d.key}
                problem={tried ? problemOf(d, today) : null}
                categories={categories}
                today={today}
                onToggle={() => toggle(d.key)}
                onRemove={() => remove(d.key)}
                onChange={(next) => change(d.key, next)}
                onEditCategories={editCategories}
              />
            ))}
          </ul>
        </section>
      )}

      {error && (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      )}
    </BottomSheet>
  );
}

function ScanItem({
  draft: d,
  photo,
  locked,
  looking,
  open,
  problem,
  categories,
  today,
  onToggle,
  onRemove,
  onChange,
  onEditCategories,
}: {
  draft: Draft;
  photo: Photo | null;
  locked: boolean;
  /** 이 줄만 다시 읽는 중 */
  looking: boolean;
  open: boolean;
  problem: string | null;
  categories: ReturnType<typeof useMoney>['categories'];
  today: string;
  onToggle: () => void;
  onRemove: () => Promise<boolean>;
  onChange: (next: (d: Draft) => Draft) => void;
  onEditCategories: () => void;
}) {
  const { resolved } = useTheme();
  const isFixed = d.type === 'fixed';
  const category = categories.find((c) => (isFixed ? c.is_fixed : c.id === d.categoryId));
  const options = categories.filter((c) => c.kind === d.type && !c.is_fixed);
  const title = isFixed ? d.name || '고정 지출' : (category?.name ?? '카테고리 고르기');
  const meta = isFixed ? (d.day === null ? '매달 며칠인지 고르기' : `매달 ${d.day}일`) : [`${d.date === today ? '오늘' : formatDateKo(d.date, false)} ${d.time}`, d.memo].filter(Boolean).join('  ');
  const ask = !locked && !d.out && !d.sure && d.amount > 0;
  const set = (p: Partial<Draft>) => onChange((x) => ({ ...x, ...p }));
  // 다시 읽은 줄이면 진하게 만든 사진을, 아니면 그 금액의 자리를
  const proof = d.closeUp ? <img className="scan__closeup" src={d.closeUp} alt="사진에 적힌 내역" /> : d.box && photo && <PhotoStrip box={d.box} photo={photo} />;

  const head = (
    <div className="scan__head">
      <button type="button" className="list-item" aria-expanded={open} disabled={locked} onClick={onToggle}>
        <span className="avatar" style={{ ['--dot' as string]: categoryColor(category?.color ?? null, resolved) }} aria-hidden="true">
          {isFixed ? '고' : category ? [...category.name][0] : '?'}
        </span>
        <span className="list-item__main">
          <span className="list-item__title">
            {title} {d.out && <span className="tag scan__tag">{OUT_LABEL[d.out]}</span>}
            {!d.out && !locked && !d.sure && <span className="tag tag--warn scan__tag">금액 확인</span>}
            {!d.out && !locked && d.sure && d.dateUnsure && <span className="tag tag--warn scan__tag">날짜 확인</span>}
          </span>
          <span className="list-item__meta">{meta}</span>
        </span>
        <span className={`list-item__value ${isFixed ? 'expense' : d.type}`}>{d.amount > 0 ? fmtSigned(isFixed ? 'expense' : (d.type as 'income' | 'expense'), d.amount) : looking ? '읽는 중' : '금액 없음'}</span>
      </button>
      {d.out && !locked && (
        <Button size="sm" variant="ghost" onClick={() => set({ out: null })}>
          넣기
        </Button>
      )}
    </div>
  );

  return (
    <li id={`scan-${d.key}`} className={`scan${d.out ? ' is-out' : ''}${open ? ' is-open' : ''}`}>
      {locked ? (
        head
      ) : (
        <SwipeToDelete label={[isFixed ? d.name : d.memo || category?.name, d.amount > 0 && fmtKRW(d.amount)].filter(Boolean).join(' ') || undefined} onDelete={onRemove}>
          {head}
        </SwipeToDelete>
      )}

      {!open && !ask && !locked && !d.out && d.amount === 0 && d.closeUp && <div className="scan__ask">{proof}</div>}
      {ask && (
        <div className="scan__ask">
          {proof}
          <div className="cluster">
            {[d.amount, ...(d.other && d.other !== d.amount ? [d.other] : [])].map((v) => (
              <Button key={v} size="sm" onClick={() => set({ amount: v, sure: true })}>
                {fmtKRW(v)} 맞아요
              </Button>
            ))}
          </div>
        </div>
      )}

      {open && (
        <div className="scan__edit">
          {problem && <p className="field__error">{problem}</p>}
          <SegmentedControl
            label="종류"
            block
            value={d.type}
            onChange={(t) => onChange((x) => withType(x, t, categories))}
            options={[
              { value: 'expense', label: '지출' },
              { value: 'income', label: '수입' },
              { value: 'fixed', label: '고정 지출' },
            ]}
          />
          {!ask && proof}
          <div className={isFixed ? 'grid-2' : undefined}>
            <Field label="금액" unit="원">
              <input
                className="input num"
                inputMode="numeric"
                value={d.amount > 0 ? d.amount.toLocaleString('ko-KR') : ''}
                onChange={(e) => onChange((x) => ({ ...x, amount: typedAmount(e.target.value, x.amount), sure: true }))}
                enterKeyHint="done"
              />
            </Field>
            {isFixed && (
              <Field label="날짜">
                <select className="input" value={d.day ?? ''} onChange={(e) => set({ day: Number(e.target.value), dateUnsure: false })}>
                  {d.day === null && <option value="">고르기</option>}
                  {DAYS.map((n) => (
                    <option key={n} value={n}>
                      매달 {n}일
                    </option>
                  ))}
                </select>
              </Field>
            )}
          </div>
          {isFixed ? (
            <Field label="지출명">
              <input className="input" maxLength={20} value={d.name} onChange={(e) => set({ name: e.target.value })} enterKeyHint="done" />
            </Field>
          ) : (
            <>
              {options.length > 0 ? (
                <CategoryGrid key={d.type} label="카테고리" options={options} value={d.categoryId} onChange={(id) => set({ categoryId: id })} onEdit={onEditCategories} />
              ) : (
                <p className="small">
                  {KIND_LABEL[d.type as 'income' | 'expense']} 카테고리가 없어요.{' '}
                  <Link to="/money/settings" onClick={onEditCategories}>
                    카테고리 만들기
                  </Link>
                </p>
              )}
              <WhenAndMemo draft={d} today={today} onSet={set} />
            </>
          )}
          <Button variant="ghost" size="sm" className="scan__remove" onClick={() => set({ out: d.out ? null : 'removed' })}>
            {d.out ? '이 내역 넣기' : '이 내역 빼기'}
          </Button>
        </div>
      )}
    </li>
  );
}

/** 날짜·시각·메모: 손으로 적을 때처럼 접어 둔다. 날짜를 확인해야 하는 내역이면 펼친 채로 나온다 */
function WhenAndMemo({ draft: d, today, onSet }: { draft: Draft; today: string; onSet: (p: Partial<Draft>) => void }) {
  const [unfold] = useState(d.dateUnsure || !d.date || d.date > today);
  return (
    <details className="more" open={unfold}>
      <summary>
        <span>날짜와 메모</span>
        <span className="sub num">
          {d.date === today ? '오늘' : formatDateKo(d.date)} {d.time}
        </span>
      </summary>
      <div className="stack" style={{ paddingTop: 'var(--space-3)' }}>
        <div className="grid-2">
          <Field label="날짜">
            <input className="input" type="date" max={today} value={d.date} onChange={(e) => onSet({ date: e.target.value, dateUnsure: false })} />
          </Field>
          <Field label="시각">
            <input className="input" type="time" value={d.time} onChange={(e) => onSet({ time: e.target.value })} />
          </Field>
        </div>
        <Field label="메모 (선택)">
          <input className="input" maxLength={100} value={d.memo} onChange={(e) => onSet({ memo: e.target.value })} enterKeyHint="done" />
        </Field>
      </div>
    </details>
  );
}

/** 알려 준 자리가 조금 밀려도 글자가 안에 들어오는 높이 */
const STRIP_H = 72;

/** 사진에서 그 금액이 적힌 자리만 잘라 보여 준다 (읽은 값과 눈으로 견줄 수 있게) */
function PhotoStrip({ box, photo }: { box: NonNullable<Draft['box']>; photo: Photo }) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => setWidth(ref.current?.clientWidth ?? 0), []);
  const v = width > 0 ? stripView(box, photo, { width, height: STRIP_H }) : null;
  return (
    <div ref={ref} className="scan__strip" style={{ height: STRIP_H }}>
      {v && <img src={photo.url} alt="사진에 적힌 금액" style={{ width: v.width, height: v.height, transform: `translate(${-v.left}px, ${-v.top}px)` }} />}
    </div>
  );
}

/** 저장 묶음의 번호. crypto.randomUUID 는 HTTPS 에서만 있어서(서버를 IP 로 열면 없다) 직접 만든다 */
function uuid(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
