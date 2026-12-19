# 짠핏 (JJanFit)

가계부와 운동·식단 기록을 한 앱에서 쓰는 모바일 우선 PWA. 로그인 한 번으로 두 공간을 오간다.

- **짠** — 가계부. 수입·지출 기록, 달력, 내역 검색, 기간별 통계
- **핏** — 운동·식단. 사진 한 장으로 식단 기록(Gemini), 운동 세트 기록, 체중, AI 주간 목표 칼로리 조정

이미지 기반 다이어트 기록 앱(diet)의 백엔드를 그대로 기반으로 삼고, 가계부·운동 모듈을 더했다.
프론트엔드는 새 디자인으로 다시 만들었다.

```
├─ backend/                 Node.js 22 + TypeScript + Express + PostgreSQL
│  ├─ db/
│  │  ├─ schema.sql         public 스키마: 계정·식단·체중·운동 (DDL 만, 여러 번 실행해도 안전)
│  │  └─ money.sql          money 스키마: 가계부
│  ├─ prompts/              시스템 프롬프트 (사진 분석, 주간 칼로리 조정)
│  ├─ src/
│  │  ├─ routes/            REST API (/api/...)
│  │  ├─ services/          인증·분석 작업·Gemini 키 풀·주간 조정·가계부·운동·가져오기
│  │  ├─ lib/               KST 시간·영양 계산·비밀번호·JWT·검증
│  │  ├─ jobs/scheduler.ts  내장 배치 (월 00:05 KST)
│  │  └─ scripts/           db:init, job:weekly
│  └─ test/                 vitest (단위 + 실제 SQL 을 돌리는 API 테스트)
├─ frontend/                React + Vite + TypeScript (PWA)
│  ├─ public/               manifest, service worker, 아이콘
│  └─ src/
│     ├─ design/            토큰(CSS 변수)과 공통 컴포넌트
│     ├─ api/ auth/ time/   API 클라이언트·인증·서버 시각 보정
│     ├─ home/              통합 요약
│     ├─ spaces/money/      짠: 달력·내역·통계·카테고리·사진에서 가져오기
│     ├─ spaces/fit/        핏: 식단(오늘 섭취·사진 기록)·달력·일별·운동·통계
│     └─ settings/          프로필·공간 켜기/끄기·테마·데이터 가져오기
├─ deploy/                  Nginx, systemd, PostgreSQL 설정(메모리 1GB 용), 백업 스크립트, 검증 도구
└─ docs/
   ├─ DEPLOY.md             배포·백업·복구 절차, 용량 계산, 검증 기록
   ├─ DECISIONS.md          설계 결정 (명세와 다르게 한 것 포함)
   └─ OPEN_QUESTIONS.md     미결 사항과 알려진 한계
```

---

## 1. 로컬에서 실행

준비물은 Node.js **22 이상** 하나다. PostgreSQL 은 없어도 된다.

### 백엔드
```bash
cd backend
cp .env.example .env
npm install
npm run dev                 # http://localhost:4000
```
`.env` 에서 고칠 것
| 항목 | 로컬 개발 값 |
|---|---|
| `DATABASE_URL` | `pglite://.pglite` — PostgreSQL 설치 없이 실행(개발 전용). 서버가 뜰 때 스키마와 기본 카테고리를 적용한다. PostgreSQL 을 쓰려면 주소를 넣고 `npm run db:init` |
| `COOKIE_SECURE` | `false` (http 로 개발할 때) |
| `MAIL_TRANSPORT` | `console` — 임시 비밀번호가 서버 콘솔에 찍힌다 |
| `JWT_SECRET` | 32자 이상 아무 값 |

### 프론트엔드
```bash
cd frontend
npm install
npm run dev                 # http://localhost:5173  (/api 는 4000 으로 프록시)
```
> 앱 내 무음 카메라(getUserMedia)는 **HTTPS 또는 localhost** 에서만 동작한다. 휴대폰으로 볼 때는 HTTPS 로 배포하거나 HTTPS 터널을 쓴다.

