#!/usr/bin/env bash
# =============================================================================
# 짠핏 - 배포 스크립트 검증 (선택, Docker 필요)
#
#  GCP e2-micro 한 대를 컨테이너(메모리 1GB 제한)로 재현해 deploy/ 의 설정·스크립트를 "파일 그대로" 실행해 본다.
#  운영과 같은 것: Ubuntu 24.04, apt 의 PostgreSQL 16, 메모리 1GB.
#  흉내 낸 것: Cloud Storage(gcloud → 디렉터리), push 모니터(요청을 받아 적는 작은 서버).
#
#    docker build -t jjanfit-sim:pg16 deploy/verify
#    bash deploy/verify/run.sh            # 끝나면 컨테이너를 지운다.  KEEP_SIM=1 이면 남겨 둔다.
#
#  docs/DEPLOY.md 의 완료 기준 2~5 를 확인한다.
#  운영 서버에서 실행하는 스크립트가 아니다. 개발 PC 에서만 쓴다.
# =============================================================================
set -uo pipefail
export MSYS_NO_PATHCONV=1
# Git Bash(Windows)에서는 docker 가 알아듣는 C:/ 형태의 경로가 필요하다 (pwd -W). 그 밖에서는 pwd.
abspath() { (cd "$1" && (pwd -W 2>/dev/null || pwd)); }
SIM="$(abspath "$(dirname "$0")")"
REPO="$(abspath "$SIM/../..")"
WORK="$(abspath "$(mktemp -d)")"
VM=sim-vm; NEW=sim-vmnew
BUCKET=sim-bucket
U=00000000-0000-4000-8000-000000000001
PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "  PASS  $*"; }
bad()  { FAIL=$((FAIL+1)); echo "  FAIL  $*"; }
eq()   { if [ "$2" = "$3" ]; then ok "$1 ($2)"; else bad "$1 (기대: $3, 실제: $2)"; fi; }
sec()  { echo; echo "== $* =="; }
dx()   { docker exec -i "$@"; }
pq()   { dx "$1" sudo -u postgres psql -At -d "${3:-jjanfit}" -c "$2"; }                 # 관리자(로컬 소켓, peer)
app()  { dx "$1" env PGPASSWORD=app-pw psql -h 127.0.0.1 -U jjanfit_app -d "${3:-jjanfit}" -At -v ON_ERROR_STOP=1 -c "$2"; }  # 앱 계정(TCP, scram)
backup() { dx $VM /srv/jjanfit/deploy/backup/backup.sh; }
locals()  { dx $VM bash -c 'ls -1 /var/backups/jjanfit 2>/dev/null | sort'; }
remotes() { dx $VM bash -c "ls -1 /mock-gcs/$BUCKET 2>/dev/null | sort"; }
count()   { if [ -z "$1" ]; then echo 0; else printf '%s\n' "$1" | wc -l | tr -d ' '; fi; }
setenv()  { dx $VM bash -c "printf '%b' '$1' > /etc/jjanfit/backup.env && chmod 600 /etc/jjanfit/backup.env"; }
named()   { sed -n 's/.*성공: \([^ ]*\) .*/\1/p' "$1"; }

sec "0. 컨테이너 준비"
docker rm -f $VM $NEW >/dev/null 2>&1
# e2-micro 와 같은 메모리 1GB. 스왑은 DEPLOY.md 2장의 2GB.
for c in $VM $NEW; do
  docker run -d --name $c --hostname $c --memory 1g --memory-swap 3g --shm-size 128m jjanfit-sim:pg16 >/dev/null || { echo "컨테이너를 만들지 못했습니다 ($c)"; exit 1; }
  dx $c mkdir -p /srv/jjanfit/backend /etc/jjanfit
  docker cp "$REPO/deploy" $c:/srv/jjanfit/deploy >/dev/null
  docker cp "$REPO/backend/db" $c:/srv/jjanfit/backend/db >/dev/null
  dx $c chmod +x /srv/jjanfit/deploy/backup/backup.sh
done
ok "컨테이너 2대 (서버, 복구용 새 서버), 메모리 1GB 제한"

