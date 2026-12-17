import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { ApiError } from '../api/client';
import { Button, Card, ConfirmButton, ErrorNotice, Field, Row, Rows, useToast } from '../design';
import { BrandLoading } from '../layout/BrandLoading';
import { n0, n1 } from '../lib/format';
import { adminSession, useAdminToken } from './adminSession';

/**
 * 관리자 로그인 (/adminLogin) 과 관리자 화면 (/admin)
 *  - 일반 계정과 별개의 로그인이다. 주소도, 부르는 API(/api/admin/login)도 일반 로그인(/login, /api/auth/login)과 다르다.
 *    이메일·비밀번호는 서버의 환경변수에만 있다.
 *  - 관리자 토큰은 메모리에만 둔다 → 새로 고치면 다시 로그인한다. 로그인하지 않고 /admin 에 오면 /adminLogin 으로 보낸다.
 *  - 보는 것: 가입한 계정(활성 / 승인 대기), 서버 여유 공간·메모리·DB 크기, AI 사용량.
 *  - 하는 것: 가입 승인("활성" 버튼), 기록만 지우기, 계정 삭제(기록까지 모두).
 */

interface Overview {
  generated_at: string;
  server: {
    env: string;
    node: string;
    cpu_count: number;
    load_avg: number[];
    uptime_sec: number;
    app_uptime_sec: number;
    memory: { total_bytes: number; available_bytes: number; app_bytes: number };
    disk: { total_bytes: number; free_bytes: number } | null;
  };
  db: {
    size_bytes: number | null;
    largest_tables: Array<{ name: string; bytes: number }>;
    counts: { meals: number; meal_items: number; workout_sessions: number; money_records: number; daily_logs: number };
  };
  users: { total: number; pending: number; new_7d: number; closed: number; signup_requires_approval: boolean; signup_paused: boolean };
  ai: {
    limits_per_user: { analyze: number; coach_target: number; coach_meal: number; coach_workout: number; money_scan: number };
    by_kind_today: Array<{ kind: string; label: string; requests: number; failed: number; tokens_in: number; tokens_out: number; avg_latency_ms: number | null }>;
    last_7_days: Array<{ date: string; requests: number }>;
    keys: Array<{ name: string; requests: number; successes: number; rate_limited: number; failures: number; exhausted: boolean; note?: string | null }>;
    recent_failures: Array<{ at: string; label: string; error_code: string | null }>;
    top_users_today: Array<{ email: string; requests: number }>;
    /** 영양성분 검증: 지금 방식과 검증 모델, 오늘 부른 횟수, 오늘 표 사진이 어떻게 확정됐는지 (모델과 대조 / 서버 검산만) */
    label_verify: {
      configured: boolean;
      mode: 'model' | 'gemini_only';
      fixed: boolean;
      reason: string | null;
      changed_at: string | null;
      model: string;
      /** 오늘 무료 한도를 다 썼으면 다시 쓸 수 있는 시각 */
      paused_until: string | null;
      calls_today: { calls: number; failed: number };
      /** unrecorded = 대조 여부를 기록하기 전의 분석 */
      labels_today: { compared: VerifyCounts; server_only: VerifyCounts; unrecorded: number };
    };
  };
}

interface VerifyCounts {
  total: number;
  ok: number;
  by_evidence: number;
  by_closeup: number;
  unresolved: number;
}

/** 검증 모델을 쓰지 않게 된 이유 */
const VERIFY_OFF: Record<string, string> = { model_missing: '모델이 없어짐', paid: '유료로 바뀜', unstable: '응답 불안정', key_invalid: '키가 맞지 않음' };

interface AdminUser {
  id: string;
  email: string;
  nickname: string;
  created_at: string;
  status: 'active' | 'pending';
  locked_until: string | null;
  has_profile: boolean;
  meals: number;
  workout_sessions: number;
  money_records: number;
  last_record_date: string | null;
  last_seen_at: string | null;
  ai_today: number;
  ai_total: number;
}

