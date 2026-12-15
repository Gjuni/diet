import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { BACKEND_ROOT } from '../config.js';

const pbkdf2Raw = promisify(crypto.pbkdf2);

/**
 * 해시 계산(60만 회 반복)은 요청 하나가 CPU 를 수백 ms 쓴다. 동시에 도는 계산 수에 상한을 두어,
 * 로그인 요청이 몰려도 다른 요청(기록 조회·저장)이 밀리지 않게 한다. 넘는 요청은 차례를 기다린다.
 */
const MAX_CONCURRENT_HASHES = 3;
let hashing = 0;
const waiting: Array<() => void> = [];
const pbkdf2: typeof pbkdf2Raw = async (...args) => {
  if (hashing < MAX_CONCURRENT_HASHES) hashing += 1;
  else await new Promise<void>((resolve) => waiting.push(resolve)); // 앞사람이 끝나면 그 자리를 넘겨받는다
  try {
    return await pbkdf2Raw(...args);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else hashing -= 1;
  }
};

export const PASSWORD_ALGO = 'pbkdf2-sha256';
export const SALT_BYTES = 16;
const KEY_BYTES = 32;

export interface StoredPassword {
  hash: Buffer;
  salt: Buffer;
  algo: string;
  iterations: number;
}

/** 비밀번호 정규화: 유니코드 조합 차이(NFC/NFD)로 같은 비밀번호가 다르게 해시되는 것을 막는다 */
function normalize(password: string): string {
  return password.normalize('NFKC');
}

/** 사용자별 랜덤 salt(16바이트) + PBKDF2-HMAC-SHA256 */
export async function hashPassword(password: string, iterations: number): Promise<StoredPassword> {
  const salt = crypto.randomBytes(SALT_BYTES);
  const hash = await pbkdf2(normalize(password), salt, iterations, KEY_BYTES, 'sha256');
  return { hash, salt, algo: PASSWORD_ALGO, iterations };
}

/** 저장된 파라미터(알고리즘/반복 횟수/salt)로 다시 계산해 상수시간 비교 */
export async function verifyPassword(password: string, stored: StoredPassword): Promise<boolean> {
  if (stored.algo !== PASSWORD_ALGO) return false;
  const derived = await pbkdf2(normalize(password), stored.salt, stored.iterations, stored.hash.length, 'sha256');
  return derived.length === stored.hash.length && crypto.timingSafeEqual(derived, stored.hash);
}

/**
 * 해시를 글자 한 줄로 (환경변수에 넣는 용도): `pbkdf2-sha256:<반복 횟수>:<salt>:<hash>` (salt·hash 는 base64url)
 * 비밀번호 자체는 어디에도 적지 않는다.
 */
export function formatStoredPassword(p: StoredPassword): string {
  return [p.algo, p.iterations, p.salt.toString('base64url'), p.hash.toString('base64url')].join(':');
}

export function parseStoredPassword(text: string): StoredPassword | null {
  const [algo, iterations, salt, hash, ...rest] = text.trim().split(':');
  const n = Number(iterations);
  if (rest.length > 0 || algo !== PASSWORD_ALGO || !Number.isInteger(n) || n < 100_000 || !salt || !hash) return null;
  const stored = { algo, iterations: n, salt: Buffer.from(salt, 'base64url'), hash: Buffer.from(hash, 'base64url') };
  return stored.salt.length >= SALT_BYTES && stored.hash.length === KEY_BYTES ? stored : null;
}

/** 반복 횟수를 올렸거나 알고리즘이 바뀌었으면 다음 로그인 때 재해시 */
export function needsRehash(stored: { algo: string; iterations: number }, currentIterations: number): boolean {
  return stored.algo !== PASSWORD_ALGO || stored.iterations < currentIterations;
}

const DUMMY_SALT = crypto.randomBytes(SALT_BYTES);

/** 존재하지 않는 계정에도 비슷한 시간이 걸리게 해 계정 존재 여부가 응답 시간으로 드러나지 않게 한다 */
export async function dummyVerify(iterations: number): Promise<void> {
  await pbkdf2('dummy-password', DUMMY_SALT, iterations, KEY_BYTES, 'sha256');
}

export const PASSWORD_MIN_LENGTH = 10;

