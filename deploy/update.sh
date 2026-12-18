#!/usr/bin/env bash
# =============================================================================
# 짠핏 서버 업데이트 (pm2 로 띄운 서버: 저장소 + pm2 + /var/www/jjanfit)
#
#   cd ~/diet && git pull --ff-only origin main && bash deploy/update.sh
#
# 하는 일: DB 백업(파일 하나를 매번 교체) → 백엔드 빌드 · DB 구조 반영 · 음식 자료 받기 · 재시작 → 화면 빌드 · 복사 → Nginx 설정 → 확인
# 실패하면 그 자리에서 멈춘다. 여러 번 실행해도 된다.
#
# 긴 명령을 터미널에 붙여 넣는 대신 이 파일을 실행한다: 붙여 넣은 글이 중간에 잘리거나,
# 실행 중인 명령이 붙여 넣은 나머지를 입력으로 읽어 가는 일이 없다.
# =============================================================================
set -euo pipefail
# 어떤 명령도 터미널 입력을 기다리거나 읽어 가지 않게 한다
exec </dev/null

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP="${JJANFIT_PM2_NAME:-jjanfit-api}"
WEB="${JJANFIT_WEB_ROOT:-/var/www/jjanfit}"
PORT="$(grep -E '^PORT=' "$ROOT/backend/.env" 2>/dev/null | head -n1 | cut -d= -f2- | tr -d '\r"' || true)"
PORT="${PORT:-4000}"

step() { printf '\n== %s\n' "$1"; }

step "1. DB 백업"
# 백업은 파일 하나만 둔다: 업데이트할 때마다 같은 파일을 새 백업으로 바꾼다 (쌓이지 않는다).
# 새 백업을 임시 파일에 다 쓴 뒤에 바꿔치기하므로, 백업 도중 실패해도 이전 백업은 그대로 남는다.
DBURL="$(grep -E '^DATABASE_URL=' "$ROOT/backend/.env" | head -n1 | cut -d= -f2- | tr -d '\r' | tr -d '"' | tr -d "'")"
BACKUP="$HOME/jjanfit-backup.sql"
if command -v pg_dump >/dev/null && [ -n "$DBURL" ]; then
  if ! pg_dump "$DBURL" > "$BACKUP.tmp"; then
    rm -f "$BACKUP.tmp"
    echo "DB 백업에 실패했습니다. 멈춥니다. (이전 백업은 그대로 있습니다)"
    exit 1
  fi
  mv -f "$BACKUP.tmp" "$BACKUP"
  # 예전 방식으로 날짜별로 쌓인 백업은 지운다
  rm -f "$HOME"/jjanfit-backup-[0-9]*.sql
  echo "백업 파일: $BACKUP ($(du -h "$BACKUP" | cut -f1)) — 매번 이 파일 하나를 새로 씁니다"
else
  echo "pg_dump 나 DATABASE_URL 이 없어 백업하지 못했습니다. 멈춥니다."
  exit 1
fi

step "2. 백엔드 빌드"
cd "$ROOT/backend"
npm ci
npm run build

step "3. DB 구조 반영"
npm run db:init:prod

step "4. 음식 자료 받기 (식약처 API)"
# 받아 둔 자료가 없거나 일주일이 지났을 때만 받는다 (1~7분). 받아 두면 서버가 다시 켜지자마자 그 자료를 쓴다.
# 쓸 자료가 하나도 없으면 여기서 멈춘다: 그대로 켜면 음식의 값이 모두 AI 추정으로 나온다.
if ! npm run --silent food:sync:prod -- --if-stale; then
  echo "음식 자료를 받지 못했습니다. backend/.env 에 MFDS_FOOD_API_KEY 가 있는지 확인하고 다시 실행하세요. 멈춥니다."
  exit 1
fi

step "5. 백엔드 재시작"
pm2 restart "$APP" --update-env
echo "백엔드가 뜨기를 기다립니다 (최대 1분)"
UP=0
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then
    UP=1
    break
  fi
  sleep 2
done
if [ "$UP" != 1 ]; then
  echo "백엔드가 1분 안에 뜨지 않았습니다. 최근 로그:"
  pm2 logs "$APP" --lines 40 --nostream || true
  exit 1
fi
echo "백엔드 정상"

step "6. 화면(프론트) 빌드와 복사"
cd "$ROOT/frontend"
npm ci
npm run build
sudo mkdir -p "$WEB"
sudo rm -rf "${WEB:?}"/*
sudo cp -r dist/. "$WEB"/

step "7. Nginx 설정"
# 지금 쓰는 설정 파일(정적 파일 위치가 적힌 파일)을 찾아 저장소의 HTTP 용 설정으로 바꾼다.
# 새 설정이 검사를 통과하지 못하면 이전 설정으로 되돌린다 (사이트는 그대로 동작한다).
sudo mkdir -p /etc/nginx/snippets
sudo cp "$ROOT/deploy/nginx/jjanfit-security-headers.conf" /etc/nginx/snippets/jjanfit-security-headers.conf
# 관리자 API 에 닿을 수 있는 IP 목록: 없으면 빈 파일(제한 없음)로 만든다. 이미 적어 둔 것은 건드리지 않는다
ADMIN_ALLOW=/etc/nginx/snippets/jjanfit-admin-allow.conf
[ -f "$ADMIN_ALLOW" ] || echo "# 관리자 API(/api/admin/)에 닿을 수 있는 IP. 예:  allow 203.0.113.10;  deny all;   (비워 두면 제한 없음)" | sudo tee "$ADMIN_ALLOW" >/dev/null
CONF="$(sudo grep -rl "$WEB" /etc/nginx/sites-enabled /etc/nginx/conf.d 2>/dev/null | head -n1 || true)"
if [ -n "$CONF" ] && sudo grep -q "listen 443" "$CONF"; then
  echo "HTTPS 설정을 쓰고 있어 건드리지 않습니다: $CONF"
elif [ -n "$CONF" ]; then
  REAL="$(readlink -f "$CONF")"
  sudo cp "$REAL" /tmp/jjanfit-nginx-old.conf
  sudo cp "$ROOT/deploy/nginx/jjanfit-http.conf" "$REAL"
  if sudo nginx -t 2>/dev/null; then
    sudo systemctl reload nginx
    echo "새 설정 적용"
  else
    sudo cp /tmp/jjanfit-nginx-old.conf "$REAL"
    sudo nginx -t && sudo systemctl reload nginx
    echo "새 설정이 맞지 않아 이전 설정으로 되돌렸습니다 (사이트는 그대로 동작)"
  fi
else
  echo "Nginx 설정 파일을 찾지 못해 건너뜁니다"
fi

step "8. 확인"
echo "화면 HTTP $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/)"
echo "백엔드 $(curl -fsS "http://127.0.0.1:$PORT/healthz")"
BUILT="$(basename "$(ls "$ROOT"/frontend/dist/assets/index-*.js | head -n1)")"
if [ -f "$WEB/assets/$BUILT" ]; then
  echo "화면 파일: $BUILT (방금 빌드한 것과 같음)"
else
  echo "화면 파일이 방금 빌드한 것과 다릅니다. 멈춥니다."
  exit 1
fi
echo "버전: $(git -C "$ROOT" log --oneline -1)"
echo
echo "끝: 모두 성공"
