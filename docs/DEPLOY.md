# 배포 · 복제 · 백업 · 복구

Oracle Cloud **Always Free** 범위 안에서 서버 두 대로 운영한다. 유료 자원(Load Balancer, 관리형 DB 등)을 쓰지 않는다.

| 서버 | 사양 | 역할 |
|---|---|---|
| **A1** (메인) | VM.Standard.A1.Flex 2 OCPU / 12GB, 부트 150GB, Ubuntu 24.04 (aarch64) | Nginx, Node 백엔드(**단일 프로세스**), PostgreSQL 16 원본(publisher) |
| **Micro** (보조) | VM.Standard.E2.1.Micro 1/8 OCPU / 1GB, 부트 50GB, 스왑 2GB, Ubuntu 24.04 (x86_64) | PostgreSQL 16 복제본(subscriber), 일일 백업, Uptime Kuma |

```
인터넷 ─ 443/80 ─▶ A1: Nginx ─ /      → /srv/jjanfit/frontend/dist
                              └ /api/ → Node 127.0.0.1:4000 (프로세스 1개)
                       PostgreSQL 16 원본 (localhost + 사설 IP)
                              │ 5432, VCN 사설망, Micro 의 IP 만 허용
                              ▼ 논리 복제
                   Micro: PostgreSQL 16 복제본 (localhost 만)
                          cron 04:00 → 덤프 → 로컬 2개 + Object Storage 2개
                          cron 5분   → 복제 지연 점검 → Uptime Kuma
```

이 문서의 `10.0.0.10`(A1), `10.0.0.20`(Micro)은 **예시**다. 인스턴스 상세 화면의 실제 사설 IP 로 바꿔 쓴다.
비밀번호·토큰은 저장소에 없다. 서버의 `.env`, `/etc/jjanfit/*.env`, `~postgres/.pgpass` 에만 둔다.

> 백엔드를 여러 개 띄우지 않는다. 사진 분석 작업의 이미지 암호화 키, Gemini 키 풀의 동시성, 대기열이 프로세스 메모리에 있다.
> cluster 모드, PM2 다중 인스턴스, 서버 여러 대, Load Balancer 모두 쓰지 않는다.

---

## 1. 네트워크와 보안 (두 서버 공통 원칙)

OCI Security List 와 각 서버의 iptables 를 **둘 다** 연다. Oracle 의 Ubuntu 이미지는 iptables 로 포트를 기본 차단한다.

| 서버 | 인바운드 | 소스 |
|---|---|---|
| A1 | 22 | 관리자 IP |
| A1 | 80, 443 | 전체 |
| A1 | 5432 | **Micro 사설 IP/32 만** |
| Micro | 22 | 관리자 IP, **A1 사설 IP/32** (`migrate.sh` 가 DDL 을 보낼 때 쓴다. 쓰지 않으려면 6장 끝의 대안) |

- PostgreSQL 5432 를 공인 인터넷에 열지 않는다. A1 의 `listen_addresses` 에 공인 IP 를 적지 않는다.
- Uptime Kuma 화면(3001)은 열지 않는다. `ssh -L 3001:127.0.0.1:3001 ubuntu@<Micro 공인 IP>` 로 본다.
- SSH 는 키 인증만: `/etc/ssh/sshd_config.d/` 에 `PasswordAuthentication no`.

---

## 2. A1 기본 설정

```bash
sudo apt update && sudo apt -y upgrade
sudo apt -y install nginx postgresql-16 certbot python3-certbot-nginx iptables-persistent git
# Node 22 (aarch64): NodeSource
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt -y install nodejs

sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80  -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo iptables -I INPUT 6 -p tcp -s 10.0.0.20/32 --dport 5432 -j ACCEPT   # Micro 사설 IP 만
sudo netfilter-persistent save
sudo timedatectl set-timezone Asia/Seoul    # cron 기준. DB 의 timezone 은 UTC 로 둔다.

sudo useradd --system --home /srv/jjanfit --shell /usr/sbin/nologin jjanfit
sudo mkdir -p /srv/jjanfit && sudo chown "$USER": /srv/jjanfit
git clone <저장소 주소> /srv/jjanfit
chmod +x /srv/jjanfit/deploy/replica/*.sh /srv/jjanfit/deploy/backup/backup.sh
```

