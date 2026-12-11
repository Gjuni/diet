import fs from 'node:fs';
import path from 'node:path';
import { BACKEND_ROOT } from '../config.js';
import { query, type Db } from '../db.js';

/**
 * DDL 파일 (실행 순서대로). 여러 번 실행해도 안전하다.
 * 논리 복제본(subscriber)에도 같은 파일을 적용한다 → 여기에는 INSERT 를 넣지 않는다.
 */
export const DDL_FILES = ['schema.sql', 'money.sql'] as const;

export function ddlPath(name: (typeof DDL_FILES)[number]): string {
  return path.join(BACKEND_ROOT, 'db', name);
}

export async function applyDdl(db: Db): Promise<void> {
  for (const name of DDL_FILES) {
    await query(db, fs.readFileSync(ddlPath(name), 'utf8'));
  }
}
