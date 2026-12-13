import crypto from 'node:crypto';
import { query, queryOne, type Db } from '../db.js';
import { badRequest } from '../lib/errors.js';
import { isValidDateString, isValidTimeString, kstDateTime } from '../lib/time.js';
import { nextCategoryColor, type MoneyKind } from './defaults.js';
import { MAX_AMOUNT, MAX_CATEGORIES_PER_KIND } from './moneyService.js';
import { MAX_EXERCISES_PER_CATEGORY, MAX_SETS, MAX_WORKOUT_CATEGORIES } from './workoutService.js';

/**
 * 이전 짠핏(브라우저 localStorage 의 `jjanfit.v2`) 가져오기
 *
 *  jjanfit.v2                         → 서버
 *  ---------------------------------------------------------------------------
 *  incomeTypes[] / expenseTypes[]     → money.categories (kind, 이름이 같은 기존 카테고리는 재사용)
 *  records[kind=income|expense]       → money.records (typeId → category, date+time → occurred_at KST)
 *  workoutCats[] / .exercises[]       → workout_categories / exercises (이름으로 재사용, measure=weight_reps)
 *  records[kind=workout].sets[{w,r}]  → workout_sessions + workout_sets (w → weight_kg, r → reps)
 *  weights{ 'YYYY-MM-DD': kg }        → daily_logs.weight_kg (그날 체중이 이미 있으면 기존 값 유지)
 *  settings                           → 가져오지 않음 (테마는 기기 설정, 색은 새 디자인 팔레트)
 *
 *  중복 방지는 두 겹이다.
 *   1) 같은 payload(SHA-256)를 다시 보내면 legacy_imports 로 걸러 아무것도 쓰지 않는다.
 *   2) payload 가 조금 달라져도(예: 기록 몇 건 추가 후 다시 가져오기) 이미 서버에 있는 것과
 *      완전히 같은 기록은 건너뛴다. 같은 기록이 payload 안에 N 건이면 서버에 있는 건수를 뺀 만큼만 넣는다.
 */

export const IMPORT_SOURCE = 'jjanfit.v2';
const MAX_ITEMS = 50_000;
const FALLBACK_CATEGORY = '미분류';
const FALLBACK_EXERCISE = '기타 운동';
const CHUNK = 500;

export interface ImportResult {
  already_imported: boolean;
  imported: { records: number; sessions: number; weights: number; categories: number; exercises: number };
  skipped: { future: number; invalid: number; duplicates: number; weights_existing: number };
}

const emptyResult = (already: boolean): ImportResult => ({
  already_imported: already,
  imported: { records: 0, sessions: 0, weights: 0, categories: 0, exercises: 0 },
  skipped: { future: 0, invalid: 0, duplicates: 0, weights_existing: 0 },
});

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const cleanName = (v: unknown, max: number): string =>
  typeof v === 'string' ? Array.from(v.replace(/\s+/g, ' ').trim()).slice(0, max).join('') : '';