## 3. A1 PostgreSQL (원본)

```bash
sudo cp /srv/jjanfit/deploy/postgres/primary.conf /etc/postgresql/16/main/conf.d/jjanfit.conf
sudo sed -i 's/10\.0\.0\.10/<A1 사설 IP>/' /etc/postgresql/16/main/conf.d/jjanfit.conf
grep -v '^#' /srv/jjanfit/deploy/postgres/pg_hba.jjanfit.conf | sed 's/10\.0\.0\.20/<Micro 사설 IP>/' \
  | sudo tee -a /etc/postgresql/16/main/pg_hba.conf
sudo systemctl restart postgresql
```
```sql
-- sudo -u postgres psql
CREATE USER jjanfit_app WITH PASSWORD '<앱 비밀번호>';
CREATE DATABASE jjanfit OWNER jjanfit_app;
REVOKE CONNECT ON DATABASE jjanfit FROM PUBLIC;
GRANT CONNECT ON DATABASE jjanfit TO jjanfit_app;
```

`max_slot_wal_keep_size = 2GB`: Micro 가 오래 끊기면 A1 에 WAL 이 최대 2GB 까지 쌓이고, 넘으면 복제 슬롯이 무효화된다.
그때는 8장의 "복제본 재구성"으로 다시 만든다.

## 4. A1 백엔드와 프론트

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
JWT_SECRET=<랜덤 64바이트 이상: node -e "console.log(require('crypto').randomBytes(64).toString('base64url'))">
COOKIE_SECURE=true
TRUST_PROXY=1
ENABLE_SCHEDULER=true
GEMINI_API_KEYS=<키1,키2>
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

## 5. A1 Nginx 와 HTTPS

```bash
sudo cp /srv/jjanfit/deploy/nginx/jjanfit-security-headers.conf /etc/nginx/snippets/
sudo cp /srv/jjanfit/deploy/nginx/jjanfit.conf /etc/nginx/sites-available/
sudo sed -i 's/<도메인>/실제.도메인/g' /etc/nginx/sites-available/jjanfit.conf
sudo ln -s /etc/nginx/sites-available/jjanfit.conf /etc/nginx/sites-enabled/ && sudo rm -f /etc/nginx/sites-enabled/default
sudo certbot --nginx -d 실제.도메인            # 인증서 발급 + 자동 갱신 등록. ssl_certificate 줄을 채운다.
sudo nginx -t && sudo systemctl reload nginx
```
- `client_max_body_size 11m`(사진 10MB), `proxy_read_timeout 40s`(분석 long-poll 25초).
- 정적 응답에는 CSP 등 보안 헤더가 붙는다. 스크립트·글꼴·연결은 같은 출처만 허용한다.
- 인증서 발급 전에는 `listen 443 ssl` 때문에 `nginx -t` 가 실패한다. certbot 이 먼저 80 으로 검증하도록,
  처음에는 `server { listen 80; server_name 실제.도메인; root /srv/jjanfit/frontend/dist; }` 만 두고 certbot 을 돌린 뒤 이 파일로 바꿔도 된다.

**완료 기준 (8단계)**: `https://<도메인>` 접속, 휴대폰에서 "홈 화면에 추가"와 카메라 동작, `sudo reboot` 뒤 `systemctl is-active nginx postgresql jjanfit-backend` 가 모두 `active`.

---

## 6. 업데이트와 스키마 변경

