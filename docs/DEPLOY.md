# 배포 · 백업 · 복구

Google Cloud **무료 등급** 범위 안에서 서버 한 대로 운영한다. 대상 규모는 **사용자 1~5명**이다.
유료 자원(Cloud SQL 같은 관리형 DB, Load Balancer 등)을 쓰지 않는다. DB 는 VM 에 PostgreSQL 16 을 직접 설치한다.

| 무료 자원 | 한도 | 쓰는 곳 |
|---|---|---|
| Compute Engine **e2-micro** 1대 | 공유 vCPU 2개(지속 사용률 합계 25%), 메모리 1GB. us-west1 / us-central1 / us-east1 만 | Nginx, Node 백엔드(**단일 프로세스**), PostgreSQL 16 |
| **표준 영구 디스크** | 30GB | 부트 디스크 하나: OS, DB, 스왑 2GB, 로컬 덤프 |
| 아웃바운드 트래픽 | 월 1GB (북미 → 전 세계, 중국·호주 제외) | 앱 응답, 사진 분석 요청 |
| (선택) Cloud Storage | 5GB (US 리전, Standard) | 덤프의 원격 사본 (8장) |

```
인터넷 ─ 443/80 ─▶ e2-micro (us-west1, Ubuntu 24.04 x86_64)
                     Nginx ─ /      → /srv/jjanfit/frontend/dist
                           └ /api/ → Node 127.0.0.1:4000 (프로세스 1개)
                     PostgreSQL 16 (localhost 만 듣는다)
                     cron 04:00 → 덤프 → 로컬 7개 (+ 버킷이 있으면 Cloud Storage 7개)
```

이 사양으로 충분한지는 10장(용량과 한도)에 계산과 측정값이 있다. 비밀번호·토큰은 저장소에 없다. 서버의 `.env`, `/etc/jjanfit/*.env` 에만 둔다.

> 백엔드를 여러 개 띄우지 않는다. 사진 분석 작업의 이미지 암호화 키, Gemini 키 풀의 동시성, 대기열이 프로세스 메모리에 있다.
> cluster 모드, PM2 다중 인스턴스, 서버 여러 대, Load Balancer 모두 쓰지 않는다.

---

## 1. VM 만들기

무료 조건에서 벗어나기 쉬운 항목이 있다. 콘솔에서 만들 때 아래 값을 직접 고른다.

| 항목 | 값 | 주의 |
|---|---|---|
| 리전 | `us-west1` (오리건) | 무료 리전 셋 중 한국에서 가장 가깝다. 다른 리전의 e2-micro 는 과금된다 |
| 머신 유형 | E2 → `e2-micro` | 프로비저닝 모델은 표준(스팟 아님) |
| 부트 디스크 | Ubuntu 24.04 LTS (x86/64), **표준 영구 디스크**, 30GB | 콘솔 기본값인 "균형 있는 영구 디스크"는 무료가 아니다 |
| 방화벽 | HTTP 트래픽 허용, HTTPS 트래픽 허용 | 80, 443 을 연다 |
| 액세스 범위 | "각 API 에 액세스 설정" → 저장소: **읽기/쓰기** | 원격 백업(8장)을 쓸 때만. 나중에 바꾸려면 VM 을 멈춰야 한다 |

gcloud 로 만들면:
```bash
gcloud compute instances create jjanfit \
  --zone=us-west1-b --machine-type=e2-micro \
  --image-family=ubuntu-2404-lts-amd64 --image-project=ubuntu-os-cloud \
  --boot-disk-type=pd-standard --boot-disk-size=30GB \
  --tags=http-server,https-server --scopes=default,storage-rw
gcloud compute firewall-rules create allow-http  --allow=tcp:80  --target-tags=http-server
gcloud compute firewall-rules create allow-https --allow=tcp:443 --target-tags=https-server
```

만든 뒤에 할 일:

- **외부 IP 를 고정한다.** 임시 IP 는 VM 을 멈췄다 켜면 바뀐다. VPC 네트워크 → IP 주소에서 "고정 IP 로 승격"하거나
  `gcloud compute addresses create jjanfit-ip --region=us-west1 --addresses=<지금의 외부 IP>`.
  VM 에 붙어 있는 동안은 과금되지 않고, 떼어 둔 채로 두면 과금된다.
- **SSH(22)를 좁힌다.** 기본 규칙 `default-allow-ssh` 는 전 세계에 열려 있다.
  `gcloud compute firewall-rules update default-allow-ssh --source-ranges=<관리자 IP>/32,35.235.240.0/20`
  (뒤의 대역은 콘솔의 "브라우저에서 SSH" 와 IAP 터널용이다). GCP 의 Ubuntu 이미지는 처음부터 키 인증만 받는다.
- **5432 는 열지 않는다.** PostgreSQL 은 localhost 만 듣는다. 방화벽 규칙도 만들지 않는다.
- **예산 알림을 건다.** 결제 → 예산 및 알림에서 월 1달러짜리 예산을 만들어 두면, 무료 범위를 벗어난 과금이 생겼을 때 메일이 온다.

