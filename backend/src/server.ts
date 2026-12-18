import { createApp } from './app.js';
import { config } from './config.js';
import { pool, usesPglite, withTransaction } from './db.js';
import { startScheduler } from './jobs/scheduler.js';
import { applyDdl } from './lib/schema.js';
import { getAnalysisJobs } from './services/analysisJobs.js';
import { backfillDefaults } from './services/defaults.js';
import { paidStatus } from './services/foodAi.js';
import { foodDataStatus, refreshFoodDataIfStale } from './services/foodData.js';
import { getKeyPool } from './services/gemini.js';
import { getMoneyScans } from './services/moneyScans.js';

if (usesPglite) {
  // 로컬 개발용 내장 DB(pglite://): 다른 프로세스가 같은 디렉터리를 동시에 열 수 없으므로
  // `npm run db:init` 을 따로 돌리는 대신 서버가 뜰 때 스키마와 시드를 적용한다 (여러 번 실행해도 안전).
  await applyDdl(pool);
  await withTransaction((db) => backfillDefaults(db));
  console.warn('[server] DATABASE_URL=pglite:// — 로컬 개발용 내장 DB 를 사용합니다 (운영에서는 PostgreSQL 16).');
}

const app = createApp();
const keyPool = getKeyPool();
const jobs = getAnalysisJobs();

await jobs.start();

// 음식 자료: 받아 둔 것을 읽고, 없거나 오래됐으면 뒤에서 식약처 API 로 다시 받는다 (서버가 뜨는 것을 기다리게 하지 않는다)
void refreshFoodDataIfStale();

const onListening = () => {
  console.info(`[server] http://localhost:${config.port} (env=${config.nodeEnv}, model=${config.gemini.model})`);
  const paid = paidStatus().map((p) => p.model);
  if (paid.length > 0) console.info(`[server] 음식 분석 순서: ${[...paid, 'Gemini'].join(' → ')}`);
  if (keyPool.size === 0) {
    if (paid.length === 0) console.warn('[server] GEMINI_API_KEYS 가 없어 사진 분석은 비활성화됩니다 (수동 입력만 가능).');
  } else {
    console.info(`[server] Gemini 키 ${keyPool.size}개: ${keyPool.status().map((s) => s.label).join(', ')}`);
  }
  const food = foodDataStatus();
  console.info(`[server] 음식 자료(식약처): 음식 ${food.foods}개, 프랜차이즈 메뉴 ${food.menus}개${food.fetchedAt ? ` (${food.fetchedAt.toISOString().slice(0, 10)} 에 받음)` : ' — 아직 받지 못했습니다'}`);
  console.info(`[server] 분석 임시 저장소: ${jobs.store.directory} (TTL ${config.analysis.imageTtlSec}초, 암호화)`);
};
const server = config.listenHost ? app.listen(config.port, config.listenHost, onListening) : app.listen(config.port, onListening);

if (config.enableScheduler) startScheduler();

function shutdown(signal: string) {
  console.info(`[server] ${signal} 수신, 종료합니다.`);
  getMoneyScans().stop(); // 읽고 있던 가계부 사진과 읽은 내용을 버린다
  server.close(() => {
    jobs
      .stop() // 남은 임시 이미지 즉시 파기
      .finally(() => pool.end().finally(() => process.exit(0)));
  });
  setTimeout(() => {
    void jobs.stop().finally(() => process.exit(1));
  }, 10_000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