let commonList: Set<string> | null = null;
/** 자주 쓰이는 비밀번호 목록 (data/common-passwords.txt). 파일이 없으면 아래의 규칙만 쓴다 */
function commonPasswords(): Set<string> {
  if (commonList) return commonList;
  try {
    const text = fs.readFileSync(path.join(BACKEND_ROOT, 'data', 'common-passwords.txt'), 'utf8');
    commonList = new Set(text.split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith('#')));
  } catch {
    commonList = new Set();
  }
  return commonList;
}

/** 흔한 낱말. 뒤에 숫자·기호만 붙인 비밀번호("password2026!")는 사전 대입에 바로 뚫린다 */
const COMMON_WORDS = ['password', 'passw0rd', 'p@ssword', 'p@ssw0rd', 'qwerty', 'qwertyuiop', 'asdfgh', 'asdfghjkl', 'zxcvbn', 'zxcvbnm', 'iloveyou', 'welcome', 'letmein', 'admin', 'login', 'abc', 'abcd', 'test', 'qwer', 'asdf', 'zxcv', 'jjanfit', '짠핏'];
const ROWS = ['1234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm', 'abcdefghijklmnopqrstuvwxyz'];

/** 쉽게 맞힐 수 있는 꼴인가: 목록에 있음 / 같은 글자 반복 / 이어지는 글자 / 짧은 조각의 반복 / 흔한 낱말 + 숫자·기호 */
export function isCommonPassword(password: string): boolean {
  const p = password.normalize('NFKC').toLowerCase();
  if (commonPasswords().has(p)) return true;
  if (new Set(p).size <= 2) return true;
  // 자판·숫자·알파벳 순서대로(또는 거꾸로) 이어진 글자
  if (ROWS.some((row) => (row + row).includes(p) || (row + row).split('').reverse().join('').includes(p))) return true;
  // 4자 이하 조각의 반복 (abcabcabcabc, 1212121212)
  for (let n = 1; n <= 4; n++) if (p.length % n === 0 && p.slice(0, n).repeat(p.length / n) === p) return true;
  // 흔한 낱말에 숫자·기호만 붙였다
  const rest = COMMON_WORDS.reduce((s, w) => s.split(w).join(''), p);
  return rest.length < p.length && /^[\d\s!@#$%^&*()_+\-=.,~?]*$/.test(rest);
}

/**
 * 비밀번호 정책: 10자 이상, 흔한 비밀번호가 아닐 것, 이메일·닉네임이 들어 있지 않을 것. 위반 시 메시지, 통과 시 null.
 * 길면 글자 종류(영문+숫자)는 따지지 않는다: 긴 문장형 비밀번호가 짧고 복잡한 것보다 안전하다.
 */
export function passwordPolicyError(password: string, ctx?: { email?: string; nickname?: string }): string | null {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) return `비밀번호는 ${PASSWORD_MIN_LENGTH}자 이상이어야 합니다.`;
  if (password.length > 128) return '비밀번호는 128자 이하여야 합니다.';
  if (isCommonPassword(password)) return '너무 흔한 비밀번호입니다. 다른 비밀번호를 사용해 주세요.';
  const lower = normalize(password).toLowerCase();
  const local = ctx?.email?.split('@')[0]?.toLowerCase();
  const nickname = ctx?.nickname?.trim().toLowerCase();
  if ((local && local.length >= 4 && lower.includes(local)) || (nickname && nickname.length >= 3 && lower.includes(nickname))) {
    return '이메일이나 닉네임이 들어간 비밀번호는 사용할 수 없습니다.';
  }
  return null;
}

// 헷갈리는 문자(0/O, 1/l/I) 제외
const TEMP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

/** 임시 비밀번호: 암호학적 난수(crypto.randomInt, modulo bias 없음), 기본 14자, 영문+숫자 포함 */
export function generateTempPassword(length = 14): string {
  if (length < 12) throw new Error('임시 비밀번호는 12자 이상이어야 합니다.');
  for (;;) {
    let out = '';
    for (let i = 0; i < length; i++) out += TEMP_ALPHABET[crypto.randomInt(TEMP_ALPHABET.length)];
    if (/[A-Za-z]/.test(out) && /[0-9]/.test(out)) return out;
  }
}