**완료 기준 0**: 결제 → 보고서에서 며칠 뒤에도 Compute Engine 비용이 0 인지 본다(디스크 종류·리전을 잘못 고르면 여기서 드러난다).

---

## 2. 서버 기본 설정

```bash
sudo apt update && sudo apt -y upgrade
sudo apt -y install nginx postgresql-16 certbot python3-certbot-nginx git jq curl
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt -y install nodejs   # Node 22

# 스왑 2GB: 평소에는 쓰지 않는다(10장). 빌드나 apt 가 메모리를 넘길 때 프로세스가 죽지 않게 하는 안전망이다.
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/60-jjanfit.conf && sudo sysctl --system >/dev/null

sudo timedatectl set-timezone Asia/Seoul && sudo systemctl restart cron   # cron 기준. DB 의 timezone 은 UTC 로 둔다.
sudo mkdir -p /etc/systemd/journald.conf.d \
  && printf '[Journal]\nSystemMaxUse=300M\n' | sudo tee /etc/systemd/journald.conf.d/jjanfit.conf && sudo systemctl restart systemd-journald

sudo useradd --system --home /srv/jjanfit --shell /usr/sbin/nologin jjanfit
sudo mkdir -p /srv/jjanfit && sudo chown "$USER": /srv/jjanfit
git clone <저장소 주소> /srv/jjanfit
chmod +x /srv/jjanfit/deploy/backup/backup.sh
```

GCP 의 Ubuntu 이미지는 OS 방화벽(ufw, iptables)으로 포트를 막지 않는다. 여닫는 곳은 1장의 GCP 방화벽 규칙 하나다.

## 3. PostgreSQL

```bash
sudo cp /srv/jjanfit/deploy/postgres/jjanfit.conf /etc/postgresql/16/main/conf.d/jjanfit.conf
sudo systemctl restart postgresql
```
```sql
-- sudo -u postgres psql
CREATE USER jjanfit_app WITH PASSWORD '<앱 비밀번호>';
CREATE DATABASE jjanfit OWNER jjanfit_app;
REVOKE CONNECT ON DATABASE jjanfit FROM PUBLIC;
GRANT CONNECT ON DATABASE jjanfit TO jjanfit_app;
```

- `jjanfit.conf` 는 메모리 1GB 를 Nginx·백엔드와 나눠 쓰는 값이다: `shared_buffers = 128MB`, `max_connections = 20`, `work_mem = 4MB`,
  자동 VACUUM 워커 1개, 병렬 쿼리 끔. 백엔드의 `PG_POOL_MAX=5`(4장)와 짝이다.
- `pg_hba.conf` 는 고치지 않는다. Ubuntu 기본값이 127.0.0.1 접속에 비밀번호(scram-sha-256)를, 로컬 소켓의 `postgres` 에 peer 인증을 쓴다.
- 스키마(`backend/db/schema.sql`, `money.sql`)는 서버 사양과 무관하다. 그대로 쓴다.

## 4. 백엔드와 프론트

```bash
cd /srv/jjanfit/backend
cp .env.example .env && chmod 600 .env          # 아래 값으로 채운다
npm ci && npm run build
npm run db:init:prod                            # DDL(schema.sql → money.sql) + 기본 카테고리 시드
cd ../frontend && npm ci && npm run build
sudo chown -R jjanfit: /srv/jjanfit/backend/.env
```

`backend/.env` (운영 값. `.env.example` 의 나머지 항목은 그대로 둔다)
```env
NODE_ENV=production
PORT=4000
DATABASE_URL=postgres://jjanfit_app:<앱 비밀번호>@127.0.0.1:5432/jjanfit
PG_POOL_MAX=5
JWT_SECRET=<랜덤 64바이트 이상: node -e "console.log(require('crypto').randomBytes(64).toString('base64url'))">
COOKIE_SECURE=true
TRUST_PROXY=1
ENABLE_SCHEDULER=true
GEMINI_API_KEYS=<키1,키2>
GEMINI_COACH_API_KEYS=<코치용 키1,키2>   # 목표 추천·끼니 피드백·주간 조정. 비우면 위의 키를 같이 쓴다
MAIL_TRANSPORT=smtp
SMTP_HOST=...    # 외부 SMTP 서비스. 서버에 자체 메일 서버를 띄우지 않는다.
APP_BASE_URL=https://<도메인>
```

```bash
sudo cp /srv/jjanfit/deploy/systemd/jjanfit-backend.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now jjanfit-backend
curl -s http://127.0.0.1:4000/healthz          # {"ok":true}
```
- 진입 파일은 `backend/package.json` 의 `start` 와 같은 `dist/server.js` 다.
- 사진 임시 저장소는 `/run/jjanfit/analysis` (메모리 디스크, 서비스 사용자만 접근: 700). 서비스가 멈추면 지워진다.
- **서버에서 빌드해도 메모리는 모자라지 않는다**(서비스가 도는 중에 빌드해도 최대 285MB, 12장). 다만 표준 영구 디스크가 느려서
  `npm ci` 는 PC 보다 훨씬 오래 걸린다.

