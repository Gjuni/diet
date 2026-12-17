-- =============================================================================
-- 짠핏 - PostgreSQL 스키마: public (계정 · 식단 · 체중 · 운동)   PostgreSQL 15+ (운영: 16)
--
--  * DDL 만 담는다. 여러 번 실행해도 오류가 나지 않는다 (IF NOT EXISTS / CREATE OR REPLACE).
--    데이터(INSERT)는 이 파일에 넣지 않는다 → 운영 중인 DB 에 다시 실행해도 데이터가 바뀌지 않는다.
--  * 가계부는 db/money.sql (money 스키마). db:init 은 schema.sql → money.sql 순서로 실행한다.
--  * 모든 시각은 timestamptz(UTC 저장), "날짜"는 KST(Asia/Seoul) 기준 date 컬럼.
--  * 모든 테이블에 PRIMARY KEY 가 있다.
--    기존 테이블의 PK 는 UUID(gen_random_uuid()), 통합으로 추가한 테이블은 bigserial.
--  * 이미지 데이터는 어떤 테이블에도 저장하지 않는다.
--    (분석 중에만 서버 임시 디렉터리에 암호화 보관 → 분석 직후 파기, DB 에는 분석 결과만)
--
--  실행 예) psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/schema.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 공통: updated_at 자동 갱신 트리거 함수
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- -----------------------------------------------------------------------------
-- users: 계정
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  email               text        NOT NULL,
  password_hash       bytea       NOT NULL,
  password_salt       bytea       NOT NULL,
  password_algo       text        NOT NULL DEFAULT 'pbkdf2-sha256',
  password_iterations integer     NOT NULL,
  nickname            text        NOT NULL,
  token_version       integer     NOT NULL DEFAULT 0,
  failed_login_count  integer     NOT NULL DEFAULT 0,
  locked_until        timestamptz,
  deleted_at          timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_email_key            UNIQUE (email),
  CONSTRAINT users_email_normalized     CHECK (email = lower(btrim(email))),
  CONSTRAINT users_email_format         CHECK (length(email) BETWEEN 3 AND 254 AND position('@' IN email) > 1),
  CONSTRAINT users_nickname_len         CHECK (char_length(btrim(nickname)) BETWEEN 1 AND 30),
  CONSTRAINT users_password_algo        CHECK (password_algo IN ('pbkdf2-sha256')),
  CONSTRAINT users_password_iterations  CHECK (password_iterations >= 600000),
  CONSTRAINT users_password_salt_len    CHECK (octet_length(password_salt) >= 16),
  CONSTRAINT users_password_hash_len    CHECK (octet_length(password_hash) >= 32),
  CONSTRAINT users_token_version        CHECK (token_version >= 0),
  CONSTRAINT users_failed_login_count   CHECK (failed_login_count >= 0)
);

CREATE OR REPLACE TRIGGER trg_users_updated_at
  BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- 사용자 설정: 가계부(짠) 공간 사용 여부. 프로필(user_profiles)은 가입 직후에는 없을 수 있으므로 users 에 둔다.
ALTER TABLE users ADD COLUMN IF NOT EXISTS money_enabled boolean NOT NULL DEFAULT true;

-- 가입 승인: 새로 가입한 계정은 pending(승인 대기)으로 시작하고, 관리자가 관리자 화면에서 활성으로 바꿔야 로그인할 수 있다.
-- (서버 메모리가 작아 쓰는 사람을 관리자가 정한다) 이미 있던 계정은 active 다.
ALTER TABLE users ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';
ALTER TABLE users ADD COLUMN IF NOT EXISTS approved_at timestamptz;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_status;
ALTER TABLE users ADD CONSTRAINT users_status CHECK (status IN ('active', 'pending'));
-- 추천 코드를 넣는 방식은 쓰지 않는다 (관리자가 버튼으로 승인한다). 잠깐 있던 칸을 지운다.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_approval_code;
ALTER TABLE users DROP COLUMN IF EXISTS approval_code;

-- -----------------------------------------------------------------------------
-- user_profiles: 목표 칼로리 계산용 프로필
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS user_profiles (
  user_id             uuid         PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  sex                 text         NOT NULL,
  birth_date          date         NOT NULL,
  height_cm           numeric(4,1) NOT NULL,
  start_weight_kg     numeric(4,1) NOT NULL,
  goal_weight_kg      numeric(4,1) NOT NULL,
  activity_level      text         NOT NULL,
  goal_type           text         NOT NULL,
  target_kcal         integer      NOT NULL,
  target_carbs_pct    smallint     NOT NULL DEFAULT 40,
  target_protein_pct  smallint     NOT NULL DEFAULT 30,
  target_fat_pct      smallint     NOT NULL DEFAULT 30,
  created_at          timestamptz  NOT NULL DEFAULT now(),
  updated_at          timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT user_profiles_sex            CHECK (sex IN ('male', 'female')),
  CONSTRAINT user_profiles_birth_date     CHECK (birth_date >= DATE '1900-01-01'),
  CONSTRAINT user_profiles_height         CHECK (height_cm BETWEEN 100 AND 250),
  CONSTRAINT user_profiles_start_weight   CHECK (start_weight_kg BETWEEN 20 AND 300),
  CONSTRAINT user_profiles_goal_weight    CHECK (goal_weight_kg BETWEEN 20 AND 300),
  CONSTRAINT user_profiles_activity_level CHECK (activity_level IN ('sedentary', 'light', 'moderate', 'active', 'very_active')),
  CONSTRAINT user_profiles_goal_type      CHECK (goal_type IN ('lose', 'maintain', 'gain')),
  CONSTRAINT user_profiles_target_kcal    CHECK (target_kcal BETWEEN 800 AND 6000),
  CONSTRAINT user_profiles_carbs_pct      CHECK (target_carbs_pct BETWEEN 5 AND 80),
  CONSTRAINT user_profiles_protein_pct    CHECK (target_protein_pct BETWEEN 5 AND 80),
  CONSTRAINT user_profiles_fat_pct        CHECK (target_fat_pct BETWEEN 5 AND 80),
  CONSTRAINT user_profiles_macro_sum      CHECK (target_carbs_pct + target_protein_pct + target_fat_pct = 100)
);

CREATE OR REPLACE TRIGGER trg_user_profiles_updated_at
  BEFORE UPDATE ON user_profiles FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- 목표 칼로리는 사용자가 직접 정한다. 아래 값은 그 계획과, 공식 대신 쓸 사용자 측정값이다.
