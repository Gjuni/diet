# 설계 결정 기록

통합 명세와 다르게 했거나, 명세가 정하지 않아 직접 정한 것을 적는다.
기존 diet 코드의 규칙과 명세가 부딪히면 기존 코드를 따랐다(명세 0장 규칙 3).

## 1. 저장소

| 결정 | 이유 |
|---|---|
| 새 `jjanfit/` 저장소를 만들지 않고 **`diet` 저장소를 그대로 모노레포로** 쓴다. `backend/` 는 제자리에서 확장, `frontend/` 는 제자리에서 새로 작성, `docs/` `deploy/` 를 추가했다. | 작업 중에 "diet 폴더를 고도화하라"는 지시가 있었다. 이전 프론트 화면은 Git 이력(첫 커밋)에 남아 있다. |
| 패키지 이름은 `jjanfit-backend`, `jjanfit-frontend`. | 서비스 이름과 맞춘다. |
| Refresh 쿠키 이름(`diet_rt`)과 JWT 키 파생 문자열(`diet/access-token/v1`)은 그대로 둔다. | 인증 동작을 그대로 유지한다는 규칙. 바꾸면 발급된 세션이 모두 끊긴다. |
| 메일 제목의 서비스 이름만 `[짠핏]` 으로 바꿨다. | 사용자에게 보이는 이름. |

## 2. JJan-Fit BackEnd(Python) 분석

FastAPI + MySQL 8 + SQLAlchemy. 구현된 것은 회원가입·로그인(bcrypt, 만료 있는 JWT 하나)과 체중 생성·조회·삭제뿐이고,
수입·지출·운동은 모델만 있다. 프론트와 연결된 적이 없다.

**이식한 로직은 없다.**

- 인증은 diet 쪽이 더 강하다(PBKDF2 60만 회, Refresh rotation·재사용 탐지, 로그인 잠금). 그대로 쓴다.
- 체중은 diet 의 `daily_logs`(하루 1행)가 이미 맡는다. Python 쪽은 하루에 여러 행을 허용하는 다른 모델이다.
- "남의 리소스는 404 로 취급(존재를 드러내지 않음)" 원칙은 diet 와 같아서 새 API 에도 그대로 적용했다.
- 지출의 "카테고리 이름 박제" 방식 대신, 카테고리를 soft delete 하고 기록이 계속 참조하게 했다(명세 5.1).

Python 런타임은 최종 구성에 없다.

## 3. PK 점검 (논리 복제 요건)

기존 diet 테이블 12개는 모두 PK 가 있다. 추가한 것은 없다.

`users` `user_profiles`(PK = user_id) `refresh_tokens` `password_resets` `food_analysis_jobs` `meals` `meal_items`
`daily_logs` `weekly_calorie_adjustments` `ai_usage_logs` `gemini_key_usage` — 모두 `uuid PRIMARY KEY`.

`test/schema.test.ts` 가 "public·money 스키마에 PK 없는 테이블이 없다"를 검사한다.

## 4. DB