**PC 에서 빌드해 올리는 방법** (서버 빌드가 너무 느릴 때). 빌드 결과(`dist/`)는 OS 와 무관하다.
```bash
# PC (저장소에서)
(cd backend && npm ci && npm run build) && (cd frontend && npm ci && npm run build)
gcloud compute scp --recurse backend/dist  jjanfit:/tmp/backend-dist  --zone=us-west1-b
gcloud compute scp --recurse frontend/dist jjanfit:/tmp/frontend-dist --zone=us-west1-b
# 서버
cd /srv/jjanfit && git pull
rm -rf backend/dist frontend/dist && mv /tmp/backend-dist backend/dist && mv /tmp/frontend-dist frontend/dist
cd backend && npm ci --omit=dev && sudo systemctl restart jjanfit-backend
```

## 5. Nginx 와 HTTPS

> **pm2 로 띄운 서버(`~/diet` + `/var/www/jjanfit`, HTTP 로 쓰던 서버)에 HTTPS 를 붙일 때**는 아래 명령 대신 스크립트 하나를 쓴다.
> 고정 IP 승격, 도메인 A 레코드 등록, VM 의 "HTTPS 트래픽 허용"(443)을 먼저 해 두고:
> `cd ~/diet && git pull --ff-only origin main && bash deploy/https.sh 도메인`
> 인증서 발급(webroot 방식, 자동 갱신) → `deploy/nginx/jjanfit-https.conf` 설치(검사에 실패하면 되돌림) → `COOKIE_SECURE=true`·`APP_BASE_URL` → 백엔드 재시작까지 한다.

문서의 배치(systemd, `/srv/jjanfit`)에서는 도메인의 A 레코드를 1장의 고정 IP 로 돌린 뒤:
```bash
sudo cp /srv/jjanfit/deploy/nginx/jjanfit-security-headers.conf /etc/nginx/snippets/
sudo cp /srv/jjanfit/deploy/nginx/jjanfit.conf /etc/nginx/sites-available/
sudo sed -i 's/<도메인>/실제.도메인/g' /etc/nginx/sites-available/jjanfit.conf
sudo ln -s /etc/nginx/sites-available/jjanfit.conf /etc/nginx/sites-enabled/ && sudo rm -f /etc/nginx/sites-enabled/default
sudo certbot --nginx -d 실제.도메인            # 인증서 발급 + 자동 갱신 등록. ssl_certificate 줄을 채운다.
sudo nginx -t && sudo systemctl reload nginx
```
- `client_max_body_size 5m`(사진 2장 × 2MB), `proxy_read_timeout 40s`(분석 long-poll 25초).
- 정적 응답에는 CSP 등 보안 헤더가 붙는다. 스크립트·글꼴·연결은 같은 출처만 허용한다.
- 인증서 발급 전에는 `listen 443 ssl` 때문에 `nginx -t` 가 실패한다. certbot 이 먼저 80 으로 검증하도록,
  처음에는 `server { listen 80; server_name 실제.도메인; root /srv/jjanfit/frontend/dist; }` 만 두고 certbot 을 돌린 뒤 이 파일로 바꿔도 된다.

**완료 기준 1**: `https://<도메인>` 접속, 휴대폰에서 "홈 화면에 추가"와 카메라 동작, `sudo reboot` 뒤 `systemctl is-active nginx postgresql jjanfit-backend` 가 모두 `active`,
`free -m` 의 사용 중 메모리가 600MB 아래.

---

## 6. 업데이트와 스키마 변경

```bash
cd /srv/jjanfit && git pull
cd backend && npm ci && npm run build
sudo /srv/jjanfit/deploy/backup/backup.sh            # 스키마 변경이 있으면 먼저 덤프를 하나 뜬다
sudo -u jjanfit node dist/scripts/initDb.js         # 스키마 변경이 있을 때 (앱 계정으로 DDL + 시드)
cd ../frontend && npm ci && npm run build
sudo systemctl restart jjanfit-backend
```

서버가 한 대라서 스키마를 맞춰야 할 다른 DB 가 없다. DDL 파일을 고치고 `initDb.js` 를 다시 돌리면 끝이다.

| 변경 | 방법 |
|---|---|
| 테이블·컬럼·인덱스 **추가** | `backend/db/schema.sql`, `money.sql` 에 `IF NOT EXISTS` 로 적고 `initDb.js` 실행. 두 파일은 여러 번 실행해도 안전하다 |
| 테이블·컬럼 **삭제** | 덤프를 뜬 뒤 SQL 을 직접 실행: `sudo -u postgres psql -d jjanfit -v ON_ERROR_STOP=1 -1 -f <파일.sql>` (`-1` = 한 트랜잭션) |
| 컬럼 타입 변경 | 한 번에 하지 않는다. 새 컬럼 추가 → 데이터 이전 → 옛 컬럼 삭제 |