prepare_pg() { # $1 = 컨테이너.  DEPLOY.md 3장: 설정 파일 1개 + 계정·DB. pg_hba.conf 는 고치지 않는다.
  dx $1 bash -c "cp /srv/jjanfit/deploy/postgres/jjanfit.conf /etc/postgresql/16/main/conf.d/jjanfit.conf && pg_ctlcluster 16 main start"
  dx $1 sudo -u postgres psql -q -v ON_ERROR_STOP=1 <<'SQL'
CREATE USER jjanfit_app WITH PASSWORD 'app-pw';
CREATE DATABASE jjanfit OWNER jjanfit_app;
REVOKE CONNECT ON DATABASE jjanfit FROM PUBLIC;
GRANT CONNECT ON DATABASE jjanfit TO jjanfit_app;
SQL
}
ddl() { dx $1 env PGPASSWORD=app-pw psql -h 127.0.0.1 -U jjanfit_app -d jjanfit -q -v ON_ERROR_STOP=1 -f "${2:-/srv/jjanfit/backend/db/schema.sql}" -f "${3:-/srv/jjanfit/backend/db/money.sql}" 2>&1 | grep -v NOTICE; }

sec "1. PostgreSQL 16 — DEPLOY.md 3장"
prepare_pg $VM && ok "jjanfit.conf 적용, 계정·DB 생성" || bad "PostgreSQL 준비"
eq "PostgreSQL 버전" "$(pq $VM 'SHOW server_version' | cut -d. -f1)" "16"
eq "listen_addresses" "$(pq $VM 'SHOW listen_addresses')" "localhost"
eq "max_connections" "$(pq $VM 'SHOW max_connections')" "20"
eq "shared_buffers" "$(pq $VM 'SHOW shared_buffers')" "128MB"
eq "work_mem" "$(pq $VM 'SHOW work_mem')" "4MB"
eq "autovacuum_max_workers" "$(pq $VM 'SHOW autovacuum_max_workers')" "1"
eq "병렬 쿼리 끔" "$(pq $VM 'SHOW max_parallel_workers_per_gather')" "0"
eq "max_wal_size" "$(pq $VM 'SHOW max_wal_size')" "256MB"
eq "DB timezone" "$(pq $VM 'SHOW timezone')" "UTC"
# db:init 의 DDL 단계와 같다: 앱 계정으로 schema.sql → money.sql (두 번 실행해 재실행 안전성도 확인)
for i in 1 2; do ddl $VM; done
eq "DDL 적용: pg_hba 기본값으로 앱 계정 접속 (테이블 수)" "$(pq $VM "SELECT count(*) FROM pg_tables WHERE schemaname IN ('public','money')")" "18"
eq "테이블 소유자 = 앱 계정" "$(pq $VM "SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname IN ('public','money')")" "jjanfit_app"
eq "PK 없는 테이블" "$(pq $VM "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname IN ('public','money') AND NOT EXISTS (SELECT 1 FROM pg_constraint p WHERE p.conrelid=c.oid AND p.contype='p')")" "0"
VM_IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' $VM)
dx $NEW bash -c "PGCONNECT_TIMEOUT=3 PGPASSWORD=app-pw psql -h $VM_IP -U jjanfit_app -d jjanfit -c 'select 1'" >/dev/null 2>&1 && bad "다른 서버에서 5432 접속이 됨" || ok "5432 는 서버 밖에서 접속할 수 없다 (localhost 만 듣는다)"
dx $VM bash -c "PGPASSWORD=wrong psql -h 127.0.0.1 -U jjanfit_app -d jjanfit -c 'select 1'" >/dev/null 2>&1 && bad "틀린 비밀번호로 접속됨" || ok "앱 계정은 비밀번호(scram)가 맞아야 접속된다"

app $VM "
INSERT INTO users (id, email, password_hash, password_salt, password_iterations, nickname)
  VALUES ('$U', 'sim@example.com', decode(repeat('ab',32),'hex'), decode(repeat('cd',16),'hex'), 600000, '시뮬');
INSERT INTO money.categories (user_id, kind, name, color) VALUES ('$U','expense','식비','#F47230'), ('$U','income','월급','#00B894');
INSERT INTO money.records (user_id, kind, category_id, amount, memo, occurred_at, local_date)
  SELECT '$U','expense', 1, 1000 + g, '초기 ' || g, timestamptz '2026-11-01 03:00+00' + g * interval '1 hour', ((timestamptz '2026-11-01 03:00+00' + g * interval '1 hour') AT TIME ZONE 'Asia/Seoul')::date FROM generate_series(1, 200) g;
