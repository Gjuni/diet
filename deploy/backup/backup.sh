#!/usr/bin/env bash
# =============================================================================
# 짠핏 - Micro: 일일 백업   (cron: 매일 04:00 KST)
#
#   0 4 * * * /srv/jjanfit/deploy/backup/backup.sh >> /var/log/jjanfit-backup.log 2>&1
#
#  순서
#   1) 복제 지연이 600초 미만이면 Micro 의 복제본에서, 아니면 A1 원본에서(backup_ro) 덤프한다.
#   2) 임시 파일로 덤프 → pg_restore --list 로 검증 → 정식 파일명으로 바꾼다.
#   3) Object Storage 에 올린다.
#   4) 1~3 이 모두 성공했을 때만, 로컬과 원격 각각 최신 KEEP 개를 남기고 지운다.
#      (보관은 날짜가 아니라 "개수" 기준. 백업이 연달아 실패해도 기존 덤프는 지워지지 않는다)
#   5) 결과를 Uptime Kuma push 모니터에 보고한다 (모니터의 heartbeat 간격은 25시간).
#
#  ※ 보관은 최신 2개다. 3일 이상 지나서 발견한 데이터 손상은 이 백업으로 되돌릴 수 없다.
#
#  설정: /etc/jjanfit/backup.env   (root 만 읽게: chmod 600)
#    KEEP=2
#    BUCKET=jjanfit-backup
#    PRIMARY_HOST=10.0.0.10                                    A1 사설 IP
#    BACKUP_PUSH_URL=http://127.0.0.1:3001/api/push/<백업 모니터 토큰>
#  A1 접속 비밀번호는 여기에 두지 않는다: /var/lib/postgresql/.pgpass (postgres 소유, 600)
#  Object Storage 인증은 OCI CLI 설정(~/.oci/config)이 맡는다.
# =============================================================================
set -euo pipefail
umask 077

ENV_FILE="${JJANFIT_ENV:-/etc/jjanfit/backup.env}"
# shellcheck disable=SC1090
[ -f "$ENV_FILE" ] && . "$ENV_FILE"

KEEP="${KEEP:-2}"                                # 보관 개수 (최신 N개)
BACKUP_DIR="${BACKUP_DIR:-/var/backups/jjanfit}"
BUCKET="${BUCKET:-jjanfit-backup}"
PUSH_URL="${BACKUP_PUSH_URL:-}"
PRIMARY_HOST="${PRIMARY_HOST:-}"
DB="${DB:-jjanfit}"
SUB="${SUB:-jjanfit_sub}"
LAG_LIMIT="${LAG_LIMIT_SEC:-600}"

[[ "$KEEP" =~ ^[1-9][0-9]*$ ]] || { echo "KEEP 은 1 이상의 정수여야 합니다: $KEEP" >&2; exit 2; }

log() { echo "$(date '+%F %T') $*"; }
push() { [ -z "$PUSH_URL" ] || curl -fsS -m 10 "${PUSH_URL}?status=$1&msg=$2" >/dev/null || log "Uptime Kuma 보고 실패"; }

TMP=""
fail() {
  trap - ERR
  [ -z "$TMP" ] || rm -f "$TMP"
  log "실패: $1 (기존 덤프는 그대로 둡니다)"
  push down "$1"
  exit 1
}
trap 'fail script_error' ERR

# 같은 시각에 두 번 돌지 않게 한다
exec 9>"/run/lock/jjanfit-backup.lock" 2>/dev/null || exec 9>"/tmp/jjanfit-backup.lock"
flock -n 9 || { log "다른 백업이 실행 중입니다."; exit 0; }

# 백업 디렉터리: postgres 소유, 700 (root 와 postgres 만 접근)
install -d -m 700 -o postgres -g postgres "$BACKUP_DIR"

# 파일명은 이름순 = 시간순이다: jjanfit_YYYYMMDD_HHMMSS.dump
# (초까지 넣는다. 분 단위 이름은 연달아 실행하면 겹치고, 겹칠 때만 초를 붙이면 이름순이 시간순과 어긋난다)
NAME="${DB}_$(date +%Y%m%d_%H%M%S).dump"
while [ -e "${BACKUP_DIR}/${NAME}" ]; do
  sleep 1
  NAME="${DB}_$(date +%Y%m%d_%H%M%S).dump"
done
TMP="${BACKUP_DIR}/${NAME}.tmp"

# 1) 덤프 대상 선택
LAG="$(sudo -u postgres psql -At -d "$DB" -c \
  "SELECT COALESCE(min(EXTRACT(EPOCH FROM now() - last_msg_receipt_time)), 999999)::int
     FROM pg_stat_subscription WHERE subname = '$SUB' AND relid IS NULL;" 2>/dev/null || echo 999999)"
[[ "$LAG" =~ ^[0-9]+$ ]] || LAG=999999
if [ "$LAG" -lt "$LAG_LIMIT" ]; then
  SRC="dbname=$DB user=postgres host=/var/run/postgresql"
  FROM=replica
else
  [ -n "$PRIMARY_HOST" ] || fail no_primary_host
  SRC="host=$PRIMARY_HOST dbname=$DB user=backup_ro"
  FROM=primary
  log "복제 지연 ${LAG}초 → 원본(A1)에서 직접 덤프합니다."
fi

# 2) 덤프 + 검증
sudo -u postgres pg_dump -Fc --no-subscriptions --no-publications "$SRC" -f "$TMP" || fail dump_failed
chmod 600 "$TMP"   # sudo 가 umask 를 바꾸므로 권한을 직접 맞춘다 (디렉터리는 이미 700)
sudo -u postgres pg_restore --list "$TMP" >/dev/null || fail verify_failed
[ -s "$TMP" ] || fail empty_dump
mv "$TMP" "${BACKUP_DIR}/${NAME}"
TMP=""

# 3) 원격 업로드
oci os object put -bn "$BUCKET" --file "${BACKUP_DIR}/${NAME}" --name "$NAME" --force >/dev/null || fail upload_failed

# 4) 여기까지 성공했을 때만: 최신 KEEP 개를 남기고 삭제 (이름순 = 시간순)
mapfile -t OLD_LOCAL < <(find "$BACKUP_DIR" -maxdepth 1 -type f -name "${DB}_*.dump" -printf '%f\n' | sort -r | tail -n +"$((KEEP + 1))")
for old in "${OLD_LOCAL[@]}"; do
  rm -f -- "${BACKUP_DIR}/${old}"
  log "로컬 삭제: $old"
done

REMOTE="$(oci os object list -bn "$BUCKET" --prefix "${DB}_" --all | jq -r '.data // [] | .[].name')" || fail remote_list_failed
mapfile -t OLD_REMOTE < <(printf '%s\n' "$REMOTE" | { grep -E "^${DB}_.*\.dump$" || true; } | sort -r | tail -n +"$((KEEP + 1))")
for old in "${OLD_REMOTE[@]}"; do
  oci os object delete -bn "$BUCKET" --object-name "$old" --force >/dev/null || fail remote_delete_failed
  log "원격 삭제: $old"
done

# 5) 보고
log "성공: ${NAME} (${FROM}, $(stat -c %s "${BACKUP_DIR}/${NAME}") bytes)"
push up "${FROM}_${NAME}"