async function adminFetch<T>(path: string, token: string | null, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/api/admin${path}`, {
    method: init.method ?? 'GET',
    headers: {
      'x-requested-with': 'fetch',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as { error?: { code?: string; message?: string } }) : null;
  if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? `HTTP_${res.status}`, data?.error?.message ?? '요청을 처리하지 못했어요.');
  return data as T;
}

const bytes = (v: number | null | undefined) => {
  if (v === null || v === undefined) return '-';
  if (v >= 1024 ** 3) return `${n1(v / 1024 ** 3)}GB`;
  if (v >= 1024 ** 2) return `${n0(v / 1024 ** 2)}MB`;
  return `${n0(v / 1024)}KB`;
};
const duration = (sec: number) => {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d > 0 ? `${d}일 ${h}시간` : h > 0 ? `${h}시간 ${m}분` : `${m}분`;
};
const dateTime = (iso: string | null) => (iso ? new Date(iso).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '-');
const dateOnly = (iso: string) => new Date(iso).toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: 'numeric', day: 'numeric' });

/** "3건 · 일치 2 · 근거로 확정 1" (0 인 것은 적지 않는다) */
const verifyCounts = (c: VerifyCounts, okLabel: string) =>
  [`${n0(c.total)}건`, ...([[okLabel, c.ok], ['근거로 확정', c.by_evidence], ['확대해 확정', c.by_closeup], ['미확정', c.unresolved]] as const).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n0(n)}`)].join(' · ');

/** 쓴 만큼 채워지는 막대 + "남은 양 / 전체" */
function Usage({ label, usedBytes, totalBytes }: { label: string; usedBytes: number; totalBytes: number }) {
  const pct = totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 100)) : 0;
  return (
    <div className="admin-usage">
      <div className="split">
        <span>{label}</span>
        <b>
          {bytes(totalBytes - usedBytes)} 남음 <span className="sub">/ {bytes(totalBytes)}</span>
        </b>
      </div>
      <div className={`meter${pct >= 90 ? ' meter--over' : ''}`} role="img" aria-label={`${label} ${pct}% 사용`}>
        <div className="meter__fill" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function LoginForm({ onLogin }: { onLogin: (token: string) => void }) {
  const [email, setEmail] = useState('');
  const [pw, setPw] = useState('');
  const [code, setCode] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      const r = await adminFetch<{ token: string }>('/login', null, { method: 'POST', body: { email, password: pw, ...(code.trim() ? { code: code.trim() } : {}) } });
      onLogin(r.token);
    } catch (x) {
      // 서버는 틀린 값·잠김·관리자 없음을 구별해 주지 않는다 (없는 주소와 같은 답)
      setErr(x instanceof ApiError && x.status === 404 ? '로그인하지 못했어요. 입력한 값을 확인해 주세요. 여러 번 틀리면 15분 동안 받지 않아요.' : x instanceof Error ? x.message : '로그인하지 못했어요.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="solo">
      <div className="stack stack--tight">
        <h1>관리자 로그인</h1>
        <p className="sub">관리자 계정으로 로그인해 주세요. 짠핏을 쓰는 일반 계정과는 다른 로그인이에요.</p>
      </div>
      <form className="stack" onSubmit={submit}>
        <Field label="이메일">
          <input className="input" type="email" autoComplete="username" inputMode="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </Field>
        <Field label="비밀번호">
          <input className="input" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} required />
        </Field>
        <Field label="인증 코드 (2단계 인증을 켰을 때)">
          <input className="input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
        </Field>
        {err && (
          <p className="notice notice--error" role="alert">
            {err}
          </p>
        )}
        <Button type="submit" variant="primary" block disabled={busy}>
          {busy ? '로그인하는 중' : '관리자로 로그인'}
        </Button>
        <Link className="link small" to="/login">
          짠핏 로그인으로 (일반 계정)
        </Link>
      </form>
    </main>
  );
}