INSERT INTO workout_categories (user_id, name) VALUES ('$U','하체');
INSERT INTO exercises (user_id, category_id, name) VALUES ('$U', 1, '스쿼트');
INSERT INTO workout_sessions (user_id, exercise_id, performed_at, local_date) VALUES ('$U', 1, '2026-11-20T10:00:00Z', '2026-11-20');
INSERT INTO workout_sets (session_id, set_no, weight_kg, reps) VALUES (1, 1, 60, 10), (1, 2, 62.5, 8);
INSERT INTO daily_logs (user_id, local_date, exercised, weight_kg) VALUES ('$U', '2026-11-20', true, 61.4);
INSERT INTO meals (id, user_id, eaten_at, local_date, meal_slot, source) VALUES ('00000000-0000-4000-8000-0000000000aa', '$U', '2026-11-20T03:00:00Z', '2026-11-20', 'lunch', 'manual');
INSERT INTO meal_items (meal_id, name, category, grams, grams_source, carbs_per_100g, protein_per_100g, fat_per_100g) VALUES ('00000000-0000-4000-8000-0000000000aa', '제육볶음', '한식', 250, 'user', 8.5, 14.2, 9.8);
" >/dev/null && ok "데이터 입력 (기록 200건 등)" || bad "데이터 입력"
eq "GENERATED 컬럼 계산" "$(app $VM 'SELECT kcal FROM meal_items')" "447.7"

sec "2. [완료 기준 2] 스키마 변경: DDL 파일을 고쳐 다시 적용 — DEPLOY.md 6장"
dx $VM bash -c 'mkdir -p /srv/sim-ddl && cp /srv/jjanfit/backend/db/*.sql /srv/sim-ddl/ && cat >> /srv/sim-ddl/schema.sql' <<'SQL'

-- (검증용 변경) 컬럼 추가 + 새 테이블
ALTER TABLE workout_sessions ADD COLUMN IF NOT EXISTS sim_rpe smallint;
CREATE TABLE IF NOT EXISTS sim_notes (id bigserial PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id), body text NOT NULL);
SQL
BEFORE_SUM=$(pq $VM 'SELECT sum(amount) FROM money.records')
ddl $VM /srv/sim-ddl/schema.sql /srv/sim-ddl/money.sql
app $VM "UPDATE workout_sessions SET sim_rpe = 8; INSERT INTO sim_notes (user_id, body) VALUES ('$U', '새 테이블의 행');" >/dev/null && ok "컬럼·테이블 추가 후 바로 쓸 수 있다" || bad "추가한 컬럼·테이블에 쓰기 실패"
eq "새 테이블 소유자 = 앱 계정" "$(pq $VM "SELECT tableowner FROM pg_tables WHERE tablename='sim_notes'")" "jjanfit_app"
ddl $VM /srv/sim-ddl/schema.sql /srv/sim-ddl/money.sql
eq "다시 적용해도 기존 데이터는 그대로 (기록 합계)" "$(pq $VM 'SELECT sum(amount) FROM money.records')" "$BEFORE_SUM"
eq "다시 적용해도 새 컬럼 값이 남는다" "$(pq $VM 'SELECT sim_rpe FROM workout_sessions')" "8"

sec "3. backup.sh — 버킷 없이 (로컬에만 보관)"
docker cp "$SIM/mock-push.py" $VM:/usr/local/bin/mock-push.py >/dev/null
docker exec -d $VM python3 /usr/local/bin/mock-push.py
for i in 1 2 3 4 5 6 7 8 9 10; do dx $VM curl -fsS -m 2 http://127.0.0.1:3001/ready >/dev/null 2>&1 && break; sleep 0.5; done
dx $VM bash -c ': > /tmp/push.log'
PUSH='BACKUP_PUSH_URL=http://127.0.0.1:3001/ping/backup-token\nBACKUP_FAIL_URL=http://127.0.0.1:3001/ping/backup-token/fail\n'
setenv "KEEP=2\n$PUSH"
dx $VM bash -c 'command -v gcloud' >/dev/null 2>&1 && bad "이 단계에서는 gcloud 가 없어야 한다" || ok "gcloud 가 설치되지 않은 상태"
backup > "$WORK/backup-local.log" 2>&1 && ok "BUCKET 이 없으면 gcloud 없이도 성공" || { bad "로컬 전용 백업"; cat "$WORK/backup-local.log"; }
eq "로컬 덤프 1개" "$(count "$(locals)")" "1"
grep -q '경고: BUCKET 이 비어 있어 원격 사본이 없습니다' "$WORK/backup-local.log" && ok "원격 사본이 없다는 경고를 남긴다" || bad "경고 없음"
setenv "KEEP=2\nBUCKET=$BUCKET\n$PUSH"
backup > "$WORK/backup-nogcloud.log" 2>&1 && bad "gcloud 가 없는데 성공으로 끝남" || ok "BUCKET 은 있는데 gcloud 가 없으면 실패 ($(grep -o '실패: [a-z_]*' "$WORK/backup-nogcloud.log" | head -1))"
eq "그래도 로컬 덤프는 만들어 둔다 (2개)" "$(count "$(locals)")" "2"

