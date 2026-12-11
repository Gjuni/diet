import { PGlite, types } from '@electric-sql/pglite';
import type pg from 'pg';

/**
 * PGlite(프로세스 안에서 도는 PostgreSQL)를 `pg.Pool` 처럼 쓰게 해 주는 어댑터.
 *
 *  용도는 두 가지뿐이다.
 *   1) 단위 테스트: PostgreSQL 서버 없이 실제 SQL(제약·GENERATED 컬럼·트랜잭션)을 검증한다.
 *   2) 로컬 개발: DATABASE_URL=pglite://.pglite 로 두면 PostgreSQL 설치 없이 서버가 뜬다.
 *  운영에서는 쓰지 않는다 (db.ts 가 production 에서 pglite: 주소를 거부한다).
 *
 *  PGlite 는 세션이 하나뿐이라, 트랜잭션이 열려 있는 동안에는 그 트랜잭션을 연 쪽의 쿼리만
 *  통과시키고 나머지는 끝날 때까지 기다리게 한다. (커넥션 1개짜리 풀과 같은 격리 수준)
 */

const PARSERS = {
  // db.ts 의 pg 타입 파서와 같은 규칙: numeric/bigint → number, date → 'YYYY-MM-DD'
  [types.NUMERIC]: (v: string) => Number(v),
  [types.INT8]: (v: string) => Number(v),
  [types.DATE]: (v: string) => v,
  [types.BYTEA]: (v: string) => Buffer.from(v.startsWith('\\x') ? v.slice(2) : v, 'hex'),
};

// 문장 전체가 BEGIN / COMMIT / ROLLBACK 일 때만 트랜잭션 경계로 본다 (여러 문장 스크립트, SAVEPOINT 제외).
const BEGIN_RE = /^\s*(BEGIN|START\s+TRANSACTION)[^;]*;?\s*$/i;
const END_RE = /^\s*(COMMIT|END|ROLLBACK)\s*;?\s*$/i;

interface RawResult {
  rows: unknown[];
  fields: Array<{ name: string; dataTypeID: number }>;
  affectedRows?: number;
}

function toPgResult(r: RawResult | undefined) {
  const rows = r?.rows ?? [];
  return {
    rows,
    fields: r?.fields ?? [],
    rowCount: rows.length > 0 ? rows.length : (r?.affectedRows ?? 0),
    command: '',
    oid: 0,
  };
}

export type PglitePool = pg.Pool & { pglite: PGlite };

export async function createPglitePool(opts: { dataDir?: string } = {}): Promise<PglitePool> {
  const db = opts.dataDir ? await PGlite.create(opts.dataDir) : await PGlite.create();

  let txOwner: object | null = null;
  let waiters: Array<() => void> = [];
  const wake = () => {
    const w = waiters;
    waiters = [];
    for (const f of w) f();
  };

  async function run(who: object, text: string, params?: unknown[]) {
    const begins = BEGIN_RE.test(text);
    // 확인과 점유 사이에 await 가 없어야 두 호출이 동시에 통과하지 않는다.
    while (txOwner !== null && txOwner !== who) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    if (begins) txOwner = who;
    try {
      if (params && params.length > 0) {
        const values = params.map((v) => (v === undefined ? null : v));
        return toPgResult((await db.query(text, values, { parsers: PARSERS })) as RawResult);
      }
      // 매개변수가 없으면 pg 와 같이 단순 프로토콜(여러 문장 허용)로 실행한다.
      const all = (await db.exec(text, { parsers: PARSERS })) as RawResult[];
      return toPgResult(all[all.length - 1]);
    } finally {
      if (txOwner === who && END_RE.test(text)) {
        txOwner = null;
        wake();
      }
    }
  }

  const poolToken = {};
  const pool = {
    pglite: db,
    query: (text: string, params?: unknown[]) => run(poolToken, text, params),
    async connect() {
      const client = {
        query: (text: string, params?: unknown[]) => run(client, text, params),
        release() {
          // 트랜잭션을 닫지 않고 반납하면 되돌린 뒤 다른 쿼리를 풀어 준다.
          if (txOwner === client) void run(client, 'ROLLBACK').catch(() => undefined);
        },
      };
      return client;
    },
    on() {
      return pool;
    },
    async end() {
      await db.close();
    },
  };
  return pool as unknown as PglitePool;
}
