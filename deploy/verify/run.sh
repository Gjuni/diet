#!/usr/bin/env bash
# =============================================================================
# 짠핏 - 배포 스크립트 검증 (선택, Docker 필요)
#
#  A1(원본)과 Micro(복제본)를 컨테이너로 재현해 deploy/ 의 설정·스크립트를 "파일 그대로" 실행해 본다.
#  운영과 같은 것: Ubuntu 24.04, apt 의 PostgreSQL 16, 사설 IP(10.0.0.10 / 10.0.0.20).
#  흉내 낸 것: Object Storage(oci CLI → 디렉터리), Uptime Kuma(push 를 받아 적는 작은 서버),
#              A1 → Micro SSH(migrate.sh 의 명령을 docker exec 로 바꿔 끼움).
#
#    docker build -t jjanfit-sim:pg16 deploy/verify
#    bash deploy/verify/run.sh            # 끝나면 컨테이너를 지운다.  KEEP=1 이면 남겨 둔다.
#
#  docs/DEPLOY.md 의 완료 기준 1~4, 6 과 5 의 일부(지연 점검이 down 을 보고하는지)를 확인한다.
#  운영 서버에서 실행하는 스크립트가 아니다. 개발 PC 에서만 쓴다.
# =============================================================================
set -uo pipefail
export MSYS_NO_PATHCONV=1
# Git Bash(Windows)에서는 docker 가 알아듣는 C:/ 형태의 경로가 필요하다 (pwd -W). 그 밖에서는 pwd.
abspath() { (cd "$1" && (pwd -W 2>/dev/null || pwd)); }
SIM="$(abspath "$(dirname "$0")")"
REPO="$(abspath "$SIM/../..")"
WORK="$(abspath "$(mktemp -d)")"
NET=jjanfit-sim; A1=sim-a1; MICRO=sim-micro; NEW=sim-a1new
PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "  PASS  $*"; }
bad()  { FAIL=$((FAIL+1)); echo "  FAIL  $*"; }
check(){ local d="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$d"; else bad "$d"; fi; }
eq()   { if [ "$2" = "$3" ]; then ok "$1 ($2)"; else bad "$1 (기대: $3, 실제: $2)"; fi; }
sec()  { echo; echo "== $* =="; }
dx()   { docker exec -i "$@"; }
a1q()  { dx $A1 sudo -u postgres psql -At -d jjanfit -c "$1"; }
mq()   { dx $MICRO sudo -u postgres psql -At -d jjanfit -c "$1"; }
app()  { dx "$1" env PGPASSWORD=app-pw psql -h 127.0.0.1 -U jjanfit_app -d jjanfit -At -v ON_ERROR_STOP=1 -c "$2"; }
# 원본에서 한 변경이 복제본에 보일 때까지 걸린 시간(초, 소수 1자리). 10초 넘으면 실패.
wait_for() { local q="$1" want="$2" i; for i in $(seq 0 100); do [ "$(mq "$q" 2>/dev/null)" = "$want" ] && { echo "$((i/10)).$((i%10))"; return 0; }; sleep 0.1; done; return 1; }

sec "0. 컨테이너 준비"
docker rm -f $A1 $MICRO $NEW >/dev/null 2>&1
docker network rm $NET >/dev/null 2>&1
docker network create --subnet 10.0.0.0/24 $NET >/dev/null || { echo "네트워크를 만들지 못했습니다"; exit 1; }
docker run -d --name $A1    --hostname a1    --network $NET --ip 10.0.0.10 --shm-size 256m jjanfit-sim:pg16 >/dev/null
docker run -d --name $MICRO --hostname micro --network $NET --ip 10.0.0.20 jjanfit-sim:pg16 >/dev/null
docker run -d --name $NEW   --hostname a1new --network $NET --ip 10.0.0.11 --shm-size 256m jjanfit-sim:pg16 >/dev/null
for c in $A1 $MICRO $NEW; do
  dx $c mkdir -p /srv/jjanfit/backend
  docker cp "$REPO/deploy" $c:/srv/jjanfit/deploy >/dev/null
  docker cp "$REPO/backend/db" $c:/srv/jjanfit/backend/db >/dev/null
  dx $c bash -c 'chmod +x /srv/jjanfit/deploy/replica/*.sh /srv/jjanfit/deploy/backup/backup.sh'
done
ok "컨테이너 3대 (A1 10.0.0.10, Micro 10.0.0.20, 새 A1 10.0.0.11)"

prepare_primary() { # $1 = 컨테이너, $2 = 그 컨테이너의 사설 IP
  dx $1 bash -c "sed 's/10\.0\.0\.10/$2/' /srv/jjanfit/deploy/postgres/primary.conf > /etc/postgresql/16/main/conf.d/jjanfit.conf \
    && grep -v '^#' /srv/jjanfit/deploy/postgres/pg_hba.jjanfit.conf >> /etc/postgresql/16/main/pg_hba.conf \
    && pg_ctlcluster 16 main start"
  dx $1 sudo -u postgres psql -q -v ON_ERROR_STOP=1 <<'SQL'
CREATE USER jjanfit_app WITH PASSWORD 'app-pw';
CREATE DATABASE jjanfit OWNER jjanfit_app;
REVOKE CONNECT ON DATABASE jjanfit FROM PUBLIC;
GRANT CONNECT ON DATABASE jjanfit TO jjanfit_app;
SQL
}

