#!/usr/bin/env bash
# =============================================================================
# 짠핏 - 일일 백업   (cron: 매일 04:00 KST, root)
#
#   0 4 * * * /srv/jjanfit/deploy/backup/backup.sh >> /var/log/jjanfit-backup.log 2>&1
#
#  서버는 한 대다(GCP e2-micro). 이 서버의 PostgreSQL 에서 덤프한다.
#
#  순서
#   1) 임시 파일로 덤프 → pg_restore --list 로 검증 → 정식 파일명으로 바꾼다.
#   2) BUCKET 이 있으면 Cloud Storage 에 올린다.
#   3) 1~2 가 모두 성공했을 때만, 로컬과 원격 각각 최신 KEEP 개를 남기고 지운다.
#      (보관은 날짜가 아니라 "개수" 기준. 백업이 연달아 실패해도 기존 덤프는 지워지지 않는다)
#   4) 결과를 push 모니터에 보고한다 (선택).
#
#  ※ 로컬 덤프는 DB 와 같은 디스크에 있다. 실수로 지운 데이터는 되살릴 수 있지만,
#     디스크나 VM 을 잃으면 함께 사라진다. 그 대비는 BUCKET(원격 사본)뿐이다.
#
#  설정: /etc/jjanfit/backup.env   (root 만 읽게: chmod 600)
#    KEEP=7                                       보관 개수 (최신 N개)
#    BUCKET=<버킷 이름>                           Cloud Storage 버킷. 비우면 로컬에만 보관한다
#    BACKUP_PUSH_URL=https://.../<토큰>           성공했을 때 호출 (25시간 동안 호출이 없으면 알리는 모니터)
#    BACKUP_FAIL_URL=https://.../<토큰>/fail      실패했을 때 호출 (없어도 된다)
#  Cloud Storage 인증은 VM 의 서비스 계정이 맡는다 (키 파일 없음, docs/DEPLOY.md 8장).
# =============================================================================
set -euo pipefail
umask 077
# cron 의 PATH 에는 /snap/bin 이 없다 (Ubuntu 이미지의 gcloud 는 snap 으로 설치되어 있다)
export PATH="$PATH:/snap/bin:/usr/local/bin"

ENV_FILE="${JJANFIT_ENV:-/etc/jjanfit/backup.env}"
# shellcheck disable=SC1090
[ -f "$ENV_FILE" ] && . "$ENV_FILE"

KEEP="${KEEP:-7}"                                # 보관 개수 (최신 N개)
BACKUP_DIR="${BACKUP_DIR:-/var/backups/jjanfit}"
BUCKET="${BUCKET:-}"
BUCKET="${BUCKET#gs://}"; BUCKET="${BUCKET%/}"   # gs://이름/ 으로 적어도 받는다
PUSH_URL="${BACKUP_PUSH_URL:-}"
FAIL_URL="${BACKUP_FAIL_URL:-}"
DB="${DB:-jjanfit}"
GCLOUD="${GCLOUD:-gcloud}"

[[ "$KEEP" =~ ^[1-9][0-9]*$ ]] || { echo "KEEP 은 1 이상의 정수여야 합니다: $KEEP" >&2; exit 2; }

log() { echo "$(date '+%F %T') $*"; }
push() { [ -z "$1" ] || curl -fsS -m 10 "$1" >/dev/null || log "모니터 보고 실패"; }

TMP=""
fail() {
  trap - ERR
  [ -z "$TMP" ] || rm -f "$TMP"
  log "실패: $1 (기존 덤프는 그대로 둡니다)"
  push "$FAIL_URL"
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

# 1) 덤프 + 검증 (로컬 소켓, peer 인증: 비밀번호가 필요 없다)
sudo -u postgres pg_dump -Fc "dbname=$DB host=/var/run/postgresql" -f "$TMP" || fail dump_failed
chmod 600 "$TMP"   # sudo 가 umask 를 바꾸므로 권한을 직접 맞춘다 (디렉터리는 이미 700)
sudo -u postgres pg_restore --list "$TMP" >/dev/null || fail verify_failed
[ -s "$TMP" ] || fail empty_dump
mv "$TMP" "${BACKUP_DIR}/${NAME}"
TMP=""

# 2) 원격 업로드 (BUCKET 이 있을 때만). 여기서 실패해도 방금 만든 로컬 덤프는 남는다.
if [ -n "$BUCKET" ]; then
  command -v "$GCLOUD" >/dev/null 2>&1 || fail gcloud_not_found
  "$GCLOUD" storage cp --quiet "${BACKUP_DIR}/${NAME}" "gs://${BUCKET}/${NAME}" >/dev/null || fail upload_failed
fi

# 3) 여기까지 성공했을 때만: 최신 KEEP 개를 남기고 삭제 (이름순 = 시간순)
mapfile -t OLD_LOCAL < <(find "$BACKUP_DIR" -maxdepth 1 -type f -name "${DB}_*.dump" -printf '%f\n' | sort -r | tail -n +"$((KEEP + 1))")
for old in "${OLD_LOCAL[@]}"; do
  rm -f -- "${BACKUP_DIR}/${old}"
  log "로컬 삭제: $old"
done

if [ -n "$BUCKET" ]; then
  # 목록은 gs://버킷/이름 형태로 한 줄씩 나온다 → 이름만 남긴다
  REMOTE="$("$GCLOUD" storage ls "gs://${BUCKET}/" | sed 's#.*/##')" || fail remote_list_failed
  mapfile -t OLD_REMOTE < <(printf '%s\n' "$REMOTE" | { grep -E "^${DB}_[0-9]{8}_[0-9]{6}\.dump$" || true; } | sort -r | tail -n +"$((KEEP + 1))")
  for old in "${OLD_REMOTE[@]}"; do
    "$GCLOUD" storage rm --quiet "gs://${BUCKET}/${old}" >/dev/null || fail remote_delete_failed
    log "원격 삭제: $old"
  done
  WHERE="local+gs://${BUCKET}"
else
  WHERE="local"
  log "경고: BUCKET 이 비어 있어 원격 사본이 없습니다. 디스크나 VM 을 잃으면 백업도 함께 사라집니다."
fi

# 4) 보고
log "성공: ${NAME} (${WHERE}, $(stat -c %s "${BACKUP_DIR}/${NAME}") bytes)"
push "$PUSH_URL"