function UserCard({ user, busy, onApprove, onReset, onDelete }: { user: AdminUser; busy: boolean; onApprove: () => Promise<void>; onReset: () => Promise<void>; onDelete: () => Promise<void> }) {
  const pending = user.status === 'pending';
  return (
    <li className="admin-user">
      <div className="split">
        <div className="admin-user__who">
          <b>{user.nickname}</b>
          <span className="sub small">{user.email}</span>
        </div>
        <div className="admin-user__status">
          <span className={`tag ${pending ? 'tag--warn' : 'tag--weak'}`}>{pending ? '승인 대기' : '활성'}</span>
          {pending && (
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void onApprove()}>
              활성
            </Button>
          )}
        </div>
      </div>
      <p className="small sub">
        가입 {dateOnly(user.created_at)}
        {pending
          ? ' · 활성을 누르면 이 사람이 로그인할 수 있어요'
          : ` · 마지막 접속 ${dateTime(user.last_seen_at)} · 마지막 기록 ${user.last_record_date ?? '-'}`}
        {user.locked_until && new Date(user.locked_until) > new Date() ? ' · 로그인 잠김' : ''}
      </p>
      {!pending && (
        <p className="small">
          식사 {n0(user.meals)} · 운동 {n0(user.workout_sessions)} · 가계부 {n0(user.money_records)} · AI 오늘 {n0(user.ai_today)}회 (모두 {n0(user.ai_total)}회)
          {user.has_profile ? '' : ' · 프로필 없음'}
        </p>
      )}
      <div className="admin-user__actions">
        {!pending && (
          <ConfirmButton quiet confirmLabel="한 번 더 누르면 기록을 모두 지워요" disabled={busy} onConfirm={onReset}>
            기록만 지우기
          </ConfirmButton>
        )}
        <ConfirmButton quiet confirmLabel="한 번 더 누르면 계정과 기록을 모두 지워요" disabled={busy} onConfirm={onDelete}>
          계정 삭제
        </ConfirmButton>
      </div>
    </li>
  );
}

