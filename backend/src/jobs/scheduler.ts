import cron from 'node-cron';
import { config } from '../config.js';
import { pool } from '../db.js';
import { KST_TIMEZONE } from '../lib/time.js';
import { refreshFoodDataIfStale } from '../services/foodData.js';
import { getLabelVerifier } from '../services/verifyLabel.js';
import { runWeeklyAdjustments } from '../services/weeklyAdjustment.js';

/**
 * 내장 스케줄러 (ENABLE_SCHEDULER=true)
 *  - 매주 월요일 00:05 KST: 주간 칼로리 조정 (본 실행)
 *  - 월요일 01:05 ~ 22:05 KST 매시: 키 소진/혼잡으로 미뤄진 사용자 재시도
 *    (무료 티어 일일 쿼터는 태평양시 자정 = 한국시간 16:00~17:00 에 리셋되므로 그 이후 재시도로 처리된다)
 *  - 월요일 23:05 KST: 마지막 실행 — 그래도 실패하면 조정 0 으로 기록
 *  - 매일 04:00 KST: 만료 토큰 / 저장하지 않은 분석 결과 / 오래된 AI 원본 정리, 검증 모델이 아직 무료인지 확인
 *  - 매일 04:20 KST: 음식 자료가 오래됐으면(기본 7일) 식약처 API 에서 다시 받는다
 * 서버를 여러 대 띄워도 advisory lock + UNIQUE(user_id, week_start) 로 사용자당 1회만 반영된다.
 * 외부 cron 을 쓰려면 ENABLE_SCHEDULER=false 로 끄고 `npm run job:weekly:prod` 를 호출한다.
 */
export function startScheduler() {
  const weekly = (finalAttempt: boolean) => () => {
    runWeeklyAdjustments({ finalAttempt }).catch((err: Error) => console.error('[weekly] 배치 실패:', err.message));
  };
  cron.schedule('5 0 * * 1', weekly(false), { timezone: KST_TIMEZONE, name: 'weekly-adjustment' });
  cron.schedule('5 1-22 * * 1', weekly(false), { timezone: KST_TIMEZONE, name: 'weekly-adjustment-retry' });
  cron.schedule('5 23 * * 1', weekly(true), { timezone: KST_TIMEZONE, name: 'weekly-adjustment-final' });

  cron.schedule(
    '0 4 * * *',
    () => {
      cleanup().catch((err: Error) => console.error('[cleanup] 실패:', err.message));
      // 영양성분 검증에 쓰는 모델이 아직 있고 무료인지 (아니면 Gemini 만으로 확인하는 방식으로 돌아간다)
      getLabelVerifier()
        .checkFree()
        .catch((err: Error) => console.error('[verify] 무료 여부 확인 실패:', err.message));
    },
    { timezone: KST_TIMEZONE, name: 'daily-cleanup' },
  );
  cron.schedule('20 4 * * *', () => void refreshFoodDataIfStale(), { timezone: KST_TIMEZONE, name: 'food-data-refresh' });
  console.info('[scheduler] 주간 조정(월 00:05 KST + 재시도), 일일 정리(04:00 KST) 등록');
}

export async function cleanup() {
  const tokens = await pool.query(`DELETE FROM refresh_tokens WHERE expires_at < now() - interval '7 days'`);
  const resets = await pool.query(`DELETE FROM password_resets WHERE created_at < now() - interval '30 days'`);
  // 분석 결과(JSON)는 식사로 저장하는 순간 비운다. 저장하지 않은 결과는 하루 뒤 여기서 비운다 (쓰지 않는 데이터는 들고 있지 않는다).
  const results = await pool.query(
    `UPDATE food_analysis_jobs SET result = NULL
      WHERE result IS NOT NULL AND status = 'succeeded' AND created_at < now() - make_interval(hours => $1)`,
    [config.analysis.resultTtlHours],
  );
  // 사용량 집계에 쓰는 행(날짜·상태·토큰 수·걸린 시간)은 30일 보관
  const jobs = await pool.query(
    `DELETE FROM food_analysis_jobs WHERE created_at < now() - interval '30 days' AND status NOT IN ('queued', 'processing', 'needs_closeup')`,
  );
  // 음식에 붙여 둔 AI 원본(이름·먹은 양·읽은 숫자)은 30일 뒤 비운다
  const aiRaw = await pool.query(
    `UPDATE meal_items SET ai_raw = NULL WHERE ai_raw IS NOT NULL AND created_at < now() - make_interval(days => $1)`,
    [config.analysis.aiRawDays],
  );
  const keyUsage = await pool.query(`DELETE FROM gemini_key_usage WHERE usage_date < current_date - 90`);
  // 오래 승인되지 않은 가입 요청은 지운다 (이메일 소유를 확인하지 않으므로 남의 주소를 선점한 것일 수 있다)
  const stale = await pool.query(`DELETE FROM users WHERE status = 'pending' AND created_at < now() - make_interval(days => $1)`, [config.pendingAccountDays]);
  const failures = await pool.query(`DELETE FROM login_failures WHERE window_start < now() - interval '1 day' AND (locked_until IS NULL OR locked_until < now())`);
  console.info(`[cleanup] pending_accounts=${stale.rowCount} login_failures=${failures.rowCount}`);
  console.info(
    `[cleanup] refresh_tokens=${tokens.rowCount} password_resets=${resets.rowCount} analysis_results=${results.rowCount} analysis_jobs=${jobs.rowCount} ai_raw=${aiRaw.rowCount} key_usage=${keyUsage.rowCount}`,
  );
}