| 결정 | 이유 |
|---|---|
| 새 테이블의 PK 는 명세대로 `bigserial`, 기존 테이블은 UUID 그대로. `user_id` 는 `users.id` 를 따라 `uuid`. | 명세의 복구 절차(시퀀스 보정)가 bigserial 을 전제로 한다. |
| `money_enabled` 는 `users` 에 둔다. | 프로필(`user_profiles`)은 가입 직후에 없을 수 있다. 설정은 항상 있어야 한다. |
| 소유권과 종류를 **복합 FK** 로 DB 가 보장한다. `money.records(category_id, user_id, kind) → money.categories(id, user_id, kind)`, `exercises(category_id, user_id) → workout_categories(id, user_id)`, `workout_sessions(exercise_id, user_id) → exercises(id, user_id)`. | 서버 검증이 빠져도 "남의 카테고리를 가리키는 기록"이나 "지출 기록에 수입 카테고리"가 저장되지 않는다. diet 의 "DB 가 마지막 방어선" 방식. |
| 금액 상한은 1,000억 원(`amount <= 100000000000`). | 합계가 JS 의 안전한 정수 범위(2^53)를 넘지 않게 한다. 합계는 SQL 에서 `bigint` 로 더한다. |
| 운동 카테고리에는 색 컬럼을 두지 않았다(명세 표와 같음). | 이전 짠핏의 카테고리 색은 가져오지 않는다. 새 디자인은 공간 색 하나를 쓴다. |
| 운동 카테고리를 지우면 그 아래 종목도 함께 soft delete 한다. | 카테고리 없는 종목이 목록에서 떠돌지 않게. 지난 세션은 남는다. |
| 기록이 있는 종목은 `measure` 를 바꿀 수 없다(409 `MEASURE_LOCKED`). | 이미 적은 세트의 뜻이 바뀐다. |
| DDL 은 `db/schema.sql`, `db/money.sql`. 시드는 SQL 파일이 아니라 `src/services/defaults.ts`. | 복제본에는 DDL 파일만 적용한다. 기본 카테고리는 가입 트랜잭션에서 만들고, 통합 전에 가입한 사용자는 `db:init` 의 시드 단계가 채운다. |
| `npm run db:init` = DDL + 시드. `-- --ddl-only`, `-- --seed-only` 로 나눠 실행할 수 있다. | 복제본·마이그레이션에서 단계를 나눠 쓴다. |
| 시드는 "카테고리가 하나도 없는(지운 것 포함) 사용자"에게만 넣는다. | 사용자가 기본 카테고리를 모두 지웠는데 다시 생기는 일이 없게. |

## 5. API

| 결정 | 이유 |
|---|---|
| 새 API 의 JSON 필드도 **snake_case**. 명세의 `moneyEnabled` → `money_enabled`, `exerciseId` → `exercise_id`. | 기존 API 전체가 snake_case 다. 한 클라이언트가 두 규칙을 섞어 쓰지 않게 기존 규칙을 따랐다. |
| `GET /api/me` 응답에 `settings: { money_enabled }` 를 더했다. | 기존 필드는 그대로이고 추가만 했다. |
| 가계부 기록의 시각은 `occurred_at`(오프셋 포함 ISO 시각)으로 받고, KST 날짜는 서버가 계산한다. | `POST /api/meals` 의 `eaten_at` 과 같은 방식. |
| 운동 세션은 명세대로 `date`(+ 선택 `time`)로 받는다. `time` 이 없으면 오늘은 현재 시각, 지난 날짜는 12:00. | 명세의 `{ exerciseId, date, sets[] }` 형태를 유지하면서 시각도 남긴다. |
| `GET /api/money/records` 는 `q` 만 보내면 전체 기간에서 찾는다. `month` 와 함께 보내면 그 달 안에서만. 검색 대상은 메모·카테고리 이름·금액(숫자). | 검색은 "언제였는지 모를 때" 쓴다. 한 달 안에서만 찾으면 쓸모가 적다. |
| `GET /api/money/calendar` 는 전월 전체(`prev`)와 함께, 이번 달을 볼 때는 전월 같은 일자까지의 합계(`prev_same_period`)를 준다. | 월 중간에 전월 전체와 비교하면 늘 "덜 썼다"로 나온다. |
| `GET /api/money/stats` 의 구간: 1주·1개월 = 일, 3개월 = 주(월요일 시작), 1년 = 월. "잔액 추이"는 기간 첫날부터 쌓은 (수입 − 지출). | 이전 짠핏의 차트와 같은 정의(기간 안에서만 누적). |
| 운동일 수(`workout_days`)는 세션이 있는 날의 수. 체크만 한 날(`daily_logs.exercised`)은 기존 `exercise_count` 가 센다. | 둘은 뜻이 다르다. 주간 조정 입력에는 둘 다 들어간다. |
| 2MB 본문 제한은 `/api/import` 에만 적용한다(다른 API 는 기존 200kb). | 명세 5.2. |
| 가계부 공간을 꺼도 `/api/money/*` 는 동작한다. 홈 요약에서만 빠진다. | 끄는 것은 진입점을 숨기는 것이고, 기록은 지우지 않는다. |