```bash
cd /srv/jjanfit && git pull
cd backend && npm ci && npm run build
sudo /srv/jjanfit/deploy/replica/migrate.sh add     # 스키마 변경이 있을 때
cd ../frontend && npm ci && npm run build
sudo systemctl restart jjanfit-backend
```

**논리 복제는 DDL 을 전달하지 않는다.** 한쪽에만 컬럼이 생기면 복제가 멈춘다. 스키마는 반드시 `migrate.sh` 로만 바꾼다.

| 변경 | 명령 | 적용 순서 |
|---|---|---|
| 테이블·컬럼·인덱스 **추가** | `migrate.sh add` | ① Micro 에 DDL → ② A1 에 DDL + 시드 → ③ Micro 에서 `REFRESH PUBLICATION` → ④ 복제 상태 확인 |
| 테이블·컬럼 **삭제** | `migrate.sh drop <파일.sql>` | ① A1 → ② Micro → ③ 복제 상태 확인 |
| 컬럼 타입 변경 | 한 번에 하지 않는다 | 새 컬럼 추가(add) → 데이터 이전 → 옛 컬럼 삭제(drop) |

- 추가는 `backend/db/schema.sql`, `money.sql` 을 고친 뒤 실행한다. 두 파일은 여러 번 실행해도 안전한 DDL 이다.
- Micro 에는 DDL 만 간다. 시드(INSERT)는 A1 에만 넣고 복제로 전달된다.
- 어느 단계든 실패하면 즉시 멈추고 멈춘 단계를 알려 준다. 원인을 고친 뒤 같은 명령을 다시 실행한다.

`/etc/jjanfit/migrate.env` (A1)
```env
REPLICA_SSH=ubuntu@10.0.0.20     # A1 → Micro, 사설 IP, 키 인증
```
A1 의 root 가 Micro 에 SSH 키로 접속할 수 있어야 한다(`sudo ssh ubuntu@<Micro 사설 IP> true` 로 확인).

**A1 → Micro SSH 를 열고 싶지 않다면**: 두 서버에 모두 접속할 수 있는 관리자 PC 에서 같은 순서를 손으로 실행한다.
```bash
# 추가:  ① Micro  ② A1  ③ Micro
cat backend/db/schema.sql backend/db/money.sql | ssh micro 'sudo -u postgres psql -q -d jjanfit -v ON_ERROR_STOP=1 -f -'
ssh a1 'cd /srv/jjanfit/backend && sudo -u jjanfit node dist/scripts/initDb.js'
ssh micro "sudo -u postgres psql -d jjanfit -c 'ALTER SUBSCRIPTION jjanfit_sub REFRESH PUBLICATION' && /srv/jjanfit/deploy/replica/check_lag.sh"
```

---

## 7. Micro 기본 설정

```bash
sudo apt update && sudo apt -y upgrade
sudo apt -y install postgresql-16 jq curl git
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
sudo timedatectl set-timezone Asia/Seoul

sudo mkdir -p /srv/jjanfit && sudo chown "$USER": /srv/jjanfit
git clone <저장소 주소> /srv/jjanfit
chmod +x /srv/jjanfit/deploy/replica/*.sh /srv/jjanfit/deploy/backup/backup.sh

sudo cp /srv/jjanfit/deploy/postgres/replica.conf /etc/postgresql/16/main/conf.d/replica.conf
sudo systemctl restart postgresql
```

A1 접속 정보 (비밀번호는 여기에만 둔다)
```bash
sudo mkdir -p /etc/jjanfit
printf 'PRIMARY_HOST=10.0.0.10\n' | sudo tee /etc/jjanfit/replica.env
printf '10.0.0.10:5432:jjanfit:replicator:<복제 비밀번호>\n10.0.0.10:5432:jjanfit:backup_ro:<백업 비밀번호>\n' \
  | sudo -u postgres tee /var/lib/postgresql/.pgpass >/dev/null
sudo chmod 600 /var/lib/postgresql/.pgpass
```

