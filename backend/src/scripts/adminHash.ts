/**
 * 관리자 비밀번호의 해시 만들기 (.env 의 ADMIN_PASSWORD_HASH 에 넣는 값).
 *   npm run admin:hash            비밀번호를 물어본다 (입력한 글자는 화면에 보이지 않는다)
 *   echo '비밀번호' | npm run -s admin:hash   다른 명령에서 넘겨줄 때
 * 비밀번호 자체는 어디에도 저장하지 않는다. 같은 비밀번호라도 실행할 때마다 다른 값이 나온다(무작위 salt).
 */
import readline from 'node:readline';
import { config } from '../config.js';
import { formatStoredPassword, hashPassword } from '../lib/password.js';

async function readPassword(): Promise<string> {
  if (!process.stdin.isTTY) {
    let data = '';
    for await (const chunk of process.stdin) data += chunk;
    return data.replace(/\r?\n$/, '');
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  // 입력하는 글자를 화면에 찍지 않는다
  (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
    if (s.includes('관리자 비밀번호')) process.stderr.write(s);
  };
  const answer = await new Promise<string>((resolve) => rl.question('관리자 비밀번호: ', resolve));
  rl.close();
  process.stderr.write('\n');
  return answer;
}

const password = await readPassword();
if (password.length < 8) {
  console.error('비밀번호는 8자 이상이어야 합니다.');
  process.exitCode = 1;
} else {
  console.log(formatStoredPassword(await hashPassword(password, config.passwordIterations)));
}