### 운영 빌드
```bash
cd backend && npm run build && NODE_ENV=production npm start
cd frontend && npm run build        # dist/ 를 Nginx 가 서빙
```
Refresh Token 쿠키가 `SameSite=Strict` 라서 **프론트와 API 를 같은 출처**에 둔다(`deploy/nginx/jjanfit.conf`).

---

## 2. 테스트

```bash
cd backend && npm test      # 173개
cd frontend && npm test     # 22개
cd frontend && npm run check:contrast   # 디자인 토큰의 색 대비 (WCAG)
```
백엔드의 DB 테스트는 프로세스 안에서 도는 PostgreSQL(PGlite)로 실제 SQL 을 실행한다. 외부 서버가 필요 없다.
운영과 같은 PostgreSQL 16 에서 같은 테스트를 돌리려면:
```bash
TEST_DATABASE_URL=postgres://<CREATEDB 권한 계정>:<비밀번호>@127.0.0.1:5432/postgres npm test
```

주요 테스트
- **스키마**: 빈 DB 와 기존 diet DB 양쪽에서 init, 여러 번 실행, 모든 테이블에 PK, KST 날짜 CHECK(23:59:59 / 00:00), 복합 FK 로 소유권·종류 보장
- **가계부**: 소유권(남의 데이터는 404), 미래 날짜 403, 카테고리 종류 불일치, 금액은 정수만, 합계·전월 대비·통계가 정수로 정확히 계산되는지
- **운동**: 세션이 생기면 운동 여부 자동 체크(지워도 꺼지지 않음), 측정 방식별 세트 검증, 주간 조정 입력에 운동 요약 반영
- **가져오기**: `jjanfit.v2` 샘플 변환, 같은 payload 재전송 시 중복 없음, 기록을 더한 payload 는 새 것만, 2MB 제한
- **기존 diet 테스트**: KST 날짜 경계, g 변경 재계산(DB GENERATED 컬럼과 같은 반올림), 토큰 rotation / 재사용 탐지, 칼로리 조정 안전장치,
  키 풀(분산·RPM/TPM·429·대기열), 스트리밍 failover, 임시 이미지 암호화/파기, 비밀번호/JWT

배포 설정과 스크립트(PostgreSQL 설정·스키마 변경·백업·복구)는 `deploy/verify/run.sh` 로 메모리 1GB 의 PostgreSQL 16 컨테이너에서 따로 검증한다(Docker 필요, `docs/DEPLOY.md` 12장).

---

## 3. API 요약 (`/api`)

오류 응답 형식: `{ "error": { "code": "...", "message": "사용자에게 보여줄 문장" } }`.
날짜는 `YYYY-MM-DD`(KST), 월은 `YYYY-MM`. `/time` 과 로그인·가입을 뺀 모든 엔드포인트는 인증이 필요하고, 미래 날짜 쓰기는 403 이다.