- 테이블은 반드시 **앱 계정**(`initDb.js`)으로 만든다. postgres 로 만들면 소유자가 postgres 가 되어 백엔드가 쓰지 못한다.
- 잘못 바꿨으면 9장의 상황 B 로 방금 뜬 덤프에서 되돌린다.

**완료 기준 2**: DDL 파일에 컬럼을 하나 더하고 `initDb.js` 를 두 번 실행해도 오류가 없고 기존 데이터가 그대로다.

---

## 7. 모니터링

모니터는 **서버 밖**에 둔다. 서버 안에 두면 서버가 죽었을 때 알릴 수 없고, 메모리 1GB 에 상주 프로세스를 더 올릴 이유도 없다.

| 대상 | 방식 | 설정 |
|---|---|---|
| 서비스 | 외부 HTTP 모니터 | `https://<도메인>/healthz`, **5분 간격**. Nginx → 백엔드 → DB(`SELECT 1`)까지 한 번에 확인한다 |
| 일일 백업 | push(heartbeat) 모니터 | 25시간 동안 호출이 없으면 알린다. 주소를 `/etc/jjanfit/backup.env` 의 `BACKUP_PUSH_URL` 에 넣는다 |

- 간격을 1분으로 줄이지 않는다. 점검 한 번이 TLS 연결을 새로 맺어 약 5KB 를 내보낸다. 5분 간격이면 월 45MB, 1분 간격이면 월 220MB 로
  아웃바운드 1GB 의 5분의 1 을 쓴다(추정값).
- 어느 서비스를 쓸지는 정하지 않았다(`OPEN_QUESTIONS.md`). Cloud Monitoring 의 가동 시간 확인이나 외부 무료 모니터 어느 쪽이든 위 두 가지만 되면 된다.
- 서버 안에서 볼 것: `systemctl status jjanfit-backend`, `journalctl -u jjanfit-backend -n 100`, `free -m`, `df -h /`.

## 8. 일일 백업 (매일 04:00 KST)

`/etc/jjanfit/backup.env` (`sudo chmod 600`)
```env
KEEP=7
BUCKET=<버킷 이름>
BACKUP_PUSH_URL=https://<모니터 주소>/<토큰>
BACKUP_FAIL_URL=https://<모니터 주소>/<토큰>/fail
```
```cron
# sudo crontab -e
0 4 * * * /srv/jjanfit/deploy/backup/backup.sh >> /var/log/jjanfit-backup.log 2>&1
```

`backup.sh` 의 순서
1. 이 서버의 PostgreSQL 에서 임시 파일로 덤프 → `pg_restore --list` 로 검증 → `jjanfit_YYYYMMDD_HHMMSS.dump` 로 이름을 바꾼다(권한 600, 디렉터리 700).
2. `BUCKET` 이 있으면 Cloud Storage 에 올린다.
3. **1~2 가 모두 성공했을 때만** 로컬과 원격 각각 최신 `KEEP` 개를 남기고 지운다(이름순 = 시간순).
4. 성공하면 `BACKUP_PUSH_URL` 을, 실패하면 `BACKUP_FAIL_URL` 을 호출한다(둘 다 없어도 된다).

| 계층 | 위치 | 보관 | 막아 주는 사고 |
|---|---|---|---|
| 로컬 덤프 | 같은 디스크 `/var/backups/jjanfit` | 최신 7개 | 실수로 삭제, 잘못된 마이그레이션 (7일 안에 발견했을 때) |
| 원격 덤프 | Cloud Storage 버킷 | 최신 7개 | **VM·디스크 손실**, 계정 실수로 VM 삭제 |

> **로컬 덤프는 DB 와 같은 디스크에 있다. 버킷이 없으면 VM 이나 디스크를 잃는 순간 데이터와 백업을 함께 잃는다.**
> 실시간 복제본은 없다(무료 VM 이 한 대뿐이다). 사고가 나면 마지막 덤프 이후, 최대 하루치 기록을 잃는다.
> 8일 이상 지나서 발견한 데이터 손상은 복구할 수 없다. 보관 개수는 `KEEP` 하나로 바꾼다(덤프 하나가 수백 KB 다).

### 원격 사본: Cloud Storage 버킷

