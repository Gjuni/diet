import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query, queryOne, withTransaction } from '../src/db.js';

import { applyDdl, DDL_FILES, ddlPath } from '../src/lib/schema.js';
import { backfillDefaults, DEFAULT_MONEY_CATEGORIES, DEFAULT_WORKOUT_CATEGORIES } from '../src/services/defaults.js';
import { createTestDb, type TestDb } from './helpers/testDb.js';

const DIET_V1 = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'diet-schema-v1.sql'), 'utf8');

async function insertUser(db: TestDb, email: string): Promise<string> {
  const row = await queryOne<{ id: string }>(
    db,
    `INSERT INTO users (email, password_hash, password_salt, password_iterations, nickname)
     VALUES ($1, $2, $3, 600000, '테스터') RETURNING id`,
    [email, Buffer.alloc(32, 1), Buffer.alloc(16, 2)],
  );
  return row!.id;
}

async function expectPgError(run: Promise<unknown>, code: string, constraint?: string) {
  const err = (await run.then(
    () => null,
    (e: unknown) => e,
  )) as { code?: string; constraint?: string } | null;
  expect(err, '제약 위반이 나야 한다').not.toBeNull();
  expect(err!.code).toBe(code);
  if (constraint) expect(err!.constraint).toBe(constraint);
}