sec "1. A1: PostgreSQL 16 (publisher) — 7.2 절차"
prepare_primary $A1 10.0.0.10 && ok "primary.conf 적용, 계정·DB 생성" || bad "A1 준비"
eq "PostgreSQL 버전" "$(a1q 'SHOW server_version' | cut -d. -f1)" "16"
eq "wal_level" "$(a1q 'SHOW wal_level')" "logical"
eq "listen_addresses" "$(a1q 'SHOW listen_addresses')" "localhost,10.0.0.10"
eq "DB timezone" "$(a1q 'SHOW timezone')" "UTC"
# db:init 의 DDL 단계와 같다: 앱 계정으로 schema.sql → money.sql (두 번 실행해 재실행 안전성도 확인)
for i in 1 2; do
  dx $A1 env PGPASSWORD=app-pw psql -h 127.0.0.1 -U jjanfit_app -d jjanfit -q -v ON_ERROR_STOP=1 -f /srv/jjanfit/backend/db/schema.sql -f /srv/jjanfit/backend/db/money.sql 2>&1 | grep -v NOTICE
done
eq "PostgreSQL 16 에서 DDL 적용 (테이블 수)" "$(a1q "SELECT count(*) FROM pg_tables WHERE schemaname IN ('public','money')")" "18"
eq "새 테이블의 소유자 = 앱 계정" "$(a1q "SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname IN ('public','money')")" "jjanfit_app"
eq "PK 없는 테이블" "$(a1q "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname IN ('public','money') AND NOT EXISTS (SELECT 1 FROM pg_constraint p WHERE p.conrelid=c.oid AND p.contype='p')")" "0"
for i in 1 2; do
  dx $A1 sudo -u postgres psql -q -d jjanfit -v ON_ERROR_STOP=1 -v repl_password=repl-pw -v backup_password=backup-pw -f /srv/jjanfit/deploy/replica/setup_publisher.sql >/dev/null || bad "setup_publisher.sql ($i 회차)"
done
eq "publication (2번 실행해도 1개)" "$(a1q "SELECT count(*) FROM pg_publication WHERE pubname='jjanfit_pub' AND puballtables")" "1"

# 기존 데이터 (복제 시작 전에 있던 것 → 초기 복사 대상)
app $A1 "
INSERT INTO users (id, email, password_hash, password_salt, password_iterations, nickname)
  VALUES ('00000000-0000-4000-8000-000000000001', 'sim@example.com', decode(repeat('ab',32),'hex'), decode(repeat('cd',16),'hex'), 600000, '시뮬');
INSERT INTO money.categories (user_id, kind, name, color) VALUES ('00000000-0000-4000-8000-000000000001','expense','식비','#F47230'), ('00000000-0000-4000-8000-000000000001','income','월급','#00B894');
INSERT INTO money.records (user_id, kind, category_id, amount, memo, occurred_at, local_date)
  SELECT '00000000-0000-4000-8000-000000000001','expense', 1, 1000 + g, '초기 ' || g, timestamptz '2026-11-01 03:00+00' + g * interval '1 hour', ((timestamptz '2026-11-01 03:00+00' + g * interval '1 hour') AT TIME ZONE 'Asia/Seoul')::date FROM generate_series(1, 200) g;
INSERT INTO workout_categories (user_id, name) VALUES ('00000000-0000-4000-8000-000000000001','하체');
INSERT INTO exercises (user_id, category_id, name) VALUES ('00000000-0000-4000-8000-000000000001', 1, '스쿼트');
INSERT INTO workout_sessions (user_id, exercise_id, performed_at, local_date) VALUES ('00000000-0000-4000-8000-000000000001', 1, '2026-11-20T10:00:00Z', '2026-11-20');
INSERT INTO workout_sets (session_id, set_no, weight_kg, reps) VALUES (1, 1, 60, 10), (1, 2, 62.5, 8);
INSERT INTO daily_logs (user_id, local_date, exercised, weight_kg) VALUES ('00000000-0000-4000-8000-000000000001', '2026-11-20', true, 61.4);
INSERT INTO meals (id, user_id, eaten_at, local_date, meal_slot, source) VALUES ('00000000-0000-4000-8000-0000000000aa', '00000000-0000-4000-8000-000000000001', '2026-11-20T03:00:00Z', '2026-11-20', 'lunch', 'manual');
INSERT INTO meal_items (meal_id, name, category, grams, grams_source, carbs_per_100g, protein_per_100g, fat_per_100g) VALUES ('00000000-0000-4000-8000-0000000000aa', '제육볶음', '한식', 250, 'user', 8.5, 14.2, 9.8);
" >/dev/null && ok "원본에 기존 데이터 입력 (기록 200건 등)" || bad "원본 데이터 입력"