무료 범위는 US 리전의 Standard 5GB 다. VM 과 같은 리전에 만들면 올리는 트래픽도 과금되지 않는다. PC 나 Cloud Shell 에서:
```bash
gcloud storage buckets create gs://<버킷 이름> --location=us-west1 --default-storage-class=STANDARD \
  --uniform-bucket-level-access --public-access-prevention
# VM 의 서비스 계정에 이 버킷의 객체 읽기·쓰기·삭제만 준다
gcloud storage buckets add-iam-policy-binding gs://<버킷 이름> --role=roles/storage.objectUser \
  --member="serviceAccount:$(gcloud compute instances describe jjanfit --zone=us-west1-b --format='value(serviceAccounts[0].email)')"
```
서버에서 `sudo gcloud storage ls gs://<버킷 이름>/` 이 오류 없이 끝나면 된다. 키 파일은 만들지 않는다. VM 의 서비스 계정이 인증한다.
- `gcloud` 가 없으면 `sudo snap install google-cloud-cli --classic`.
- 권한 오류(403, insufficient scopes)가 나면 1장의 액세스 범위가 읽기 전용이다. VM 을 멈추고 "저장소: 읽기/쓰기"로 바꾼 뒤 다시 켠다.

버킷을 쓰지 않기로 했다면 `BUCKET` 줄을 지운다(로컬에만 보관하고, 실행할 때마다 경고를 남긴다).
그때는 가끔이라도 덤프를 PC 로 내려받아 둔다:
```bash
# 서버: 최신 덤프를 홈으로 복사
sudo sh -c 'cp "$(ls -1 /var/backups/jjanfit/*.dump | tail -1)" /tmp/latest.dump && chmod 644 /tmp/latest.dump'
# PC
gcloud compute scp jjanfit:/tmp/latest.dump . --zone=us-west1-b       # 받은 뒤 서버의 /tmp/latest.dump 는 지운다
```

**완료 기준 3, 4**
```bash
for i in 1 2 3 4 5 6 7 8; do sudo /srv/jjanfit/deploy/backup/backup.sh; done
sudo ls -l /var/backups/jjanfit                       # 7개
sudo gcloud storage ls gs://<버킷 이름>/              # 같은 7개
# 실패 강제: DB 를 끄고 실행 → 실패해도 위 7개가 그대로여야 한다
sudo systemctl stop postgresql
sudo /srv/jjanfit/deploy/backup/backup.sh; echo "exit=$?"
sudo systemctl start postgresql
```

---

## 9. 복구

### 상황 A — VM·디스크 손실 → 새 VM 에 원격 덤프로 복구 (유실: 마지막 덤프 이후)

VM 만 고장 나고 디스크가 남아 있으면 덤프를 쓸 필요가 없다. 그 디스크를 부트 디스크로 새 e2-micro 를 만든다.

1. 새 VM 을 1~3장대로 준비한다. 4장에서 **`npm run db:init:prod` 는 하지 않는다**(DB 는 3장의 계정·빈 DB 까지만).
2. 버킷에서 최신 덤프를 받는다.
   ```bash
   sudo gcloud storage ls gs://<버킷 이름>/ | tail -1
   sudo gcloud storage cp gs://<버킷 이름>/<덤프 파일> /tmp/latest.dump && sudo chmod 644 /tmp/latest.dump
   ```
3. **앱 계정으로** 복원한다. (postgres 로 복원하면 테이블 소유자가 postgres 가 되어 백엔드가 읽지 못한다)
   ```bash
   PGPASSWORD='<앱 비밀번호>' pg_restore --no-owner -h 127.0.0.1 -U jjanfit_app -d jjanfit /tmp/latest.dump
   ```
   시퀀스의 다음 번호도 덤프에 들어 있다. 따로 보정하지 않는다.
4. 4~5장의 나머지를 진행해 백엔드를 시작하고, 로그인과 기록 추가를 확인한다.
5. 고정 IP 를 새 VM 에 붙인다(또는 DNS 를 새 IP 로 돌린다). `backup.env` 와 cron(8장)을 다시 건다.

### 상황 B — 실수로 지움·잘못된 마이그레이션 → 같은 서버에서 덤프로 복구 (최근 7일 안의 시점)

1. 백엔드를 멈춘다: `sudo systemctl stop jjanfit-backend`
2. `/var/backups/jjanfit` 에서 사고 전의 덤프를 고른다. root 만 읽을 수 있으므로 복사해서 쓴다.
   ```bash
   sudo cp /var/backups/jjanfit/<덤프 파일> /tmp/restore.dump && sudo chmod 644 /tmp/restore.dump
   ```
3. 새 DB 에 복원한다.
   ```bash
   sudo -u postgres psql -c "CREATE DATABASE jjanfit_restore OWNER jjanfit_app"
   PGPASSWORD='<앱 비밀번호>' pg_restore --no-owner -h 127.0.0.1 -U jjanfit_app -d jjanfit_restore /tmp/restore.dump
   ```
4. 필요한 데이터만 옮기거나, DB 를 통째로 바꾼다. 접속 권한은 DB 마다 따로라서 다시 준다.
   ```sql
   -- sudo -u postgres psql
   ALTER DATABASE jjanfit RENAME TO jjanfit_broken;
   ALTER DATABASE jjanfit_restore RENAME TO jjanfit;
   REVOKE CONNECT ON DATABASE jjanfit FROM PUBLIC;
   GRANT CONNECT ON DATABASE jjanfit TO jjanfit_app;
   ```
