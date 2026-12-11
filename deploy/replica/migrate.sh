#!/usr/bin/env bash
# =============================================================================
# 짠핏 - 스키마 변경을 원본(A1)과 복제본(Micro)에 "올바른 순서"로 적용한다.   (A1 에서 실행)
#
#  논리 복제는 DDL 을 전달하지 않는다. 한쪽에만 컬럼이 생기면 복제가 멈춘다.
#  그래서 스키마 변경은 손으로 하지 않고 반드시 이 스크립트로 한다.
#
#   migrate.sh add
#       테이블·컬럼·인덱스 "추가".  backend/db/schema.sql, money.sql 은 여러 번 실행해도 안전한
#       DDL 이므로 그대로 다시 적용한다.
#       ① 복제본에 DDL  ② 원본에 DDL + 시드  ③ 복제본에서 REFRESH PUBLICATION  ④ 복제 상태 확인
#
#   migrate.sh drop <파일.sql>
#       테이블·컬럼 "삭제". 지울 문장을 적은 SQL 파일을 넘긴다.
#       ① 원본  ② 복제본  ③ 복제 상태 확인
#
#   컬럼 타입 변경은 한 번에 하지 않는다: 새 컬럼 추가(add) → 데이터 이전 → 옛 컬럼 삭제(drop).
#
#  복제본에는 DDL 만 적용한다. 시드(INSERT)는 원본에만 넣고 복제로 전달된다.
#  어느 단계든 실패하면 즉시 멈추고, 멈춘 단계와 다음에 할 일을 알려 준다.
#
#  설정: /etc/jjanfit/migrate.env
#    REPLICA_SSH=ubuntu@10.0.0.20     A1 → Micro SSH (사설 IP, 키 인증). Micro 보안 목록·iptables 에서
#                                     22번 포트를 A1 사설 IP(/32)에도 열어야 한다.
#  (테스트·특수 환경용) REPLICA_PSQL, PRIMARY_PSQL, PRIMARY_INIT, CHECK_LAG 로 각 단계의 명령을 바꿀 수 있다.
# =============================================================================
set -euo pipefail

ENV_FILE="${JJANFIT_ENV:-/etc/jjanfit/migrate.env}"
# shellcheck disable=SC1090
[ -f "$ENV_FILE" ] && . "$ENV_FILE"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DB="${DB:-jjanfit}"
SUB="${SUB:-jjanfit_sub}"
DDL_FILES=("$ROOT/backend/db/schema.sql" "$ROOT/backend/db/money.sql")

# 복제본에서 SQL 실행 (표준 입력으로 받는다)
if [ -z "${REPLICA_PSQL:-}" ]; then
  : "${REPLICA_SSH:?REPLICA_SSH(예: ubuntu@10.0.0.20)를 $ENV_FILE 에 설정하세요}"
  REPLICA_PSQL="ssh -o BatchMode=yes -o ConnectTimeout=10 $REPLICA_SSH sudo -u postgres psql -q -d $DB -v ON_ERROR_STOP=1 -f -"
fi
# 원본에서 SQL 실행 (drop 용. 테이블 소유자인 앱 계정이 아니라 postgres 로 실행한다)
PRIMARY_PSQL="${PRIMARY_PSQL:-sudo -u postgres psql -q -d $DB -v ON_ERROR_STOP=1 -f -}"
# 원본에 DDL + 시드 적용: 앱 계정(DATABASE_URL)으로 실행해 새 테이블의 소유자가 앱 계정이 되게 한다
PRIMARY_INIT="${PRIMARY_INIT:-sudo -u jjanfit env --chdir=$ROOT/backend node dist/scripts/initDb.js}"
# 복제 상태 확인 (복제본에서 check_lag.sh)
if [ -z "${CHECK_LAG:-}" ]; then
  CHECK_LAG="ssh -o BatchMode=yes -o ConnectTimeout=10 ${REPLICA_SSH:-} /srv/jjanfit/deploy/replica/check_lag.sh"
fi

STEP="시작 전"
on_error() {
  echo >&2
  echo "✗ 중단: [$STEP] 단계에서 실패했습니다." >&2
  echo "  이 단계 이전까지는 적용됐고, 이후 단계는 실행되지 않았습니다." >&2
  echo "  원인을 고친 뒤 같은 명령을 다시 실행하세요 (add 는 여러 번 실행해도 안전합니다)." >&2
}
trap on_error ERR

step() { STEP="$1"; printf '\n▶ %s\n' "$1"; }

check_replication() {
  step "복제 상태 확인"
  # 방금 추가한 테이블의 초기 복사가 끝날 시간을 잠깐 준다
  for _ in 1 2 3 4 5 6; do
    if $CHECK_LAG; then return 0; fi
    sleep 5
  done
  echo "복제가 정상으로 돌아오지 않았습니다. Micro 에서 'sudo journalctl -u postgresql -n 50' 로 오류를 확인하세요." >&2
  return 1
}

usage() { sed -n '4,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

case "${1:-}" in
  add)
    for f in "${DDL_FILES[@]}"; do [ -f "$f" ] || { echo "DDL 파일이 없습니다: $f" >&2; exit 1; }; done

    step "① 복제본(Micro)에 DDL 적용"
    cat "${DDL_FILES[@]}" | $REPLICA_PSQL

    step "② 원본(A1)에 DDL + 시드 적용"
    $PRIMARY_INIT

    step "③ 복제본에서 새 테이블 구독 (REFRESH PUBLICATION)"
    echo "ALTER SUBSCRIPTION $SUB REFRESH PUBLICATION;" | $REPLICA_PSQL

    check_replication
    ;;

  drop)
    FILE="${2:-}"
    [ -n "$FILE" ] && [ -f "$FILE" ] || { echo "삭제할 문장을 적은 SQL 파일을 넘겨 주세요: migrate.sh drop <파일.sql>" >&2; exit 1; }
    if grep -Eiq '^[[:space:]]*(INSERT|UPDATE|DELETE|COPY)[[:space:]]' "$FILE"; then
      echo "이 파일에는 데이터 변경 문장이 있습니다. 복제본에는 DDL 만 적용할 수 있습니다: $FILE" >&2
      exit 1
    fi

    step "① 원본(A1)에서 삭제"
    $PRIMARY_PSQL < "$FILE"

    step "② 복제본(Micro)에서 삭제"
    $REPLICA_PSQL < "$FILE"

    check_replication
    ;;

  *)
    usage
    exit 2
    ;;
esac

printf '\n✓ 완료\n'