| 영역 | 엔드포인트 |
|---|---|
| time | `GET /time` |
| auth | `POST /auth/signup` `/login` `/refresh` `/logout` `/logout-all` `/password/forgot` `/password/change` |
| me | `GET /me`, `PUT /me/profile`, `PUT /me/target`(목표 칼로리·주간 감량), `PUT /me/macro-ratio`, `PUT /me/settings`(`{ money_enabled }`), `DELETE /me`(탈퇴) |
| calendar | `GET /calendar?month=YYYY-MM` |
| days | `GET /days/:date`, `PUT /days/:date/weight` |
| meals | `POST /meals/analyze`(작업 접수) · `GET /meals/analyze/:jobId?wait=초`(long-poll) · `POST /meals/analyze/:jobId/skip`(바로 보기) · `DELETE /meals/analyze/:jobId`(취소) · `POST /meals` · `PATCH /meals/:id` · `DELETE /meals/:id` · `GET /meals/:id/coach?wait=초`(끼니 피드백) |
| meal-items | `PATCH /meal-items/:id`(g 수정 시 재계산), `DELETE /meal-items/:id` |
| stats | `GET /stats/weight?range=1w\|1m\|3m\|all`, `GET /stats/weekly-calories`, `GET /stats/macro-ratio?range=week\|1m\|3m` |
| adjustments | `GET /adjustments`, `POST /adjustments/:id/reject` |
| coach | `POST /coach/target-advice`(목표 칼로리 추천) |
| admin | `POST /admin/login` · `GET /admin/overview`(서버·DB·AI 사용량) · `GET /admin/users` · `POST /admin/users/:id/approve` · `POST /admin/users/:id/reset-records` · `DELETE /admin/users/:id` — 관리자 토큰 필요 |
| **workouts** | `GET /workouts/categories`(카테고리·종목 트리) · `POST/PATCH/DELETE /workouts/categories[/:id]` · `POST/PATCH/DELETE /workouts/exercises[/:id]` · `GET /workouts/days/:date` · `POST /workouts/sessions`(`{ exercise_id, date, time?, sets[] }`) · `PATCH/DELETE /workouts/sessions/:id`(세트 전체 교체) · `GET /workouts/stats?range=1w\|1m\|3m\|1y` |
| **money** | `GET /money/categories` · `POST/PATCH/DELETE /money/categories[/:id]`(삭제는 soft) · `GET /money/records?month=YYYY-MM&q=검색어` · `POST /money/records`(`{ kind, category_id, amount, memo?, occurred_at }`) · `PATCH/DELETE /money/records/:id` · `POST /money/scans?wait=초&fixed=1`(사진 1장 읽기) · `GET /money/scans/:id?wait=초&seen=상태` · `DELETE /money/scans/:id` · `POST /money/batch`(`{ batch_id, records[], fixed[] }`, 한 번에 저장) · `GET /money/calendar?month=YYYY-MM` · `GET /money/stats?range=1w\|1m\|3m\|1y` |
| **home** | `GET /home/today` — 오늘 지출, 섭취 kcal/목표, 운동 여부, 최근 체중 |
| **import** | `POST /import/jjanfit` — 이전 짠핏의 `jjanfit.v2` JSON 을 가계부·운동·체중으로 변환 (본문 2MB 까지) |

굵은 글씨가 통합으로 추가한 것이다. 기존 경로는 바꾸지 않았다(`GET /me` 응답에 `settings` 만 더했다).

---

## 4. 핵심 설계

### 시간 규칙 (KST)
- DB 의 모든 시각은 `timestamptz`(UTC). "날짜"는 **서버가 Asia/Seoul 기준**으로 판단한다.
- `meals.local_date`, `workout_sessions.local_date`, `money.records.local_date` 는 서버가 계산해 저장하고,
  DB `CHECK (local_date = (시각 AT TIME ZONE 'Asia/Seoul')::date)` 로도 보장한다.
- `GET /api/time` 이 오늘 KST 날짜를 제공하고, 프론트는 기기 시계 대신 서버 시각과의 차이를 보정해 쓴다.
- 모든 쓰기 API 는 본인 데이터 여부와 `local_date ≤ 오늘(KST)` 를 검증한다 (미래 → 403).

### 가계부
- 금액은 **원 단위 정수**(`bigint`). 부동소수점을 쓰지 않고, 합계는 SQL 에서 정수로 더한다.
- 카테고리의 종류(수입/지출)와 기록의 종류가 같아야 한다. 서버가 검증하고, 복합 FK 로 DB 도 보장한다.
- 카테고리 삭제는 soft delete 다. 지난 기록에는 이름과 색이 그대로 보인다.
- 이번 달을 볼 때의 "전월 대비"는 전월 같은 일자까지와 비교한다.

### 서버 업데이트 (pm2 로 띄운 서버)
- 새 버전을 올릴 때: `cd ~/diet && git pull --ff-only origin main && bash deploy/update.sh`
- 스크립트가 DB 백업 → 백엔드 빌드·DB 구조 반영·재시작 → 화면 빌드·복사 → Nginx 설정 → 확인까지 한다. 실패하면 그 자리에서 멈추고, 여러 번 실행해도 된다.
- 긴 명령을 터미널에 붙여 넣지 않는다 (붙여 넣은 글이 중간에 끊겨 일부만 실행된 일이 있었다).
- DB 백업은 서버 홈의 `jjanfit-backup.sql` 파일 하나다. 업데이트할 때마다 새 백업으로 바꾼다(쌓이지 않는다). 백업에 실패하면 이전 파일을 그대로 두고 멈춘다.