sec "2. Micro: 복제본 (subscriber) — 7.6 절차"
dx $MICRO bash -c "cp /srv/jjanfit/deploy/postgres/replica.conf /etc/postgresql/16/main/conf.d/replica.conf && pg_ctlcluster 16 main start \
  && mkdir -p /etc/jjanfit && printf 'PRIMARY_HOST=10.0.0.10\nLAG_PUSH_URL=http://127.0.0.1:3001/api/push/lag-token\n' > /etc/jjanfit/replica.env \
  && printf '10.0.0.10:5432:jjanfit:replicator:repl-pw\n10.0.0.10:5432:jjanfit:backup_ro:backup-pw\n' > /var/lib/postgresql/.pgpass \
  && chown postgres:postgres /var/lib/postgresql/.pgpass && chmod 600 /var/lib/postgresql/.pgpass"
docker cp "$SIM/mock-oci" $MICRO:/usr/local/bin/oci >/dev/null && docker cp "$SIM/mock-kuma.py" $MICRO:/usr/local/bin/mock-kuma.py >/dev/null
dx $MICRO chmod +x /usr/local/bin/oci
docker exec -d $MICRO python3 /usr/local/bin/mock-kuma.py
for i in 1 2 3 4 5 6 7 8 9 10; do dx $MICRO curl -fsS -m 2 http://127.0.0.1:3001/ready >/dev/null 2>&1 && break; sleep 0.5; done
eq "복제본 listen_addresses" "$(dx $MICRO sudo -u postgres psql -At -c 'SHOW listen_addresses')" "localhost"
dx $MICRO /srv/jjanfit/deploy/replica/setup_subscriber.sh > "$WORK/subscriber.log" 2>&1 && ok "setup_subscriber.sh 실행" || { bad "setup_subscriber.sh"; tail -5 "$WORK/subscriber.log"; }
T=$(wait_for "SELECT count(*) FROM pg_subscription_rel WHERE srsubstate <> 'r'" 0) && ok "초기 복사 완료 (모든 테이블 ready, ${T}초)" || bad "초기 복사가 10초 안에 끝나지 않음"
eq "초기 복사된 기록 수" "$(mq 'SELECT count(*) FROM money.records')" "200"
eq "초기 복사 합계 (bigint)" "$(mq 'SELECT sum(amount) FROM money.records')" "$(a1q 'SELECT sum(amount) FROM money.records')"
eq "GENERATED 컬럼은 복제본이 스스로 계산" "$(mq 'SELECT kcal FROM meal_items')" "447.7"
eq "복제본에는 publication 이 없다" "$(mq 'SELECT count(*) FROM pg_publication')" "0"
dx $MICRO bash -c "sudo -u postgres psql 'host=10.0.0.10 dbname=jjanfit user=jjanfit_app password=app-pw' -c 'select 1'" >/dev/null 2>&1 && bad "Micro 에서 앱 계정으로 A1 접속이 허용됨" || ok "Micro → A1 은 replicator/backup_ro 만 허용 (앱 계정은 pg_hba 가 거부)"
dx $MICRO bash -c "sudo -u postgres psql 'host=10.0.0.10 dbname=jjanfit user=backup_ro' -c \"DELETE FROM money.records\"" >/dev/null 2>&1 && bad "backup_ro 가 쓰기 가능" || ok "backup_ro 는 읽기 전용"

sec "3. [완료 기준 1] 추가·수정·삭제가 10초 안에 복제본에 반영"
app $A1 "INSERT INTO money.records (user_id, kind, category_id, amount, memo, occurred_at, local_date) VALUES ('00000000-0000-4000-8000-000000000001','expense',1,7777,'실시간','2026-12-01T03:00:00Z','2026-12-01')" >/dev/null
T=$(wait_for "SELECT count(*) FROM money.records WHERE amount = 7777" 1) && ok "INSERT 반영 ${T}초" || bad "INSERT 가 10초 안에 반영되지 않음"
app $A1 "UPDATE money.records SET amount = 8888, memo = '수정됨' WHERE amount = 7777" >/dev/null
T=$(wait_for "SELECT memo FROM money.records WHERE amount = 8888" "수정됨") && ok "UPDATE 반영 ${T}초" || bad "UPDATE 가 10초 안에 반영되지 않음"
app $A1 "DELETE FROM money.records WHERE amount = 8888" >/dev/null
T=$(wait_for "SELECT count(*) FROM money.records WHERE amount = 8888" 0) && ok "DELETE 반영 ${T}초" || bad "DELETE 가 10초 안에 반영되지 않음"
app $A1 "DELETE FROM workout_sessions WHERE id = 1" >/dev/null
T=$(wait_for "SELECT count(*) FROM workout_sets" 0) && ok "CASCADE 삭제(세트) 반영 ${T}초" || bad "CASCADE 삭제 미반영"
app $A1 "UPDATE users SET nickname = '바뀐이름' WHERE email = 'sim@example.com'" >/dev/null
T=$(wait_for "SELECT nickname FROM users" "바뀐이름") && ok "UUID PK 테이블 UPDATE 반영 ${T}초" || bad "users UPDATE 미반영"

