#!/usr/bin/env bash
# =============================================================================
# 짠핏 서버에 HTTPS 붙이기 (pm2 로 띄운 서버: 저장소 + pm2 + /var/www/jjanfit)
#
#   cd ~/diet && git pull --ff-only origin main && bash deploy/https.sh 도메인
#
# 먼저 해 둘 것 (이 스크립트가 대신 못 하는 것):
#   1) GCP 콘솔에서 VM 의 외부 IP 를 고정 IP 로 승격 (임시 IP 는 VM 을 껐다 켜면 바뀐다)
#   2) 도메인의 A 레코드를 그 IP 로 등록
#   3) GCP 콘솔에서 VM 의 "HTTPS 트래픽 허용"(443) 켜기
#
# 하는 일: 도메인이 이 서버를 가리키는지 확인 → certbot 설치 → 인증서 발급(Let's Encrypt, 자동 갱신)
#          → Nginx 를 HTTPS 설정으로 교체 → backend/.env 의 COOKIE_SECURE · APP_BASE_URL → 백엔드 재시작 → 확인
#
#  - 실행하면 Let's Encrypt 이용 약관에 동의하게 된다 (certbot --agree-tos). 이메일은 등록하지 않는다.
#  - 인증서를 받기 전에는 아무것도 바꾸지 않는다. Nginx 새 설정이 검사를 통과하지 못하면 이전 설정으로 되돌린다
#    (사이트는 그대로 HTTP 로 동작한다).
#  - 여러 번 실행해도 된다 (인증서가 이미 있으면 다시 받지 않는다). Nginx 설정 파일을 고친 뒤에도 이 명령을 다시 실행한다.
#  - 적용한 뒤에는 주소가 https://도메인 으로 바뀌므로, 쓰던 사람은 새 주소에서 다시 로그인해야 한다.
# =============================================================================
set -euo pipefail
# 어떤 명령도 터미널 입력을 기다리거나 읽어 가지 않게 한다
exec </dev/null

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP="${JJANFIT_PM2_NAME:-jjanfit-api}"
WEB="${JJANFIT_WEB_ROOT:-/var/www/jjanfit}"
NGINX_ETC="${JJANFIT_NGINX_ETC:-/etc/nginx}"
LE_LIVE="${JJANFIT_LE_LIVE:-/etc/letsencrypt/live}"
ENV_FILE="$ROOT/backend/.env"
PORT="$(grep -E '^PORT=' "$ENV_FILE" 2>/dev/null | head -n1 | cut -d= -f2- | tr -d '\r"' || true)"
PORT="${PORT:-4000}"

step() { printf '\n== %s\n' "$1"; }
die() { printf '\n멈춤: %s\n' "$1"; exit 1; }

# 주소를 통째로 붙여 넣어도 도메인만 남긴다 (https://Example.com/ → example.com)
DOMAIN="$(printf '%s' "${1:-}" | tr 'A-Z' 'a-z' | sed -E 's#^[a-z]+://##; s#[/:].*$##')"
[ -n "$DOMAIN" ] || die "도메인을 적어 주세요.  예: bash deploy/https.sh jjanfit.example.com"
printf '%s' "$DOMAIN" | grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$' \
  || die "도메인 형식이 아닙니다: $DOMAIN  (IP 주소로는 받지 않습니다. 도메인이 필요합니다)"
[ -f "$ENV_FILE" ] || die "backend/.env 가 없습니다: $ENV_FILE"

step "1. 도메인이 이 서버를 가리키는지"
META='http://metadata.google.internal/computeMetadata/v1/instance'
MYIP="$(curl -fsS -m 5 -H 'Metadata-Flavor: Google' "$META/network-interfaces/0/access-configs/0/external-ip" 2>/dev/null || true)"
DNSIP="$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk '{ print $1; exit }' || true)"
[ -n "$DNSIP" ] || die "$DOMAIN 의 주소를 찾지 못했습니다. A 레코드를 등록했는지 확인하고, 방금 등록했다면 몇 분 뒤에 다시 실행하세요."
if [ -z "$MYIP" ]; then
  echo "이 서버의 외부 IP 를 알아내지 못해 비교는 건너뜁니다. ($DOMAIN → $DNSIP)"
elif [ "$DNSIP" != "$MYIP" ]; then
  die "$DOMAIN 은 $DNSIP 를 가리키는데 이 서버는 $MYIP 입니다. A 레코드를 $MYIP 로 고치고, 반영될 때까지 몇 분 기다린 뒤 다시 실행하세요."
else
  echo "$DOMAIN → $DNSIP (이 서버)"
fi
TAGS="$(curl -fsS -m 5 -H 'Metadata-Flavor: Google' "$META/tags" 2>/dev/null || true)"
case "$TAGS" in
  *https-server*) echo "443: VM 에 https-server 태그가 있습니다 (HTTPS 트래픽 허용)" ;;
  *) echo "주의: VM 에 https-server 태그가 보이지 않습니다. 끝난 뒤 휴대폰에서 열리지 않으면 GCP 콘솔 → VM → 수정 → 'HTTPS 트래픽 허용'을 켜세요." ;;
esac

step "2. certbot"
if ! command -v certbot >/dev/null 2>&1; then
  sudo apt-get update -qq
  sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq certbot
fi
certbot --version

step "3. 인증서"
if sudo test -s "$LE_LIVE/$DOMAIN/fullchain.pem" && sudo test -s "$LE_LIVE/$DOMAIN/privkey.pem"; then
  echo "이미 있습니다: $LE_LIVE/$DOMAIN (다시 받지 않습니다)"