### 관리자 화면과 가입 승인
- 관리자 로그인은 `/adminLogin`, 관리자 화면은 `/admin` (로그인하지 않고 `/admin` 에 오면 `/adminLogin` 으로 간다). 일반 로그인(`/login`)과 주소도 API 도 다르다. 관리자 계정은 `backend/.env` 의 `ADMIN_EMAIL`, `ADMIN_PASSWORD_HASH` 로만 정한다(비밀번호 자체는 적지 않는다).
  해시 만들기: `cd backend && npm run admin:hash` (운영 서버: `npm run -s admin:hash:prod`) → 나온 한 줄을 `ADMIN_PASSWORD_HASH=` 뒤에 넣고 백엔드를 다시 시작한다.
- 가입한 계정(활성 / 승인 대기), 서버의 저장 공간·메모리, DB 크기, AI 사용량을 보고, 가입 승인·계정 삭제·기록만 지우기를 한다.
- 가입 승인(`SIGNUP_REQUIRES_APPROVAL`, 기본 `true`): 새로 가입한 계정은 "승인 대기"가 되고, 관리자가 관리자 화면에서 "활성"을 눌러야 로그인할 수 있다.

### 음식 영양성분 자료
- 음식 사진의 100g당 영양값과 프랜차이즈 메뉴의 값은 식약처 "식품영양성분DB정보" API(공공데이터포털)에서 받은 자료에서 찾아 넣는다. 저장소에는 자료 파일이 없다.
- `backend/.env` 에 `MFDS_FOOD_API_KEY`(공공데이터포털에서 활용신청한 일반 인증키)를 넣으면, 서버가 켤 때 음식 3천여 개와 프랜차이즈 메뉴 1만 5천여 개를 받아 `backend/data/cache/food-data.json` 에 두고 7일마다 다시 받는다(1~7분).
- 미리 받아 두려면: `cd backend && npm run food:sync` (운영 서버: `npm run food:sync:prod`). 배포 스크립트(`deploy/update.sh`)가 다시 켜기 전에 받는다.
- 이름으로 찾기("이 이름으로 영양값 찾기")는 받아 둔 자료에 없으면 같은 API 에서 제품(가공식품)을 찾는다.
- `FOOD_DB_LOOKUP=false` 로 끄면 AI 추정값만 쓴다.

### 운동
- 카테고리 > 종목 > 세션(종목 1회 수행) > 세트. 종목의 측정 방식(무게×횟수 / 횟수 / 시간)이 세트에 적는 값을 정한다.
- 세션이 하나라도 생기면 그날의 운동 여부(`daily_logs.exercised`)를 자동으로 켠다. 그날의 세션을 모두 지우면 다시 끈다.
- 주간 칼로리 조정의 AI 입력에 주간 운동 요약(세트를 기록한 날 수, 총 세트 수)이 들어간다.

### 영양 계산
- DB 에 100g당 매크로와 섭취 g 을 저장하고, 섭취 매크로·kcal 은 **GENERATED 컬럼**으로 자동 계산한다.
  `kcal = 탄×4 + 단×4 + 지×9` (소수 첫째 자리). g 을 바꾸면 즉시 재계산된다.
- 앱(서버/프론트) 계산도 0.1 단위 정수 연산으로 DB 반올림과 **완전히 같은 값**을 낸다.
- g 이 없는 항목은 "g 입력 필요" 표시 + 일일 합계에서 제외(제외 개수 표시).

### 인증
- 비밀번호: 사용자별 16바이트 salt + **PBKDF2-HMAC-SHA256 600,000회**, 상수시간 비교, 반복수 상향 시 로그인 때 자동 재해시.
- Access Token: JWT 15분, payload 는 `userId`, `tokenVersion` 만. 매 요청 tokenVersion 확인.
- Refresh Token: 랜덤 불투명 토큰 30일, DB 엔 SHA-256 해시만. httpOnly + Secure + SameSite=Strict 쿠키(`/api/auth` 경로 한정).
  사용할 때마다 rotation, **폐기된 토큰 재사용 시 같은 family 전체 폐기**. 탭 여러 개는 Web Locks 로 refresh 직렬화.
