#!/usr/bin/env bash
# =============================================================================
# 짠핏 - Micro: 복제 지연 점검 → Uptime Kuma push 모니터에 보고   (cron: 5분마다)
#
#   */5 * * * * /srv/jjanfit/deploy/replica/check_lag.sh
#
#  /etc/jjanfit/replica.env
#    LAG_PUSH_URL=http://127.0.0.1:3001/api/push/<복제 모니터 토큰>
#    LAG_LIMIT_SEC=600        (선택, 기본 600초)
#
#  지연 = 원본에서 마지막 메시지를 받은 뒤 지난 시간(초).
#  원본은 변경이 없어도 주기적으로 신호를 보내므로, 이 값이 계속 커지면 복제가 끊긴 것이다.
#  구독이 없거나 적용 프로세스가 죽어 있으면 값이 없어 down 으로 보고한다.
#  Uptime Kuma 모니터의 heartbeat 간격은 10분으로 둔다 (점검 자체가 멈춰도 알림이 온다).
# =============================================================================
set -uo pipefail

ENV_FILE="${JJANFIT_ENV:-/etc/jjanfit/replica.env}"
# shellcheck disable=SC1090
[ -f "$ENV_FILE" ] && . "$ENV_FILE"

DB="${DB:-jjanfit}"
SUB="${SUB:-jjanfit_sub}"
LIMIT="${LAG_LIMIT_SEC:-600}"
PUSH_URL="${LAG_PUSH_URL:-}"

# 적용 프로세스(relid IS NULL)가 여러 개여도 가장 최근 수신 기준. 행이 없으면 999999.
LAG="$(sudo -u postgres psql -At -d "$DB" -c \
  "SELECT COALESCE(min(EXTRACT(EPOCH FROM now() - last_msg_receipt_time)), 999999)::int
     FROM pg_stat_subscription
    WHERE subname = '$SUB' AND relid IS NULL;" 2>/dev/null)" || LAG=""

if [[ "$LAG" =~ ^[0-9]+$ ]] && [ "$LAG" -lt "$LIMIT" ]; then
  STATUS=up
  MSG="lag_${LAG}s"
else
  STATUS=down
  MSG="lag_${LAG:-unknown}"
fi

echo "$(date '+%F %T') replication ${STATUS} ${MSG}"
if [ -n "$PUSH_URL" ]; then
  curl -fsS -m 10 "${PUSH_URL}?status=${STATUS}&msg=${MSG}" >/dev/null || echo "Uptime Kuma 보고 실패" >&2
fi
[ "$STATUS" = up ]
