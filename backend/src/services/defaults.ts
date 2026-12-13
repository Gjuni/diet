import { query, type Db } from '../db.js';

/**
 * 신규 사용자에게 만들어 주는 기본 카테고리·종목.
 *  - 목록은 이전 짠핏(JJan-Fit FrontEnd `src/constants/defaults.js` 의 DEFAULT_STATE)과 같다.
 *  - 가입 트랜잭션 안에서 넣고(signup), 통합 전에 가입한 사용자는 `npm run db:init` 의 시드 단계가 채운다.
 *  - DDL 파일(db/*.sql)에는 넣지 않는다: DDL 파일은 운영 중인 DB 에 여러 번 다시 실행한다.
 */

export type MoneyKind = 'income' | 'expense';
export type Measure = 'weight_reps' | 'reps' | 'duration';

/**
 * 카테고리 색 팔레트. 차트에서 이웃한 조각끼리 색각 이상에서도 구분되도록 검증한 순서다.
 * 파랑·빨강은 수입·지출 표시에 쓰이므로 카테고리 색에서 뺐다.
 */
export const CATEGORY_PALETTE = ['#F47230', '#00B894', '#F2A600', '#EE7FAC', '#008A17', '#6A4CE2'] as const;

export const DEFAULT_MONEY_CATEGORIES: Record<MoneyKind, readonly string[]> = {
  income: ['용돈', '월급'],
  expense: ['식비', '교통비', '쇼핑', '카페'],
};

export const DEFAULT_WORKOUT_CATEGORIES: ReadonlyArray<{ name: string; exercises: readonly string[] }> = [
  { name: '가슴', exercises: ['벤치프레스', '덤벨 프레스'] },
  { name: '등', exercises: ['데드리프트', '턱걸이'] },
  { name: '하체', exercises: ['스쿼트', '런지'] },
];

/** 팔레트에서 아직 쓰지 않은 첫 색. 모두 썼으면 순서대로 다시 돈다. */
export function nextCategoryColor(used: ReadonlyArray<string | null>): string {
  const taken = new Set(used.filter((c): c is string => c !== null).map((c) => c.toUpperCase()));
  return CATEGORY_PALETTE.find((c) => !taken.has(c)) ?? CATEGORY_PALETTE[used.length % CATEGORY_PALETTE.length]!;
}

/** 가계부 기본 카테고리. 이미 하나라도 있으면(삭제한 것 포함) 건드리지 않는다. */
export async function seedMoneyDefaults(db: Db, userId: string): Promise<boolean> {
  const existing = await query(db, `SELECT 1 FROM money.categories WHERE user_id = $1 LIMIT 1`, [userId]);
  if (existing.length > 0) return false;
  for (const kind of ['income', 'expense'] as const) {
    const names = DEFAULT_MONEY_CATEGORIES[kind];
    for (let i = 0; i < names.length; i++) {
      await query(
        db,
        `INSERT INTO money.categories (user_id, kind, name, color, sort_order) VALUES ($1, $2, $3, $4, $5)`,
        [userId, kind, names[i], CATEGORY_PALETTE[i % CATEGORY_PALETTE.length], i],
      );
    }
  }
  return true;
}

/** 운동 기본 카테고리·종목. 이미 하나라도 있으면(삭제한 것 포함) 건드리지 않는다. */
export async function seedWorkoutDefaults(db: Db, userId: string): Promise<boolean> {
  const existing = await query(db, `SELECT 1 FROM workout_categories WHERE user_id = $1 LIMIT 1`, [userId]);
  if (existing.length > 0) return false;
  for (let i = 0; i < DEFAULT_WORKOUT_CATEGORIES.length; i++) {
    const cat = DEFAULT_WORKOUT_CATEGORIES[i]!;
    const rows = await query<{ id: number }>(
      db,
      `INSERT INTO workout_categories (user_id, name, sort_order) VALUES ($1, $2, $3) RETURNING id`,
      [userId, cat.name, i],
    );
    for (const name of cat.exercises) {
      await query(db, `INSERT INTO exercises (user_id, category_id, name, measure) VALUES ($1, $2, $3, 'weight_reps')`, [
        userId,
        rows[0]!.id,
        name,
      ]);
    }
  }
  return true;
}

export async function seedUserDefaults(db: Db, userId: string): Promise<void> {
  await seedMoneyDefaults(db, userId);
  await seedWorkoutDefaults(db, userId);
}

/**
 * 시드 단계: 기본 카테고리가 아직 없는(통합 전에 가입한) 사용자에게 채워 준다.
 * 여러 번 실행해도 안전하다. 탈퇴한 계정은 건너뛴다.
 */
export async function backfillDefaults(db: Db): Promise<{ users: number; money: number; workouts: number }> {
  const users = await query<{ id: string }>(db, `SELECT id FROM users WHERE deleted_at IS NULL ORDER BY created_at`);
  let money = 0;
  let workouts = 0;
  for (const u of users) {
    if (await seedMoneyDefaults(db, u.id)) money += 1;
    if (await seedWorkoutDefaults(db, u.id)) workouts += 1;
  }
  return { users: users.length, money, workouts };
}
