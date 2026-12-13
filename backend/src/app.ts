import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { config } from './config.js';
import { pool } from './db.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { apiLimiter } from './middleware/rateLimits.js';
import { adjustmentsRouter } from './routes/adjustments.js';
import { adminRouter } from './routes/admin.js';
import { coachRouter } from './routes/coach.js';
import { authRouter } from './routes/auth.js';
import { calendarRouter } from './routes/calendar.js';
import { daysRouter } from './routes/days.js';
import { homeRouter } from './routes/home.js';
import { importRouter } from './routes/import.js';
import { mealItemsRouter, mealsRouter } from './routes/meals.js';
import { meRouter } from './routes/me.js';
import { moneyRouter } from './routes/money.js';
import { statsRouter } from './routes/stats.js';
import { timeRouter } from './routes/time.js';
import { workoutsRouter } from './routes/workouts.js';

export function createApp() {
  const app = express();
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');

  app.use(helmet());
  if (config.corsOrigins.length > 0) {
    // 프론트엔드를 다른 출처에서 서빙할 때만 사용 (같은 사이트여야 SameSite=Strict 쿠키가 전송된다)
    app.use(cors({ origin: config.corsOrigins, credentials: true }));
  }
  // 요청 제한은 본문을 읽기 전에 건다 (한도를 넘긴 쪽의 본문을 읽고 파싱하느라 일하지 않게)
  app.use('/api', apiLimiter);

  // 본문은 200kb 까지만 읽는다. 가져오기(/api/import)만 2MB 를 받는데, 그 큰 본문은 로그인과 요청 제한을
  // 통과한 뒤에 가져오기 라우터 안에서 읽는다 (로그인하지 않은 요청이 2MB 를 파싱시키지 못하게).
  const jsonBody = express.json({ limit: '200kb' });
  app.use((req, res, next) => (req.path.startsWith('/api/import') ? next() : jsonBody(req, res, next)));
  app.use(cookieParser());

  // 간단한 접근 로그: 메서드/경로/상태/시간만. 본문·쿼리·파일은 남기지 않는다.
  if (!config.isTest) {
    app.use((req, res, next) => {
      const started = Date.now();
      res.on('finish', () => {
        console.info(`${req.method} ${req.path} ${res.statusCode} ${Date.now() - started}ms`);
      });
      next();
    });
  }

  // 상태 확인도 DB 를 한 번 조회한다 → 로그인 없이 부를 수 있으므로 요청 제한을 건다
  app.get('/healthz', apiLimiter, async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  });

  const api = express.Router();
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  api.use('/time', timeRouter);
  api.use('/auth', authRouter);
  api.use('/me', meRouter);
  api.use('/calendar', calendarRouter);
  api.use('/days', daysRouter);
  api.use('/meals', mealsRouter);
  api.use('/meal-items', mealItemsRouter);
  api.use('/stats', statsRouter);
  api.use('/adjustments', adjustmentsRouter);
  api.use('/coach', coachRouter);
  api.use('/workouts', workoutsRouter);
  api.use('/money', moneyRouter);
  api.use('/home', homeRouter);
  api.use('/import', importRouter);
  api.use('/admin', adminRouter);
  app.use('/api', api);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