sec "4. [완료 기준 3] backup.sh 3회 연속 → 로컬·원격 각각 최신 2개"
docker cp "$SIM/mock-gcloud" $VM:/usr/local/bin/gcloud >/dev/null && dx $VM chmod +x /usr/local/bin/gcloud
dx $VM bash -c ': > /tmp/push.log'
for i in 1 2 3; do backup > "$WORK/backup-$i.log" 2>&1 || { bad "backup.sh $i 회차"; cat "$WORK/backup-$i.log"; }; done
LOCAL=$(locals); REMOTE=$(remotes)
eq "로컬 덤프 개수" "$(count "$LOCAL")" "2"
eq "원격 덤프 개수" "$(count "$REMOTE")" "2"
eq "로컬과 원격에 같은 파일이 남는다" "$LOCAL" "$REMOTE"
SECOND=$(named "$WORK/backup-2.log"); THIRD=$(named "$WORK/backup-3.log")
eq "남은 2개 = 2회차와 3회차 덤프" "$LOCAL" "$(printf '%s\n%s' "$SECOND" "$THIRD")"
eq "덤프 파일 권한" "$(dx $VM bash -c 'stat -c %a /var/backups/jjanfit/*.dump | sort -u')" "600"
eq "백업 디렉터리 권한·소유자" "$(dx $VM stat -c '%a %U' /var/backups/jjanfit)" "700 postgres"
eq "성공 보고 3회" "$(dx $VM grep -c '^/ping/backup-token$' /tmp/push.log)" "3"
eq "실패 보고 0회" "$(dx $VM grep -c '/fail$' /tmp/push.log)" "0"
dx $VM bash -c "printf 'x' > /mock-gcs/$BUCKET/other-file.txt"
backup >/dev/null 2>&1
dx $VM test -f /mock-gcs/$BUCKET/other-file.txt && ok "버킷의 다른 파일은 건드리지 않는다" || bad "덤프가 아닌 파일을 지움"
dx $VM rm -f /mock-gcs/$BUCKET/other-file.txt

sec "5. [완료 기준 4] 실패를 강제로 일으켜도 기존 덤프가 남는다"
BEFORE=$(locals)
dx $VM bash -c ': > /tmp/push.log'
dx $VM pg_ctlcluster 16 main stop
backup > "$WORK/backup-fail.log" 2>&1 && bad "DB 가 꺼져 있는데 성공으로 끝남" || ok "DB 접속 불가 → 종료 코드 1 ($(grep -o '실패: [a-z_]*' "$WORK/backup-fail.log" | head -1))"
eq "로컬 덤프가 그대로다" "$(locals)" "$BEFORE"
eq "원격 덤프가 그대로다" "$(remotes)" "$BEFORE"
eq "임시 파일이 남지 않는다" "$(dx $VM bash -c 'ls -1 /var/backups/jjanfit | grep -c tmp')" "0"
eq "실패 보고 1회, 성공 보고 0회" "$(dx $VM grep -c '/fail$' /tmp/push.log),$(dx $VM grep -c '^/ping/backup-token$' /tmp/push.log)" "1,0"
dx $VM pg_ctlcluster 16 main start
# 업로드만 실패하는 경우: 아무것도 지우지 않는다
dx $VM touch /mock-gcs/FAIL
backup > "$WORK/backup-upload-fail.log" 2>&1 && bad "업로드 실패인데 성공으로 끝남" || ok "업로드 실패 → 종료 코드 1 ($(grep -o '실패: [a-z_]*' "$WORK/backup-upload-fail.log" | head -1))"
eq "업로드 실패 시 원격은 그대로" "$(remotes)" "$BEFORE"
eq "업로드 실패 시 로컬은 지우지 않는다 (새 덤프 포함 3개)" "$(count "$(locals)")" "3"
dx $VM rm -f /mock-gcs/FAIL
backup >/dev/null 2>&1 && eq "다음 성공 때 다시 2개로 정리된다" "$(count "$(locals)"),$(count "$(remotes)")" "2,2" || bad "복구 후 백업 실패"
# 기본 보관 개수 (KEEP 을 적지 않았을 때)
setenv "BUCKET=$BUCKET\n"
for i in 1 2 3 4 5 6 7 8; do backup >/dev/null 2>&1 || bad "기본 KEEP 백업 $i 회차"; done
eq "KEEP 을 적지 않으면 최신 7개 (로컬,원격)" "$(count "$(locals)"),$(count "$(remotes)")" "7,7"