## 6. 가져오기 (`jjanfit.v2` → 서버)

| jjanfit.v2 | 서버 |
|---|---|
| `incomeTypes[]`, `expenseTypes[]` (`{ id, name }`) | `money.categories` (kind, name). 이름이 같은 기존 카테고리는 다시 만들지 않고 그대로 쓴다. 색은 팔레트에서 배정. |
| `records[]` 중 `kind: income \| expense` (`{ date, time, typeId, amount }`) | `money.records`. `typeId` → 카테고리, `date + time` → `occurred_at`(KST). `time` 이 없으면 12:00. |
| `workoutCats[]` (`{ id, name, color, exercises[{ id, name }] }`) | `workout_categories`, `exercises`(measure = `weight_reps`). 이름으로 재사용. `color` 는 가져오지 않는다. |
| `records[]` 중 `kind: workout` (`{ date, time, exerciseId, sets[{ w, r }] }`) | `workout_sessions` + `workout_sets` (`w` → `weight_kg`, `r` → `reps`). 세션이 생긴 날은 운동 여부를 켠다. |
| `weights` (`{ 'YYYY-MM-DD': kg }`) | `daily_logs.weight_kg` (소수 첫째 자리). 그날 체중이 이미 있으면 기존 값을 둔다. |
| `settings` (`incomeColor`, `expenseColor`, `theme`) | 가져오지 않는다. 테마는 기기 설정이다. |

- 삭제된 종류·종목을 가리키는 기록은 버리지 않고 `미분류` 카테고리(운동은 `미분류 > 기타 운동`)로 모은다.
- 건너뛰는 것: 미래 날짜, 금액이 0 이하·상한 초과, 없는 날짜, 유효한 세트가 없는 운동, 20~300kg 밖의 체중.
- **중복 방지는 두 겹이다.** ① 같은 payload(SHA-256)는 `legacy_imports` 로 걸러 아무것도 쓰지 않는다(명세).
  ② payload 가 조금 달라져도 서버에 이미 있는 것과 완전히 같은 기록은 건너뛴다. payload 안에 같은 기록이 N건이면
  서버에 있는 건수를 뺀 만큼만 넣는다. → "기록 몇 건을 더한 뒤 다시 가져오기"를 해도 전부 두 번 들어가지 않는다.
- 해시는 데이터 부분(`incomeTypes` `expenseTypes` `workoutCats` `records` `weights`)만, 키 순서와 무관하게 계산한다.
  테마만 바뀐 payload 는 같은 것으로 본다.
- 전체가 한 트랜잭션이다. 중간에 실패하면 아무것도 남지 않는다.

## 7. 주간 칼로리 조정

`buildWeeklyInput` 의 주별 요약에 `workout_days`(세트를 기록한 날 수), `workout_sets`(총 세트 수)를,
일별 기록에 `workout_sets` 를 더했다. `prompts/weekly_adjustment.md` 에 입력 설명과
"운동 요약은 참고 자료이며, 이 때문에 조정 폭·최소 칼로리 규칙을 넘지 않는다"를 적었다.
서버 안전장치(`adjustmentGuard.ts`)는 손대지 않았다. AI 결과보다 항상 우선한다.

## 8. 테스트와 로컬 개발용 DB