5. 백엔드를 시작해 확인한 뒤 `DROP DATABASE jjanfit_broken;` 과 `/tmp/restore.dump` 삭제.

**완료 기준 5**: 상황 A 를 빈 서버에 한 번 끝까지 해 보고, 복구 뒤 새 기록이 PK 충돌 없이 들어가는지 확인한다.

---

## 10. 용량과 한도 (사용자 1~5명)

측정값은 12장의 조건(메모리 1GB 로 제한한 컨테이너)에서 잰 것이고, 나머지는 추정이다.

**메모리 1GB**

| 항목 | 크기 | 근거 |
|---|---|---|
| PostgreSQL + 백엔드 + Nginx, 대기 | 약 70MB | 측정 |
| 같은 구성, 5명이 동시에 쓴 직후 | 약 95MB | 측정 |
| 서비스가 도는 중에 서버에서 빌드할 때의 최대 | 약 285MB (스왑 0) | 측정 |
| OS 와 GCP 에이전트 | 200~300MB | 추정. 컨테이너에는 없는 몫이라 실제 서버의 `free -m` 으로 확인한다 |

평소 사용량은 400MB 안팎으로 예상한다. 남는 메모리는 OS 가 파일 캐시로 쓴다. `shared_buffers` 는 128MB 가 상한이라 DB 가 커져도 PostgreSQL 몫은 250MB 를 넘지 않는다.

**CPU (공유 vCPU, 지속 사용률 합계 25%)**

| 동작 | CPU 0.25 로 제한했을 때 | 비고 |
|---|---|---|
| 조회·기록 API | 평균 25~45ms, 최대 100ms | 5명 규모에서는 CPU 를 거의 쓰지 않는다 |
| 로그인 1회 | 0.4~0.6초 | 비밀번호 해시(PBKDF2 60만 회)가 대부분이다 |
| 5명이 같은 순간에 로그인 | 2.3~3.2초 | 가장 나쁜 경우. 로그인은 30일에 한 번이다(Refresh Token) |
| 일일 백업 | 1초 미만 | |

e2-micro 는 짧게는 vCPU 2개를 다 쓸 수 있어 평소에는 이보다 빠르다. 측정한 PC 의 CPU 가 더 빠르므로 실제 서버의 로그인은 1초 안팎으로 본다.
사진 분석은 Gemini 가 계산하고 서버는 기다리기만 한다.

**디스크 30GB**

| 항목 | 크기 |
|---|---|
| OS, 패키지, node_modules, 빌드 결과 | 5~6GB |
| 스왑 파일 | 2GB |
| DB (사용자 5명, 기록 100건일 때 9MB 측정) | 1년에 수십 MB 증가로 추정 |
| WAL 상한 / 로그 상한 | 256MB / 300MB |
| 로컬 덤프 7개 | 덤프 하나가 수백 KB |

20GB 이상 남는다. 표준 영구 디스크는 느리다(30GB 기준 쓰기 약 45 IOPS). 이 규모의 DB 는 전부 메모리 캐시에 올라가므로 읽기는 디스크를 거의 타지 않는다.

**아웃바운드 월 1GB** (추정)

| 항목 | 계산 | 월 사용량 |
|---|---|---|
| API 응답 | 5명 × 하루 300회 × 2KB (본문은 gzip 으로 0.1~0.6KB, 측정) | 90MB |
| 사진을 Gemini 로 보내기 | 5명 × 하루 4장 × 200KB | 120MB |
| 가동 시간 모니터 | 5분 간격 × 5KB | 45MB |
| 앱 첫 방문 (스크립트 + 글꼴) | 기기당 0.5~1MB, 그 뒤로는 1년 캐시 | 10MB 미만 |
| **합계** | | **약 270MB** |

- 받는 트래픽(사진 업로드, `apt`, `git pull`, `npm ci`)은 세지 않는다. 같은 리전의 버킷으로 보내는 덤프도 과금되지 않는다.
- 사진을 Gemini 로 보내는 트래픽이 과금 대상인지는 확인하지 못했다. 대상이라고 보고 넣었다.
- 1GB 를 넘으면 초과분만 GB 단위로 과금된다. 1장의 예산 알림이 그때 알려 준다.
- 넘길 것 같으면 순서대로: ① 모니터 간격 늘리기 ② 앞에 Cloudflare 무료 플랜(정적 파일을 대신 내보낸다)
  ③ 외부 IP 를 **Standard 네트워크 등급**으로 다시 만들기(리전당 월 200GB 무료. 1GB 무료는 Premium 등급의 한도이고 둘은 별개다. 한국까지의 경로 품질은 Premium 보다 못할 수 있다).

