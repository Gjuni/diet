-- =============================================================================
-- 짠핏 - PostgreSQL 스키마: money (가계부)
--
--  * schema.sql 다음에 실행한다 (public.users, public.set_updated_at() 를 참조).
--  * DDL 만 담는다. 여러 번 실행해도 안전하다. 기본 카테고리 같은 데이터는 앱(가입 시 / db:init 의 시드 단계)이 넣는다.
--  * 금액은 원 단위 정수(bigint). 부동소수점을 쓰지 않는다.
--  * 날짜는 public.meals 와 같은 규칙: occurred_at(timestamptz, UTC) + local_date(KST) 를 CHECK 로 묶는다.
--
--  실행 예) psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/money.sql
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS money;

-- -----------------------------------------------------------------------------
-- money.categories: 수입/지출 카테고리. 삭제는 deleted_at (지난 기록의 이름·색을 보존)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS money.categories (
  id          bigserial   PRIMARY KEY,
  user_id     uuid        NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  kind        text        NOT NULL,
  name        text        NOT NULL,
  color       text,
  sort_order  integer     NOT NULL DEFAULT 0,
  deleted_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  -- records 의 복합 FK 가 참조한다: 카테고리와 기록의 소유자·종류(kind)가 항상 같다.
  CONSTRAINT categories_id_user_kind_key UNIQUE (id, user_id, kind),
  CONSTRAINT categories_kind      CHECK (kind IN ('income', 'expense')),
  CONSTRAINT categories_name_len  CHECK (char_length(btrim(name)) BETWEEN 1 AND 20),
  CONSTRAINT categories_color     CHECK (color IS NULL OR color ~ '^#[0-9A-Fa-f]{6}$')
);

CREATE UNIQUE INDEX IF NOT EXISTS categories_user_kind_name_key
  ON money.categories (user_id, kind, name) WHERE deleted_at IS NULL;

-- -----------------------------------------------------------------------------
-- money.records: 수입/지출 1건
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS money.records (
  id           bigserial   PRIMARY KEY,
  user_id      uuid        NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  kind         text        NOT NULL,
  category_id  bigint      NOT NULL,
  amount       bigint      NOT NULL,
  memo         text,
  occurred_at  timestamptz NOT NULL,
  local_date   date        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT records_category_fk     FOREIGN KEY (category_id, user_id, kind)
                                     REFERENCES money.categories (id, user_id, kind),
  CONSTRAINT records_kind            CHECK (kind IN ('income', 'expense')),
  -- 상한 1,000억 원: 합계가 JS 의 안전한 정수 범위(2^53)를 넘지 않게 한다.
  CONSTRAINT records_amount          CHECK (amount > 0 AND amount <= 100000000000),
  CONSTRAINT records_memo_len        CHECK (memo IS NULL OR char_length(memo) <= 100),
  CONSTRAINT records_local_date_kst  CHECK (local_date = (occurred_at AT TIME ZONE 'Asia/Seoul')::date)
);

CREATE INDEX IF NOT EXISTS records_user_local_date_idx ON money.records (user_id, local_date);
CREATE INDEX IF NOT EXISTS records_category_idx        ON money.records (category_id);

CREATE OR REPLACE TRIGGER trg_money_records_updated_at
  BEFORE UPDATE ON money.records FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- -----------------------------------------------------------------------------
-- 고정 지출: 매달 정해진 날에 정해진 금액이 빠져나가는 지출 (월세, 통신비, 구독료 …)
--   * money.categories.is_fixed: "고정 지출" 카테고리. 사용자마다 하나이고 지울 수 없다 (앱이 막는다).
--   * money.fixed_expenses: 항목 (지출명 · 금액 · 매달 며칠). starts_on(등록한 달의 1일) 이후의 날짜부터 적용한다.
--   * money.fixed_expense_runs: 그 항목을 그 달에 지출 기록으로 만들었다는 표시 (한 달에 한 번). due_date = 기록한 날짜.
--     만들어진 기록을 사용자가 지워도 표시는 남는다 → 다시 만들지 않는다.
--   * money.records.fixed_id: 그 기록을 만든 항목. 항목을 지우거나 기록의 카테고리를 바꾸면 비워진다.
-- -----------------------------------------------------------------------------
ALTER TABLE money.categories ADD COLUMN IF NOT EXISTS is_fixed boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS categories_user_fixed_key ON money.categories (user_id) WHERE is_fixed;

CREATE TABLE IF NOT EXISTS money.fixed_expenses (
  id            bigserial   PRIMARY KEY,
  user_id       uuid        NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  name          text        NOT NULL,
  amount        bigint      NOT NULL,
  day_of_month  integer     NOT NULL,
  starts_on     date        NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fixed_expenses_name_len CHECK (char_length(btrim(name)) BETWEEN 1 AND 20),
  CONSTRAINT fixed_expenses_amount   CHECK (amount > 0 AND amount <= 100000000000),
  CONSTRAINT fixed_expenses_day      CHECK (day_of_month BETWEEN 1 AND 31)
);

CREATE INDEX IF NOT EXISTS fixed_expenses_user_idx ON money.fixed_expenses (user_id);

CREATE TABLE IF NOT EXISTS money.fixed_expense_runs (
  fixed_id   bigint NOT NULL REFERENCES money.fixed_expenses(id) ON DELETE CASCADE,
  month      text   NOT NULL,
  due_date   date   NOT NULL,
  PRIMARY KEY (fixed_id, month),
  CONSTRAINT fixed_expense_runs_month CHECK (month ~ '^[0-9]{4}-[0-9]{2}$')
);

ALTER TABLE money.records ADD COLUMN IF NOT EXISTS fixed_id bigint REFERENCES money.fixed_expenses(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS records_fixed_idx ON money.records (fixed_id) WHERE fixed_id IS NOT NULL;
