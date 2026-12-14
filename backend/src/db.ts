import path from 'node:path';
import pg from 'pg';
import { BACKEND_ROOT, config } from './config.js';

// numeric / bigint(count) 는 JS number 로, date 는 'YYYY-MM-DD' 문자열 그대로 받는다.
// (date 를 JS Date 로 바꾸면 서버 로컬 타임존에 따라 하루가 밀리는 버그가 생기므로 금지)
const NUMERIC_OID = 1700;
const INT8_OID = 20;
const DATE_OID = 1082;
pg.types.setTypeParser(NUMERIC_OID, (v: string) => Number(v));
pg.types.setTypeParser(INT8_OID, (v: string) => Number(v));
pg.types.setTypeParser(DATE_OID, (v: string) => v);

/** DATABASE_URL=pglite://<디렉터리> → PostgreSQL 설치 없이 도는 로컬 개발용 DB (운영 금지) */
const PGLITE_PREFIX = 'pglite://';
export const usesPglite = config.databaseUrl.startsWith(PGLITE_PREFIX);

async function createPool(): Promise<pg.Pool> {
  if (usesPglite) {
    if (config.isProduction) throw new Error('pglite:// 는 로컬 개발 전용입니다. 운영에서는 PostgreSQL 16 을 사용하세요.');
    const { createPglitePool } = await import('./lib/pglitePool.js');
    const dir = config.databaseUrl.slice(PGLITE_PREFIX.length);
    return createPglitePool({ dataDir: dir === 'memory' ? undefined : path.resolve(BACKEND_ROOT, dir) });
  }
  const p = new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.pgPoolMax,
    idleTimeoutMillis: 30_000,
    // 연결이 모두 쓰이고 있을 때 무한정 줄 세우지 않는다 → 밀려 있는 요청은 10초 뒤 오류로 끝난다
    connectionTimeoutMillis: 10_000,
  });
  p.on('error', (err) => {
    console.error('[db] idle client error:', err.message);
  });
  return p;
}

// ESM live binding: replacePool() 로 바꾸면 이 값을 import 한 모든 모듈이 새 풀을 본다.
export let pool: pg.Pool = await createPool();

/** 테스트 전용: 풀을 다른 구현(PGlite)으로 바꾼다. */
export function replacePool(next: pg.Pool): void {
  pool = next;
}

export type Db = pg.Pool | pg.PoolClient;
export type Row = pg.QueryResultRow;

export async function query<T extends Row = Row>(db: Db, text: string, params: unknown[] = []): Promise<T[]> {
  const res = await db.query<T>(text, params as unknown[]);
  return res.rows;
}

export async function queryOne<T extends Row = Row>(db: Db, text: string, params: unknown[] = []): Promise<T | null> {
  const rows = await query<T>(db, text, params);
  return rows[0] ?? null;
}

/** 트랜잭션 헬퍼. fn 이 throw 하면 ROLLBACK, 아니면 COMMIT. */
/** 고유 제약(UNIQUE)을 어겨서 난 오류인지 */
export function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string })?.code === '23505';
}

export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  } finally {
    client.release();
  }
}