sec "4. check_lag.sh — 7.8"
dx $MICRO bash -c ': > /tmp/kuma.log'
dx $MICRO /srv/jjanfit/deploy/replica/check_lag.sh >/dev/null && ok "정상일 때 종료 코드 0" || bad "정상인데 실패로 보고"
dx $MICRO grep -q 'lag-token?status=up&msg=lag_' /tmp/kuma.log && ok "Uptime Kuma 에 up 보고 ($(dx $MICRO tail -1 /tmp/kuma.log))" || bad "up 보고 없음"
mq "ALTER SUBSCRIPTION jjanfit_sub DISABLE" >/dev/null; sleep 2
dx $MICRO /srv/jjanfit/deploy/replica/check_lag.sh >/dev/null && bad "구독이 멈췄는데 정상으로 보고" || ok "구독을 멈추면 종료 코드 1"
dx $MICRO grep -q 'status=down&msg=lag_999999' /tmp/kuma.log && ok "Uptime Kuma 에 down 보고" || bad "down 보고 없음"
mq "ALTER SUBSCRIPTION jjanfit_sub ENABLE" >/dev/null
T=$(wait_for "SELECT count(*) FROM pg_stat_subscription WHERE subname='jjanfit_sub' AND relid IS NULL AND last_msg_receipt_time IS NOT NULL" 1) && ok "구독 재개 (${T}초)" || bad "구독이 재개되지 않음"

sec "5. [완료 기준 2] migrate.sh 로 컬럼·테이블 추가 → 복제 유지"
rm -rf "$WORK/repo"; mkdir -p "$WORK/repo/deploy/replica" "$WORK/repo/backend/db"
cp "$REPO/deploy/replica/migrate.sh" "$WORK/repo/deploy/replica/"; cp "$REPO/backend/db/"*.sql "$WORK/repo/backend/db/"
cat >> "$WORK/repo/backend/db/schema.sql" <<'SQL'

-- (검증용 변경) 컬럼 추가 + 새 테이블
ALTER TABLE workout_sessions ADD COLUMN IF NOT EXISTS sim_rpe smallint;
CREATE TABLE IF NOT EXISTS sim_notes (id bigserial PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id), body text NOT NULL);
SQL
dx $A1 mkdir -p /srv/sim-ddl && docker cp "$WORK/repo/backend/db/schema.sql" $A1:/srv/sim-ddl/schema.sql >/dev/null && docker cp "$WORK/repo/backend/db/money.sql" $A1:/srv/sim-ddl/money.sql >/dev/null
dx $A1 bash -c "printf '#!/bin/sh\nPGPASSWORD=app-pw exec psql -h 127.0.0.1 -U jjanfit_app -d jjanfit -q -v ON_ERROR_STOP=1 -f /srv/sim-ddl/schema.sql -f /srv/sim-ddl/money.sql\n' > /usr/local/bin/primary-init && chmod +x /usr/local/bin/primary-init"
export JJANFIT_ENV=/nonexistent
export REPLICA_PSQL="docker exec -i $MICRO sudo -u postgres psql -q -d jjanfit -v ON_ERROR_STOP=1 -f -"
export PRIMARY_PSQL="docker exec -i $A1 sudo -u postgres psql -q -d jjanfit -v ON_ERROR_STOP=1 -f -"
export PRIMARY_INIT="docker exec -i $A1 /usr/local/bin/primary-init"
export CHECK_LAG="docker exec -i $MICRO /srv/jjanfit/deploy/replica/check_lag.sh"

# 실패하면 어느 단계에서 멈췄는지 말해 주는가 (복제본 단계가 실패하는 상황)
OUT=$(REPLICA_PSQL="false" bash "$WORK/repo/deploy/replica/migrate.sh" add 2>&1); RC=$?
[ $RC -ne 0 ] && echo "$OUT" | grep -q '중단: \[① 복제본(Micro)에 DDL 적용\]' && ok "실패 시 즉시 중단하고 멈춘 단계를 출력" || { bad "실패 보고"; echo "$OUT" | tail -4; }
eq "실패한 실행은 원본을 건드리지 않았다" "$(a1q "SELECT count(*) FROM information_schema.columns WHERE table_name='workout_sessions' AND column_name='sim_rpe'")" "0"

bash "$WORK/repo/deploy/replica/migrate.sh" add > "$WORK/migrate-add.log" 2>&1 && ok "migrate.sh add 성공" || { bad "migrate.sh add"; tail -8 "$WORK/migrate-add.log"; }
grep -n '▶' "$WORK/migrate-add.log" | sed 's/^/        /'
app $A1 "INSERT INTO workout_sessions (user_id, exercise_id, performed_at, local_date, sim_rpe) VALUES ('00000000-0000-4000-8000-000000000001', 1, '2026-12-02T10:00:00Z', '2026-12-02', 8);
         INSERT INTO sim_notes (user_id, body) VALUES ('00000000-0000-4000-8000-000000000001', '새 테이블의 행');" >/dev/null
