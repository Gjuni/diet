import { useEffect, useState } from 'react';

/**
 * 기다림이 길어질 때만 true (0.4초 넘게 걸릴 때).
 * 로딩 화면은 일부러 보여 주지 않는다: 금방 오는 자료에는 나오지 않고, 정말 오래 걸릴 때만 나온다.
 */
export function useSlow(waiting: boolean, afterMs = 400): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waiting) {
      setSlow(false);
      return;
    }
    const t = window.setTimeout(() => setSlow(true), afterMs);
    return () => window.clearTimeout(t);
  }, [waiting, afterMs]);
  return waiting && slow;
}

/**
 * 간단한 로딩 화면 (자료가 늦게 올 때만): 시작 화면(index.html)의 공책과 덤벨을 작게, 글자 없이 쓴다. 화면 정가운데에 놓인다.
 * 공책은 둥실거리고 덤벨은 들린다. 아래의 가는 막대가 흐른다. (움직임을 줄이도록 설정한 기기에서는 멈춘 그림)
 * 상단 바와 하단 탭은 가리지 않고, 그 사이의 내용만 덮는다.
 */
export function BrandLoading({ label = '불러오는 중' }: { label?: string }) {
  return (
    <div className="brand-loading" role="status" aria-label={label}>
      <svg viewBox="0 0 132 92" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <g className="brand-loading__book">
          <rect x="73" y="26" width="8" height="13" rx="2.5" fill="#E5574F" />
          <rect x="73" y="42" width="8" height="13" rx="2.5" fill="#F4B63F" />
          <rect x="22" y="16" width="54" height="64" rx="7" fill="#4F8FD0" />
          <rect x="30" y="16" width="46" height="64" rx="6" fill="#6AA6E0" />
          <path d="M27 27h-8a3.6 3.6 0 0 0 0 6.4h8M27 42h-8a3.6 3.6 0 0 0 0 6.4h8M27 57h-8a3.6 3.6 0 0 0 0 6.4h8" stroke="#AEB6C2" strokeWidth="2.6" />
          <rect x="36" y="28" width="33" height="24" rx="5" fill="#FFFFFF" />
          <circle cx="45" cy="38" r="2.3" fill="#2B2F36" />
          <circle cx="60" cy="38" r="2.3" fill="#2B2F36" />
          <path d="M48.5 42.5q4 4 8 0" stroke="#2B2F36" strokeWidth="2" />
          <ellipse cx="40.5" cy="44" rx="2.6" ry="1.6" fill="#F5A3B5" />
          <ellipse cx="64.5" cy="44" rx="2.6" ry="1.6" fill="#F5A3B5" />
        </g>
        <g transform="translate(98 60) rotate(-26)">
          <g className="brand-loading__bell">
            <rect x="-16" y="-3" width="32" height="6" rx="2" fill="#B9C0CA" />
            <rect x="-24" y="-12" width="9" height="24" rx="3.5" fill="#4B5058" />
            <rect x="15" y="-12" width="9" height="24" rx="3.5" fill="#4B5058" />
            <rect x="-29.5" y="-9" width="5.5" height="18" rx="2.5" fill="#383C43" />
            <rect x="24" y="-9" width="5.5" height="18" rx="2.5" fill="#383C43" />
          </g>
        </g>
      </svg>
      <span className="brand-loading__bar" />
    </div>
  );
}
