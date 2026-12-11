#!/usr/bin/env bash
# =============================================================================
# 짠핏 - Micro(복제본): DB 만들기 → A1 의 스키마(DDL 만) 복사 → 구독 시작
#
#  사전 준비 (Micro)
#   - postgresql-16 설치, deploy/postgres/replica.conf 적용
#   - A1 접속 비밀번호를 postgres 사용자의 ~/.pgpass 에 둔다 (권한 600). 스크립트에는 비밀번호가 없다.
#       /var/lib/postgresql/.pgpass:
#         10.0.0.10:5432:jjanfit:replicator:<복제 비밀번호>
#         10.0.0.10:5432:jjanfit:backup_ro:<백업 비밀번호>
#   - /etc/jjanfit/replica.env 에 PRIMARY_HOST=<A1 사설 IP>
#
#  실행: sudo deploy/replica/setup_subscriber.sh
#  처음 실행하면 A1 의 기존 데이터를 전부 복사한 뒤 실시간 동기화로 넘어간다.
#  복제본 DB 에는 애플리케이션이 쓰지 않는다. 데이터는 복제로만 들어온다.
# =============================================================================
set -euo pipefail

ENV_FILE="${JJANFIT_ENV:-/etc/jjanfit/replica.env}"
# shellcheck disable=SC1090
[ -f "$ENV_FILE" ] && . "$ENV_FILE"

PRIMARY_HOST="${PRIMARY_HOST:?PRIMARY_HOST(A1 사설 IP)를 $ENV_FILE 에 설정하세요}"
PRIMARY_PORT="${PRIMARY_PORT:-5432}"
DB="${DB:-jjanfit}"
SUB="${SUB:-jjanfit_sub}"
PUB="${PUB:-jjanfit_pub}"

step() { printf '\n[%s] %s\n' "$1" "$2"; }
psql_local() { sudo -u postgres psql -v ON_ERROR_STOP=1 "$@"; }

step 1/4 "A1($PRIMARY_HOST) 접속 확인"
sudo -u postgres psql -At "host=$PRIMARY_HOST port=$PRIMARY_PORT dbname=$DB user=backup_ro" -c 'SELECT 1' >/dev/null \
  || { echo "A1 에 backup_ro 로 접속하지 못했습니다. 보안 목록/iptables(5432), pg_hba.conf, ~postgres/.pgpass 를 확인하세요." >&2; exit 1; }

step 2/4 "DB 만들기: $DB"
if psql_local -At -d postgres -c "SELECT 1 FROM pg_database WHERE datname = '$DB'" | grep -q 1; then
  echo "이미 $DB 데이터베이스가 있습니다. 다시 만들려면 docs/DEPLOY.md 의 '복제본 재구성' 절차(구독 삭제 → dropdb)를 먼저 하세요." >&2
  exit 1
fi
sudo -u postgres createdb "$DB"

step 3/4 "A1 의 스키마(DDL 만) 복사"
SCHEMA_FILE="$(sudo -u postgres mktemp /tmp/jjanfit_schema.XXXXXX.sql)"
trap 'sudo -u postgres rm -f "$SCHEMA_FILE"' EXIT
# 데이터·소유자·권한·publication 은 가져오지 않는다. 테이블 구조만.
sudo -u postgres pg_dump --schema-only --no-owner --no-privileges --no-publications --no-subscriptions \
  "host=$PRIMARY_HOST port=$PRIMARY_PORT dbname=$DB user=backup_ro" -f "$SCHEMA_FILE"
psql_local -q -d "$DB" -f "$SCHEMA_FILE" >/dev/null

step 4/4 "구독 만들기: $SUB (초기 데이터 전체 복사 후 실시간 동기화)"
# 접속 문자열에 비밀번호를 넣지 않는다 → 서버(postgres 사용자)가 ~/.pgpass 에서 읽는다.
psql_local -d "$DB" -c \
  "CREATE SUBSCRIPTION $SUB
     CONNECTION 'host=$PRIMARY_HOST port=$PRIMARY_PORT dbname=$DB user=replicator'
     PUBLICATION $PUB;"

echo
echo "완료. 초기 복사 진행 상황 (모든 테이블이 r = ready 가 되면 끝):"
psql_local -d "$DB" -c "SELECT srrelid::regclass AS table, srsubstate AS state FROM pg_subscription_rel ORDER BY 1;"