**지연 시간**: 서버가 미국 서부에 있어 한국에서는 요청마다 왕복 0.1~0.2초가 더 붙는다. 앱 화면(셸)은 기기에 캐시되므로 데이터를 불러올 때만 느껴진다.

**5명을 넘기면** 먼저 부족해지는 것은 Gemini 무료 한도, 아웃바운드 1GB, 동시 로그인 때의 CPU 다. 메모리와 디스크가 먼저 모자라지는 않는다.

---

## 11. 운영 주의사항

- **무료 조건**: e2-micro 는 us-west1 / us-central1 / us-east1 에서만, 디스크는 표준 영구 디스크 30GB 까지만 무료다.
  VM 을 하나 더 만들거나, 디스크를 30GB 넘게 쓰거나, 고정 IP 를 떼어 둔 채 두면 과금된다. 한도는 Google 이 바꿀 수 있으니 가끔 결제 보고서를 본다.
- 90일 무료 체험이 끝나면 결제 계정을 정식 계정으로 전환해야 VM 이 계속 돈다. 무료 범위 안이면 청구액은 0 이다.
- **서버는 한 대이고 복제본이 없다.** 원격 버킷(8장)이 VM 손실에 대한 유일한 대비다.
- 덤프 보관은 최신 7개다. 8일 이상 지난 데이터 손상은 복구할 수 없다.
- 서비스에 필요 없는 프로세스를 띄우지 않는다. 메모리는 1GB 다. 모니터링 도구도 서버 밖에 둔다.
- 스왑이 계속 쓰이면(`free -m` 의 Swap used 가 수백 MB) 느려진다. 표준 영구 디스크의 스왑은 매우 느리다. 무엇이 메모리를 쓰는지 먼저 찾는다.
- OS 업데이트(`apt upgrade`)와 빌드는 사용자가 적은 시간에 한다. CPU 와 디스크를 함께 쓴다.
- Gemini 무료 티어로 보낸 이미지는 Google 의 제품 개선에 쓰일 수 있다. 실제 사용자 사진을 다루면 유료 키를 검토한다.
- 회원 탈퇴로 지운 데이터도 덤프에는 최대 7일(보관 7개) 남는다.

---

## 12. 검증 기록

실제 GCP 서버에 배포한 것은 아니다(계정·도메인이 필요하다). 대신 아래를 로컬에서 실행해 확인했다.

**`deploy/verify/run.sh`** — Ubuntu 24.04 + apt 의 PostgreSQL 16.16 컨테이너 두 대(서버, 복구용 새 서버)를 메모리 1GB 로 제한해 띄우고,
이 디렉터리의 설정·스크립트를 파일 그대로 실행했다. 66개 항목 통과.

| 완료 기준 | 결과 |
|---|---|
| 0. 과금 0 | **서버에서 확인해야 한다** (결제 보고서) |
| 1. HTTPS 접속, PWA 설치·카메라, 재부팅 후 자동 시작 | **서버에서 확인해야 한다** |
| 2. DDL 파일을 고쳐 다시 적용 | 통과 (컬럼·테이블 추가, 재실행, 기존 데이터 유지, 소유자 = 앱 계정) |
| 3. `backup.sh` 연속 실행 → 로컬·원격 각각 최신 `KEEP` 개 | 통과 (`KEEP=2` 로 3회, 기본값으로 8회 → 7개. 권한 600 / 700, 버킷의 다른 파일은 그대로) |
| 4. 실패를 강제로 일으켜도 기존 덤프 유지 | 통과 (DB 정지, 업로드 실패, gcloud 없음 각각. 실패 보고 호출 포함) |
| 5. 복구 → 새 INSERT 가 PK 충돌 없음 | 통과 (상황 A: 버킷의 덤프로 새 서버 복원, 시퀀스 보정 없이 id = 최댓값 + 1, 복합 FK·KST CHECK·GENERATED 컬럼 동작. 상황 B: 같은 서버에서 DB 교체) |

그 밖에 확인한 것: `jjanfit.conf` 의 값이 적용되는지, `pg_hba.conf` 를 고치지 않고 앱 계정이 접속되는지(틀린 비밀번호는 거부),
5432 가 다른 서버에서 접속되지 않는지, 버킷 없이도 백업이 되는지(경고를 남긴다).

흉내 낸 부분: Cloud Storage(`gcloud` 대신 디렉터리), push 모니터(요청을 받아 적는 서버).
따라서 실제 서버에서 처음 한 번은 `gcloud storage` 의 인증(액세스 범위, 버킷 권한)과 모니터 알림을 직접 확인해야 한다.

**1GB 에서의 전체 구성 측정** — 같은 이미지에 Nginx 1.24 와 NodeSource 의 Node 22 를 더한 컨테이너(메모리 1GB)에서 2~5장의 순서대로
서버를 세웠다(TLS 만 제외). 운영 모드 백엔드, `PG_POOL_MAX=5`, `jjanfit.conf` 그대로다.