- 로그인 5회 연속 실패 → 15분 잠금 + IP 레이트 리밋.
- 비밀번호 찾기: 계정 존재 여부와 무관하게 같은 응답, 임시 비밀번호(14자, 30분, 1회용, 이메일당 1시간 3회),
  임시 비밀번호 로그인 시 **비밀번호 변경 전용 제한 토큰**만 발급.
- 회원 탈퇴는 가계부·운동·식단·체중 기록을 모두 삭제하고, `users` 행은 이메일·닉네임·비밀번호를 무작위 값으로 덮어쓴 뒤 `deleted_at` 만 남긴다.

### 사진 처리 (임시 저장 → 결과만 저장 → 파기)
```
[휴대폰] 앱 내 카메라(무음) 또는 앨범 → 1024px/JPEG 0.8 리사이즈 (메모리에서만)
   │ POST /api/meals/analyze  (multipart, 사진 1~2장 · 장당 2MB. 앨범에서는 2장까지, 촬영은 1장)
[서버] 작업 접수 → 이미지를 작업별 랜덤 키로 AES-256-GCM 암호화해 임시 디렉터리에 저장 (키는 메모리에만)
   │ 워커가 분석 (모델이 붐비면 대체 모델로. 그래도 안 되면 재업로드 없이 대기열에서 2분 반 동안 재시도)
   │   음식 사진은 네 단계: ① 사진에 실제로 보이는 음식 찾기 ② 사진을 다시 보고 정말 있는지·종류·양 확인 ③ 식약처 자료에서 영양값 찾기 ④ 찾은 값을 사진에서 본 것과 다시 견주기
   │ 영양성분을 읽었으면: 서버 검산 + 다른 모델(OpenRouter 의 무료 모델)이 읽은 값과 대조
   │   └ 값이 갈리면 상태 needs_closeup → 앱이 원본에서 표 영역만 잘라 POST …/analyze/:jobId/closeup (한 번)
   ▼ 끝나면(성공/실패/취소/만료) ① 파일 0 덮어쓰기+삭제, 키 폐기 ② 분석 결과(JSON)만 DB 저장
[DB] food_analysis_jobs: 결과·상태·이미지 지문(SHA-256)만. CHECK 로 "끝난 작업은 image_purged_at 필수"
     결과는 식사로 저장하는 순간 비운다 (저장하지 않은 결과는 24시간 뒤)
```
- 영양성분(제품 뒷면의 표, 키오스크·앱 화면, 메뉴별 칼로리 목록)은 적힌 숫자를 그대로 쓴다. g 이 적혀 있지 않으면 `1회 제공량 × 1` 처럼 제공량 단위로 기록한다.
- 음식 사진의 분석에는 그 사진과 음식 자료만 쓴다. 그 사용자가 전에 기록한 음식·양은 쓰지 않는다 (직접 이름을 적어 찾을 때만 쓴다).
- 프롬프트·검증 순서를 고쳤으면 `cd backend && npm run eval` 로 평가 세트(`backend/eval`)를 돌려 본다 (실제 모델을 부른다). `npm run eval -- --free` 는 유료 모델을 건너뛰고 무료 Gemini 만으로 돌린다.
- 음식 사진은 `npm run bench -- --dir <폴더> --free` 로 잰다(정답이 붙은 사진: 이름, 지어낸 음식, 양). 사진 자료는 저장소 밖의 폴더에 둔다 — 저장소나 OneDrive 안의 폴더는 실행을 거절한다.
- 보관 시간(기본 300초)을 넘긴 이미지는 강제 파기, 서버 재시작 시 남은 파일도 정리.
- 같은 사진을 10분 안에 다시 올리면 기존 결과를 재사용(AI 호출 없음).
- 이미지는 로그·DB·브라우저 저장소 어디에도 남지 않는다.
- 휴대폰 기본 카메라 앱은 셔터음·갤러리 저장을 웹에서 끌 수 없어서, `getUserMedia` 로 카메라 영상의 현재 프레임을 canvas 로 복사한다.

