-- =============================================================================
-- 짠핏 - 복구 후 시퀀스 보정
--
--  논리 복제는 행은 전달하지만 시퀀스의 "다음 번호"는 전달하지 않는다.
--  그래서 복제본(또는 복제본에서 뜬 덤프)을 원본으로 승격하면 bigserial 컬럼의 시퀀스가
--  예전 값에 머물러 있어, 새 행을 넣을 때 PK 충돌이 난다.
--  복원 직후, 백엔드를 시작하기 전에 반드시 한 번 실행한다:
--
--    sudo -u postgres psql -d jjanfit -v ON_ERROR_STOP=1 -f deploy/replica/fix_sequences.sql
--
--  컬럼에 딸린 모든 시퀀스를 "그 컬럼의 최댓값 + 1" 로 맞춘다. 여러 번 실행해도 안전하다.
-- =============================================================================
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT sn.nspname AS seq_schema, s.relname AS seq_name,
           tn.nspname AS tbl_schema, t.relname AS tbl_name, a.attname AS col
      FROM pg_class s
      JOIN pg_namespace sn ON sn.oid = s.relnamespace
      JOIN pg_depend d     ON d.objid = s.oid AND d.deptype IN ('a','i')
      JOIN pg_class t      ON t.oid = d.refobjid
      JOIN pg_namespace tn ON tn.oid = t.relnamespace
      JOIN pg_attribute a  ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
     WHERE s.relkind = 'S'
  LOOP
    EXECUTE format(
      'SELECT setval(%L, COALESCE((SELECT max(%I) FROM %I.%I), 0) + 1, false)',
      quote_ident(r.seq_schema) || '.' || quote_ident(r.seq_name),
      r.col, r.tbl_schema, r.tbl_name);
    RAISE NOTICE '시퀀스 보정: %.% ← %.%(%)', r.seq_schema, r.seq_name, r.tbl_schema, r.tbl_name, r.col;
  END LOOP;
END $$;