/** 키 순서와 무관하게 같은 내용이면 같은 문자열이 되도록 정렬해 직렬화한다. */
function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (isObj(v)) {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** 데이터가 담긴 부분만 해시한다 (테마 같은 설정만 바뀐 payload 는 같은 것으로 본다). */
export function payloadHash(payload: Obj): string {
  const data = {
    incomeTypes: payload.incomeTypes ?? [],
    expenseTypes: payload.expenseTypes ?? [],
    workoutCats: payload.workoutCats ?? [],
    records: payload.records ?? [],
    weights: payload.weights ?? {},
  };
  return crypto.createHash('sha256').update(stableStringify(data), 'utf8').digest('hex');
}

function chunks<T>(list: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** 날짜('YYYY-MM-DD', 2000년 이후)와 시각('HH:mm', 없거나 잘못되면 12:00) → KST 순간 */
function legacyInstant(date: unknown, time: unknown): { date: string; at: Date } | null {
  if (!isValidDateString(date) || date < '2000-01-01') return null;
  return { date, at: kstDateTime(date, isValidTimeString(time) ? time : '12:00') };
}

class Counter {
  private readonly m = new Map<string, number>();
  add(key: string, n = 1) {
    this.m.set(key, (this.m.get(key) ?? 0) + n);
  }
  /** 남아 있으면 하나 꺼내고 true */
  take(key: string): boolean {
    const n = this.m.get(key) ?? 0;
    if (n <= 0) return false;
    this.m.set(key, n - 1);
    return true;
  }
}

export async function importJjanfit(db: Db, userId: string, payload: unknown, today: string): Promise<ImportResult> {
  if (!isObj(payload) || (!Array.isArray(payload.records) && !isObj(payload.weights))) {
    throw badRequest('가져올 수 있는 짠핏 데이터가 아닙니다.', 'INVALID_IMPORT');
  }
  const legacyRecords = arr(payload.records);
  const legacyWeights = isObj(payload.weights) ? Object.entries(payload.weights) : [];
  if (legacyRecords.length + legacyWeights.length > MAX_ITEMS) {
    throw badRequest(`한 번에 ${MAX_ITEMS.toLocaleString('ko-KR')}건까지 가져올 수 있습니다.`, 'IMPORT_TOO_LARGE');
  }

  // 카테고리·종목 개수도 평소 화면에서 만들 수 있는 만큼만 받는다.
  // (이름마다 INSERT 한 번이라, 한도가 없으면 2MB 본문 하나로 수만 건을 만들며 DB 연결을 오래 붙잡을 수 있다)
  const legacyWorkoutCats = arr(payload.workoutCats);
  if (
    arr(payload.incomeTypes).length > MAX_CATEGORIES_PER_KIND ||
    arr(payload.expenseTypes).length > MAX_CATEGORIES_PER_KIND ||
    legacyWorkoutCats.length > MAX_WORKOUT_CATEGORIES ||
    legacyWorkoutCats.some((c) => isObj(c) && arr(c.exercises).length > MAX_EXERCISES_PER_CATEGORY)
  ) {
    throw badRequest('카테고리나 종목이 너무 많아 가져올 수 없습니다.', 'IMPORT_TOO_LARGE');
  }

  // 같은 사용자의 가져오기를 직렬화한다 (동시에 두 번 눌러도 한 번만 반영)
  await query(db, `SELECT id FROM users WHERE id = $1 FOR UPDATE`, [userId]);

  const hash = payloadHash(payload);
  const seen = await queryOne(
    db,
    `SELECT 1 FROM legacy_imports WHERE user_id = $1 AND source = $2 AND payload_hash = $3`,
    [userId, IMPORT_SOURCE, hash],
  );
  if (seen) return emptyResult(true);

  const result = emptyResult(false);

  // ---------------------------------------------------------------------------
  // 1) 가계부 카테고리
  // ---------------------------------------------------------------------------
  const moneyCats = await query<{ id: number; kind: MoneyKind; name: string; color: string | null; sort_order: number }>(
    db,
    `SELECT id, kind, name, color, sort_order FROM money.categories WHERE user_id = $1 AND deleted_at IS NULL`,
    [userId],
  );
  const ensureMoneyCategory = async (kind: MoneyKind, name: string): Promise<number> => {
    const hit = moneyCats.find((c) => c.kind === kind && c.name === name);
    if (hit) return hit.id;
    const sameKind = moneyCats.filter((c) => c.kind === kind);
    const color = nextCategoryColor(sameKind.map((c) => c.color));
    const sortOrder = sameKind.reduce((max, c) => Math.max(max, c.sort_order), -1) + 1;
    const row = await queryOne<{ id: number }>(
      db,
      `INSERT INTO money.categories (user_id, kind, name, color, sort_order) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [userId, kind, name, color, sortOrder],
    );
    moneyCats.push({ id: row!.id, kind, name, color, sort_order: sortOrder });
    result.imported.categories += 1;
    return row!.id;
  };

  const typeToCategory = new Map<string, number>();
  for (const [kind, key] of [
    ['income', 'incomeTypes'],
    ['expense', 'expenseTypes'],
  ] as const) {
    for (const t of arr(payload[key])) {
      if (!isObj(t) || typeof t.id !== 'string') continue;
      const name = cleanName(t.name, 20);
      if (name) typeToCategory.set(`${kind}:${t.id}`, await ensureMoneyCategory(kind, name));
    }
  }

  // ---------------------------------------------------------------------------
  // 2) 수입/지출 기록
  // ---------------------------------------------------------------------------
  const existingMoney = new Counter();
  for (const r of await query<{ kind: string; category_id: number; amount: number; occurred_at: Date; n: number }>(
    db,
    `SELECT kind, category_id, amount, occurred_at, count(*) AS n FROM money.records
      WHERE user_id = $1 GROUP BY kind, category_id, amount, occurred_at`,
    [userId],
  )) {
    existingMoney.add(`${r.kind}|${r.category_id}|${r.amount}|${r.occurred_at.toISOString()}`, r.n);
  }

  const newRecords: Array<{ kind: MoneyKind; categoryId: number; amount: number; at: Date; date: string }> = [];
  for (const raw of legacyRecords) {
    if (!isObj(raw) || (raw.kind !== 'income' && raw.kind !== 'expense')) continue;
    const kind = raw.kind;
    const when = legacyInstant(raw.date, raw.time);
    const amount = typeof raw.amount === 'number' ? Math.round(raw.amount) : Number.NaN;
    if (!when || !Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) {
      result.skipped.invalid += 1;
      continue;
    }
    if (when.date > today) {
      result.skipped.future += 1;
      continue;
    }
    // 종류(type)가 삭제되어 가리키는 곳이 없는 기록은 '미분류' 로 모은다.
    const categoryId =
      typeToCategory.get(`${kind}:${String(raw.typeId)}`) ?? (await ensureMoneyCategory(kind, FALLBACK_CATEGORY));
    if (existingMoney.take(`${kind}|${categoryId}|${amount}|${when.at.toISOString()}`)) {
      result.skipped.duplicates += 1;
      continue;
    }
    newRecords.push({ kind, categoryId, amount, at: when.at, date: when.date });
  }
  for (const part of chunks(newRecords)) {
    await query(
      db,
      `INSERT INTO money.records (user_id, kind, category_id, amount, occurred_at, local_date)
       SELECT $1, t.kind, t.category_id, t.amount, t.occurred_at, t.local_date
         FROM unnest($2::text[], $3::bigint[], $4::bigint[], $5::timestamptz[], $6::date[])
              AS t(kind, category_id, amount, occurred_at, local_date)`,
      [
        userId,
        part.map((r) => r.kind),
        part.map((r) => r.categoryId),
        part.map((r) => r.amount),
        part.map((r) => r.at),
        part.map((r) => r.date),
      ],
    );
  }
  result.imported.records = newRecords.length;

  // ---------------------------------------------------------------------------
  // 3) 운동 카테고리 / 종목
  // ---------------------------------------------------------------------------
  const workoutCats = await query<{ id: number; name: string; sort_order: number }>(
    db,
    `SELECT id, name, sort_order FROM workout_categories WHERE user_id = $1 AND deleted_at IS NULL`,
    [userId],
  );
  const exercises = await query<{ id: number; category_id: number; name: string; measure: string }>(
    db,
    `SELECT id, category_id, name, measure FROM exercises WHERE user_id = $1 AND deleted_at IS NULL`,
    [userId],
  );
  const ensureWorkoutCategory = async (name: string): Promise<number> => {
    const hit = workoutCats.find((c) => c.name === name);
    if (hit) return hit.id;
    const sortOrder = workoutCats.reduce((max, c) => Math.max(max, c.sort_order), -1) + 1;
    const row = await queryOne<{ id: number }>(
      db,
      `INSERT INTO workout_categories (user_id, name, sort_order) VALUES ($1, $2, $3) RETURNING id`,
      [userId, name, sortOrder],
    );
    workoutCats.push({ id: row!.id, name, sort_order: sortOrder });
    result.imported.categories += 1;
    return row!.id;
  };
  const ensureExercise = async (categoryId: number, name: string) => {
    const hit = exercises.find((e) => e.category_id === categoryId && e.name === name);
    if (hit) return hit;
    const row = await queryOne<{ id: number }>(
      db,
      `INSERT INTO exercises (user_id, category_id, name, measure) VALUES ($1, $2, $3, 'weight_reps') RETURNING id`,
      [userId, categoryId, name],
    );
    const created = { id: row!.id, category_id: categoryId, name, measure: 'weight_reps' };
    exercises.push(created);
    result.imported.exercises += 1;
    return created;
  };

  const legacyExercise = new Map<string, { id: number; measure: string }>();
  for (const c of arr(payload.workoutCats)) {
    if (!isObj(c)) continue;
    const catName = cleanName(c.name, 20);
    if (!catName) continue;
    const categoryId = await ensureWorkoutCategory(catName);
    for (const e of arr(c.exercises)) {
      if (!isObj(e) || typeof e.id !== 'string') continue;
      const exName = cleanName(e.name, 30);
      if (exName) legacyExercise.set(e.id, await ensureExercise(categoryId, exName));
    }
  }

  // ---------------------------------------------------------------------------
  // 4) 운동 세션 + 세트
  // ---------------------------------------------------------------------------
  const existingSessions = new Counter();
  for (const s of await query<{ exercise_id: number; performed_at: Date; sig: string | null }>(
    db,
    `SELECT s.exercise_id, s.performed_at,
            string_agg(coalesce(ws.weight_kg::text, '-') || 'x' || coalesce(ws.reps::text, '-'), ',' ORDER BY ws.set_no) AS sig
       FROM workout_sessions s LEFT JOIN workout_sets ws ON ws.session_id = s.id
      WHERE s.user_id = $1 GROUP BY s.id`,
    [userId],
  )) {
    existingSessions.add(`${s.exercise_id}|${s.performed_at.toISOString()}|${s.sig ?? ''}`);
  }

  const newSessions: Array<{ exerciseId: number; at: Date; date: string; sets: Array<{ w: number | null; r: number }> }> = [];
  for (const raw of legacyRecords) {
    if (!isObj(raw) || raw.kind !== 'workout') continue;
    const when = legacyInstant(raw.date, raw.time);
    if (!when) {
      result.skipped.invalid += 1;
      continue;
    }
    if (when.date > today) {
      result.skipped.future += 1;
      continue;
    }
    // 종목이 삭제되어 가리키는 곳이 없는 세션은 '미분류 > 기타 운동' 으로 모은다.
    const exercise =
      legacyExercise.get(String(raw.exerciseId)) ??
      (await ensureExercise(await ensureWorkoutCategory(FALLBACK_CATEGORY), FALLBACK_EXERCISE));
    if (exercise.measure === 'duration') {
      result.skipped.invalid += 1; // 무게×횟수 기록을 시간 종목에 넣을 수 없다
      continue;
    }
    const sets: Array<{ w: number | null; r: number }> = [];
    for (const s of arr(raw.sets).slice(0, MAX_SETS)) {
      if (!isObj(s)) continue;
      const w = Math.round(Number(s.w) * 100) / 100;
      const r = Math.round(Number(s.r));
      if (!(w > 0 && w <= 1000) || !(r >= 1 && r <= 1000)) continue;
      sets.push({ w: exercise.measure === 'weight_reps' ? w : null, r });
    }
    if (sets.length === 0) {
      result.skipped.invalid += 1;
      continue;
    }
    const sig = sets.map((s) => `${s.w === null ? '-' : s.w.toFixed(2)}x${s.r}`).join(',');
    if (existingSessions.take(`${exercise.id}|${when.at.toISOString()}|${sig}`)) {
      result.skipped.duplicates += 1;
      continue;
    }
    newSessions.push({ exerciseId: exercise.id, at: when.at, date: when.date, sets });
  }

  for (const part of chunks(newSessions)) {
    // RETURNING 의 순서에 기대지 않도록 ID 를 먼저 받아 두고 명시해서 넣는다.
    const ids = (
      await query<{ id: number }>(
        db,
        `SELECT nextval(pg_get_serial_sequence('workout_sessions', 'id')) AS id FROM generate_series(1, $1::int)`,
        [part.length],
      )
    ).map((r) => r.id);
    await query(
      db,
      `INSERT INTO workout_sessions (id, user_id, exercise_id, performed_at, local_date)
       SELECT t.id, $1, t.exercise_id, t.performed_at, t.local_date
         FROM unnest($2::bigint[], $3::bigint[], $4::timestamptz[], $5::date[])
              AS t(id, exercise_id, performed_at, local_date)`,
      [userId, ids, part.map((s) => s.exerciseId), part.map((s) => s.at), part.map((s) => s.date)],
    );
    const flat = part.flatMap((s, i) => s.sets.map((x, j) => ({ sessionId: ids[i]!, setNo: j + 1, w: x.w, r: x.r })));
    await query(
      db,
      `INSERT INTO workout_sets (session_id, set_no, weight_kg, reps)
       SELECT * FROM unnest($1::bigint[], $2::int[], $3::numeric[], $4::int[])`,
      [flat.map((f) => f.sessionId), flat.map((f) => f.setNo), flat.map((f) => f.w), flat.map((f) => f.r)],
    );
  }
  result.imported.sessions = newSessions.length;

  // 세션이 생긴 날은 운동 여부를 켠다 (운동 연동 규칙)
  const workoutDates = [...new Set(newSessions.map((s) => s.date))];
  for (const part of chunks(workoutDates)) {
    await query(
      db,
      `INSERT INTO daily_logs (user_id, local_date, exercised)
       SELECT $1, d, true FROM unnest($2::date[]) AS d
       ON CONFLICT (user_id, local_date) DO UPDATE SET exercised = true WHERE daily_logs.exercised = false`,
      [userId, part],
    );
  }

  // ---------------------------------------------------------------------------
  // 5) 체중 (그날 체중이 이미 있으면 기존 값 유지)
  // ---------------------------------------------------------------------------
  const weights: Array<{ date: string; kg: number }> = [];
  for (const [date, value] of legacyWeights) {
    const kg = typeof value === 'number' ? Math.round(value * 10) / 10 : Number.NaN;
    if (!isValidDateString(date) || date < '2000-01-01' || !(kg >= 20 && kg <= 300)) {
      result.skipped.invalid += 1;
      continue;
    }
    if (date > today) {
      result.skipped.future += 1;
      continue;
    }
    weights.push({ date, kg });
  }
  let written = 0;
  for (const part of chunks(weights)) {
    const rows = await query(
      db,
      `INSERT INTO daily_logs (user_id, local_date, weight_kg)
       SELECT $1, t.d, t.kg FROM unnest($2::date[], $3::numeric[]) AS t(d, kg)
       ON CONFLICT (user_id, local_date) DO UPDATE SET weight_kg = EXCLUDED.weight_kg
         WHERE daily_logs.weight_kg IS NULL
       RETURNING local_date`,
      [userId, part.map((w) => w.date), part.map((w) => w.kg)],
    );
    written += rows.length;
  }
  result.imported.weights = written;
  result.skipped.weights_existing = weights.length - written;

  await query(db, `INSERT INTO legacy_imports (user_id, source, payload_hash) VALUES ($1, $2, $3)`, [
    userId,
    IMPORT_SOURCE,
    hash,
  ]);
  return result;
}