--   weekly_reduction_kcal : 매주 월요일 하루 목표에서 줄일 폭 (0 = 줄이지 않음). 실제 적용 폭은 코치(AI)가 이 값 이내에서 정한다.
--   bmr_kcal_input        : 사용자가 입력한 기초대사량 (NULL = Mifflin-St Jeor 공식)
--   tdee_kcal_input       : 사용자가 입력한 활동대사량 = 하루 총 소비 칼로리 (NULL = 기초대사량 × 활동 계수)
ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS weekly_reduction_kcal integer NOT NULL DEFAULT 0;
ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS bmr_kcal_input integer;
ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS tdee_kcal_input integer;
ALTER TABLE user_profiles DROP CONSTRAINT IF EXISTS user_profiles_weekly_reduction;
ALTER TABLE user_profiles ADD CONSTRAINT user_profiles_weekly_reduction CHECK (weekly_reduction_kcal BETWEEN 0 AND 250);
ALTER TABLE user_profiles DROP CONSTRAINT IF EXISTS user_profiles_bmr_input;
ALTER TABLE user_profiles ADD CONSTRAINT user_profiles_bmr_input CHECK (bmr_kcal_input IS NULL OR bmr_kcal_input BETWEEN 500 AND 5000);
ALTER TABLE user_profiles DROP CONSTRAINT IF EXISTS user_profiles_tdee_input;
ALTER TABLE user_profiles ADD CONSTRAINT user_profiles_tdee_input CHECK (tdee_kcal_input IS NULL OR tdee_kcal_input BETWEEN 500 AND 9000);
ALTER TABLE user_profiles DROP CONSTRAINT IF EXISTS user_profiles_tdee_ge_bmr;
ALTER TABLE user_profiles ADD CONSTRAINT user_profiles_tdee_ge_bmr
  CHECK (bmr_kcal_input IS NULL OR tdee_kcal_input IS NULL OR tdee_kcal_input >= bmr_kcal_input);

