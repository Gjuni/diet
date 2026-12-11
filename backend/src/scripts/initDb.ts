/**
 * DB 초기화 (psql 이 없는 환경용). 여러 번 실행해도 안전하다.
 *   npm run db:init               ① DDL: db/schema.sql → db/money.sql   ② 시드: 기본 카테고리 채우기
 *   npm run db:init -- --ddl-only  DDL 만 (복제본처럼 데이터를 직접 넣으면 안 되는 DB 용)
 *   npm run db:init -- --seed-only 시드만 (deploy/replica/migrate.sh 가 원본에서 실행)
 */
import { pool, withTransaction } from '../db.js';
import { applyDdl, DDL_FILES } from '../lib/schema.js';
import { backfillDefaults } from '../services/defaults.js';

const ddlOnly = process.argv.includes('--ddl-only');
const seedOnly = process.argv.includes('--seed-only');

try {
  if (!seedOnly) {
    await applyDdl(pool);
    console.info(`[db:init] DDL 적용 완료: ${DDL_FILES.join(', ')}`);
  }
  if (!ddlOnly) {
    const r = await withTransaction((db) => backfillDefaults(db));
    console.info(`[db:init] 시드 완료: 사용자 ${r.users}명 중 가계부 ${r.money}명, 운동 ${r.workouts}명에게 기본 카테고리 생성`);
  }
} catch (err) {
  console.error('[db:init] 실패:', (err as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