T=$(wait_for "SELECT sim_rpe FROM workout_sessions WHERE local_date = '2026-12-02'" 8) && ok "새 컬럼의 값이 복제됨 (${T}초)" || bad "새 컬럼 복제 실패"
T=$(wait_for "SELECT body FROM sim_notes" "새 테이블의 행") && ok "새 테이블이 복제됨 (${T}초)" || bad "새 테이블 복제 실패"
eq "새 테이블 소유자 = 앱 계정 (원본)" "$(a1q "SELECT tableowner FROM pg_tables WHERE tablename='sim_notes'")" "jjanfit_app"
bash "$WORK/repo/deploy/replica/migrate.sh" add >/dev/null 2>&1 && ok "migrate.sh add 를 다시 실행해도 안전" || bad "migrate.sh add 재실행 실패"

printf 'ALTER TABLE workout_sessions DROP COLUMN IF EXISTS sim_rpe;\nDROP TABLE IF EXISTS sim_notes;\n' > "$WORK/drop.sql"
bash "$WORK/repo/deploy/replica/migrate.sh" drop "$WORK/drop.sql" > "$WORK/migrate-drop.log" 2>&1 && ok "migrate.sh drop 성공 (원본 → 복제본 순서)" || { bad "migrate.sh drop"; tail -8 "$WORK/migrate-drop.log"; }
app $A1 "INSERT INTO workout_sessions (user_id, exercise_id, performed_at, local_date) VALUES ('00000000-0000-4000-8000-000000000001', 1, '2026-12-03T10:00:00Z', '2026-12-03')" >/dev/null
T=$(wait_for "SELECT count(*) FROM workout_sessions WHERE local_date = '2026-12-03'" 1) && ok "삭제 뒤에도 복제 계속 (${T}초)" || bad "drop 뒤 복제 중단"
printf 'DELETE FROM users;\n' > "$WORK/bad.sql"
bash "$WORK/repo/deploy/replica/migrate.sh" drop "$WORK/bad.sql" >/dev/null 2>&1 && bad "데이터 변경 문장이 든 파일을 받아들임" || ok "데이터 변경 문장이 든 파일은 거부"
eq "거부된 파일은 실행되지 않았다 (사용자 수)" "$(a1q 'SELECT count(*) FROM users')" "1"

sec "6. [완료 기준 3] backup.sh 3회 연속 → 로컬·원격 각각 최신 2개"
dx $MICRO bash -c "printf 'KEEP=2\nBUCKET=jjanfit-backup\nPRIMARY_HOST=10.0.0.10\nBACKUP_PUSH_URL=http://127.0.0.1:3001/api/push/backup-token\n' > /etc/jjanfit/backup.env && chmod 600 /etc/jjanfit/backup.env && : > /tmp/kuma.log"
for i in 1 2 3; do dx $MICRO /srv/jjanfit/deploy/backup/backup.sh > "$WORK/backup-$i.log" 2>&1 || { bad "backup.sh $i 회차"; cat "$WORK/backup-$i.log"; }; done
LOCAL=$(dx $MICRO bash -c 'ls -1 /var/backups/jjanfit | sort'); REMOTE=$(dx $MICRO bash -c 'ls -1 /mock-oci/jjanfit-backup | sort')
eq "로컬 덤프 개수" "$(echo "$LOCAL" | wc -l | tr -d ' ')" "2"
eq "원격 덤프 개수" "$(echo "$REMOTE" | wc -l | tr -d ' ')" "2"
eq "로컬과 원격에 같은 파일이 남는다" "$LOCAL" "$REMOTE"
THIRD=$(sed -n 's/.*성공: \([^ ]*\) .*/\1/p' "$WORK/backup-3.log"); FIRST=$(sed -n 's/.*성공: \([^ ]*\) .*/\1/p' "$WORK/backup-1.log")
echo "$LOCAL" | grep -qx "$THIRD" && ok "가장 최근 덤프가 남아 있다 ($THIRD)" || bad "최근 덤프가 없음"
echo "$LOCAL" | grep -qx "$FIRST" && bad "가장 오래된 덤프가 지워지지 않음" || ok "가장 오래된 덤프가 지워졌다 ($FIRST)"
SECOND=$(sed -n 's/.*성공: \([^ ]*\) .*/\1/p' "$WORK/backup-2.log")
eq "남은 2개 = 2회차와 3회차 덤프" "$LOCAL" "$(printf '%s\n%s' "$SECOND" "$THIRD")"
eq "덤프 파일 권한" "$(dx $MICRO bash -c 'stat -c %a /var/backups/jjanfit/*.dump | sort -u')" "600"
eq "백업 디렉터리 권한·소유자" "$(dx $MICRO stat -c '%a %U' /var/backups/jjanfit)" "700 postgres"
eq "성공 보고 3회 (복제본에서 덤프)" "$(dx $MICRO grep -c 'backup-token?status=up&msg=replica_jjanfit_' /tmp/kuma.log)" "3"
eq "덤프에 구독 정의가 들어 있지 않다" "$(dx $MICRO bash -c "sudo -u postgres pg_restore --list /var/backups/jjanfit/$THIRD | grep -c SUBSCRIPTION")" "0"

