import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    env: {
      NODE_ENV: 'test',
      SKIP_DOTENV: '1',
      JWT_SECRET: 'test-secret-test-secret-test-secret-0123456789',
      ENABLE_SCHEDULER: 'false',
      FOOD_DB_LOOKUP: 'false',
      // 사진을 다시 보는 2단계는 꺼 둔다 (요청 수를 세는 기존 테스트가 많다). 2단계는 foodConfirm.test.ts 가 켜서 본다
      FOOD_CONFIRM: 'false',
      // 받아 둔 음식 자료를 읽지 않는다 (테스트는 test/fixtures 의 줄로 자료를 만든다)
      FOOD_DATA_CACHE: 'test/fixtures/.no-food-data.json',
      // 가입 승인은 꺼 둔다 (기존 테스트는 가입하면 바로 로그인된다). 승인 흐름은 admin.test.ts 가 켜서 본다
      SIGNUP_REQUIRES_APPROVAL: 'false',
      // 테스트용 관리자 계정: admin@example.com / admin-pass-1234
      ADMIN_EMAIL: 'admin@example.com',
      ADMIN_PASSWORD_HASH: 'pbkdf2-sha256:600000:0Cb5HyC6f4QgJIbwS8v9jw:g3abC1AprStuHXPZIRfXmdnW_j8l1opmpPwwgepZ8eU',
      GEMINI_API_KEY: 'test-key',
      GEMINI_MODEL: 'gemini-3.8-flash',
      GEMINI_THINKING_LEVEL: 'medium',
    },
  },
});
