import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { ConfirmDialog } from './ConfirmDialog';
import { IconTrash } from './Icons';

/** 열린 줄이 왼쪽으로 비켜나 있는 거리 (그 자리, 줄의 오른쪽에 휴지통이 보인다) */
const OPEN_PX = 72;
/** 닫힌 줄: 왼쪽으로 이만큼 밀고 놓으면 열린다 */
const OPEN_AT = 40;
/** 열린 줄: 오른쪽으로 이만큼 밀고 놓으면 닫힌다 */
const CLOSE_AT = 24;
/** 옆으로 이만큼 움직여야 "미는 중"으로 본다 (살짝 흔들린 누르기와 구분) */
const START_PX = 8;

/**
 * 손을 뗐을 때 줄이 열려 있을지 (dx = 이번에 민 거리, 왼쪽이 음수).
 * 오른쪽에서 왼쪽으로 밀 때만 열린다. 밀어서는 지워지지 않는다 — 열리면 보이는 휴지통을 눌러야 한다.
 */
export function swipeOpens(open: boolean, dx: number): boolean {
  return open ? dx < CLOSE_AT : dx <= -OPEN_AT;
}

/** 미는 동안 줄이 비켜난 거리 (0 이하). 휴지통 자리(72px)까지만 따라오고 그 뒤로는 뻑뻑해진다. 오른쪽으로는 가지 않는다 */
export function swipeShift(open: boolean, dx: number): number {
  const raw = Math.min(0, (open ? -OPEN_PX : 0) + dx);
  return raw >= -OPEN_PX ? raw : -(OPEN_PX + (-raw - OPEN_PX) * 0.2);
}

/**
 * 줄을 오른쪽에서 왼쪽으로 밀면 오른쪽에 휴지통이 나오고, 휴지통을 누르면 "삭제하시겠습니까?"를 물은 뒤 지운다 (onDelete).
 *  - 밀기만 해서는 지워지지 않는다. 오른쪽으로 밀거나, 그 줄·다른 곳을 누르면 닫힌다.
 *  - 위아래로 움직이기 시작하면 밀기가 아니라 스크롤이다 (touch-action: pan-y).
 *  - 밀고 난 직후의 누르기는 삼킨다 → 민 것이 "눌러서 수정"으로 이어지지 않는다.
 *  - 키보드: 줄에 초점을 두고 Delete(또는 Backspace)를 누르면 바로 묻는다. Esc 는 닫기.
 * label 은 무엇을 지우는지 (묻는 창에 한 줄로 보인다). onDelete 가 false 를 돌려주면(지우지 못함) 줄을 제자리로 되돌린다.
 */
export function SwipeToDelete({ label, onDelete, children }: { label?: string; onDelete: () => Promise<boolean>; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const moved = useRef(false);
  const [open, setOpen] = useState(false);
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [asking, setAsking] = useState(false);
  /** 지우는 중: 줄이 왼쪽으로 밀려 나갔다 */
  const [gone, setGone] = useState(false);

  // 열려 있는 동안 다른 곳을 누르면 닫는다 (묻는 창이 떠 있을 때는 그대로 둔다)
  useEffect(() => {
    if (!open || asking) return;
    const close = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', close, true);
    return () => document.removeEventListener('pointerdown', close, true);
  }, [open, asking]);

  const confirmed = async () => {
    setAsking(false);
    setGone(true);
    if (!(await onDelete())) setGone(false);
    setOpen(false);
  };

  const onPointerDown = (e: PointerEvent) => {
    if (gone || (e.pointerType === 'mouse' && e.button !== 0)) return;
    start.current = { x: e.clientX, y: e.clientY };
    moved.current = false;
  };
  const onPointerMove = (e: PointerEvent) => {
    if (!start.current) return;
    const mx = e.clientX - start.current.x;
    const my = e.clientY - start.current.y;
    if (!dragging) {
      // 위아래가 먼저면 스크롤로 본다
      if (Math.abs(my) > START_PX && Math.abs(my) > Math.abs(mx)) return void (start.current = null);
      if (Math.abs(mx) < START_PX || Math.abs(mx) <= Math.abs(my)) return;
      // 닫힌 줄은 왼쪽으로만 밀린다
      if (!open && mx > 0) return void (start.current = null);
      moved.current = true;
      setDragging(true);
      box.current?.setPointerCapture(e.pointerId);
    }
    setDx(mx);
  };
  const end = (cancelled: boolean) => {
    if (!start.current) return;
    start.current = null;
    if (!dragging) return;
    setDragging(false);
    setDx(0);
    if (!cancelled) setOpen(swipeOpens(open, dx));
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (gone || asking) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      setOpen(true);
      setAsking(true);
    } else if (e.key === 'Escape' && open) {
      e.stopPropagation(); // 줄만 닫는다 (시트까지 닫히지 않게)
      setOpen(false);
    }
  };

  const shift = gone ? '-100%' : `${dragging ? swipeShift(open, dx) : open ? -OPEN_PX : 0}px`;
  return (
    <>
      <div
        ref={box}
        className={`swipe${dragging ? ' is-dragging' : ''}`}
        data-open={open ? 'true' : undefined}
        aria-keyshortcuts="Delete"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={() => end(false)}
        onPointerCancel={() => end(true)}
        onKeyDown={onKeyDown}
        onClickCapture={(e) => {
          if ((e.target as Element).closest('.swipe__trash')) return; // 휴지통은 그대로 눌린다
          // 밀고 난 직후의 누르기, 열려 있는 줄을 누르는 것은 줄의 누르기(수정)로 넘기지 않는다. 열려 있었으면 닫는다
          if (!moved.current && !open) return;
          moved.current = false;
          e.preventDefault();
          e.stopPropagation();
          if (!dragging && open && e.detail !== 0) setOpen(false);
        }}
      >
        <button type="button" className="swipe__trash" aria-label={label ? `${label} 삭제` : '삭제'} tabIndex={open ? 0 : -1} aria-hidden={!open} onClick={() => setAsking(true)}>
          <IconTrash size={22} />
        </button>
        <div className="swipe__body" style={{ transform: `translateX(${shift})` }}>
          {children}
        </div>
      </div>
      {/* 묻는 창은 줄 바깥에 둔다: 줄 안에 두면 창에서 누른 것이 (React 에서는 포털도 부모로 전달되므로) 줄의 누르기로 잡힌다 */}
      {asking && (
        <ConfirmDialog
          title="삭제하시겠습니까?"
          detail={label}
          onConfirm={() => void confirmed()}
          onCancel={() => {
            setAsking(false);
            setOpen(false);
          }}
        />
      )}
    </>
  );
}