OCI CLI: [설치 안내](https://docs.oracle.com/iaas/Content/API/SDKDocs/cliinstall.htm)대로 root 에 설치하고 `oci setup config` 로 인증한다.
버킷 `jjanfit-backup` 을 Standard tier 로 만든다(Always Free 20GB 안). `sudo oci os object list -bn jjanfit-backup` 이 동작하면 된다.

## 8. 복제본 (subscriber)

**A1 에서** — 복제 계정·백업 계정·publication (비밀번호는 명령줄 변수로만 넘긴다)
```bash
sudo -u postgres psql -d jjanfit -v ON_ERROR_STOP=1 \
  -v repl_password='<복제 비밀번호>' -v backup_password='<백업 비밀번호>' \
  -f /srv/jjanfit/deploy/replica/setup_publisher.sql
```

**Micro 에서**
```bash
sudo /srv/jjanfit/deploy/replica/setup_subscriber.sh
```
DB 생성 → A1 의 스키마(DDL 만) 복사 → 구독 생성 순서로 진행한다. A1 의 기존 데이터를 전부 복사한 뒤 실시간 동기화로 넘어간다.
복제본 DB 에는 애플리케이션이 쓰지 않는다. 읽기도 백업과 지연 점검만 한다.

**확인 (완료 기준 1)** — A1 에서 기록을 넣고 10초 안에 Micro 에 보이는지
```bash
# A1
sudo -u postgres psql -d jjanfit -c "SELECT count(*), max(updated_at) FROM money.records"
# Micro
sudo -u postgres psql -d jjanfit -c "SELECT count(*), max(updated_at) FROM money.records"
sudo -u postgres psql -d jjanfit -c "SELECT subname, last_msg_receipt_time, latest_end_lsn FROM pg_stat_subscription WHERE relid IS NULL"
```

### 복제본 재구성 (슬롯 무효화, 복제 오류, 또는 원본을 새로 만든 뒤)
```bash
# 1) Micro: 구독과 DB 삭제
sudo -u postgres psql -d jjanfit -c "DROP SUBSCRIPTION jjanfit_sub"
#    원본이 죽어 있어 위 명령이 실패하면(슬롯을 지우러 갈 수 없다) 슬롯 연결을 끊고 지운다:
#    sudo -u postgres psql -d jjanfit -c "ALTER SUBSCRIPTION jjanfit_sub DISABLE" \
#      -c "ALTER SUBSCRIPTION jjanfit_sub SET (slot_name = NONE)" -c "DROP SUBSCRIPTION jjanfit_sub"
sudo -u postgres dropdb jjanfit
# 2) A1: 남은 슬롯이 있으면 삭제
sudo -u postgres psql -d jjanfit -c "SELECT pg_drop_replication_slot('jjanfit_sub')"   # 없으면 오류 — 무시
# 3) Micro
sudo /srv/jjanfit/deploy/replica/setup_subscriber.sh
```

## 9. 모니터링 (Uptime Kuma, Micro)

Uptime Kuma 는 Node 앱이다. Micro 에 Node 22 를 설치하고 [공식 안내의 비-Docker 설치](https://github.com/louislam/uptime-kuma/wiki/%F0%9F%94%A7-How-to-Install#-non-docker)대로
`/opt/uptime-kuma` 에 두고 systemd 서비스로 띄운다(`HOST=127.0.0.1`, `PORT=3001`). 메모리는 150~200MB.

| 모니터 | 종류 | 설정 |
|---|---|---|
| 서비스 | HTTP(s) | `https://<도메인>/healthz`, 60초 간격. Nginx → 백엔드 → DB(`SELECT 1`)까지 한 번에 확인한다 |
| 복제 지연 | Push | Heartbeat 간격 **10분**. 토큰을 `/etc/jjanfit/replica.env` 의 `LAG_PUSH_URL` 에 넣는다 |
| 일일 백업 | Push | Heartbeat 간격 **25시간**. 토큰을 `/etc/jjanfit/backup.env` 의 `BACKUP_PUSH_URL` 에 넣는다 |

```bash
# /etc/jjanfit/replica.env 에 추가
LAG_PUSH_URL=http://127.0.0.1:3001/api/push/<복제 모니터 토큰>
```
```cron
# sudo crontab -e   (Micro)
*/5 * * * * /srv/jjanfit/deploy/replica/check_lag.sh >> /var/log/jjanfit-lag.log 2>&1
0 4 * * *   /srv/jjanfit/deploy/backup/backup.sh    >> /var/log/jjanfit-backup.log 2>&1
```
- `check_lag.sh` 는 지연이 600초를 넘거나, 구독·적용 프로세스·PostgreSQL 이 죽어 있으면 `down` 을 보낸다.
  점검 자체가 멈춰도(cron 중단, 서버 정지) 10분 동안 보고가 없으면 Uptime Kuma 가 알린다.
- 알림 채널(메일, 텔레그램 등)은 Uptime Kuma 의 Settings → Notifications 에서 정한다.

**확인 (완료 기준 5)**: `sudo systemctl stop postgresql` (Micro) 후 5~10분 안에 알림이 오는지 본다. 끝나면 다시 시작한다.

## 10. 일일 백업 (Micro, 매일 04:00 KST)

`/etc/jjanfit/backup.env` (`sudo chmod 600`)
```env
KEEP=2
BUCKET=jjanfit-backup
PRIMARY_HOST=10.0.0.10
BACKUP_PUSH_URL=http://127.0.0.1:3001/api/push/<백업 모니터 토큰>
```

`backup.sh` 의 순서
1. 복제 지연이 600초 미만이면 **Micro 복제본**에서, 아니면 **A1 원본**에서(`backup_ro`) 덤프한다.
2. 임시 파일로 덤프 → `pg_restore --list` 로 검증 → `jjanfit_YYYYMMDD_HHMMSS.dump` 로 이름을 바꾼다(권한 600, 디렉터리 700).
3. Object Storage 에 올린다.
4. **1~3 이 모두 성공했을 때만** 로컬과 원격 각각 최신 `KEEP` 개를 남기고 지운다(이름순 = 시간순).
5. Uptime Kuma 에 결과를 보고한다.

| 계층 | 위치 | 보관 | 막아 주는 사고 |
|---|---|---|---|
| 실시간 복제본 | Micro PostgreSQL | 항상 최신 1개 | A1 회수·디스크 고장 (유실: 수 초~수 분) |
| 일일 덤프 | Micro `/var/backups/jjanfit` | 최신 2개 | 실수로 삭제, 잘못된 마이그레이션 (2일 안에 발견했을 때) |
| 원격 덤프 | OCI Object Storage | 최신 2개 | A1 과 Micro 동시 손실 |

> **보관은 최신 2개다. 3일 이상 지나서 발견한 데이터 손상은 복구할 수 없다.**
> 복제본은 덤프를 대신하지 않는다. 원본에서 지운 데이터는 복제본에서도 곧바로 지워진다.
> 보관 개수는 `KEEP` 하나로 바꾼다(Micro 디스크 50GB, Object Storage 20GB 안에서).

**확인 (완료 기준 3, 4)**
```bash
for i in 1 2 3; do sudo /srv/jjanfit/deploy/backup/backup.sh; done
sudo ls -l /var/backups/jjanfit                       # 2개
sudo oci os object list -bn jjanfit-backup | jq -r '.data[].name'   # 같은 2개
# 실패 강제: 복제본을 끄고 원본 주소를 틀리게 → 실패해도 위 2개가 그대로여야 한다
sudo systemctl stop postgresql
sudo env PRIMARY_HOST=10.0.0.99 PGCONNECT_TIMEOUT=3 JJANFIT_ENV=/dev/null BUCKET=jjanfit-backup /srv/jjanfit/deploy/backup/backup.sh; echo "exit=$?"
sudo systemctl start postgresql
```

---

## 11. 복구

### 상황 A — A1 손실 → 복제본으로 복구 (유실 최소)

1. 새 A1 을 2~5장대로 준비한다. 단, 4장의 **`npm run db:init:prod` 는 하지 않는다**(DB 는 3장의 계정·빈 DB 까지만).
2. Micro 에서 복제본을 덤프한다.
   ```bash
   sudo -u postgres pg_dump -Fc --no-subscriptions jjanfit -f /tmp/latest.dump
   scp /tmp/latest.dump <새 A1>:/tmp/
   ```
3. 새 A1 에 **앱 계정으로** 복원한다. (postgres 로 복원하면 테이블 소유자가 postgres 가 되어 백엔드가 읽지 못한다)
   ```bash
   PGPASSWORD='<앱 비밀번호>' pg_restore --no-owner -h 127.0.0.1 -U jjanfit_app -d jjanfit /tmp/latest.dump
   ```
4. **시퀀스를 보정한다.** 논리 복제는 시퀀스 값을 전달하지 않아, 그대로 두면 새 기록이 PK 충돌로 실패한다.
   ```bash
   sudo -u postgres psql -d jjanfit -v ON_ERROR_STOP=1 -f /srv/jjanfit/deploy/replica/fix_sequences.sql
   ```
5. 백엔드를 시작하고 로그인과 기록 추가를 확인한다. 도메인의 DNS 를 새 A1 로 돌린다.
6. 새 A1 에서 `setup_publisher.sql` 을 실행하고, Micro 의 `/etc/jjanfit/*.env` 와 `.pgpass` 의 A1 주소를 바꾼 뒤 8장의 "복제본 재구성"을 한다.

### 상황 B — 실수로 지움·잘못된 마이그레이션 → 덤프로 복구 (최근 2일 안의 시점)

1. 백엔드를 멈춘다: `sudo systemctl stop jjanfit-backend`
2. Micro 의 `/var/backups/jjanfit` 또는 Object Storage 에서 덤프를 고른다(최신 2개 중).
3. 새 DB 에 복원하고 시퀀스를 보정한다.
   ```bash
   sudo -u postgres psql -c "CREATE DATABASE jjanfit_restore OWNER jjanfit_app"
   echo "host  jjanfit_restore  jjanfit_app  127.0.0.1/32  scram-sha-256" | sudo tee -a /etc/postgresql/16/main/pg_hba.conf && sudo systemctl reload postgresql
   PGPASSWORD='<앱 비밀번호>' pg_restore --no-owner -h 127.0.0.1 -U jjanfit_app -d jjanfit_restore <덤프 파일>
   sudo -u postgres psql -d jjanfit_restore -v ON_ERROR_STOP=1 -f /srv/jjanfit/deploy/replica/fix_sequences.sql
   ```
4. 필요한 데이터만 옮기거나, DB 를 통째로 바꾼다(`ALTER DATABASE jjanfit RENAME TO jjanfit_broken; ALTER DATABASE jjanfit_restore RENAME TO jjanfit;`).
5. 백엔드를 시작하고, 8장의 "복제본 재구성"을 한다.

**완료 기준 6**: 빈 서버에 상황 A 를 한 번 끝까지 해 보고, 복구 뒤 새 기록이 PK 충돌 없이 들어가는지 확인한다.

---

## 12. 운영 주의사항

- Always Free 인스턴스는 CPU·네트워크·메모리 사용률이 오래 낮으면 회수될 수 있다. 복제본과 원격 백업이 그 대비다.
- **덤프 보관은 최신 2개다. 3일 이상 지난 데이터 손상은 복구할 수 없다.**
- Micro 복제본이 오래 끊기면 A1 의 WAL 이 최대 2GB 까지 쌓인다. 복제 지연 알림을 받으면 그날 조치한다.
- 서비스에 필요 없는 프로세스를 띄우지 않는다. Micro 는 메모리 1GB 다.
- Gemini 무료 티어로 보낸 이미지는 Google 의 제품 개선에 쓰일 수 있다. 실제 사용자 사진을 다루면 유료 키를 검토한다.
- 회원 탈퇴로 지운 데이터도 덤프에는 최대 2일(보관 2개) 남는다.

---

## 13. 검증 기록

실제 Oracle Cloud 서버에 배포한 것은 아니다(계정·도메인이 필요하다). 대신 아래를 로컬에서 실행해 확인했다.

**`deploy/verify/run.sh`** — Ubuntu 24.04 + apt 의 PostgreSQL 16.15 컨테이너 세 대(A1, Micro, 새 A1)를 사설 IP 10.0.0.10 / 20 / 11 로 띄우고,
이 디렉터리의 설정·스크립트를 파일 그대로 실행했다. 88개 항목 통과.

| 완료 기준 (9단계) | 결과 |
|---|---|
| 1. A1 의 추가·수정·삭제가 10초 안에 복제본에 반영 | 통과 (INSERT / UPDATE / DELETE / CASCADE 삭제 모두 1초 미만) |
| 2. `migrate.sh` 로 컬럼·테이블을 추가해도 복제 유지 | 통과 (add, 재실행, drop, 실패 시 멈춘 단계 출력, 데이터 변경 문장 거부) |
| 3. `backup.sh` 3회 연속 → 로컬·원격 각각 최신 2개 | 통과 (권한 600 / 700 포함) |
| 4. 덤프 실패를 강제로 일으켜도 기존 덤프 2개 유지 | 통과 (DB 접속 불가, 업로드 실패 각각) |
| 5. 복제본 중지 → 5~10분 안에 Uptime Kuma 알림 | **일부만 확인**: `check_lag.sh` 가 `down` 을 보고하는 것까지. Uptime Kuma 의 실제 알림은 서버에서 확인해야 한다 |
| 6. 빈 서버에 복구 → 새 INSERT 가 PK 충돌 없음 | 통과 (보정 전에는 충돌, `fix_sequences.sql` 뒤에는 성공. 덤프 복구(상황 B)도 확인) |

흉내 낸 부분: Object Storage(`oci` CLI 대신 디렉터리), Uptime Kuma(push 를 받아 적는 서버), A1 → Micro SSH(`docker exec`).
따라서 실제 서버에서 처음 한 번은 OCI CLI 인증, SSH 키, Uptime Kuma 알림을 직접 확인해야 한다.

**운영 구성 점검** — 프론트 운영 빌드를 `deploy/nginx/jjanfit.conf`(Nginx 1.24, TLS 만 제외)로 서빙하고, 운영 모드 백엔드(`node dist/server.js`)를
PostgreSQL 16 에 붙여 브라우저로 확인했다: CSP 위반 없음, 새로고침 후 로그인 유지(Refresh 쿠키 httpOnly·Secure·SameSite=Strict),
지출 입력·통계·식사 기록, 서비스 워커 등록과 오프라인 앱 셸, `/api` 응답이 캐시에 들어가지 않음, 11MB 초과 업로드 413.

**PostgreSQL 16 에서의 테스트** — 백엔드 테스트 173개를 PGlite 와 실제 PostgreSQL 16.15 양쪽에서 실행해 모두 통과했다
(`TEST_DATABASE_URL=... npm test`). 운영용 `node dist/scripts/initDb.js` 도 PostgreSQL 16 에서 두 번 연속 실행해 확인했다.

**8단계(메인 서버 배포)는 실제 서버에서 해야 한다**: HTTPS 인증서, 휴대폰의 PWA 설치와 카메라, 재부팅 후 자동 시작.