sec "6. [완료 기준 5] 서버 손실 → 원격 덤프로 새 서버에 복구 — DEPLOY.md 9장 상황 A"
app $VM "INSERT INTO money.records (user_id, kind, category_id, amount, memo, occurred_at, local_date) VALUES ('$U','income',2,3000000,'마지막 기록','2026-12-05T00:00:00Z','2026-12-05')" >/dev/null
backup > "$WORK/backup-last.log" 2>&1 || bad "마지막 백업"
DUMP=$(named "$WORK/backup-last.log")
WANT_COUNT=$(pq $VM 'SELECT count(*) FROM money.records'); WANT_SUM=$(pq $VM 'SELECT sum(amount) FROM money.records'); WANT_MAX=$(pq $VM 'SELECT max(id) FROM money.records')
docker cp $VM:/mock-gcs/$BUCKET/$DUMP "$WORK/latest.dump" >/dev/null && ok "원격(버킷)에서 최신 덤프를 받는다 ($DUMP)" || bad "원격 덤프 없음"
docker stop $VM >/dev/null && ok "서버를 끈다 (손실 상황)"
prepare_pg $NEW && ok "새 서버: 계정·DB 만 만들고 db:init 은 하지 않는다" || bad "새 서버 준비"
docker cp "$WORK/latest.dump" $NEW:/tmp/latest.dump >/dev/null
dx $NEW env PGPASSWORD=app-pw pg_restore --no-owner -h 127.0.0.1 -U jjanfit_app -d jjanfit /tmp/latest.dump > "$WORK/restore.log" 2>&1 && ok "새 서버에 복원 (앱 계정으로)" || { bad "pg_restore"; tail -5 "$WORK/restore.log"; }
eq "복원된 기록 수" "$(pq $NEW 'SELECT count(*) FROM money.records')" "$WANT_COUNT"
eq "복원된 합계" "$(pq $NEW 'SELECT sum(amount) FROM money.records')" "$WANT_SUM"
eq "복원된 테이블의 소유자 = 앱 계정" "$(pq $NEW "SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname IN ('public','money')")" "jjanfit_app"
eq "뷰·GENERATED 컬럼 동작" "$(app $NEW 'SELECT kcal FROM v_daily_nutrition')" "447.7"
# 시퀀스 값은 덤프에 들어 있다 → 따로 보정하지 않아도 새 기록이 PK 충돌 없이 들어간다
NEWID=$(app $NEW "INSERT INTO money.records (user_id, kind, category_id, amount, occurred_at, local_date) VALUES ('$U','expense',1,100,'2026-12-06T00:00:00Z','2026-12-06') RETURNING id" | head -1)
eq "새 기록 INSERT 성공, id = 최댓값 + 1 (시퀀스 보정 불필요)" "$NEWID" "$((WANT_MAX + 1))"
app $NEW "INSERT INTO workout_categories (user_id, name) VALUES ('$U','복구후'); INSERT INTO money.categories (user_id, kind, name) VALUES ('$U','expense','복구후'); INSERT INTO workout_sets (session_id, set_no, weight_kg, reps) VALUES (1, 3, 65, 6);" >/dev/null 2>&1 && ok "다른 bigserial 테이블도 PK 충돌 없이 INSERT" || bad "다른 테이블 INSERT 실패"
eq "복합 FK 가 복원됨 (지출 카테고리를 가리키는 수입 기록은 거부)" "$(app $NEW "INSERT INTO money.records (user_id, kind, category_id, amount, occurred_at, local_date) VALUES ('$U','income',1,100,'2026-12-06T00:00:00Z','2026-12-06')" 2>&1 | grep -c 'constraint "records_category_fk"')" "1"
eq "KST 날짜 CHECK 가 복원됨 (날짜가 어긋난 기록은 거부)" "$(app $NEW "INSERT INTO money.records (user_id, kind, category_id, amount, occurred_at, local_date) VALUES ('$U','expense',1,100,'2026-12-06T16:00:00Z','2026-12-06')" 2>&1 | grep -c 'constraint "records_local_date_kst"')" "1"
for i in 1 2; do ddl $NEW; done
eq "복원 뒤 db:init(DDL)을 다시 돌려도 데이터는 그대로" "$(pq $NEW 'SELECT sum(amount) FROM money.records')" "$((WANT_SUM + 100))"