sec "7. [완료 기준 4] 덤프 실패를 강제로 일으켜도 기존 덤프 2개가 남는다"
BEFORE="$LOCAL"
dx $MICRO pg_ctlcluster 16 main stop
dx $MICRO sed -i 's/^PRIMARY_HOST=.*/PRIMARY_HOST=10.0.0.99/' /etc/jjanfit/backup.env   # 복제본도, 원본도 접속 불가
dx $MICRO bash -c 'PGCONNECT_TIMEOUT=3 /srv/jjanfit/deploy/backup/backup.sh' > "$WORK/backup-fail.log" 2>&1 && bad "DB 접속 불가인데 성공으로 끝남" || ok "DB 접속 불가 → 종료 코드 1 ($(grep -o '실패: [a-z_]*' "$WORK/backup-fail.log" | head -1))"
eq "로컬 덤프가 그대로다" "$(dx $MICRO bash -c 'ls -1 /var/backups/jjanfit | sort')" "$BEFORE"
eq "원격 덤프가 그대로다" "$(dx $MICRO bash -c 'ls -1 /mock-oci/jjanfit-backup | sort')" "$BEFORE"
eq "임시 파일이 남지 않는다" "$(dx $MICRO bash -c 'ls -1 /var/backups/jjanfit | grep -c tmp')" "0"
dx $MICRO grep -q 'backup-token?status=down&msg=dump_failed' /tmp/kuma.log && ok "Uptime Kuma 에 down 보고" || bad "down 보고 없음"

# 복제본만 죽었고 원본은 살아 있으면: 원본에서 직접 덤프한다 (backup_ro)
dx $MICRO sed -i 's/^PRIMARY_HOST=.*/PRIMARY_HOST=10.0.0.10/' /etc/jjanfit/backup.env
dx $MICRO /srv/jjanfit/deploy/backup/backup.sh > "$WORK/backup-primary.log" 2>&1 && ok "복제본이 죽어 있으면 원본에서 덤프 ($(grep -o '성공: [^ ]* (primary' "$WORK/backup-primary.log"))" || { bad "원본 덤프 실패"; cat "$WORK/backup-primary.log"; }
eq "그래도 최신 2개만 남는다" "$(dx $MICRO bash -c 'ls -1 /var/backups/jjanfit | wc -l')" "2"
PRIMARY_DUMP=$(sed -n 's/.*성공: \([^ ]*\) .*/\1/p' "$WORK/backup-primary.log")
dx $MICRO test -f "/var/backups/jjanfit/$PRIMARY_DUMP" && dx $MICRO test -f "/mock-oci/jjanfit-backup/$PRIMARY_DUMP" && ok "방금 만든 덤프가 로컬·원격에 남아 있다 ($PRIMARY_DUMP)" || bad "방금 만든 덤프가 정리 때 지워짐"
# 업로드만 실패하는 경우: 아무것도 지우지 않는다
dx $MICRO touch /mock-oci/FAIL
BEFORE_REMOTE=$(dx $MICRO bash -c 'ls -1 /mock-oci/jjanfit-backup | sort')
dx $MICRO /srv/jjanfit/deploy/backup/backup.sh > "$WORK/backup-upload-fail.log" 2>&1 && bad "업로드 실패인데 성공으로 끝남" || ok "업로드 실패 → 종료 코드 1"
eq "업로드 실패 시 원격은 그대로" "$(dx $MICRO bash -c 'ls -1 /mock-oci/jjanfit-backup | sort')" "$BEFORE_REMOTE"
eq "업로드 실패 시 로컬은 지우지 않는다 (새 덤프 포함 3개)" "$(dx $MICRO bash -c 'ls -1 /var/backups/jjanfit | wc -l')" "3"
dx $MICRO rm -f /mock-oci/FAIL
dx $MICRO pg_ctlcluster 16 main start
T=$(wait_for "SELECT count(*) FROM pg_stat_subscription WHERE subname='jjanfit_sub' AND relid IS NULL AND last_msg_receipt_time IS NOT NULL" 1) && ok "복제본 재시작 후 복제 재개 (${T}초)" || bad "복제 재개 실패"
dx $MICRO /srv/jjanfit/deploy/backup/backup.sh >/dev/null 2>&1 && eq "다음 성공 때 다시 2개로 정리된다" "$(dx $MICRO bash -c 'ls -1 /var/backups/jjanfit | wc -l'),$(dx $MICRO bash -c 'ls -1 /mock-oci/jjanfit-backup | wc -l')" "2,2" || bad "복구 후 백업 실패"

