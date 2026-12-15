import { describe, expect, it } from 'vitest';
import {
  generateTempPassword,
  hashPassword,
  isCommonPassword,
  needsRehash,
  passwordPolicyError,
  verifyPassword,
} from '../src/lib/password.js';
import {
  signAccessToken,
  signPasswordChangeToken,
  TokenError,
  verifyAccessToken,
  verifyPasswordChangeToken,
} from '../src/lib/tokens.js';

// 테스트 속도를 위해 반복 횟수를 낮춘다 (운영은 600,000 이상, config 에서 강제)
const ITER = 1000;

describe('PBKDF2-HMAC-SHA256 비밀번호 해시', () => {
  it('해시/검증, 사용자별 랜덤 salt', async () => {
    const a = await hashPassword('abc12345', ITER);
    const b = await hashPassword('abc12345', ITER);
    expect(a.algo).toBe('pbkdf2-sha256');
    expect(a.iterations).toBe(ITER);
    expect(a.salt.length).toBeGreaterThanOrEqual(16);
    expect(a.salt.equals(b.salt)).toBe(false);
    expect(a.hash.equals(b.hash)).toBe(false);
    expect(await verifyPassword('abc12345', a)).toBe(true);
    expect(await verifyPassword('abc12346', a)).toBe(false);
  });

  it('저장된 반복 횟수로 검증하고, 낮으면 재해시 대상', async () => {
    const old = await hashPassword('abc12345', ITER);
    expect(await verifyPassword('abc12345', old)).toBe(true);
    expect(needsRehash(old, 600_000)).toBe(true);
    expect(needsRehash({ algo: 'pbkdf2-sha256', iterations: 600_000 }, 600_000)).toBe(false);
    expect(await verifyPassword('abc12345', { ...old, algo: 'md5' })).toBe(false);
  });

  it('유니코드 정규화(NFC/NFD) 차이를 흡수', async () => {
    const h = await hashPassword('비밀번호abc1'.normalize('NFC'), ITER);
    expect(await verifyPassword('비밀번호abc1'.normalize('NFD'), h)).toBe(true);
  });
});

describe('비밀번호 정책 / 임시 비밀번호', () => {
  it('10자 이상. 길면 글자 종류는 따지지 않는다 (긴 문장형 비밀번호를 받는다)', () => {
    expect(passwordPolicyError('abcd1234')).toContain('10자');
    expect(passwordPolicyError('Ab1!xyz9w')).toContain('10자');
    expect(passwordPolicyError('correct horse battery')).toBeNull();
    expect(passwordPolicyError('maple-river-4821')).toBeNull();
    expect(passwordPolicyError('겨울바다에서먹은붕어빵')).toBeNull();
    expect(passwordPolicyError('a'.repeat(129))).toContain('128자');
  });

  it('흔한 비밀번호는 받지 않는다: 목록, 같은 글자, 이어지는 글자, 짧은 조각의 반복, 흔한 낱말 + 숫자', () => {
    for (const weak of ['1q2w3e4r5t', 'Password1234', 'password2026!', 'qwerty123456', 'QWERTYUIOP', '1234567890', '0987654321', 'abcdefghijkl', 'aaaaaaaaaaaa', 'abababababab', 'abcabcabcabc', '1212121212', 'iloveyou123', 'admin!@#2026', '짠핏12345678']) {
      expect(passwordPolicyError(weak), weak).toContain('흔한');
    }
    // 흔한 낱말이 들어 있어도 다른 말과 섞였으면 괜찮다
    expect(passwordPolicyError('test-drive-99-otters')).toBeNull();
    expect(isCommonPassword('x7Kp2mQ9vL4w')).toBe(false);
  });

  it('이메일이나 닉네임이 들어간 비밀번호는 받지 않는다', () => {
    expect(passwordPolicyError('minsu-kim-2026!', { email: 'minsu@example.com' })).toContain('이메일이나 닉네임');
    expect(passwordPolicyError('나는짠돌이대장이다99', { nickname: '짠돌이대장' })).toContain('이메일이나 닉네임');
    // 아주 짧은 이메일 앞부분·닉네임은 보지 않는다 (어떤 비밀번호에나 들어 있을 수 있다)
    expect(passwordPolicyError('maple-river-4821', { email: 'ma@example.com', nickname: 'r' })).toBeNull();
    expect(passwordPolicyError('maple-river-4821', { email: 'other@example.com', nickname: '다른사람' })).toBeNull();
  });

  it('해시 계산은 동시에 3개까지만 돈다 (몰려도 모두 끝난다)', async () => {
    const all = await Promise.all(Array.from({ length: 8 }, (_, i) => hashPassword(`pw-${i}`, 1000)));
    expect(all).toHaveLength(8);
    expect(await verifyPassword('pw-7', all[7]!)).toBe(true);
    expect(await verifyPassword('pw-6', all[7]!)).toBe(false);
  });

  it('임시 비밀번호는 12자 이상, 영문+숫자, 매번 다름', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const p = generateTempPassword();
      expect(p.length).toBeGreaterThanOrEqual(12);
      expect(p).toMatch(/[A-Za-z]/);
      expect(p).toMatch(/[0-9]/);
      expect(p).not.toMatch(/[0O1lI]/);
      seen.add(p);
    }
    expect(seen.size).toBe(200);
    expect(() => generateTempPassword(8)).toThrow();
  });
});

describe('JWT', () => {
  it('Access Token payload 는 userId / tokenVersion 만', () => {
    const t = signAccessToken({ userId: 'u1', tokenVersion: 3 });
    const payload = JSON.parse(Buffer.from(t.split('.')[1]!, 'base64url').toString());
    expect(Object.keys(payload).sort()).toEqual(['exp', 'iat', 'tokenVersion', 'userId']);
    expect(payload.exp - payload.iat).toBe(15 * 60);
    expect(verifyAccessToken(t)).toEqual({ userId: 'u1', tokenVersion: 3 });
  });

  it('비밀번호 변경 전용 토큰은 일반 API 토큰으로 쓸 수 없다 (그 반대도)', () => {
    const restricted = signPasswordChangeToken({ userId: 'u1', tokenVersion: 0, resetId: 'r1' });
    expect(() => verifyAccessToken(restricted)).toThrow(TokenError);
    const access = signAccessToken({ userId: 'u1', tokenVersion: 0 });
    expect(() => verifyPasswordChangeToken(access)).toThrow(TokenError);
    expect(verifyPasswordChangeToken(restricted)).toMatchObject({ userId: 'u1', resetId: 'r1', scope: 'password_change' });
  });

  it('alg=none / 변조 토큰 거부', () => {
    const t = signAccessToken({ userId: 'u1', tokenVersion: 0 });
    const [h, p] = t.split('.');
    const none = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${p}.`;
    expect(() => verifyAccessToken(none)).toThrow(TokenError);
    const tampered = `${h}.${Buffer.from(JSON.stringify({ userId: 'u2', tokenVersion: 0 })).toString('base64url')}.${t.split('.')[2]}`;
    expect(() => verifyAccessToken(tampered)).toThrow(TokenError);
  });
});