function Dashboard({ token, onLogout }: { token: string; onLogout: () => void }) {
  const toast = useToast();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [o, u] = await Promise.all([adminFetch<Overview>('/overview', token), adminFetch<{ users: AdminUser[] }>('/users', token)]);
      setOverview(o);
      setUsers(u.users);
      setError(null);
    } catch (x) {
      // 로그인이 끝났다: 만료는 401, 쓸 수 없게 된 토큰은 없는 주소와 같은 404 로 온다
      if (x instanceof ApiError && (x.status === 401 || x.status === 404)) return onLogout();
      setError(x instanceof Error ? x.message : '불러오지 못했어요.');
    }
  }, [token, onLogout]);

  useEffect(() => {
    void load();
  }, [load]);

  /** body: 지우는 요청에는 대상 계정의 이메일을 함께 보낸다 (서버가 대상이 맞는지 다시 본다) */
  const act = async (path: string, method: string, done: string, body?: unknown) => {
    setBusy(true);
    try {
      await adminFetch(path, token, { method, body });
      toast(done);
      await load();
    } catch (x) {
      if (x instanceof ApiError && x.status === 401) return onLogout();
      toast(x instanceof Error ? x.message : '처리하지 못했어요.');
    } finally {
      setBusy(false);
    }
  };

  if (error && !overview) return <main className="admin"><ErrorNotice message={error} onRetry={() => void load()} /></main>;
  if (!overview || !users) return <BrandLoading label="관리자 화면을 불러오는 중" />;

  const { server, db, ai } = overview;
  const mem = server.memory;
  const totalToday = ai.by_kind_today.reduce((a, k) => a + k.requests, 0);
  const maxDay = Math.max(1, ...ai.last_7_days.map((d) => d.requests));
  const pending = users.filter((u) => u.status === 'pending');

  return (
    <main className="admin">
      <div className="split">
        <div className="stack stack--tight">
          <h1>관리자</h1>
          <p className="small sub">{dateTime(overview.generated_at)} 기준</p>
        </div>
        <div className="admin-user__actions">
          <Button size="sm" variant="secondary" onClick={() => void load()}>
            새로 고침
          </Button>
          <Button size="sm" variant="ghost" onClick={onLogout}>
            로그아웃
          </Button>
        </div>
      </div>

      <Card title={`계정 ${n0(users.length)}개`} aria-label="계정">
        <p className="small sub">
          {overview.users.signup_requires_approval
            ? '새로 가입한 사람은 승인 대기로 들어와요. 활성을 눌러야 로그인할 수 있어요.'
            : '지금은 가입하면 바로 쓸 수 있어요 (가입 승인이 꺼져 있어요).'}
          {pending.length > 0 ? ` 승인 대기 ${n0(pending.length)}명.` : ''}
          {overview.users.signup_paused ? ' 승인 대기가 너무 많아 지금은 가입을 받지 않고 있어요.' : ''} 최근 7일 가입 {n0(overview.users.new_7d)}명 · 삭제된 계정 {n0(overview.users.closed)}개
        </p>
        {users.length === 0 ? (
          <p className="sub">아직 가입한 계정이 없어요.</p>
        ) : (
          <ul className="admin-users">
            {users.map((u) => (
              <UserCard
                key={u.id}
                user={u}
                busy={busy}
                onApprove={() => act(`/users/${u.id}/approve`, 'POST', `${u.nickname} 님을 활성으로 바꿨어요.`)}
                onReset={() => act(`/users/${u.id}/reset-records`, 'POST', `${u.nickname} 님의 기록을 모두 지웠어요.`, { email: u.email })}
                onDelete={() => act(`/users/${u.id}`, 'DELETE', `${u.nickname} 님의 계정과 기록을 지웠어요.`, { email: u.email })}
              />
            ))}
          </ul>
        )}
      </Card>

      <Card title="서버" aria-label="서버">
        {server.disk ? <Usage label="저장 공간" usedBytes={server.disk.total_bytes - server.disk.free_bytes} totalBytes={server.disk.total_bytes} /> : <p className="sub small">저장 공간을 읽지 못했어요.</p>}
        <Usage label="메모리" usedBytes={mem.total_bytes - mem.available_bytes} totalBytes={mem.total_bytes} />
        <Rows>
          <Row label="백엔드가 쓰는 메모리" value={bytes(mem.app_bytes)} />
          <Row label="DB 크기" value={bytes(db.size_bytes)} />
          <Row label="부하 (1분 · 5분 · 15분)" value={`${server.load_avg.join(' · ')} / CPU ${server.cpu_count}개`} text />
          <Row label="서버가 켜진 지" value={duration(server.uptime_sec)} text />
          <Row label="백엔드가 시작된 지" value={duration(server.app_uptime_sec)} text />
          <Row label="환경" value={`${server.env} · Node ${server.node}`} text />
        </Rows>
        <p className="small sub">
          기록 수: 식사 {n0(db.counts.meals)}끼(음식 {n0(db.counts.meal_items)}개) · 운동 {n0(db.counts.workout_sessions)} · 가계부 {n0(db.counts.money_records)} · 체중·일지 {n0(db.counts.daily_logs)}
          {db.largest_tables.length > 0 ? ` · 큰 표: ${db.largest_tables.slice(0, 3).map((t) => `${t.name} ${bytes(t.bytes)}`).join(', ')}` : ''}
        </p>
      </Card>

      <Card title={`AI 사용량 — 오늘 ${n0(totalToday)}회`} aria-label="AI 사용량">
        {ai.by_kind_today.length === 0 ? (
          <p className="sub small">오늘은 아직 AI 를 쓰지 않았어요.</p>
        ) : (
          <Rows>
            {ai.by_kind_today.map((k) => (
              <Row
                key={k.kind}
                label={k.label}
                value={`${n0(k.requests)}회${k.failed > 0 ? ` (실패 ${n0(k.failed)})` : ''} · 토큰 ${n0(k.tokens_in + k.tokens_out)}${k.avg_latency_ms ? ` · 평균 ${n1(k.avg_latency_ms / 1000)}초` : ''}`}
                text
              />
            ))}
          </Rows>
        )}
        <p className="admin-section">최근 7일</p>
        <ul className="admin-days" aria-label="최근 7일 AI 요청 수">
          {ai.last_7_days.map((d) => (
            <li key={d.date}>
              <span className="admin-days__bar" style={{ height: `${Math.max(4, Math.round((d.requests / maxDay) * 56))}px` }} aria-hidden />
              <b>{n0(d.requests)}</b>
              <span className="sub">{d.date.slice(5).replace('-', '/')}</span>
            </li>
          ))}
        </ul>
        <p className="admin-section">API 키 (오늘)</p>
        <Rows>
          {ai.keys.map((k) => (
            <Row
              key={k.name}
              label={
                <>
                  {k.name} {k.note ? <span className="tag tag--warn">{k.note}</span> : k.exhausted && <span className="tag tag--warn">오늘 한도 소진</span>}
                </>
              }
              value={`${n0(k.requests)}회 · 성공 ${n0(k.successes)}${k.rate_limited > 0 ? ` · 한도 거절 ${n0(k.rate_limited)}` : ''}${k.failures > 0 ? ` · 실패 ${n0(k.failures)}` : ''}`}
              text
            />
          ))}
        </Rows>
        <p className="admin-section">영양성분 검증 (오늘)</p>
        <Rows>
          <Row
            label="방식"
            value={
              !ai.label_verify.configured
                ? 'Gemini 만으로 (검증 모델 없음)'
                : ai.label_verify.mode === 'model'
                  ? ai.label_verify.paused_until
                    ? `오늘 무료 한도 소진 · ${dateTime(ai.label_verify.paused_until)}부터 다시 대조`
                    : `다른 모델로 대조${ai.label_verify.fixed ? ' (고정)' : ''}`
                  : `Gemini 만으로${ai.label_verify.reason ? ` · ${VERIFY_OFF[ai.label_verify.reason] ?? ai.label_verify.reason}` : ''}${ai.label_verify.changed_at ? ` · ${dateTime(ai.label_verify.changed_at)}부터` : ''}`
            }
            text
          />
          {ai.label_verify.configured && <Row label="검증 모델" value={ai.label_verify.model} text />}
          <Row label="검증 모델 호출" value={`${n0(ai.label_verify.calls_today.calls)}회 · 실패 ${n0(ai.label_verify.calls_today.failed)}`} text />
          <Row label="모델과 대조" value={verifyCounts(ai.label_verify.labels_today.compared, '일치')} text />
          <Row label="서버 검산만" value={verifyCounts(ai.label_verify.labels_today.server_only, '통과')} text />
          {ai.label_verify.labels_today.unrecorded > 0 && <Row label="구분 기록 전" value={`${n0(ai.label_verify.labels_today.unrecorded)}건`} text />}
        </Rows>
        <p className="small sub">
          한 사람이 하루에 쓸 수 있는 횟수: 사진 분석 {ai.limits_per_user.analyze} · 목표 추천 {ai.limits_per_user.coach_target} · 끼니 피드백 {ai.limits_per_user.coach_meal} · 운동 정리 {ai.limits_per_user.coach_workout} · 가계부 사진 {ai.limits_per_user.money_scan}
        </p>
        {ai.top_users_today.length > 0 && (
          <p className="small">오늘 많이 쓴 계정: {ai.top_users_today.map((u) => `${u.email} ${n0(u.requests)}회`).join(' · ')}</p>
        )}
        {ai.recent_failures.length > 0 && (
          <>
            <p className="admin-section">최근 실패</p>
            <ul className="admin-fails">
              {ai.recent_failures.map((f, i) => (
                <li key={i} className="small">
                  {dateTime(f.at)} · {f.label} · <span className="sub">{f.error_code ?? '알 수 없음'}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>
    </main>
  );
}

/** /adminLogin — 관리자 로그인. 이미 로그인했으면 관리자 화면으로 */
export function AdminLoginPage() {
  const token = useAdminToken();
  if (token) return <Navigate to="/admin" replace />;
  return <LoginForm onLogin={(t) => adminSession.set(t)} />;
}

/** /admin — 관리자 화면. 관리자로 로그인하지 않았으면 관리자 로그인으로 (일반 로그인 화면으로 보내지 않는다) */
export function AdminPage() {
  const token = useAdminToken();
  const logout = useCallback(() => adminSession.set(null), []);
  if (!token) return <Navigate to="/adminLogin" replace />;
  return <Dashboard token={token} onLogout={logout} />;
}