### Gemini 키 풀
`GEMINI_API_KEYS=k1,k2,k3`

| 기능 | 내용 |
|---|---|
| 부하 분산 | 동시 요청 수 → 분당 토큰(TPM) 사용률 → 분당 요청(RPM) 사용률 → 일일 사용률 → 평균 지연 → round-robin 순으로 키 선택 |
| TPM 예산 | 요청마다 입력 토큰을 추정해 **예약**하고 응답의 실제 `promptTokenCount` 로 정산 |
| 한도 학습 | 한도를 모르면(0) 429 응답으로 RPM/TPM 한도를 학습해 이후 선제적으로 피함 |
| 429 구분 | `PerDay` → 다음 쿼터 리셋(태평양시 자정)까지 제외 / 토큰·분당 → `retryDelay` 만큼 쿨다운 |
| failover | 429·5xx·잘못된 키·네트워크 끊김 → **즉시 다른 키로** 재요청 |
| 끊김 방지 | 스트리밍으로 받아 15초 무응답·`finishReason` 없는 종료·깨진 JSON 을 감지하면 다른 키로 처음부터 재요청 |
| hedging | 사용자 요청이 8초 안에 첫 데이터가 없으면 다른 키로 병렬 요청 (일일 예산이 충분할 때만) |
| 대기열 | 키가 모두 바쁘면 공정한 대기열(사용자 요청 우선)에서 대기 |
| 영속화 | 키별(SHA-256 지문) 일일 사용량을 `gemini_key_usage` 에 저장. 키 원문은 로그/DB 에 남지 않음 |

키 풀의 동시성·대기열과 분석 작업의 이미지 암호화 키는 **프로세스 메모리**에 있다. 그래서 백엔드는 단일 프로세스로만 실행한다.

> **주의**
> - 무료 티어 한도는 **API 키가 아니라 Google Cloud 프로젝트 단위**다. 같은 프로젝트의 키를 여러 개 넣어도 한도는 늘지 않는다.
> - 여러 프로젝트/계정으로 무료 한도를 넘겨 쓰는 것은 Google API 약관의 사용량 제한 우회 금지 조항에 걸릴 수 있다.
> - **무료 티어로 보낸 이미지·프롬프트는 Google 의 제품 개선에 쓰일 수 있다. 실제 사용자 사진을 다루는 서비스라면 유료 티어 키 사용을 검토한다.**
> - **코치(목표 칼로리 추천, 끼니 피드백, 주간 조정)는 키를 따로 쓴다**: `GEMINI_COACH_API_KEYS`. 같은 모델을 추론 수준 `high` 로 부른다
>   (`GEMINI_COACH_MODEL`, `GEMINI_COACH_THINKING_LEVEL`). 프롬프트는 `backend/prompts/coach_persona.md` + 일별 파일(`coach_target`, `coach_meal`, `coach_workout`, `weekly_adjustment`)이다.
> - 음식 사진은 `gemini-3.8-flash`(`GEMINI_PHOTO_MODEL`)가 먼저 읽고 `gemini-3.5-flash-lite`(`GEMINI_MODEL`)가 예비 답을 준비한다. 추론 수준은 둘 다 `medium`(`GEMINI_PHOTO_THINKING_LEVEL`).
>   3.8 의 답을 `GEMINI_PHOTO_WAIT_MS` 까지 기다리고, 늦거나 혼잡(503)하거나 모든 키의 하루 한도(무료: 키 하나에 20번)가 찼으면 예비 답을 쓴다. 글자만 보내는 요청은 처음부터 기본 모델이다.
> - **가계부 사진 읽기는 전용 키를 쓴다**: `GEMINI_MONEY_API_KEYS`. 비어 있으면 이 기능만 꺼진다. `gemini-3.5-flash` 와 대조 모델이 같은 사진을 따로 읽고 서버가 금액을 맞춰 본다. 글자가 또렷하고 먼저 끝난 둘이 같으면 바로 확정하고, 흐리면 검산까지 맞아야 확정한다(`docs/DECISIONS.md` 41·44번).