describe('db:init — 빈 DB', () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb({ applySchema: false });
  });
  afterAll(() => db.end());

  it('schema.sql → money.sql 순서로 적용되고, 여러 번 실행해도 안전하다', async () => {
    await applyDdl(db);
    await applyDdl(db);
    await applyDdl(db);
    const tables = await query<{ name: string }>(
      db,
      `SELECT table_schema || '.' || table_name AS name FROM information_schema.tables
        WHERE table_schema IN ('public', 'money') AND table_type = 'BASE TABLE' ORDER BY 1`,
    );
    expect(tables.map((t) => t.name)).toEqual([
      'money.categories',
      'money.fixed_expense_runs',
      'money.fixed_expenses',
      'money.records',
      'public.ai_usage_logs',
      'public.daily_logs',
      'public.exercises',
      'public.food_analysis_jobs',
      'public.gemini_key_usage',
      'public.legacy_imports',
      'public.login_failures',
      'public.meal_items',
      'public.meals',
      'public.password_resets',
      'public.refresh_tokens',
      'public.user_profiles',
      'public.users',
      'public.weekly_calorie_adjustments',
      'public.workout_categories',
      'public.workout_sessions',
      'public.workout_sets',
      'public.workout_summaries',
      'public.workout_timers',
    ]);
  });

  it('모든 테이블에 PRIMARY KEY 가 있다 (논리 복제에서 UPDATE/DELETE 전달 요건)', async () => {
    const withoutPk = await query<{ name: string }>(
      db,
      `SELECT n.nspname || '.' || c.relname AS name
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'r' AND n.nspname IN ('public', 'money')
          AND NOT EXISTS (SELECT 1 FROM pg_constraint p WHERE p.conrelid = c.oid AND p.contype = 'p')`,
    );
    expect(withoutPk).toEqual([]);
  });

  it('DDL 파일에는 데이터(INSERT)가 없다 → 복제본에 그대로 적용할 수 있다', () => {
    for (const name of DDL_FILES) {
      const sql = fs.readFileSync(ddlPath(name), 'utf8').replace(/--.*$/gm, '');
      expect(sql, name).not.toMatch(/\b(INSERT\s+INTO|COPY\s+\w)/i);
    }
  });

  describe('KST 날짜 CHECK (local_date = 시각의 Asia/Seoul 날짜)', () => {
    let userId: string;
    let exerciseId: number;
    let categoryId: number;
    beforeAll(async () => {
      userId = await insertUser(db, 'kst@example.com');
      const wc = await queryOne<{ id: number }>(db, `INSERT INTO workout_categories (user_id, name) VALUES ($1, '하체') RETURNING id`, [userId]);
      const ex = await queryOne<{ id: number }>(
        db,
        `INSERT INTO exercises (user_id, category_id, name) VALUES ($1, $2, '스쿼트') RETURNING id`,
        [userId, wc!.id],
      );
      exerciseId = ex!.id;
      const mc = await queryOne<{ id: number }>(
        db,
        `INSERT INTO money.categories (user_id, kind, name) VALUES ($1, 'expense', '식비') RETURNING id`,
        [userId],
      );
      categoryId = mc!.id;
    });

    const session = (at: string, date: string) =>
      query(db, `INSERT INTO workout_sessions (user_id, exercise_id, performed_at, local_date) VALUES ($1, $2, $3, $4)`, [
        userId,
        exerciseId,
        new Date(at),
        date,
      ]);
    const record = (at: string, date: string) =>
      query(
        db,
        `INSERT INTO money.records (user_id, kind, category_id, amount, occurred_at, local_date) VALUES ($1, 'expense', $2, 1000, $3, $4)`,
        [userId, categoryId, new Date(at), date],
      );

    it('KST 23:59:59 는 같은 날, 00:00:00 은 다음 날로만 저장된다', async () => {
      // 2026-11-16T14:59:59Z = 11/16 23:59:59 KST, 2026-11-16T15:00:00Z = 11/17 00:00 KST
      await session('2026-11-16T14:59:59Z', '2026-11-16');
      await session('2026-11-16T15:00:00Z', '2026-11-17');
      await record('2026-11-16T14:59:59Z', '2026-11-16');
      await record('2026-11-16T15:00:00Z', '2026-11-17');
    });

    it('UTC 날짜를 그대로 넣으면 거부한다', async () => {
      await expectPgError(session('2026-11-16T15:00:00Z', '2026-11-16'), '23514', 'workout_sessions_local_date_kst');
      await expectPgError(record('2026-11-16T15:00:00Z', '2026-11-16'), '23514', 'records_local_date_kst');
      await expectPgError(record('2026-11-16T14:59:59Z', '2026-11-17'), '23514', 'records_local_date_kst');
    });
  });

  describe('소유권·종류를 DB 가 보장한다 (복합 FK)', () => {
    it('남의 카테고리나 종류가 다른 카테고리를 가리키는 기록은 넣을 수 없다', async () => {
      const a = await insertUser(db, 'owner-a@example.com');
      const b = await insertUser(db, 'owner-b@example.com');
      const income = await queryOne<{ id: number }>(
        db,
        `INSERT INTO money.categories (user_id, kind, name) VALUES ($1, 'income', '월급') RETURNING id`,
        [a],
      );
      const insert = (userId: string, kind: string) =>
        query(
          db,
          `INSERT INTO money.records (user_id, kind, category_id, amount, occurred_at, local_date)
           VALUES ($1, $2, $3, 5000, '2026-11-16T03:00:00Z', '2026-11-16')`,
          [userId, kind, income!.id],
        );
      await insert(a, 'income');
      await expectPgError(insert(b, 'income'), '23503', 'records_category_fk');
      await expectPgError(insert(a, 'expense'), '23503', 'records_category_fk');
    });

    it('남의 운동 카테고리에 종목을, 남의 종목에 세션을 만들 수 없다', async () => {
      const a = await insertUser(db, 'workout-a@example.com');
      const b = await insertUser(db, 'workout-b@example.com');
      const cat = await queryOne<{ id: number }>(db, `INSERT INTO workout_categories (user_id, name) VALUES ($1, '등') RETURNING id`, [a]);
      const ex = await queryOne<{ id: number }>(
        db,
        `INSERT INTO exercises (user_id, category_id, name) VALUES ($1, $2, '턱걸이') RETURNING id`,
        [a, cat!.id],
      );
      await expectPgError(
        query(db, `INSERT INTO exercises (user_id, category_id, name) VALUES ($1, $2, '로우')`, [b, cat!.id]),
        '23503',
        'exercises_category_fk',
      );
      await expectPgError(
        query(
          db,
          `INSERT INTO workout_sessions (user_id, exercise_id, performed_at, local_date)
           VALUES ($1, $2, '2026-11-16T03:00:00Z', '2026-11-16')`,
          [b, ex!.id],
        ),
        '23503',
        'workout_sessions_exercise_fk',
      );
    });

    it('금액은 0보다 큰 정수(bigint)만 저장된다', async () => {
      const u = await insertUser(db, 'amount@example.com');
      const c = await queryOne<{ id: number }>(
        db,
        `INSERT INTO money.categories (user_id, kind, name) VALUES ($1, 'expense', '식비') RETURNING id`,
        [u],
      );
      const insert = (amount: number) =>
        query(
          db,
          `INSERT INTO money.records (user_id, kind, category_id, amount, occurred_at, local_date)
           VALUES ($1, 'expense', $2, $3, '2026-11-16T03:00:00Z', '2026-11-16')`,
          [u, c!.id, amount],
        );
      await expectPgError(insert(0), '23514', 'records_amount');
      await expectPgError(insert(-100), '23514', 'records_amount');
      await insert(100_000_000_000);
      const type = await queryOne<{ data_type: string }>(
        db,
        `SELECT data_type FROM information_schema.columns
          WHERE table_schema = 'money' AND table_name = 'records' AND column_name = 'amount'`,
      );
      expect(type?.data_type).toBe('bigint');
    });

    it('삭제하지 않은 카테고리끼리는 이름이 겹칠 수 없고, 삭제한 이름은 다시 쓸 수 있다', async () => {
      const u = await insertUser(db, 'unique@example.com');
      const add = () => query(db, `INSERT INTO money.categories (user_id, kind, name) VALUES ($1, 'expense', '카페')`, [u]);
      await add();
      await expectPgError(add(), '23505', 'categories_user_kind_name_key');
      await query(db, `UPDATE money.categories SET deleted_at = now() WHERE user_id = $1`, [u]);
      await add();
    });
  });
});

