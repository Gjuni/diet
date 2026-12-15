import crypto from 'node:crypto';
import { base32Encode } from '../lib/totp.js';

/**
 * 관리자 2단계 인증(TOTP)의 비밀 키를 새로 만든다: `npm run admin:totp`
 *  ① 출력된 키를 인증 앱(Google Authenticator 등)에 "설정 키 입력"으로 넣고
 *  ② 서버 .env 에 ADMIN_TOTP_SECRET=<키> 를 적은 뒤 서버를 다시 시작한다.
 * 그 뒤로는 관리자 로그인에 인증 앱의 6자리 코드도 있어야 한다. 키는 화면에만 나오고 어디에도 저장하지 않는다.
 */
const secret = base32Encode(crypto.randomBytes(20));
console.log(`ADMIN_TOTP_SECRET=${secret}`);
console.log(`otpauth://totp/JJanFit:admin?secret=${secret}&issuer=JJanFit&algorithm=SHA1&digits=6&period=30`);