sec "7. [완료 기준 5] 실수로 지움 → 같은 서버에서 덤프로 복구 — DEPLOY.md 9장 상황 B"
GOOD_COUNT=$(pq $NEW 'SELECT count(*) FROM money.records')
dx $NEW bash -c 'install -d -m 700 -o postgres -g postgres /var/backups/jjanfit && sudo -u postgres pg_dump -Fc "dbname=jjanfit host=/var/run/postgresql" -f /var/backups/jjanfit/good.dump && cp /var/backups/jjanfit/good.dump /tmp/good.dump && chmod 644 /tmp/good.dump'
app $NEW "DELETE FROM money.records" >/dev/null && eq "사고: 기록을 전부 지웠다" "$(pq $NEW 'SELECT count(*) FROM money.records')" "0"
dx $NEW sudo -u postgres psql -q -c "CREATE DATABASE jjanfit_restore OWNER jjanfit_app" >/dev/null
dx $NEW env PGPASSWORD=app-pw pg_restore --no-owner -h 127.0.0.1 -U jjanfit_app -d jjanfit_restore /tmp/good.dump > "$WORK/restore2.log" 2>&1 && ok "덤프를 새 DB(jjanfit_restore)에 복원 — pg_hba 를 고치지 않고" || { bad "덤프 복원"; tail -5 "$WORK/restore2.log"; }
dx $NEW sudo -u postgres psql -q -v ON_ERROR_STOP=1 <<'SQL' >/dev/null 2>&1 && ok "DB 를 통째로 바꾼다 (이름 바꾸기 + 접속 권한 다시 부여)" || bad "DB 교체"
ALTER DATABASE jjanfit RENAME TO jjanfit_broken;
ALTER DATABASE jjanfit_restore RENAME TO jjanfit;
REVOKE CONNECT ON DATABASE jjanfit FROM PUBLIC;
GRANT CONNECT ON DATABASE jjanfit TO jjanfit_app;
SQL
eq "지운 기록이 돌아왔다" "$(pq $NEW 'SELECT count(*) FROM money.records')" "$GOOD_COUNT"
app $NEW "INSERT INTO money.records (user_id, kind, category_id, amount, occurred_at, local_date) VALUES ('$U','expense',1,100,'2026-12-07T00:00:00Z','2026-12-07')" >/dev/null 2>&1 && ok "복구한 DB 에서 새 기록 INSERT 성공" || bad "복구 DB INSERT 실패"
dx $NEW sudo -u postgres psql -q -c "DROP DATABASE jjanfit_broken" >/dev/null 2>&1 && ok "확인 뒤 옛 DB 삭제" || bad "옛 DB 삭제"

sec "8. 메모리 (참고값)"
echo "        PostgreSQL 이 쓰는 메모리: $(dx $NEW bash -c "awk '/^(anon|shmem) /{s+=\$2} END {printf \"%d MB\", s/1048576}' /sys/fs/cgroup/memory.stat" 2>/dev/null || echo '측정 불가') (컨테이너 전체, 파일 캐시 제외)"

echo
echo "결과: PASS $PASS / FAIL $FAIL   (로그: $WORK)"
if [ "${KEEP_SIM:-0}" != 1 ]; then
  docker rm -f $VM $NEW >/dev/null 2>&1
fi
[ "$FAIL" -eq 0 ]