sec "8. [완료 기준 5의 일부] 복제본 중지 → check_lag 가 down 으로 보고"
dx $MICRO pg_ctlcluster 16 main stop
dx $MICRO /srv/jjanfit/deploy/replica/check_lag.sh >/dev/null 2>&1 && bad "복제본이 꺼졌는데 정상 보고" || ok "복제본을 끄면 종료 코드 1"
dx $MICRO grep -q 'lag-token?status=down&msg=lag_unknown' /tmp/kuma.log && ok "Uptime Kuma 에 down 보고 (lag_unknown)" || bad "down 보고 없음"
dx $MICRO pg_ctlcluster 16 main start
wait_for "SELECT count(*) FROM pg_stat_subscription WHERE subname='jjanfit_sub' AND relid IS NULL AND last_msg_receipt_time IS NOT NULL" 1 >/dev/null

sec "9. [완료 기준 6] 빈 서버에 복구 — 7.10 상황 A (A1 손실 → 복제본으로 복구)"
app $A1 "INSERT INTO money.records (user_id, kind, category_id, amount, memo, occurred_at, local_date) VALUES ('00000000-0000-4000-8000-000000000001','income',2,3000000,'마지막 기록','2026-12-05T00:00:00Z','2026-12-05')" >/dev/null
wait_for "SELECT count(*) FROM money.records WHERE memo = '마지막 기록'" 1 >/dev/null
WANT_COUNT=$(a1q 'SELECT count(*) FROM money.records'); WANT_SUM=$(a1q 'SELECT sum(amount) FROM money.records'); WANT_MAX=$(a1q 'SELECT max(id) FROM money.records')
docker stop $A1 >/dev/null && ok "A1 을 끈다 (손실 상황)"
prepare_primary $NEW 10.0.0.11 && ok "새 A1: 계정·DB 만 만들고 init 은 하지 않는다" || bad "새 A1 준비"
dx $MICRO bash -c 'sudo -u postgres pg_dump -Fc --no-subscriptions jjanfit -f /tmp/latest.dump' && ok "Micro 복제본에서 덤프" || bad "복제본 덤프"
docker cp $MICRO:/tmp/latest.dump "$WORK/latest.dump" >/dev/null && docker cp "$WORK/latest.dump" $NEW:/tmp/latest.dump >/dev/null
dx $NEW env PGPASSWORD=app-pw pg_restore --no-owner -h 127.0.0.1 -U jjanfit_app -d jjanfit /tmp/latest.dump > "$WORK/restore.log" 2>&1 && ok "새 A1 에 복원 (앱 계정으로)" || { bad "pg_restore"; tail -5 "$WORK/restore.log"; }
nq() { dx $NEW sudo -u postgres psql -At -d jjanfit -c "$1"; }
eq "복원된 기록 수" "$(nq 'SELECT count(*) FROM money.records')" "$WANT_COUNT"
eq "복원된 합계" "$(nq 'SELECT sum(amount) FROM money.records')" "$WANT_SUM"
eq "복원된 테이블의 소유자 = 앱 계정" "$(nq "SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname IN ('public','money')")" "jjanfit_app"
eq "뷰·GENERATED 컬럼 동작" "$(app $NEW 'SELECT kcal FROM v_daily_nutrition')" "447.7"
# 시퀀스를 보정하기 전에는 새 기록이 PK 충돌로 실패한다 (보정이 왜 필요한지)
app $NEW "INSERT INTO money.records (user_id, kind, category_id, amount, occurred_at, local_date) VALUES ('00000000-0000-4000-8000-000000000001','expense',1,100,'2026-12-06T00:00:00Z','2026-12-06')" >/dev/null 2>"$WORK/pk.log" && bad "보정 전인데 INSERT 가 성공함 (시퀀스가 복제된 것처럼 보임)" || { grep -q 'records_pkey' "$WORK/pk.log" && ok "보정 전: 새 INSERT 가 PK 충돌로 실패 (예상대로)" || bad "예상과 다른 오류: $(head -1 "$WORK/pk.log")"; }
dx $NEW sudo -u postgres psql -q -d jjanfit -v ON_ERROR_STOP=1 -f /srv/jjanfit/deploy/replica/fix_sequences.sql >/dev/null 2>&1 && ok "fix_sequences.sql 실행" || bad "fix_sequences.sql"
NEWID=$(app $NEW "INSERT INTO money.records (user_id, kind, category_id, amount, occurred_at, local_date) VALUES ('00000000-0000-4000-8000-000000000001','expense',1,100,'2026-12-06T00:00:00Z','2026-12-06') RETURNING id" | head -1)
eq "보정 후: 새 기록 INSERT 성공, id = 최댓값 + 1" "$NEWID" "$((WANT_MAX + 1))"
app $NEW "INSERT INTO workout_categories (user_id, name) VALUES ('00000000-0000-4000-8000-000000000001','복구후2'); INSERT INTO money.categories (user_id, kind, name) VALUES ('00000000-0000-4000-8000-000000000001','expense','복구후2');" >/dev/null 2>&1 && ok "다른 bigserial 테이블도 PK 충돌 없이 INSERT" || bad "다른 테이블 INSERT 실패"
dx $NEW sudo -u postgres psql -q -d jjanfit -v ON_ERROR_STOP=1 -f /srv/jjanfit/deploy/replica/fix_sequences.sql >/dev/null 2>&1 && ok "fix_sequences.sql 을 다시 실행해도 안전" || bad "fix_sequences 재실행"
# 6) publication 을 새로 구성하고 복제본을 다시 만든다 (재구성 절차)
dx $NEW sudo -u postgres psql -q -d jjanfit -v ON_ERROR_STOP=1 -v repl_password=repl-pw -v backup_password=backup-pw -f /srv/jjanfit/deploy/replica/setup_publisher.sql >/dev/null 2>&1 && ok "새 A1 에 setup_publisher.sql" || bad "새 A1 publisher"
dx $NEW bash -c "sed -i 's#10.0.0.20/32#10.0.0.20/32#' /etc/postgresql/16/main/pg_hba.conf && pg_ctlcluster 16 main reload"
# 복제본 재구성: 옛 A1 은 죽어 있으므로 슬롯을 지우러 갈 수 없다 → 구독의 슬롯 연결을 끊고 지운다
dx $MICRO sudo -u postgres psql -q -d jjanfit -c "ALTER SUBSCRIPTION jjanfit_sub DISABLE" -c "ALTER SUBSCRIPTION jjanfit_sub SET (slot_name = NONE)" -c "DROP SUBSCRIPTION jjanfit_sub" >/dev/null 2>&1 && ok "Micro: 옛 구독 삭제 (원본이 없을 때의 절차)" || bad "옛 구독 삭제"
dx $MICRO sudo -u postgres dropdb jjanfit && ok "Micro: dropdb" || bad "dropdb"
dx $MICRO bash -c "sed -i 's/10\.0\.0\.10/10.0.0.11/' /etc/jjanfit/replica.env /var/lib/postgresql/.pgpass"
dx $MICRO /srv/jjanfit/deploy/replica/setup_subscriber.sh > "$WORK/subscriber2.log" 2>&1 && ok "Micro: setup_subscriber.sh 재실행 (새 A1 구독)" || { bad "setup_subscriber 재실행"; tail -5 "$WORK/subscriber2.log"; }
T=$(wait_for "SELECT count(*) FROM pg_subscription_rel WHERE srsubstate <> 'r'" 0) && ok "새 복제본 초기 복사 완료 (${T}초)" || bad "새 복제본 초기 복사"
eq "새 복제본의 기록 수 = 새 원본" "$(mq 'SELECT count(*) FROM money.records')" "$(nq 'SELECT count(*) FROM money.records')"

