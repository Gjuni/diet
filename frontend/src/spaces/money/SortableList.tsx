import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { IconGrip } from '../../design';
import { moveItem } from './moneyUtil';

/** 화면 위·아래 끝에 가까이 끌고 가면 저절로 스크롤되는 폭 (상단 바·하단 탭을 뺀 안쪽) */
const EDGE = { top: 130, bottom: 150 };

/**
 * 손잡이(≡)를 잡고 끌어 순서를 바꾸는 목록. 줄을 누르는 것은 그대로 쓸 수 있다.
 * 끌지 않고도 바꿀 수 있다: 손잡이에서 위·아래 화살표 키, 카테고리 편집의 "맨 앞으로".
 */
export function SortableList<T extends { id: number; name: string }>({ items, render, onReorder }: { items: T[]; render: (item: T) => ReactNode; onReorder: (items: T[]) => void }) {
  const listRef = useRef<HTMLUListElement | null>(null);
  const [drag, setDrag] = useState<{ from: number; to: number; dy: number } | null>(null);
  const g = useRef<{ from: number; y: number; startY: number; startScroll: number; heights: number[]; raf: number } | null>(null);

  const stop = () => {
    if (g.current) cancelAnimationFrame(g.current.raf);
    g.current = null;
    setDrag(null);
  };
  useEffect(() => () => void (g.current && cancelAnimationFrame(g.current.raf)), []);

  /** 손가락의 지금 자리로 몇 번째에 놓일지 정한다 */
  const follow = () => {
    const s = g.current;
    if (!s) return;
    const tops = s.heights.map((_, i) => s.heights.slice(0, i).reduce((a, b) => a + b, 0));
    const last = s.heights.length - 1;
    const raw = s.y - s.startY + (window.scrollY - s.startScroll);
    // 목록 밖으로는 끌려 나가지 않는다
    const dy = Math.max(-tops[s.from]!, Math.min(tops[last]! + s.heights[last]! - tops[s.from]! - s.heights[s.from]!, raw));
    const mid = tops[s.from]! + s.heights[s.from]! / 2 + dy;
    let to = tops.findIndex((t, i) => mid < t + s.heights[i]!);
    if (to < 0) to = last;
    setDrag({ from: s.from, to, dy });
  };

  const tick = () => {
    const s = g.current;
    if (!s) return;
    const by = s.y < EDGE.top ? -7 : s.y > window.innerHeight - EDGE.bottom ? 7 : 0;
    if (by !== 0) {
      const before = window.scrollY;
      window.scrollBy(0, by);
      if (window.scrollY !== before) follow();
    }
    s.raf = requestAnimationFrame(tick);
  };

  const onPointerDown = (e: PointerEvent<HTMLButtonElement>, from: number) => {
    if (e.button !== 0 || !listRef.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    g.current = { from, y: e.clientY, startY: e.clientY, startScroll: window.scrollY, heights: [...listRef.current.children].map((c) => c.getBoundingClientRect().height), raf: 0 };
    g.current.raf = requestAnimationFrame(tick);
    setDrag({ from, to: from, dy: 0 });
  };

  const onPointerUp = () => {
    const d = drag;
    stop();
    if (d && d.to !== d.from) onReorder(moveItem(items, d.from, d.to));
  };

  const onKeyDown = (e: KeyboardEvent, i: number) => {
    const to = e.key === 'ArrowUp' ? i - 1 : e.key === 'ArrowDown' ? i + 1 : -1;
    if (e.key === 'Escape') return stop();
    if (to < 0 || to >= items.length) return;
    e.preventDefault();
    onReorder(moveItem(items, i, to));
  };

  const shift = (i: number): number => {
    if (!drag) return 0;
    if (i === drag.from) return drag.dy;
    const h = g.current?.heights[drag.from] ?? 0;
    if (i > drag.from && i <= drag.to) return -h;
    if (i < drag.from && i >= drag.to) return h;
    return 0;
  };

  return (
    <ul ref={listRef} className={`list sortable${drag ? ' is-sorting' : ''}`}>
      {items.map((it, i) => (
        <li key={it.id} className={`sortable__row${drag?.from === i ? ' is-held' : ''}`} style={drag ? { transform: `translateY(${shift(i)}px)` } : undefined}>
          {render(it)}
          <button
            type="button"
            className="grip"
            aria-label={`${it.name} 순서 바꾸기 (${items.length}개 중 ${i + 1}번째)`}
            onPointerDown={(e) => onPointerDown(e, i)}
            onPointerMove={(e) => {
              if (!g.current) return;
              g.current.y = e.clientY;
              follow();
            }}
            onPointerUp={onPointerUp}
            onPointerCancel={stop}
            onKeyDown={(e) => onKeyDown(e, i)}
          >
            <IconGrip size={20} />
          </button>
        </li>
      ))}
    </ul>
  );
}