describe('db:init — 기존 diet 데이터가 있는 DB', () => {
  let db: TestDb;
  let userId: string;
  beforeAll(async () => {
    db = await createTestDb({ applySchema: false });
    // 통합 전 스키마(첫 커밋의 schema.sql)로 만든 DB 에 기존 데이터를 넣어 둔다.
    await query(db, DIET_V1);
    userId = await insertUser(db, 'legacy@example.com');
    await query(
      db,
      `INSERT INTO user_profiles (user_id, sex, birth_date, height_cm, start_weight_kg, goal_weight_kg, activity_level, goal_type, target_kcal)
       VALUES ($1, 'female', '1995-03-01', 162, 60, 54, 'light', 'lose', 1500)`,
      [userId],
    );
    const meal = await queryOne<{ id: string }>(
      db,
      `INSERT INTO meals (user_id, eaten_at, local_date, meal_slot, source)
       VALUES ($1, '2026-11-16T03:00:00Z', '2026-11-16', 'lunch', 'manual') RETURNING id`,
      [userId],
    );
    await query(
      db,
      `INSERT INTO meal_items (meal_id, name, category, grams, grams_source, carbs_per_100g, protein_per_100g, fat_per_100g)
       VALUES ($1, '제육볶음', '한식', 250, 'user', 8.5, 14.2, 9.8)`,
      [meal!.id],
    );
    await query(db, `INSERT INTO daily_logs (user_id, local_date, exercised, weight_kg) VALUES ($1, '2026-11-16', true, 59.4)`, [userId]);
  });
  afterAll(() => db.end());

  it('기존 데이터를 그대로 둔 채 새 테이블·컬럼이 추가된다 (두 번 실행해도 같다)', async () => {
    await applyDdl(db);
    await applyDdl(db);
    const user = await queryOne<{ money_enabled: boolean }>(db, `SELECT money_enabled FROM users WHERE id = $1`, [userId]);
    expect(user?.money_enabled).toBe(true);
    const day = await queryOne<{ kcal: number }>(db, `SELECT kcal FROM v_daily_nutrition WHERE user_id = $1`, [userId]);
    expect(day?.kcal).toBe(447.7);
    const log = await queryOne<{ exercised: boolean; weight_kg: number }>(db, `SELECT exercised, weight_kg FROM daily_logs WHERE user_id = $1`, [userId]);
    expect(log).toEqual({ exercised: true, weight_kg: 59.4 });
  });

  it('시드 단계가 기존 사용자에게 기본 카테고리를 한 번만 채운다', async () => {
    const first = await withTransaction((tx) => backfillDefaults(tx));
    expect(first).toEqual({ users: 1, money: 1, workouts: 1 });
    const second = await withTransaction((tx) => backfillDefaults(tx));
    expect(second).toEqual({ users: 1, money: 0, workouts: 0 });

    const money = await query<{ kind: string; name: string }>(
      db,
      `SELECT kind, name FROM money.categories WHERE user_id = $1 ORDER BY kind, sort_order`,
      [userId],
    );
    expect(money.filter((c) => c.kind === 'income').map((c) => c.name)).toEqual([...DEFAULT_MONEY_CATEGORIES.income]);
    expect(money.filter((c) => c.kind === 'expense').map((c) => c.name)).toEqual([...DEFAULT_MONEY_CATEGORIES.expense]);
    const exercises = await query<{ category: string; name: string }>(
      db,
      `SELECT c.name AS category, e.name FROM exercises e JOIN workout_categories c ON c.id = e.category_id
        WHERE e.user_id = $1 ORDER BY c.sort_order, e.id`,
      [userId],
    );
    expect(exercises).toEqual(
      DEFAULT_WORKOUT_CATEGORIES.flatMap((c) => c.exercises.map((name) => ({ category: c.name, name }))),
    );
  });

  it('사용자가 기본 카테고리를 모두 지웠어도 다시 만들지 않는다', async () => {
    await query(db, `UPDATE money.categories SET deleted_at = now() WHERE user_id = $1`, [userId]);
    expect(await withTransaction((tx) => backfillDefaults(tx))).toEqual({ users: 1, money: 0, workouts: 0 });
  });
});
