import crypto from 'node:crypto';

/**
 * TOTP (RFC 6238): 인증 앱(Google Authenticator 등)의 6자리 코드. HMAC-SHA1, 30초 단위.
 * 비밀 키는 base32 글자열로 환경변수에만 둔다.
 */
const STEP_SEC = 30;
const DIGITS = 6;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(text: string): Buffer | null {
  const clean = text.toUpperCase().replace(/[\s=-]/g, '');
  if (!clean || [...clean].some((c) => !ALPHABET.includes(c))) return null;
  let bits = '';
  for (const c of clean) bits += ALPHABET.indexOf(c).toString(2).padStart(5, '0');
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(Number.parseInt(bits.slice(i, i + 8), 2));
  return bytes.length >= 10 ? Buffer.from(bytes) : null; // 80비트 미만의 키는 받지 않는다
}

export function base32Encode(bytes: Buffer): string {
  let bits = '';
  for (const b of bytes) bits += b.toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i < bits.length; i += 5) out += ALPHABET[Number.parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  return out;
}

/** 그 시간 칸(counter)의 코드 */
export function totpCode(key: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const value = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return String(value).padStart(DIGITS, '0');
}

/**
 * 코드가 맞으면 그 시간 칸의 번호, 아니면 null. 시계 차이를 생각해 앞뒤 한 칸(±30초)까지 받는다.
 * 같은 코드를 다시 쓰지 못하게, 부르는 쪽은 돌려받은 번호가 마지막으로 쓴 번호보다 클 때만 받아야 한다.
 */
export function verifyTotp(secret: string, code: string, nowMs: number): number | null {
  const key = base32Decode(secret);
  const given = code.replace(/\s/g, '');
  if (!key || !/^\d{6}$/.test(given)) return null;
  const current = Math.floor(nowMs / 1000 / STEP_SEC);
  for (const counter of [current, current - 1, current + 1]) {
    const expected = Buffer.from(totpCode(key, counter));
    if (crypto.timingSafeEqual(expected, Buffer.from(given))) return counter;
  }
  return null;
}
