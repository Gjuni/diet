/**
 * 음식 자료 받기: `npm run food:sync` (운영: `npm run food:sync:prod`)
 *   식약처 API 에서 음식 자료를 받아 data/cache/food-data.json 에 쓴다 (1~7분).
 *   서버도 켤 때와 날마다 스스로 확인하지만, 배포할 때 미리 받아 두면 다시 켜자마자 자료를 쓸 수 있다.
 *   --if-stale  받아 둔 자료가 없거나 오래됐을 때만 받는다
 * 받지 못했는데 쓸 자료도 없으면 실패(1)로 끝난다.
 */
import { foodDataStatus, refreshFoodData, refreshFoodDataIfStale } from '../services/foodData.js';

const job = process.argv.includes('--if-stale') ? refreshFoodDataIfStale() : refreshFoodData();
const ok = job ? await job : true;
const s = foodDataStatus();
if (s.foods === 0) {
  console.error('[food:sync] 음식 자료가 없습니다. backend/.env 의 MFDS_FOOD_API_KEY 를 확인하세요.');
  process.exitCode = 1;
} else {
  console.info(`[food:sync] 음식 ${s.foods}개, 프랜차이즈 메뉴 ${s.menus}개 (받은 때: ${s.fetchedAt?.toISOString() ?? '모름'})${ok ? '' : ' — 이번에는 받지 못해 가지고 있던 자료를 씁니다'}`);
}