else
  # webroot 방식: 지금 떠 있는 Nginx(80)가 $WEB/.well-known/acme-challenge/ 의 파일을 내보내 주면 된다. Nginx 설정은 건드리지 않는다.
  sudo mkdir -p "$WEB"
  sudo certbot certonly --webroot -w "$WEB" -d "$DOMAIN" \
    --non-interactive --agree-tos --register-unsafely-without-email \
    --deploy-hook "systemctl reload nginx"
fi
if command -v openssl >/dev/null 2>&1; then
  echo "만료: $(sudo openssl x509 -enddate -noout -in "$LE_LIVE/$DOMAIN/fullchain.pem" | cut -d= -f2-)"
fi
echo "자동 갱신: certbot.timer $(systemctl is-enabled certbot.timer 2>/dev/null || echo '확인 못 함') (갱신하면 Nginx 를 다시 읽힌다)"

step "4. Nginx 를 HTTPS 설정으로"
CONF="$(sudo grep -rl "$WEB" "$NGINX_ETC/sites-enabled" "$NGINX_ETC/conf.d" 2>/dev/null | head -n1 || true)"
[ -n "$CONF" ] || die "Nginx 설정 파일을 찾지 못했습니다 ($NGINX_ETC/sites-enabled 에서 $WEB 를 쓰는 파일). 인증서는 받아 두었으니, 설정 파일 위치를 확인한 뒤 다시 실행하세요."
REAL="$(readlink -f "$CONF")"
NEW="$(mktemp)"
OLD="$(mktemp)"
sed -e "s#__DOMAIN__#$DOMAIN#g" -e "s#__WEB__#$WEB#g" "$ROOT/deploy/nginx/jjanfit-https.conf" > "$NEW"
sudo cat "$REAL" > "$OLD"
# HTTP 로 쓰던 설정은 한 번만 따로 남겨 둔다 (되돌리고 싶을 때 쓴다)
KEEP="$HOME/jjanfit-nginx-before-https.conf"
if ! grep -q 'listen 443' "$OLD" && [ ! -f "$KEEP" ]; then
  cp "$OLD" "$KEEP"
  echo "이전(HTTP) 설정을 남겨 둡니다: $KEEP"
fi
sudo mkdir -p "$NGINX_ETC/snippets"
sudo cp "$ROOT/deploy/nginx/jjanfit-security-headers.conf" "$NGINX_ETC/snippets/jjanfit-security-headers.conf"
# 관리자 API 에 닿을 수 있는 IP 목록: 없으면 빈 파일(제한 없음)로 만든다. 이미 적어 둔 것은 건드리지 않는다
[ -f "$NGINX_ETC/snippets/jjanfit-admin-allow.conf" ] || echo "# 관리자 API(/api/admin/)에 닿을 수 있는 IP. 예:  allow 203.0.113.10;  deny all;   (비워 두면 제한 없음)" | sudo tee "$NGINX_ETC/snippets/jjanfit-admin-allow.conf" >/dev/null
sudo cp "$NEW" "$REAL"
if sudo nginx -t; then
  sudo systemctl reload nginx
  echo "적용: $REAL"
else
  sudo cp "$OLD" "$REAL"
  if sudo nginx -t; then sudo systemctl reload nginx; fi
  rm -f "$NEW" "$OLD"
  die "새 Nginx 설정이 검사를 통과하지 못해 이전 설정으로 되돌렸습니다 (사이트는 그대로 동작합니다). 위의 nginx 오류를 알려 주세요."
fi
rm -f "$NEW" "$OLD"

step "5. 백엔드 설정 (backend/.env)"
# 값 두 개만 바꾼다. 바꾸기 전 파일은 홈에 남겨 둔다 (비밀 값이 들어 있으므로 본인만 읽을 수 있게).
set_env() {
  local key="$1" value="$2"
  # 이미 그 값이면 건드리지 않는다 (Windows 줄바꿈으로 저장된 파일도 같은 값으로 본다)
  if tr -d '\r' < "$ENV_FILE" | grep -qxF "$key=$value"; then return 1; fi
  if grep -q "^$key=" "$ENV_FILE"; then
    sed -i "s#^$key=.*#$key=$value#" "$ENV_FILE"
  else
    printf '\n%s=%s\n' "$key" "$value" >> "$ENV_FILE"
  fi
  echo "$key=$value"
}
ENV_KEEP="$HOME/jjanfit-env-before-https"
if [ ! -f "$ENV_KEEP" ]; then
  cp -p "$ENV_FILE" "$ENV_KEEP"
  chmod 600 "$ENV_KEEP"
fi
CHANGED=0
set_env COOKIE_SECURE true && CHANGED=1
set_env APP_BASE_URL "https://$DOMAIN" && CHANGED=1
if [ "$CHANGED" = 1 ]; then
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
    die "바꾸기 전 .env 는 $ENV_KEEP 에 있습니다."
  fi
  echo "백엔드 정상"
else
  echo "이미 맞게 되어 있습니다 (바꾸지 않음)"
fi

step "6. 확인"
# 이 서버 안에서 도메인 이름으로 접속해 본다 (인증서가 그 도메인의 것이고 믿을 수 있는 것인지 curl 이 검사한다)
echo "https 화면  $(curl -sS -o /dev/null -w '%{http_code}' --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/")"
echo "https 백엔드 $(curl -fsS --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/healthz")"
echo "http → $(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' --resolve "$DOMAIN:80:127.0.0.1" "http://$DOMAIN/")"
echo
echo "끝: https://$DOMAIN 으로 접속하세요. (쓰던 사람은 새 주소에서 다시 로그인해야 합니다)"
