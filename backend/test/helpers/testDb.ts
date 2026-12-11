import crypto from 'node:crypto';
import pg from 'pg';
import { replacePool } from '../../src/db.js';
import { createPglitePool } from '../../src/lib/pglitePool.js';
import { applyDdl } from '../../src/lib/schema.js';

/** 테스트가 쓰는 DB. `query(db, ...)` 로 직접 들여다보고, 끝나면 `db.end()` 로 정리한다. */
export type TestDb = pg.Pool;

/**
 * 테스트용 DB 를 만들어 앱의 풀로 끼워 넣는다. 실제 SQL 이 그대로 실행되므로
 * 제약(CHECK / FK / UNIQUE)·GENERATED 컬럼·트랜잭션까지 검증된다.
 *
 *  - 기본: 프로세스 안에서 도는 PostgreSQL(PGlite). 외부 서버가 필요 없다.
 *  - TEST_DATABASE_URL 을 주면: 그 PostgreSQL 서버에 테스트 파일마다 새 데이터베이스를 만들어 쓰고, 끝나면 지운다.
 *      TEST_DATABASE_URL=postgres://<CREATEDB 권한이 있는 계정>:<비밀번호>@127.0.0.1:5432/postgres npm test
 *    운영과 같은 버전(PostgreSQL 16)에서 같은 테스트를 돌려 볼 때 쓴다.
 */
export async function createTestDb(opts: { applySchema?: boolean } = {}): Promise<TestDb> {
  const url = process.env.TEST_DATABASE_URL;
  const pool = url ? await createServerDb(url) : await createPglitePool();
  replacePool(pool);
  if (opts.applySchema !== false) await applyDdl(pool);
  return pool;
}

async function createServerDb(adminUrl: string): Promise<pg.Pool> {
  const name = `jjanfit_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const target = new URL(adminUrl);
  target.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: target.toString(), max: 5 });
  const close = pool.end.bind(pool);
  // 끝나면 연결을 닫고 테스트 데이터베이스를 지운다
  pool.end = (async () => {
    await close();
    const cleaner = new pg.Client({ connectionString: adminUrl });
    await cleaner.connect();
    await cleaner.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await cleaner.end();
  }) as typeof pool.end;
  return pool;
}