-- -----------------------------------------------------------------------------
-- refresh_tokens: 불투명 refresh token (원문 X, SHA-256 hex 해시만 저장)
--   family_id = 하나의 로그인 세션(기기). rotation 시 같은 family 로 이어진다.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS refresh_tokens (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash      text        NOT NULL,
  family_id       uuid        NOT NULL,
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz,
  revoked_reason  text,
  replaced_by     uuid        REFERENCES refresh_tokens(id) ON DELETE SET NULL,
  user_agent      text,
  ip              inet,
  last_used_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT refresh_tokens_token_hash_key UNIQUE (token_hash),
  CONSTRAINT refresh_tokens_hash_format    CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT refresh_tokens_user_agent_len CHECK (user_agent IS NULL OR char_length(user_agent) <= 512),
  CONSTRAINT refresh_tokens_revoked_reason CHECK (
    revoked_reason IS NULL OR revoked_reason IN
      ('rotated', 'logout', 'logout_all', 'reuse_detected', 'password_changed', 'account_deleted')),
  CONSTRAINT refresh_tokens_revoked_pair   CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL)),
  CONSTRAINT refresh_tokens_expiry         CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS refresh_tokens_user_active_idx ON refresh_tokens (user_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS refresh_tokens_family_idx      ON refresh_tokens (family_id);
CREATE INDEX IF NOT EXISTS refresh_tokens_expires_idx     ON refresh_tokens (expires_at);

CREATE OR REPLACE TRIGGER trg_refresh_tokens_updated_at
  BEFORE UPDATE ON refresh_tokens FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- 세션(family)이 처음 로그인한 시각. rotation 을 거쳐도 그대로 이어받아, 세션 수명 상한(REFRESH_SESSION_MAX_DAYS)을 계산한다.
-- NULL 은 이 컬럼이 생기기 전의 토큰이다 (그 토큰의 created_at 을 시작으로 본다).
ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS family_started_at timestamptz;

-- -----------------------------------------------------------------------------
-- password_resets: 이메일 임시 비밀번호 (비밀번호와 같은 방식으로 해시)
--   30분 유효, 1회용. 새로 발급하면 이전 것은 invalidated_at 으로 무효화.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS password_resets (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  temp_password_hash  bytea       NOT NULL,
  salt                bytea       NOT NULL,
  algo                text        NOT NULL DEFAULT 'pbkdf2-sha256',
  iterations          integer     NOT NULL,
  expires_at          timestamptz NOT NULL,
  used_at             timestamptz,
  invalidated_at      timestamptz,
  request_ip          inet,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT password_resets_algo       CHECK (algo IN ('pbkdf2-sha256')),
  CONSTRAINT password_resets_iterations CHECK (iterations >= 600000),
  CONSTRAINT password_resets_salt_len   CHECK (octet_length(salt) >= 16),
  CONSTRAINT password_resets_hash_len   CHECK (octet_length(temp_password_hash) >= 32),
  CONSTRAINT password_resets_expiry     CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS password_resets_user_created_idx ON password_resets (user_id, created_at DESC);

CREATE OR REPLACE TRIGGER trg_password_resets_updated_at
  BEFORE UPDATE ON password_resets FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- -----------------------------------------------------------------------------
-- login_failures: 로그인 실패 횟수 (계정 + 접속 IP 별)
--   잠금은 틀린 쪽의 IP 에만 걸린다 → 남이 틀린 비밀번호를 계속 넣어도 계정 주인은 자기 자리에서 로그인할 수 있다.
--   마지막 실패에서 잠금 시간(15분)이 지나면 처음부터 다시 센다. 하루 지난 행은 일일 정리에서 지운다.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS login_failures (
  user_id      uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ip           text        NOT NULL,
  count        integer     NOT NULL DEFAULT 0,
  window_start timestamptz NOT NULL,
  locked_until timestamptz,
  PRIMARY KEY (user_id, ip),
  CONSTRAINT login_failures_count CHECK (count >= 0),
  CONSTRAINT login_failures_ip    CHECK (char_length(ip) <= 64)
);

CREATE INDEX IF NOT EXISTS login_failures_window_idx ON login_failures (window_start);

-- -----------------------------------------------------------------------------
-- food_analysis_jobs: 사진 분석 작업
--   이미지는 분석하는 동안에만 서버 임시 디렉터리에 (작업별 키로) 암호화 저장하고,
--   분석이 끝나면 즉시 파기한 뒤 "분석 결과(result)"만 여기에 남긴다.
--   이미지 자체는 DB 에 절대 저장하지 않는다 (지문/크기/형식만).
--   사진은 작업당 1~2장 (image_count). 지문은 1장이면 그 사진의 것, 2장이면 두 지문을 이어 붙인 것의 지문이다.
--   needs_closeup : 읽은 숫자가 갈려서 표 영역을 확대한 사진을 기다리는 중 (원본은 이미 파기했다)
--   result        : 식사로 저장하면 그 순간 비운다. 저장하지 않은 결과는 일일 정리에서 24시간 뒤 비운다.
--   verify        : 영양성분을 읽은 값이 어떻게 확정됐는지 (관리자 화면의 비율 집계용)
--   verify_by     : model = 검증 모델이 읽은 값과 대조했다 / server = 서버 검산(과 Gemini)만으로 확인했다
--   verify_calls / verify_failed : 이 분석에서 검증 모델을 부른 횟수와 그중 대조할 숫자를 얻지 못한 횟수
--   prompt_version: 프롬프트·후처리의 판. 판이 다른 이전 결과는 같은 사진이어도 다시 쓰지 않는다.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS food_analysis_jobs (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  local_date       date        NOT NULL,
  status           text        NOT NULL DEFAULT 'queued',
  image_sha256     text        NOT NULL,
  image_bytes      integer     NOT NULL,
  image_mime       text        NOT NULL,
  image_count      smallint    NOT NULL DEFAULT 1,
  image_purged_at  timestamptz,
  prompt_version   smallint,
  verify           text,
  verify_by        text,
  verify_calls     smallint    NOT NULL DEFAULT 0,
  verify_failed    smallint    NOT NULL DEFAULT 0,
  result           jsonb,
  error_code       text,
  error_message    text,
  attempts         smallint    NOT NULL DEFAULT 0,
  model            text,
  api_key_id       text,
  tokens_in        integer,
  tokens_out       integer,
  latency_ms       integer,
  started_at       timestamptz,
  finished_at      timestamptz,
  expires_at       timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT food_analysis_jobs_status      CHECK (status IN ('queued', 'processing', 'needs_closeup', 'succeeded', 'failed', 'canceled', 'expired')),
  CONSTRAINT food_analysis_jobs_sha256      CHECK (image_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT food_analysis_jobs_bytes       CHECK (image_bytes > 0 AND image_bytes <= 10485760),
  CONSTRAINT food_analysis_jobs_mime        CHECK (image_mime IN ('image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif')),
  CONSTRAINT food_analysis_jobs_result      CHECK (result IS NULL OR status IN ('processing', 'needs_closeup', 'succeeded')),
  CONSTRAINT food_analysis_jobs_result_obj  CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
  -- 끝난 작업은 반드시 이미지가 파기되어 있어야 한다
  CONSTRAINT food_analysis_jobs_purged      CHECK (status IN ('queued', 'processing') OR image_purged_at IS NOT NULL),
  CONSTRAINT food_analysis_jobs_finished    CHECK (status IN ('queued', 'processing', 'needs_closeup') OR finished_at IS NOT NULL),
  CONSTRAINT food_analysis_jobs_attempts    CHECK (attempts >= 0),
  CONSTRAINT food_analysis_jobs_expiry      CHECK (expires_at > created_at)
);

-- 이미 만들어진 DB: 컬럼을 더하고, 바뀐 제약을 다시 건다
ALTER TABLE food_analysis_jobs ADD COLUMN IF NOT EXISTS image_count    smallint NOT NULL DEFAULT 1;
ALTER TABLE food_analysis_jobs ADD COLUMN IF NOT EXISTS prompt_version smallint;
ALTER TABLE food_analysis_jobs ADD COLUMN IF NOT EXISTS verify         text;
ALTER TABLE food_analysis_jobs ADD COLUMN IF NOT EXISTS verify_by      text;
ALTER TABLE food_analysis_jobs ADD COLUMN IF NOT EXISTS verify_calls   smallint NOT NULL DEFAULT 0;
ALTER TABLE food_analysis_jobs ADD COLUMN IF NOT EXISTS verify_failed  smallint NOT NULL DEFAULT 0;
ALTER TABLE food_analysis_jobs DROP CONSTRAINT IF EXISTS food_analysis_jobs_status;
ALTER TABLE food_analysis_jobs ADD CONSTRAINT food_analysis_jobs_status
  CHECK (status IN ('queued', 'processing', 'needs_closeup', 'succeeded', 'failed', 'canceled', 'expired'));
ALTER TABLE food_analysis_jobs DROP CONSTRAINT IF EXISTS food_analysis_jobs_result;
ALTER TABLE food_analysis_jobs ADD CONSTRAINT food_analysis_jobs_result
  CHECK (result IS NULL OR status IN ('processing', 'needs_closeup', 'succeeded'));
ALTER TABLE food_analysis_jobs DROP CONSTRAINT IF EXISTS food_analysis_jobs_finished;
ALTER TABLE food_analysis_jobs ADD CONSTRAINT food_analysis_jobs_finished
  CHECK (status IN ('queued', 'processing', 'needs_closeup') OR finished_at IS NOT NULL);
ALTER TABLE food_analysis_jobs DROP CONSTRAINT IF EXISTS food_analysis_jobs_image_count;
ALTER TABLE food_analysis_jobs ADD CONSTRAINT food_analysis_jobs_image_count CHECK (image_count BETWEEN 1 AND 2);
ALTER TABLE food_analysis_jobs DROP CONSTRAINT IF EXISTS food_analysis_jobs_verify;
ALTER TABLE food_analysis_jobs ADD CONSTRAINT food_analysis_jobs_verify
  CHECK (verify IS NULL OR verify IN ('ok', 'resolved_by_evidence', 'resolved_by_closeup', 'resolved_by_gemini', 'unresolved'));
ALTER TABLE food_analysis_jobs DROP CONSTRAINT IF EXISTS food_analysis_jobs_verify_by;
ALTER TABLE food_analysis_jobs ADD CONSTRAINT food_analysis_jobs_verify_by CHECK (verify_by IS NULL OR verify_by IN ('model', 'server'));
ALTER TABLE food_analysis_jobs DROP CONSTRAINT IF EXISTS food_analysis_jobs_verify_calls;
ALTER TABLE food_analysis_jobs ADD CONSTRAINT food_analysis_jobs_verify_calls CHECK (verify_failed >= 0 AND verify_calls >= verify_failed);

CREATE INDEX IF NOT EXISTS food_analysis_jobs_user_date_idx ON food_analysis_jobs (user_id, local_date);
CREATE INDEX IF NOT EXISTS food_analysis_jobs_user_sha_idx  ON food_analysis_jobs (user_id, image_sha256, created_at DESC);
CREATE INDEX IF NOT EXISTS food_analysis_jobs_active_idx    ON food_analysis_jobs (expires_at) WHERE status IN ('queued', 'processing');

CREATE OR REPLACE TRIGGER trg_food_analysis_jobs_updated_at
  BEFORE UPDATE ON food_analysis_jobs FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- -----------------------------------------------------------------------------
-- meals: 식사 1회 (사진 1장 = 식사 1건, 그 아래 여러 음식)
--   local_date 는 서버가 KST 기준으로 계산해 저장하며, CHECK 로 eaten_at 과의 일치를 보장한다.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS meals (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  eaten_at    timestamptz NOT NULL,
  local_date  date        NOT NULL,
  meal_slot   text        NOT NULL,
  source      text        NOT NULL,
  analysis_job_id uuid    REFERENCES food_analysis_jobs(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT meals_meal_slot      CHECK (meal_slot IN ('breakfast', 'lunch', 'dinner', 'snack')),
  CONSTRAINT meals_source         CHECK (source IN ('ai', 'manual')),
  CONSTRAINT meals_local_date_kst CHECK (local_date = (eaten_at AT TIME ZONE 'Asia/Seoul')::date)
);

CREATE INDEX IF NOT EXISTS meals_user_local_date_idx ON meals (user_id, local_date);

CREATE OR REPLACE TRIGGER trg_meals_updated_at
  BEFORE UPDATE ON meals FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- 코치(AI)의 식단 피드백: 저장한 끼니를 보고 다음 끼니에 조절할 점을 한두 문장으로 남긴다.
--   coach_status : NULL = 요청 없음, pending = 만드는 중, done = 끝남, failed = 실패
--   coach_level  : ok = 따로 조절할 것 없음(문구를 보여 주지 않는다), adjust = 조절할 점 있음
--   coach_flags  : 무엇 때문인지 (carbs_high, protein_low, fiber_low ... 의 배열)
ALTER TABLE meals ADD COLUMN IF NOT EXISTS coach_status text;
ALTER TABLE meals ADD COLUMN IF NOT EXISTS coach_level text;
ALTER TABLE meals ADD COLUMN IF NOT EXISTS coach_note text;
ALTER TABLE meals ADD COLUMN IF NOT EXISTS coach_flags jsonb;
ALTER TABLE meals ADD COLUMN IF NOT EXISTS coach_at timestamptz;
ALTER TABLE meals DROP CONSTRAINT IF EXISTS meals_coach_status;
ALTER TABLE meals ADD CONSTRAINT meals_coach_status CHECK (coach_status IS NULL OR coach_status IN ('pending', 'done', 'failed'));
ALTER TABLE meals DROP CONSTRAINT IF EXISTS meals_coach_level;
ALTER TABLE meals ADD CONSTRAINT meals_coach_level CHECK (coach_level IS NULL OR coach_level IN ('ok', 'adjust'));

-- -----------------------------------------------------------------------------
-- meal_items: 음식 1개. 100g당 매크로 + 섭취 g 저장, 실제 섭취량은 GENERATED 컬럼.
--   먹은 양의 단위(amount_unit)는 둘이다.
--     g       : grams × 100g당 값 (음식 사진, g 이 적힌 영양성분표, 직접 입력)
--     serving : servings × 제공량 1개의 값
--               ① 개수로 세는 음식 (햄버거 1개, 피자 3조각): serving_name = "1개", "1조각" …
--               ② g 이 적혀 있지 않은 영양성분표·키오스크·앱 화면 ("1회 제공량 × 1"): 표에 적힌 숫자를 그대로 담는다
--               grams 는 비운다.
--   섭취 매크로 = round(g / 100 × 100g당 값, 1)
--   kcal        = 탄수화물 g × 4 + 단백질 g × 4 + 지방 g × 9 (반올림된 매크로 기준)
--   grams 가 NULL 이면 섭취량/kcal 도 NULL → 일일 합계(SUM)에서 자동 제외.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS meal_items (
  id                uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  meal_id           uuid         NOT NULL REFERENCES meals(id) ON DELETE CASCADE,
  position          smallint     NOT NULL DEFAULT 0,
  name              text         NOT NULL,
  category          text         NOT NULL,
  grams             numeric(6,1),
  grams_source      text,
  grams_confidence  text,
  carbs_per_100g    numeric(4,1) NOT NULL,
  protein_per_100g  numeric(4,1) NOT NULL,
  fat_per_100g      numeric(4,1) NOT NULL,
  -- 100g당 열량을 따로 아는 경우(영양성분표의 표기 열량, 술). NULL 이면 탄×4 + 단×4 + 지×9 로 계산한다.
  kcal_per_100g     numeric(5,1),
  note              text,
  amount_unit         text         NOT NULL DEFAULT 'g',
  servings            numeric(4,1),
  serving_name        text,
  carbs_per_serving   numeric(6,1),
  protein_per_serving numeric(6,1),
  fat_per_serving     numeric(6,1),
  kcal_per_serving    numeric(6,1),
  carbs_g           numeric(7,1) GENERATED ALWAYS AS (
                      CASE WHEN amount_unit = 'serving' THEN round(servings * carbs_per_serving, 1)
                           ELSE round(grams * carbs_per_100g / 100, 1) END) STORED,
  protein_g         numeric(7,1) GENERATED ALWAYS AS (
                      CASE WHEN amount_unit = 'serving' THEN round(servings * protein_per_serving, 1)
                           ELSE round(grams * protein_per_100g / 100, 1) END) STORED,
  fat_g             numeric(7,1) GENERATED ALWAYS AS (
                      CASE WHEN amount_unit = 'serving' THEN round(servings * fat_per_serving, 1)
                           ELSE round(grams * fat_per_100g / 100, 1) END) STORED,
  kcal              numeric(8,1) GENERATED ALWAYS AS (
                      CASE WHEN amount_unit = 'serving' AND kcal_per_serving IS NOT NULL THEN round(servings * kcal_per_serving, 1)
                           WHEN amount_unit = 'serving' THEN round(servings * carbs_per_serving, 1) * 4
                                                           + round(servings * protein_per_serving, 1) * 4
                                                           + round(servings * fat_per_serving, 1) * 9
                           WHEN kcal_per_100g IS NOT NULL THEN round(grams * kcal_per_100g / 100, 1)
                           ELSE round(grams * carbs_per_100g   / 100, 1) * 4
                              + round(grams * protein_per_100g / 100, 1) * 4
                              + round(grams * fat_per_100g     / 100, 1) * 9 END) STORED,
  ai_raw            jsonb,
  created_at        timestamptz  NOT NULL DEFAULT now(),
  updated_at        timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT meal_items_name_len      CHECK (char_length(btrim(name)) BETWEEN 1 AND 40),
  CONSTRAINT meal_items_category      CHECK (category IN
    ('한식', '중식', '일식', '양식', '분식', '아시안', '패스트푸드', '샐러드/건강식', '디저트/간식', '음료', '기타')),
  CONSTRAINT meal_items_grams_range   CHECK (grams IS NULL OR (grams > 0 AND grams <= 5000)),
  CONSTRAINT meal_items_grams_source  CHECK (grams_source IS NULL OR grams_source IN ('ai', 'user')),
  CONSTRAINT meal_items_grams_pair    CHECK ((grams IS NULL) = (grams_source IS NULL)),
  CONSTRAINT meal_items_confidence    CHECK (grams_confidence IS NULL OR grams_confidence IN ('high', 'medium', 'low')),
  CONSTRAINT meal_items_macro_nonneg  CHECK (carbs_per_100g >= 0 AND protein_per_100g >= 0 AND fat_per_100g >= 0),
  CONSTRAINT meal_items_macro_sum     CHECK (carbs_per_100g + protein_per_100g + fat_per_100g <= 105),
  CONSTRAINT meal_items_kcal_per_100g CHECK (kcal_per_100g IS NULL OR (kcal_per_100g >= 0 AND kcal_per_100g <= 950)),
  CONSTRAINT meal_items_note_len      CHECK (note IS NULL OR char_length(note) <= 200),
  CONSTRAINT meal_items_ai_raw_object CHECK (ai_raw IS NULL OR jsonb_typeof(ai_raw) = 'object')
);

-- 합계 상한 100 → 105: 영양성분표는 값을 반올림해 적어서, 표의 숫자를 그대로 옮기면 조금 넘는 일이 있다
-- (예: 1봉지 18.5g 에 탄 14 + 단 2 + 지 2.6 = 18.6g). 표에 적힌 값을 고치지 않고 담기 위한 여유다.
ALTER TABLE meal_items DROP CONSTRAINT IF EXISTS meal_items_macro_sum;
ALTER TABLE meal_items ADD CONSTRAINT meal_items_macro_sum CHECK (carbs_per_100g + protein_per_100g + fat_per_100g <= 105);

-- 100g당 열량을 따로 담는 칸 (이미 운영 중인 DB 용). 값이 있으면 kcal 은 그 값으로, 없으면 지금까지처럼 4·4·9 로 계산한다.
-- GENERATED 컬럼의 식은 바꿀 수 없어서 kcal 을 지우고 다시 만든다. 값은 저장된 g 과 100g당 값에서 다시 계산되므로 잃는 것이 없다.
-- (v_daily_nutrition 은 kcal 을 읽으므로 먼저 지운다 — 이 파일 아래에서 다시 만든다)
ALTER TABLE meal_items ADD COLUMN IF NOT EXISTS kcal_per_100g numeric(5,1);
ALTER TABLE meal_items DROP CONSTRAINT IF EXISTS meal_items_kcal_per_100g;
ALTER TABLE meal_items ADD CONSTRAINT meal_items_kcal_per_100g CHECK (kcal_per_100g IS NULL OR (kcal_per_100g >= 0 AND kcal_per_100g <= 950));
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'meal_items' AND column_name = 'kcal'
       AND generation_expression LIKE '%kcal_per_100g%'
  ) THEN
    DROP VIEW IF EXISTS v_daily_nutrition;
    ALTER TABLE meal_items DROP COLUMN IF EXISTS kcal;
    ALTER TABLE meal_items ADD COLUMN kcal numeric(8,1) GENERATED ALWAYS AS (
                      CASE WHEN kcal_per_100g IS NOT NULL THEN round(grams * kcal_per_100g / 100, 1)
                         ELSE round(grams * carbs_per_100g   / 100, 1) * 4
                            + round(grams * protein_per_100g / 100, 1) * 4
                            + round(grams * fat_per_100g     / 100, 1) * 9 END) STORED;
  END IF;
END $$;

-- 먹은 양을 "제공량 × 개수"로 담는 칸 (이미 운영 중인 DB 용).
-- 실제 섭취량(GENERATED)의 식에 제공량 갈래를 넣어야 하므로 네 컬럼을 지우고 다시 만든다.
-- 값은 저장된 양과 영양값에서 다시 계산되므로 잃는 것이 없다. (v_daily_nutrition 은 이 파일 아래에서 다시 만든다)
ALTER TABLE meal_items ADD COLUMN IF NOT EXISTS amount_unit         text NOT NULL DEFAULT 'g';
ALTER TABLE meal_items ADD COLUMN IF NOT EXISTS servings            numeric(4,1);
ALTER TABLE meal_items ADD COLUMN IF NOT EXISTS serving_name        text;
ALTER TABLE meal_items ADD COLUMN IF NOT EXISTS carbs_per_serving   numeric(6,1);
ALTER TABLE meal_items ADD COLUMN IF NOT EXISTS protein_per_serving numeric(6,1);
ALTER TABLE meal_items ADD COLUMN IF NOT EXISTS fat_per_serving     numeric(6,1);
ALTER TABLE meal_items ADD COLUMN IF NOT EXISTS kcal_per_serving    numeric(6,1);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'meal_items' AND column_name = 'carbs_g'
       AND generation_expression LIKE '%amount_unit%'
  ) THEN
    DROP VIEW IF EXISTS v_daily_nutrition;
    ALTER TABLE meal_items DROP COLUMN IF EXISTS carbs_g, DROP COLUMN IF EXISTS protein_g, DROP COLUMN IF EXISTS fat_g, DROP COLUMN IF EXISTS kcal;
    ALTER TABLE meal_items ADD COLUMN carbs_g numeric(7,1) GENERATED ALWAYS AS (
                      CASE WHEN amount_unit = 'serving' THEN round(servings * carbs_per_serving, 1)
                           ELSE round(grams * carbs_per_100g / 100, 1) END) STORED;
    ALTER TABLE meal_items ADD COLUMN protein_g numeric(7,1) GENERATED ALWAYS AS (
                      CASE WHEN amount_unit = 'serving' THEN round(servings * protein_per_serving, 1)
                           ELSE round(grams * protein_per_100g / 100, 1) END) STORED;
    ALTER TABLE meal_items ADD COLUMN fat_g numeric(7,1) GENERATED ALWAYS AS (
                      CASE WHEN amount_unit = 'serving' THEN round(servings * fat_per_serving, 1)
                           ELSE round(grams * fat_per_100g / 100, 1) END) STORED;
    ALTER TABLE meal_items ADD COLUMN kcal numeric(8,1) GENERATED ALWAYS AS (
                      CASE WHEN amount_unit = 'serving' AND kcal_per_serving IS NOT NULL THEN round(servings * kcal_per_serving, 1)
                           WHEN amount_unit = 'serving' THEN round(servings * carbs_per_serving, 1) * 4
                                                           + round(servings * protein_per_serving, 1) * 4
                                                           + round(servings * fat_per_serving, 1) * 9
                           WHEN kcal_per_100g IS NOT NULL THEN round(grams * kcal_per_100g / 100, 1)
                           ELSE round(grams * carbs_per_100g   / 100, 1) * 4
                              + round(grams * protein_per_100g / 100, 1) * 4
                              + round(grams * fat_per_100g     / 100, 1) * 9 END) STORED;
  END IF;
END $$;
ALTER TABLE meal_items DROP CONSTRAINT IF EXISTS meal_items_amount_unit;
ALTER TABLE meal_items ADD CONSTRAINT meal_items_amount_unit CHECK (amount_unit IN ('g', 'serving'));
-- 제공량 단위: g 은 비우고, 개수와 제공량 1개의 값이 있어야 한다. g 단위: 제공량 칸은 비운다.
ALTER TABLE meal_items DROP CONSTRAINT IF EXISTS meal_items_serving;
ALTER TABLE meal_items ADD CONSTRAINT meal_items_serving CHECK (
  (amount_unit = 'g' AND servings IS NULL)
  OR (amount_unit = 'serving' AND grams IS NULL AND servings > 0 AND servings <= 99
      AND carbs_per_serving >= 0 AND carbs_per_serving <= 2000
      AND protein_per_serving >= 0 AND protein_per_serving <= 2000
      AND fat_per_serving >= 0 AND fat_per_serving <= 2000
      AND (kcal_per_serving IS NULL OR (kcal_per_serving >= 0 AND kcal_per_serving <= 9999))));
ALTER TABLE meal_items DROP CONSTRAINT IF EXISTS meal_items_serving_name;
ALTER TABLE meal_items ADD CONSTRAINT meal_items_serving_name CHECK (serving_name IS NULL OR char_length(btrim(serving_name)) BETWEEN 1 AND 12);

CREATE INDEX IF NOT EXISTS meal_items_meal_idx ON meal_items (meal_id, position);

CREATE OR REPLACE TRIGGER trg_meal_items_updated_at
  BEFORE UPDATE ON meal_items FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- -----------------------------------------------------------------------------
-- daily_logs: 하루 단위 운동 여부 / 체중 (하루 1행, 다시 입력하면 덮어씀)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS daily_logs (
  id          uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  local_date  date         NOT NULL,
  exercised   boolean      NOT NULL DEFAULT false,
  weight_kg   numeric(4,1),
  created_at  timestamptz  NOT NULL DEFAULT now(),
  updated_at  timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT daily_logs_user_date_key UNIQUE (user_id, local_date),
  CONSTRAINT daily_logs_weight_range  CHECK (weight_kg IS NULL OR weight_kg BETWEEN 20 AND 300)
);

CREATE OR REPLACE TRIGGER trg_daily_logs_updated_at
  BEFORE UPDATE ON daily_logs FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- -----------------------------------------------------------------------------
-- weekly_calorie_adjustments: 주간 AI 칼로리 조정 이력 (사용자별 주 1건)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS weekly_calorie_adjustments (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  week_start          date        NOT NULL,
  prev_target_kcal    integer     NOT NULL,
  adjustment_kcal     integer     NOT NULL,
  new_target_kcal     integer     NOT NULL,
  ai_adjustment_kcal  integer,
  prev_macro_ratio    jsonb,
  macro_ratio         jsonb       NOT NULL,
  reason              text        NOT NULL,
  confidence          text,
  status              text        NOT NULL DEFAULT 'applied',
  guard_notes         jsonb       NOT NULL DEFAULT '[]'::jsonb,
  error_code          text,
  ai_raw              jsonb,
  rejected_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT weekly_adj_user_week_key   UNIQUE (user_id, week_start),
  CONSTRAINT weekly_adj_week_is_monday  CHECK (extract(isodow FROM week_start) = 1),
  CONSTRAINT weekly_adj_status          CHECK (status IN ('applied', 'rejected', 'failed')),
  CONSTRAINT weekly_adj_confidence      CHECK (confidence IS NULL OR confidence IN ('low', 'medium', 'high')),
  CONSTRAINT weekly_adj_arithmetic      CHECK (new_target_kcal = prev_target_kcal + adjustment_kcal),
  CONSTRAINT weekly_adj_failed_is_zero  CHECK (status <> 'failed' OR adjustment_kcal = 0),
  CONSTRAINT weekly_adj_target_range    CHECK (new_target_kcal BETWEEN 800 AND 6000),
  CONSTRAINT weekly_adj_macro_ratio     CHECK (jsonb_typeof(macro_ratio) = 'object'),
  CONSTRAINT weekly_adj_rejected_pair   CHECK ((status = 'rejected') = (rejected_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS weekly_adj_user_week_idx ON weekly_calorie_adjustments (user_id, week_start DESC);

CREATE OR REPLACE TRIGGER trg_weekly_adj_updated_at
  BEFORE UPDATE ON weekly_calorie_adjustments FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- -----------------------------------------------------------------------------
-- ai_usage_logs: AI 호출 기록 (이미지/프롬프트 원문은 절대 저장하지 않음)
--   local_date(KST)로 "사용자당 하루 N회" 제한을 계산한다.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ai_usage_logs (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        text        NOT NULL,
  model       text        NOT NULL,
  api_key_id  text,
  local_date  date        NOT NULL,
  tokens_in   integer,
  tokens_out  integer,
  latency_ms  integer,
  attempts    smallint    NOT NULL DEFAULT 1,
  success     boolean     NOT NULL,
  error_code  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_usage_logs_kind     CHECK (kind IN ('analyze', 'weekly')),
  CONSTRAINT ai_usage_logs_tokens   CHECK ((tokens_in IS NULL OR tokens_in >= 0) AND (tokens_out IS NULL OR tokens_out >= 0)),
  CONSTRAINT ai_usage_logs_latency  CHECK (latency_ms IS NULL OR latency_ms >= 0),
  CONSTRAINT ai_usage_logs_attempts CHECK (attempts BETWEEN 0 AND 10)
);

CREATE INDEX IF NOT EXISTS ai_usage_logs_user_kind_date_idx ON ai_usage_logs (user_id, kind, local_date);

CREATE OR REPLACE TRIGGER trg_ai_usage_logs_updated_at
  BEFORE UPDATE ON ai_usage_logs FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- 코치 호출도 같은 표에 남긴다 (coach_target = 목표 칼로리 추천, coach_meal = 식단 피드백, coach_workout = 운동 정리). money_scan = 가계부 사진 읽기
ALTER TABLE ai_usage_logs DROP CONSTRAINT IF EXISTS ai_usage_logs_kind;
ALTER TABLE ai_usage_logs ADD CONSTRAINT ai_usage_logs_kind CHECK (kind IN ('analyze', 'weekly', 'coach_target', 'coach_meal', 'coach_workout', 'money_scan'));

-- -----------------------------------------------------------------------------
-- gemini_key_usage: Gemini API 키별 일일 사용량 (키 풀 rotation 용)
--   key_id     = API 키의 SHA-256 앞 12자리 (키 원문은 저장하지 않음)
--   usage_date = 쿼터 리셋 기준 날짜 (무료 티어: 태평양 시간 자정)
--   서버를 재시작해도 오늘 어느 키를 얼마나 썼는지 / 소진됐는지 복원한다.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS gemini_key_usage (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  key_id              text        NOT NULL,
  usage_date          date        NOT NULL,
  requests            integer     NOT NULL DEFAULT 0,
  successes           integer     NOT NULL DEFAULT 0,
  rate_limited        integer     NOT NULL DEFAULT 0,
  failures            integer     NOT NULL DEFAULT 0,
  tokens_in           bigint      NOT NULL DEFAULT 0,
  tokens_out          bigint      NOT NULL DEFAULT 0,
  daily_exhausted_at  timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT gemini_key_usage_key_date_key UNIQUE (key_id, usage_date),
  CONSTRAINT gemini_key_usage_key_id       CHECK (key_id ~ '^[0-9a-f]{12}$'),
  CONSTRAINT gemini_key_usage_counts       CHECK (requests >= 0 AND successes >= 0 AND rate_limited >= 0 AND failures >= 0
                                                  AND tokens_in >= 0 AND tokens_out >= 0)
);

CREATE OR REPLACE TRIGGER trg_gemini_key_usage_updated_at
  BEFORE UPDATE ON gemini_key_usage FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- =============================================================================
-- 운동 기록 (짠핏 통합으로 추가)
--   * 새 테이블의 PK 는 bigserial. 시퀀스 값은 pg_dump 덤프에 들어 있어 복구 뒤에 따로 보정하지 않는다.
--   * 하루 단위 "운동 여부"(daily_logs.exercised)와 체중(daily_logs.weight_kg)은 기존 테이블을 그대로 쓴다.
--   * 소유권: (id, user_id) 복합 FK 로 "남의 카테고리/종목을 참조하는 행"을 DB 가 거부한다.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- workout_categories: 운동 카테고리 (가슴 / 등 / 하체 ...). 삭제는 deleted_at (기록 보존)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS workout_categories (
  id          bigserial   PRIMARY KEY,
  user_id     uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        text        NOT NULL,
  sort_order  integer     NOT NULL DEFAULT 0,
  deleted_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workout_categories_id_user_key UNIQUE (id, user_id),
  CONSTRAINT workout_categories_name_len    CHECK (char_length(btrim(name)) BETWEEN 1 AND 20)
);

CREATE UNIQUE INDEX IF NOT EXISTS workout_categories_user_name_key
  ON workout_categories (user_id, name) WHERE deleted_at IS NULL;

-- -----------------------------------------------------------------------------
-- exercises: 운동 종목. measure 에 따라 세트에 기록하는 값이 달라진다.
--   weight_reps = 무게 × 횟수 / reps = 횟수만 / duration = 시간(초)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS exercises (
  id           bigserial   PRIMARY KEY,
  user_id      uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id  bigint      NOT NULL,
  name         text        NOT NULL,
  measure      text        NOT NULL DEFAULT 'weight_reps',
  deleted_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT exercises_id_user_key  UNIQUE (id, user_id),
  CONSTRAINT exercises_category_fk  FOREIGN KEY (category_id, user_id) REFERENCES workout_categories (id, user_id),
  CONSTRAINT exercises_name_len     CHECK (char_length(btrim(name)) BETWEEN 1 AND 30),
  CONSTRAINT exercises_measure      CHECK (measure IN ('weight_reps', 'reps', 'duration'))
);

CREATE UNIQUE INDEX IF NOT EXISTS exercises_category_name_key
  ON exercises (category_id, name) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS exercises_user_idx ON exercises (user_id);

-- -----------------------------------------------------------------------------
-- workout_sessions: 종목 1개를 한 번 수행한 기록 (그 아래 여러 세트)
--   local_date 는 meals 와 같은 방식으로 서버가 KST 기준으로 계산하고 CHECK 로 보장한다.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS workout_sessions (
  id            bigserial   PRIMARY KEY,
  user_id       uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  exercise_id   bigint      NOT NULL,
  performed_at  timestamptz NOT NULL,
  local_date    date        NOT NULL,
  memo          text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workout_sessions_exercise_fk     FOREIGN KEY (exercise_id, user_id) REFERENCES exercises (id, user_id),
  CONSTRAINT workout_sessions_local_date_kst  CHECK (local_date = (performed_at AT TIME ZONE 'Asia/Seoul')::date),
  CONSTRAINT workout_sessions_memo_len        CHECK (memo IS NULL OR char_length(memo) <= 200)
);

-- 직접 적은 소모 칼로리 (선택, 시간으로 적는 종목만): 유산소 기계나 워치에 찍힌 값.
-- 값이 있으면 이 기록은 공식(MET × 체중 × 시간) 대신 이 값으로 센다.
ALTER TABLE workout_sessions ADD COLUMN IF NOT EXISTS kcal_input integer CHECK (kcal_input IS NULL OR kcal_input BETWEEN 1 AND 5000);

CREATE INDEX IF NOT EXISTS workout_sessions_user_local_date_idx ON workout_sessions (user_id, local_date);
CREATE INDEX IF NOT EXISTS workout_sessions_exercise_idx        ON workout_sessions (exercise_id);

-- -----------------------------------------------------------------------------
-- workout_sets: 세트. 수정은 "세션의 세트 전체 교체" 방식이라 행 단위 수정 시각은 두지 않는다.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS workout_sets (
  id            bigserial    PRIMARY KEY,
  session_id    bigint       NOT NULL REFERENCES workout_sessions(id) ON DELETE CASCADE,
  set_no        integer      NOT NULL,
  weight_kg     numeric(6,2),
  reps          integer,
  duration_sec  integer,
  CONSTRAINT workout_sets_session_set_key UNIQUE (session_id, set_no),
  CONSTRAINT workout_sets_set_no     CHECK (set_no BETWEEN 1 AND 50),
  CONSTRAINT workout_sets_weight     CHECK (weight_kg IS NULL OR (weight_kg > 0 AND weight_kg <= 1000)),
  CONSTRAINT workout_sets_reps       CHECK (reps IS NULL OR reps BETWEEN 1 AND 1000),
  CONSTRAINT workout_sets_duration   CHECK (duration_sec IS NULL OR duration_sec BETWEEN 1 AND 86400),
  CONSTRAINT workout_sets_has_value  CHECK (reps IS NOT NULL OR duration_sec IS NOT NULL)
);

-- -----------------------------------------------------------------------------
-- workout_timers: 운동 시작 ~ 종료 시각 (운동 시간 측정). 사용자당 진행 중인 것은 하나뿐이다.
--   local_date = 시작한 날(KST). 자정을 넘겨 끝내도 시작한 날의 운동으로 본다.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS workout_timers (
  id          bigserial   PRIMARY KEY,
  user_id     uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  local_date  date        NOT NULL,
  started_at  timestamptz NOT NULL,
  ended_at    timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workout_timers_order          CHECK (ended_at IS NULL OR ended_at >= started_at),
  CONSTRAINT workout_timers_local_date_kst CHECK (local_date = (started_at AT TIME ZONE 'Asia/Seoul')::date)
);

CREATE UNIQUE INDEX IF NOT EXISTS workout_timers_one_active_idx      ON workout_timers (user_id) WHERE ended_at IS NULL;
CREATE INDEX        IF NOT EXISTS workout_timers_user_local_date_idx ON workout_timers (user_id, local_date);

-- -----------------------------------------------------------------------------
-- workout_summaries: 그날 운동 정리 (운동 종료를 누를 때 만든다, 사용자·날짜당 1건).
--   duration_sec / total_sets / volume_kg : 기록에서 그대로 계산한 값 (AI 를 쓰지 않는다)
--   kcal      : 소모 칼로리(순 소모) 추정치. 공식으로만 계산한다 (services/workoutSummary.ts 의 workoutKcal). 화면에는 읽을 때 다시 계산한 값을 보여 준다
--   kcal_rule : kcal 과 같은 값 (예전에는 AI 가 kcal 을 조정했고, 이 칸에 공식 값을 따로 적었다)
--   source    : ai = 코치의 한마디(note)가 있다, rule = 없다
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS workout_summaries (
  user_id       uuid          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  local_date    date          NOT NULL,
  duration_sec  integer       NOT NULL,
  total_sets    integer       NOT NULL,
  volume_kg     numeric(12,2) NOT NULL,
  kcal          integer       NOT NULL,
  kcal_rule     integer       NOT NULL,
  intensity     text,
  note          text,
  source        text          NOT NULL,
  created_at    timestamptz   NOT NULL DEFAULT now(),
  updated_at    timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, local_date),
  CONSTRAINT workout_summaries_duration  CHECK (duration_sec BETWEEN 0 AND 86400),
  CONSTRAINT workout_summaries_sets      CHECK (total_sets >= 0),
  CONSTRAINT workout_summaries_volume    CHECK (volume_kg >= 0),
  CONSTRAINT workout_summaries_kcal      CHECK (kcal BETWEEN 0 AND 10000 AND kcal_rule BETWEEN 0 AND 10000),
  CONSTRAINT workout_summaries_intensity CHECK (intensity IS NULL OR intensity IN ('light', 'moderate', 'vigorous')),
  CONSTRAINT workout_summaries_source    CHECK (source IN ('ai', 'rule'))
);

CREATE OR REPLACE TRIGGER trg_workout_summaries_updated_at
  BEFORE UPDATE ON workout_summaries FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- -----------------------------------------------------------------------------
-- legacy_imports: 이전 짠핏(localStorage jjanfit.v2) 가져오기 이력.
--   같은 payload(SHA-256)를 다시 보내면 UNIQUE 로 걸러 중복 저장하지 않는다.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS legacy_imports (
  id            bigserial   PRIMARY KEY,
  user_id       uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source        text        NOT NULL,
  payload_hash  text        NOT NULL,
  imported_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT legacy_imports_user_source_hash_key UNIQUE (user_id, source, payload_hash),
  CONSTRAINT legacy_imports_source               CHECK (source IN ('jjanfit.v2')),
  CONSTRAINT legacy_imports_hash_format          CHECK (payload_hash ~ '^[0-9a-f]{64}$')
);

-- -----------------------------------------------------------------------------
-- 집계 뷰
-- -----------------------------------------------------------------------------

-- 일별 매크로/kcal 합계. g 미입력(g 단위인데 grams IS NULL) 항목은 합계에서 빠지고 개수만 센다.
-- 제공량 단위(amount_unit = 'serving')는 g 이 없는 것이 정상이므로 세지 않는다.
CREATE OR REPLACE VIEW v_daily_nutrition AS
SELECT
  m.user_id,
  m.local_date,
  count(DISTINCT m.id)                                   AS meal_count,
  count(mi.id)                                           AS item_count,
  count(mi.id) FILTER (WHERE mi.grams IS NULL AND mi.amount_unit = 'g') AS items_missing_grams,
  coalesce(sum(mi.carbs_g), 0)::numeric(9,1)             AS carbs_g,
  coalesce(sum(mi.protein_g), 0)::numeric(9,1)           AS protein_g,
  coalesce(sum(mi.fat_g), 0)::numeric(9,1)               AS fat_g,
  coalesce(sum(mi.kcal), 0)::numeric(10,1)               AS kcal
FROM meals m
LEFT JOIN meal_items mi ON mi.meal_id = m.id
GROUP BY m.user_id, m.local_date;

-- 월별 운동 횟수 (month = 해당 월 1일)
CREATE OR REPLACE VIEW v_monthly_exercise AS
SELECT
  dl.user_id,
  date_trunc('month', dl.local_date::timestamp)::date    AS month,
  count(*) FILTER (WHERE dl.exercised)                   AS exercise_days
FROM daily_logs dl
GROUP BY dl.user_id, date_trunc('month', dl.local_date::timestamp)::date;
