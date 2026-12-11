// 글꼴은 직접 서빙한다 (외부 CDN 없음). 한글은 유니코드 구간별 조각이라 쓰는 글자만 내려받는다.
// @font-face 선언만 200KB 가 넘어서, 첫 화면을 막지 않도록 main.tsx 가 이 파일을 따로(비동기로) 불러온다.
// 글꼴이 오기 전에는 tokens.css 의 대체 글꼴(Apple SD Gothic Neo / 맑은 고딕)로 먼저 그린다.
import '@fontsource/ibm-plex-sans-kr/400.css';
import '@fontsource/ibm-plex-sans-kr/500.css';
import '@fontsource/ibm-plex-sans-kr/700.css';
import '@fontsource/ibm-plex-sans-condensed/latin-500.css';
import '@fontsource/ibm-plex-sans-condensed/latin-600.css';
