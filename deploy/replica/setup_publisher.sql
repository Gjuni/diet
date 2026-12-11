-- =============================================================================
-- 짠핏 - A1(원본): 복제 계정, 백업 계정, publication 만들기
--
--  먼저 스키마가 있어야 한다 (backend 에서 `npm run db:init:prod`).
--  실행 (A1, 비밀번호는 명령줄 변수로 넘기고 파일에 적지 않는다):
--    sudo -u postgres psql -d jjanfit -v ON_ERROR_STOP=1 \
--      -v repl_password="$REPL_PASSWORD" -v backup_password="$BACKUP_PASSWORD" \
--      -f deploy/replica/setup_publisher.sql
--  여러 번 실행해도 안전하다 (계정이 있으면 비밀번호만 다시 맞춘다).
-- =============================================================================
\if :{?repl_password}
\else
  \echo 'repl_password 변수가 필요합니다 (-v repl_password=...)'
  \quit
\endif
\if :{?backup_password}
\else
  \echo 'backup_password 변수가 필요합니다 (-v backup_password=...)'
  \quit
\endif

-- 복제 계정: Micro 의 subscription 이 이 계정으로 접속한다
SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'replicator') AS need_replicator \gset
\if :need_replicator
  CREATE USER replicator WITH REPLICATION LOGIN;
\endif
ALTER USER replicator WITH REPLICATION LOGIN PASSWORD :'repl_password';

GRANT CONNECT ON DATABASE jjanfit TO replicator;
GRANT USAGE ON SCHEMA public, money TO replicator;
GRANT SELECT ON ALL TABLES IN SCHEMA public, money TO replicator;
-- 앞으로 만들 테이블에도 SELECT 를 준다 (새 테이블의 초기 복사에 필요).
-- 기본 권한은 "테이블을 만드는 계정"별로 정해지므로, 앱 계정(jjanfit_app)이 만드는 테이블에 걸어야 한다.
ALTER DEFAULT PRIVILEGES FOR ROLE jjanfit_app IN SCHEMA public GRANT SELECT ON TABLES TO replicator;
ALTER DEFAULT PRIVILEGES FOR ROLE jjanfit_app IN SCHEMA money  GRANT SELECT ON TABLES TO replicator;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO replicator;
ALTER DEFAULT PRIVILEGES IN SCHEMA money  GRANT SELECT ON TABLES TO replicator;

-- 백업 계정: 읽기 전용. 복제본이 뒤처졌을 때 Micro 가 원본에서 직접 덤프한다
SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'backup_ro') AS need_backup \gset
\if :need_backup
  CREATE USER backup_ro WITH LOGIN;
\endif
ALTER USER backup_ro WITH LOGIN PASSWORD :'backup_password';
GRANT CONNECT ON DATABASE jjanfit TO backup_ro;
GRANT pg_read_all_data TO backup_ro;

-- 모든 테이블을 복제한다. 나중에 만든 테이블도 자동으로 포함된다
-- (복제본 쪽에서는 ALTER SUBSCRIPTION ... REFRESH PUBLICATION 이 필요: migrate.sh 가 한다).
SELECT NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'jjanfit_pub') AS need_pub \gset
\if :need_pub
  CREATE PUBLICATION jjanfit_pub FOR ALL TABLES;
\endif

\echo '완료: replicator, backup_ro, publication jjanfit_pub'