### 주간 칼로리 조정 안전장치 (AI 결과보다 우선)
매주 월요일 00:05 KST 에 지난 2주 데이터를 보고 이번 주 목표를 정한다(`ENABLE_SCHEDULER=true` 면 서버가 직접 실행).
1. 1회 조정 폭 ±250kcal 로 자름
2. 최소 목표: 여성 1,200 / 남성 1,500kcal 이상, 그리고 BMR 이상 (최소값이 폭 제한보다 우선)
3. 지난주 기록 누락 3일 이상 → ±100kcal 이내
4. AI 실패 → 조정 0, 사유 기록 / 탄단지 비율이 유효하지 않으면 기존 비율 유지
5. 사용자는 이번 주 조정을 되돌릴 수 있음

---

## 5. 디자인

- 토큰은 `frontend/src/design/tokens.css`. 현재 공간에 따라 `--color-accent` 가 짠(초록)·핏(주황)으로 바뀌어, 같은 컴포넌트가 공간 색을 따른다.
- 숫자(금액, kcal)는 좁은 폭의 숫자 글꼴 + `tabular-nums`. 금액 표기는 이전 짠핏의 `fmtKRW` 규칙을 따른다.
- 수입·지출은 색만으로 구분하지 않는다: `+` / `−` 부호를 함께 쓴다.
- 터치 영역은 44px 이상이고, 360·390·430px 폭의 모든 화면에서 가로 넘침이 없다(브라우저 자동화로 화면마다 측정해 확인했다).
- 차트는 SVG 로 직접 그렸고, 차트마다 "표로 보기"가 있다.
- 밝게 / 어둡게 / 기기 설정 따르기. 선택은 기기에만 저장한다.

---

## 6. 운영

배포·백업·복구의 전체 절차는 **[docs/DEPLOY.md](docs/DEPLOY.md)** 에 있다. 요약:

- Google Cloud 무료 등급의 서버 한 대(**e2-micro**: 메모리 1GB, 표준 영구 디스크 30GB, 아웃바운드 월 1GB)에
  Nginx + 백엔드(단일 프로세스) + PostgreSQL 16 을 함께 올린다. 관리형 DB(Cloud SQL)는 쓰지 않는다. 대상 규모는 사용자 1~5명.
- PostgreSQL 은 메모리 1GB 에 맞춘 `deploy/postgres/jjanfit.conf` 로 돌리고, localhost 만 듣는다. 5432 는 밖으로 열지 않는다.
- 스키마 변경은 DDL 파일을 고친 뒤 `node dist/scripts/initDb.js` 를 다시 실행한다. 서버가 한 대라 맞춰야 할 다른 DB 가 없다.
- 백업은 매일 04:00 KST, 로컬과 Cloud Storage 버킷에 각각 **최신 7개**.

> **로컬 덤프는 DB 와 같은 디스크에 있다. 버킷(원격 사본)을 만들지 않으면 VM 이나 디스크를 잃을 때 백업도 함께 잃는다.**
> 실시간 복제본은 없다. 사고가 나면 마지막 덤프 이후, 최대 하루치 기록을 잃는다. 보관 개수는 `KEEP` 으로 조정한다.

- 1GB 로 제한한 컨테이너에서 전체 구성을 돌려 보면 메모리는 100MB 안팎을 쓰고, 5명 동시 사용에서 오류가 없었다(`docs/DEPLOY.md` 10·12장).
- Load Balancer, 다중 백엔드 인스턴스, cluster 모드는 쓰지 않는다. 확장이 필요해질 때의 순서는 `docs/OPEN_QUESTIONS.md` 에 있다.

실제 서버 배포(과금 0 확인, HTTPS, 휴대폰 PWA 설치·카메라, 재부팅 후 자동 시작)와 Cloud Storage 인증, 모니터 알림은 아직 서버에서 확인하지 않았다.
로컬에서 확인한 범위는 `docs/DEPLOY.md` 12장에 적혀 있다.