| 측정 | 결과 |
|---|---|
| 서버에서 `npm ci` + 빌드 (백엔드 / 서비스가 도는 중에 프론트) | 최대 230MB / 285MB, 스왑 0, OOM 0, 빌드 뒤에도 백엔드 정상 |
| 메모리: PostgreSQL + 백엔드 + Nginx | 대기 71MB, 5명 시나리오 직후 95MB (파일 캐시 제외) |
| 5명 동시 시나리오 (가입, 로그인, 프로필, 기록 20건 입력, 조회 11종) | 오류 0. 조회·입력 평균 9~42ms, 가입·로그인 평균 0.5초 |
| CPU 를 0.25 로 제한 | 조회·입력 평균 24~42ms(최대 99ms), 로그인 0.43~0.61초, 5명 동시 로그인 2.3~3.2초, `backup.sh` 0.7초 |
| DB 크기 / 덤프 크기 (사용자 5명, 기록 100건) | 9MB / 75KB |

컨테이너에는 OS 서비스가 없고, 측정한 PC 는 e2-micro 보다 CPU 와 디스크가 빠르다. 메모리 수치는 그대로 참고할 수 있지만,
시간 수치는 실제 서버에서 더 길게 나온다. 사진 분석(Gemini)은 키 없이 돌려 측정에 들어 있지 않다.

**이전 구성에서 확인한 것 (그대로 유효)** — 프론트 운영 빌드를 `deploy/nginx/jjanfit.conf`(Nginx 1.24, TLS 만 제외)로 서빙하고 운영 모드 백엔드를
PostgreSQL 16 에 붙여 브라우저로 확인했다: CSP 위반 없음, 새로고침 후 로그인 유지(Refresh 쿠키 httpOnly·Secure·SameSite=Strict),
지출 입력·통계·식사 기록, 서비스 워커 등록과 오프라인 앱 셸, `/api` 응답이 캐시에 들어가지 않음, 11MB 초과 업로드 413.
백엔드 테스트 173개는 PGlite 와 실제 PostgreSQL 16 양쪽에서 통과했다(`TEST_DATABASE_URL=... npm test`).

이 저장소의 첫 배포 설계는 Oracle Cloud 서버 두 대(원본 + 논리 복제본)였다. 그 설정과 스크립트(`deploy/replica/` 등)는 Git 이력에 있다.

## 2026-12-15 변경 뒤에 서버에서 할 일

코드를 받은 뒤(`cd ~/diet && git pull --ff-only origin main && bash deploy/update.sh`) 아래는 서버에서 직접 한다. 하지 않아도 앱은 동작한다(그만큼 덜 안전하거나 검증 없이 돈다).

| 할 일 | 방법 |
|---|---|
| 영양성분 이중 검증 켜기 | `~/diet/backend/.env` 에 `OPENROUTER_API_KEYS=<키>` (여러 개면 쉼표) 를 적고 `pm2 restart jjanfit-api`. 비워 두면 Gemini 만으로 확인한다. 관리자 화면 "영양성분 검증"에 방식이 보인다. |
| OpenRouter 계정 | 자동 충전을 끄고, 키에 사용 한도를 건다. 무료 모델만 부르지만(코드가 `:free` 가 아니면 부르지 않는다) 키가 새면 남이 쓸 수 있다. |
| 관리자 API 접근 제한 | `/etc/nginx/snippets/jjanfit-admin-allow.conf` 에 `allow <내 IP>; deny all;` 을 적고 `sudo nginx -t && sudo systemctl reload nginx`. 고정 IP 가 없으면 `deny all;` 만 적고 쓸 때만 `ssh -L 8443:127.0.0.1:4000 <서버>` 로 접속한다. |
| 관리자 2단계 인증 (선택) | `cd ~/diet/backend && npm run admin:totp:prod` → 나온 키를 인증 앱에 넣고 `.env` 에 `ADMIN_TOTP_SECRET=<키>` → `pm2 restart jjanfit-api`. |
| 테스트 계정 | 관리자 화면에서 지우거나 비밀번호를 바꾼다. 새 비밀번호는 10자 이상이어야 한다. |
| HTTPS | 도메인을 연결하고 `bash deploy/https.sh <도메인>`, `.env` 의 `COOKIE_SECURE=true`. 그 뒤 비밀번호·`JWT_SECRET` 을 바꾼다. |
| 확인 | `curl -sI http://<서버>/api/time` 의 보안 헤더가 하나씩인지, `curl -s -o /dev/null -w "%{http_code}" http://<서버>/api/admin/overview` 가 404 인지. |

DB 는 `update.sh` 의 `db:init:prod` 가 바꾼다: `meal_items` 에 제공량 단위 컬럼을 더하고 합계 컬럼을 다시 만든다(자료는 그대로), `food_analysis_jobs` 에 `image_count` · `prompt_version` · `verify`, 새 표 `login_failures`. 이전에 잠겨 있던 계정은 풀린다(잠금을 IP 별로 다시 센다).
