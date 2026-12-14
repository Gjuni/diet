/**
 * 대시보드로 들어올 때 잠깐 보이는 로딩 화면. 시작 화면(index.html)의 공책과 덤벨을 작게, 글자 없이 쓴다.
 * 공책은 둥실거리고 덤벨은 들린다. 아래의 가는 막대가 흐른다. (움직임을 줄이도록 설정한 기기에서는 멈춘 그림)
 */
export function HomeLoading() {
  return (
    <div className="home-loading" role="status" aria-label="대시보드를 불러오는 중">
      <svg viewBox="0 0 132 92" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <g className="home-loading__book">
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
          <g className="home-loading__bell">
            <rect x="-16" y="-3" width="32" height="6" rx="2" fill="#B9C0CA" />
            <rect x="-24" y="-12" width="9" height="24" rx="3.5" fill="#4B5058" />
            <rect x="15" y="-12" width="9" height="24" rx="3.5" fill="#4B5058" />
            <rect x="-29.5" y="-9" width="5.5" height="18" rx="2.5" fill="#383C43" />
            <rect x="24" y="-9" width="5.5" height="18" rx="2.5" fill="#383C43" />
          </g>
        </g>
      </svg>
      <span className="home-loading__bar" />
    </div>
  );
}