| 결정 | 이유 |
|---|---|
| DB 가 필요한 테스트는 **PGlite**(프로세스 안에서 도는 PostgreSQL)로 돌린다. `npm test` 만으로 제약·GENERATED 컬럼·트랜잭션까지 검증된다. | 기존 테스트는 DB 없이 도는 단위 테스트였다. 새 완료 기준(KST CHECK, PK, 소유권, 합계)은 실제 SQL 이 있어야 검증된다. 외부 서버 없이 어디서나 돈다. |
| `DATABASE_URL=pglite://.pglite` 이면 PostgreSQL 설치 없이 백엔드가 뜬다(개발 전용). 운영(`NODE_ENV=production`)에서는 거부한다. | 이 저장소를 받은 PC 에 PostgreSQL 이 없어도 `npm run dev` 가 된다. PGlite 는 devDependency 라 운영 설치에는 들어가지 않는다. |
| PGlite 는 PostgreSQL 19 기반이고 운영은 16 이다. SQL 은 13 이상에서 공통인 문법만 쓴다. `TEST_DATABASE_URL` 을 주면 같은 테스트가 실제 PostgreSQL 서버에서 돈다. | 버전 차이를 확인할 수단이 필요하다. 테스트 173개를 PostgreSQL 16.15 에서도 돌려 통과했고, 배포 스크립트(복제·백업·복구)는 Ubuntu 24.04 + PostgreSQL 16 컨테이너로 따로 검증했다(DEPLOY.md 13장). |

## 9. 프론트엔드

| 결정 | 이유 |
|---|---|
| 하단 탭의 입력 버튼을 두 공간에서 **같은 자리(세 번째 칸)** 에 둔다. 짠: 달력 / 내역 / ＋ / 통계(명세와 같음). 핏: 달력 / 운동 / 식단 촬영 / 통계(명세의 둘째·셋째 순서를 바꿈). | 공간을 오갈 때 입력 버튼의 자리가 바뀌면 손이 헷갈린다. |
| 대표색 면 위의 글자는 흰색이 아니라 잉크색(`#1A1D21`). | 흰 글자는 초록 위 3.3:1, 주황 위 2.8:1 로 대비 기준(4.5:1)에 못 미친다. 잉크색은 5.1:1, 6.1:1. |
| 글자용 색 토큰 `--color-*-ink` 를 추가했다(짠 `#0E7A4E`, 핏 `#A8490C`, 수입 `#1D5FD1`, 지출 `#C9292F`). 명세 토큰 값은 그대로다. | 명세의 대표색은 면·표식에 쓰고, 작은 글자에는 같은 색상의 진한 단계를 쓴다. `npm run check:contrast` 가 검사한다. |
| 글꼴은 IBM Plex Sans KR(본문) + IBM Plex Sans Condensed(금액·kcal 숫자). 직접 서빙하고 외부 CDN 을 쓰지 않는다. | 숫자가 주인공인 앱이라 숫자에 좁은 폭을 썼다. 9자리 금액도 360px 화면 한 줄에 들어간다. PWA 는 오프라인 셸과 CSP 때문에 자체 서빙이 맞다. |
| 차트는 SVG 로 직접 구현하고 `recharts` 를 뺐다. | 명세가 직접 구현을 기본으로 했다. 번들이 줄고, 차트마다 "표로 보기"를 붙일 수 있다. |
| 카테고리 색은 6색 팔레트(`#F47230 #00B894 #F2A600 #EE7FAC #008A17 #6A4CE2`). 파랑·빨강은 수입·지출 표시에 쓰이므로 뺐다. | 이웃한 조각이 색각 이상에서도 구분되는 순서로 검증한 색이다. |
| 도넛은 조각 6개까지. 그 이상은 큰 5개 + "기타 N개". | 조각이 많으면 비교할 수 없다. 값은 옆 목록에 글자로 모두 적는다. |
| 삭제 확인은 브라우저 `confirm()` 대신 "한 번 더 누르면 삭제" 버튼. | 기본 대화상자는 PWA 에서 어색하고 화면을 막는다. |
| 라우트: `/password/forgot`, `/password/reset`(임시 비밀번호 로그인 뒤), `/password/change`. 메일 본문의 링크도 맞췄다. | 명세의 `/password/*`. |
| `index.html` 의 인라인 스크립트를 `public/theme.js` 로 옮겼다. | Nginx 의 CSP(`script-src 'self'`)를 지키기 위해. |
| 프로필 설정(`/setup`)은 diet 처럼 가입 직후 필수다. | 명세의 "인증은 diet 흐름 유지". 대안은 OPEN_QUESTIONS 참고. |