sec "10. 7.10 상황 B: 덤프로 복구 (백업 파일 → 새 DB → 시퀀스 보정)"
DUMP=$(dx $MICRO bash -c 'ls -1 /var/backups/jjanfit | sort | tail -1')
docker cp $MICRO:/var/backups/jjanfit/$DUMP "$WORK/backup.dump" >/dev/null && docker cp "$WORK/backup.dump" $NEW:/tmp/backup.dump >/dev/null
dx $NEW sudo -u postgres psql -q -c "CREATE DATABASE jjanfit_restore OWNER jjanfit_app" >/dev/null
echo "host  jjanfit_restore  jjanfit_app  127.0.0.1/32  scram-sha-256" | dx $NEW bash -c 'cat >> /etc/postgresql/16/main/pg_hba.conf && pg_ctlcluster 16 main reload'
dx $NEW env PGPASSWORD=app-pw pg_restore --no-owner -h 127.0.0.1 -U jjanfit_app -d jjanfit_restore /tmp/backup.dump > "$WORK/restore2.log" 2>&1 && ok "백업 덤프($DUMP)를 새 DB 에 복원" || { bad "덤프 복원"; tail -5 "$WORK/restore2.log"; }
dx $NEW sudo -u postgres psql -q -d jjanfit_restore -v ON_ERROR_STOP=1 -f /srv/jjanfit/deploy/replica/fix_sequences.sql >/dev/null 2>&1 && ok "복원한 DB 에 fix_sequences.sql" || bad "fix_sequences (복원 DB)"
dx $NEW env PGPASSWORD=app-pw psql -h 127.0.0.1 -U jjanfit_app -d jjanfit_restore -At -v ON_ERROR_STOP=1 -c "INSERT INTO money.records (user_id, kind, category_id, amount, occurred_at, local_date) VALUES ('00000000-0000-4000-8000-000000000001','expense',1,100,'2026-12-06T00:00:00Z','2026-12-06') RETURNING id" >/dev/null 2>&1 && ok "복원한 DB 에서 새 기록 INSERT 성공" || bad "복원 DB INSERT 실패"

echo
echo "결과: PASS $PASS / FAIL $FAIL   (로그: $WORK)"
if [ "${KEEP:-0}" != 1 ]; then
  docker rm -f $A1 $MICRO $NEW >/dev/null 2>&1
  docker network rm $NET >/dev/null 2>&1
fi
[ "$FAIL" -eq 0 ]
