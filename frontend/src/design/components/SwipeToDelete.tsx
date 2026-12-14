import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { IconTrash } from './Icons';

/** 열린 줄이 옆으로 비켜나 있는 거리 (그 자리에 휴지통이 보인다) */
const OPEN_PX = 72;
/** 닫힌 줄: 이만큼 밀고 놓으면 열린다 */
const OPEN_AT = 40;
/** 열린 줄: 같은 쪽으로 이만큼 더 밀고 놓으면 지운다 */
const DELETE_AT = 40;
/** 열린 줄: 반대쪽으로 이만큼 밀고 놓으면 닫힌다 */
const CLOSE_AT = 24;
/** 옆으로 이만큼 움직여야 "미는 중"으로 본다 (살짝 흔들린 누르기와 구분) */
const START_PX = 8;

/** 줄이 열린 쪽: -1 = 왼쪽으로 밀려 오른쪽에 휴지통, 1 = 오른쪽으로 밀려 왼쪽에 휴지통, 0 = 닫힘 */
export type SwipeSide = -1 | 0 | 1;

/**
 * 손을 뗐을 때 줄이 어떻게 되는가 (dx = 이번에 민 거리, 왼쪽이 음수).
 * 닫힌 줄은 아무리 멀리 밀어도 열리기만 한다 (휴지통이 보인다). 열린 줄을 같은 쪽으로 한 번 더 밀어야 지워진다.
 */
export function swipeOutcome(open: SwipeSide, dx: number): { open: SwipeSide; remove: boolean } {
  if (open === 0) return { open: Math.abs(dx) >= OPEN_AT ? (dx < 0 ? -1 : 1) : 0, remove: false };
  const along = dx * open; // 열린 쪽으로 더 민 거리
  if (along >= DELETE_AT) return { open, remove: true };
  if (along <= -CLOSE_AT) return { open: 0, remove: false };
  return { open, remove: false };
}

/** 미는 동안 줄이 비켜난 거리. 닫힌 줄은 휴지통 자리까지만 따라오고 그 뒤로는 뻑뻑해진다 (첫 번째 밀기로는 지워지지 않는다는 표시) */
export function swipeShift(open: SwipeSide, dx: number): number {
  if (open !== 0) return open * OPEN_PX + dx;
  const far = Math.abs(dx) - OPEN_PX;
  return far <= 0 ? dx : Math.sign(dx) * (OPEN_PX + far * 0.2);
}

/**
 * 줄을 옆으로 밀어서 지운다. 두 번에 나눠서 한다 — 실수로 지워지지 않게.
 *  1) 처음 밀면 줄이 조금 비켜나고 그 자리에 휴지통이 보인다. 이때는 지워지지 않는다.
 *  2) 휴지통이 보이는 채로 같은 쪽으로 한 번 더 밀면 지워진다 (onDelete).
 *     반대쪽으로 밀거나 그 줄·다른 곳을 누르면 닫힌다.
 *  - 위아래로 움직이기 시작하면 밀기가 아니라 스크롤이다 (touch-action: pan-y).
 *  - 밀고 난 직후의 누르기는 삼킨다 → 민 것이 "눌러서 수정"으로 이어지지 않는다.
 *  - 키보드: 줄에 초점을 두고 Delete(또는 Backspace)를 한 번 누르면 열리고, 한 번 더 누르면 지워진다. Esc 는 닫기.
 * onDelete 가 false 를 돌려주면(지우지 못함) 줄을 제자리로 되돌린다.
 */
export function SwipeToDelete({ onDelete, children }: { onDelete: () => Promise<boolean>; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const moved = useRef(false);
  const [open, setOpen] = useState<SwipeSide>(0);
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);
  /** 밀려 나간 방향 (지우는 중). 0 이면 화면에 있다 */
  const [gone, setGone] = useState<SwipeSide>(0);

  // 열려 있는 동안 다른 곳을 누르면 닫는다
  useEffect(() => {
    if (open === 0) return;
    const close = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) setOpen(0);
    };
    document.addEventListener('pointerdown', close, true);
    return () => document.removeEventListener('pointerdown', close, true);
  }, [open]);

  const remove = async (side: -1 | 1) => {
    setGone(side);
    if (!(await onDelete())) {
      setGone(0);
      setOpen(0);
    }
  };

  const onPointerDown = (e: PointerEvent) => {
    if (gone !== 0 || (e.pointerType === 'mouse' && e.button !== 0)) return;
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
    if (cancelled) return;
    const next = swipeOutcome(open, dx);
    if (next.remove && next.open !== 0) void remove(next.open);
    else setOpen(next.open);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (gone !== 0) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      if (open === 0) setOpen(-1);
      else void remove(open);
    } else if (e.key === 'Escape' && open !== 0) {
      e.stopPropagation(); // 줄만 닫는다 (시트까지 닫히지 않게)
      setOpen(0);
    }
  };

  const shift = gone !== 0 ? `${gone * 100}%` : `${dragging ? swipeShift(open, dx) : open * OPEN_PX}px`;
  return (
    <div
      ref={box}
      className={`swipe${dragging ? ' is-dragging' : ''}`}
      data-open={open === 0 ? undefined : open < 0 ? 'left' : 'right'}
      aria-keyshortcuts="Delete"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={() => end(false)}
      onPointerCancel={() => end(true)}
      onKeyDown={onKeyDown}
      onClickCapture={(e) => {
        // 밀고 난 직후의 누르기, 열려 있는 줄을 누르는 것은 줄의 누르기(수정)로 넘기지 않는다. 열려 있었으면 닫는다
        if (!moved.current && open === 0) return;
        moved.current = false;
        e.preventDefault();
        e.stopPropagation();
        if (!dragging && open !== 0 && e.detail !== 0) setOpen(0);
      }}
    >
      <div className="swipe__under" aria-hidden="true">
        <IconTrash size={22} />
        <IconTrash size={22} />
      </div>
      <div className="swipe__body" style={{ transform: `translateX(${shift})` }}>
        {children}
      </div>
      <span className="sr-only" aria-live="polite">
        {open !== 0 && gone === 0 ? '한 번 더 밀면 삭제돼요' : ''}
      </span>
    </div>
  );
}