## 10. 배포 스크립트 (명세 초안에서 고친 것)

| 결정 | 이유 |
|---|---|
| `setup_publisher.sql`: `ALTER DEFAULT PRIVILEGES` 에 `FOR ROLE jjanfit_app` 을 더했다. | 기본 권한은 "테이블을 만드는 계정"별로 걸린다. 테이블은 앱 계정이 만들므로, 초안대로면 나중에 추가한 테이블을 `replicator` 가 읽지 못해 초기 복사가 실패한다. |
| `setup_publisher.sql` 은 여러 번 실행할 수 있고, 비밀번호는 `psql -v` 변수로 받는다. | 복구 때 다시 실행한다. 파일에 비밀번호를 적지 않는다. |
| `check_lag.sh`, `backup.sh` 의 지연 쿼리는 `min(...)` 집계로 바꿨다. | 구독이 없거나 적용 프로세스가 죽어도 항상 한 줄(999999)이 나온다. 적용 프로세스가 여러 개여도 값이 하나다. |
| `backup.sh`: 파일명에 초까지 넣는다(`jjanfit_YYYYMMDD_HHMMSS.dump`, 명세는 `HHMM`). 정리는 이름순(= 시간순). | 분 단위 이름은 연달아 실행하면 같은 파일을 덮어쓴다. 겹칠 때만 초를 붙이는 방식은 검증 중에 "방금 만든 덤프가 가장 오래된 것으로 정렬되어 지워지는" 문제가 드러나 버렸다. |
| `backup.sh`: 덤프 뒤에 `chmod 600` 을 직접 한다. | `sudo -u postgres pg_dump` 는 스크립트의 `umask 077` 을 따르지 않아 파일이 664 로 만들어졌다(검증에서 발견). |
| 복제본을 다시 만들 때 원본이 죽어 있으면 `DROP SUBSCRIPTION` 전에 슬롯 연결을 끊는다(`SET (slot_name = NONE)`). | 구독 삭제는 원본의 슬롯을 지우러 접속하는데, 원본이 없으면 실패한다. 명세의 재구성 절차에 없던 경우다. |
| 글꼴을 data URI 로 넣지 않도록 `assetsInlineLimit: 0`. | 운영 구성 점검에서 CSP(`font-src 'self'`)가 인라인된 글꼴 조각을 막는 것을 발견했다. |
| `backup.sh`: 설정은 `/etc/jjanfit/backup.env`, 동시 실행 방지(flock), 빈 덤프 검사를 더했다. | 토큰·주소를 스크립트에 적지 않는다. |
| `migrate.sh` 는 A1 에서 실행하고 Micro 에는 SSH 로 DDL 을 보낸다. **Micro 의 22번 포트를 A1 사설 IP(/32)에도 열어야 한다.** | Micro 의 PostgreSQL 은 localhost 만 듣는다. 명세의 "Micro 인바운드는 관리자 IP 의 22 만"보다 한 줄 넓어진다(사설망 안, 한 대). OPEN_QUESTIONS 4 참고. |
| `migrate.sh add` 는 원본에 `node dist/scripts/initDb.js`(앱 계정)로 적용한다. | 새 테이블의 소유자가 앱 계정이 되어야 백엔드가 쓸 수 있다. |
| 복구 때 `pg_restore` 는 **앱 계정(`jjanfit_app`)으로** 실행한다. | postgres 로 복원하면 테이블 소유자가 postgres 가 되어 백엔드가 읽지 못한다. |
| systemd: `RuntimeDirectory=jjanfit`(700) 아래를 사진 임시 저장소로 쓴다. | `/run` 은 메모리 디스크이고 서비스 사용자만 접근한다. 서비스가 멈추면 지워진다. |
| Nginx: 정적 응답에 CSP 등 보안 헤더, 업로드는 `proxy_request_buffering off`. | 사진을 Nginx 가 디스크 임시 파일로 받지 않게 한다(이미지 미보관 원칙). |
