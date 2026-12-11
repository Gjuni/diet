import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

/** 눈금: 1·2·2.5·5 배수의 깔끔한 간격으로 lo~hi 를 덮는다. */
export function niceTicks(lo: number, hi: number, count = 3): { min: number; max: number; ticks: number[] } {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { min: 0, max: 1, ticks: [0, 1] };
  if (hi <= lo) hi = lo + (Math.abs(lo) || 1);
  const raw = (hi - lo) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  const decimals = Math.max(0, -Math.floor(Math.log10(step)) + 1);
  const fix = (v: number) => Number(v.toFixed(decimals));
  const min = fix(Math.floor(lo / step) * step);
  const max = fix(Math.ceil(hi / step) * step);
  const ticks: number[] = [];
  for (let v = min; v <= max + step / 2; v += step) ticks.push(fix(v));
  return { min, max, ticks };
}

/** 컨테이너의 실제 픽셀 폭. SVG 를 이 폭으로 그려 글자가 늘어나거나 줄지 않게 한다. */
export function useWidth<T extends HTMLElement>(initial = 320) {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(initial);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const apply = () => setWidth(Math.max(200, Math.round(el.clientWidth)));
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, width };
}

/**
 * 차트의 "지금 보고 있는 칸" 선택.
 *  - 마우스를 올리거나 손가락으로 누르면 가장 가까운 칸
 *  - 키보드: 차트에 포커스를 두고 ← → 로 이동, Home/End, Esc 로 해제
 * 값은 표 보기에서도 모두 읽을 수 있으므로 툴팁은 보조 수단이다.
 */
export function useIndexSelection(count: number, xOfIndex: (i: number) => number) {
  const [index, setIndex] = useState<number | null>(null);

  const nearest = (clientX: number, el: Element) => {
    if (count === 0) return null;
    const x = clientX - el.getBoundingClientRect().left;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < count; i++) {
      const d = Math.abs(xOfIndex(i) - x);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    }
    return best;
  };

  return {
    index: index !== null && index < count ? index : null,
    handlers: {
      onPointerMove: (e: PointerEvent) => setIndex(nearest(e.clientX, e.currentTarget)),
      onPointerDown: (e: PointerEvent) => setIndex(nearest(e.clientX, e.currentTarget)),
      onPointerLeave: (e: PointerEvent) => {
        // 터치는 손을 떼도 마지막 값을 보여 둔다
        if (e.pointerType === 'mouse') setIndex(null);
      },
      onBlur: () => setIndex(null),
      onKeyDown: (e: KeyboardEvent) => {
        if (count === 0) return;
        const cur = index ?? -1;
        if (e.key === 'ArrowRight') setIndex(Math.min(count - 1, cur + 1));
        else if (e.key === 'ArrowLeft') setIndex(Math.max(0, cur < 0 ? count - 1 : cur - 1));
        else if (e.key === 'Home') setIndex(0);
        else if (e.key === 'End') setIndex(count - 1);
        else if (e.key === 'Escape') setIndex(null);
        else return;
        e.preventDefault();
      },
    },
  };
}

/** 가로축 라벨이 겹치지 않도록 몇 칸마다 하나씩 보여 줄지 */
export function labelEvery(count: number, width: number, minGap = 52): number {
  if (count <= 1) return 1;
  return Math.max(1, Math.ceil(count / Math.max(2, Math.floor(width / minGap))));
}

/** 눈금 글자의 대략적인 폭(px, 11px 좁은 숫자 글꼴 기준). 세로축 눈금 자리를 잡는 데 쓴다. */
export function tickWidth(text: string): number {
  let w = 0;
  // 한글 등 전각 글자(U+1100 이상)는 넓게, 숫자·기호는 좁게 잡는다
  for (const ch of text) w += ch.codePointAt(0)! >= 0x1100 ? 11 : 6.2;
  return w;
}

/** 세로축 눈금이 들어갈 왼쪽 여백: 가장 긴 눈금 글자 + 간격 */
export function gutterFor(ticks: string[]): number {
  return Math.ceil(Math.max(20, ...ticks.map(tickWidth)) + 8);
}
