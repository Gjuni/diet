import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { api, ApiError, errorMessage, setAccessToken } from '../api/client';
import type { SessionResponse } from '../api/types';
import { Button, ButtonLink, Field, IconChevronLeft, useToast } from '../design';
import { useAuth } from './AuthContext';

/** 비밀번호 정책: 10자 이상 (흔한 비밀번호, 이메일·닉네임이 들어간 것은 서버가 거른다) */
export function passwordPolicyError(pw: string): string | null {
  if (pw.length < 10) return '비밀번호는 10자 이상이어야 해요.';
  return null;
}

/** 로그인·가입 화면 맨 위의 표식: 앱 아이콘 (이름 글자는 쓰지 않는다) */
export function Wordmark() {
  return <img className="brand" src="/icons/icon-192.png" width={96} height={96} alt="짠핏" />;
}

function AuthShell({ title, lead, children }: { title: string; lead?: ReactNode; children: ReactNode }) {
  return (
    <main className="solo">
      <Wordmark />
      <div className="stack stack--tight">
        <h1>{title}</h1>
        {lead && <p className="sub">{lead}</p>}
      </div>
      {children}
    </main>
  );
}

function FormError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p className="notice notice--error" role="alert">
      {message}
    </p>
  );
}

export function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [email, setEmail] = useState('');
  const [pw, setPw] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      const r = await login(email, pw);
      // 예전 기준으로 만든 약한 비밀번호: 들어온 뒤에 바꾸라고 알린다
      if (r === 'weak_password') toast('비밀번호가 약해요. 설정에서 바꿔 주세요.');
      navigate(r === 'password_change_required' ? '/password/reset' : '/', { replace: true });
    } catch (x) {
      // 승인 대기 계정: 관리자의 승인을 기다리는 화면으로
      if (x instanceof ApiError && x.code === 'APPROVAL_REQUIRED') return navigate('/approval', { state: { email } });
      setErr(errorMessage(x));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthShell title="로그인" lead="쓴 돈은 짠에, 먹고 운동한 것은 핏에 적어요.">
      <form className="stack" onSubmit={submit}>
        <Field label="이메일">
          <input className="input" type="email" autoComplete="email" inputMode="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </Field>
        <Field label="비밀번호">
          <input className="input" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} required />
        </Field>
        <FormError message={err} />
        <Button type="submit" variant="primary" block disabled={busy}>
          {busy ? '로그인하는 중' : '로그인'}
        </Button>
        <div className="split small">
          <Link className="link" to="/password/forgot">
            비밀번호 찾기
          </Link>
          <Link className="link" to="/signup">
            회원가입
          </Link>
        </div>
      </form>
    </AuthShell>
  );
}

export function SignupPage() {
  const { signup } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [nickname, setNickname] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    const policy = passwordPolicyError(pw);
    if (policy) return setErr(policy);
    if (pw !== pw2) return setErr('두 비밀번호가 서로 달라요. 다시 입력해 주세요.');
    if (!nickname.trim()) return setErr('닉네임을 입력해 주세요.');
    setBusy(true);
    try {
      const r = await signup(email, pw, nickname.trim());
      if (r === 'approval_required') return navigate('/approval', { replace: true, state: { email, justSignedUp: true } });
      navigate('/setup', { replace: true }); // 가입 직후 프로필 입력
    } catch (x) {
      setErr(errorMessage(x));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthShell title="회원가입">
      <form className="stack" onSubmit={submit}>
        <Field label="이메일">
          <input className="input" type="email" autoComplete="email" inputMode="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </Field>
        <Field label="닉네임">
          <input className="input" maxLength={30} autoComplete="nickname" value={nickname} onChange={(e) => setNickname(e.target.value)} required />
        </Field>
        <Field label="비밀번호" hint="10자 이상. 흔한 비밀번호나 이메일·닉네임이 들어간 것은 쓸 수 없어요.">
          <input className="input" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} required />
        </Field>
        <Field label="비밀번호 확인">
          <input className="input" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} required />
        </Field>
        <FormError message={err} />
        <p className="small sub">음식 사진은 외부 AI(OpenAI, Anthropic, Google, NVIDIA)에, 가계부 사진은 Google 에 보내 읽고, 서버에는 저장하지 않아요.</p>
        <Button type="submit" variant="primary" block disabled={busy}>
          {busy ? '가입하는 중' : '가입하기'}
        </Button>
        <p className="small">
          이미 계정이 있나요? <Link to="/login">로그인</Link>
        </p>
      </form>
    </AuthShell>
  );
}

/**
 * 승인 대기: 가입은 됐지만 관리자가 활성으로 바꿔야 쓸 수 있다. 사용자가 할 일은 없고, 승인된 뒤 로그인하면 된다.
 */
export function ApprovalPage() {
  const state = useLocation().state as { email?: string; justSignedUp?: boolean } | null;
  return (
    <AuthShell
      title="관리자의 승인을 기다리고 있어요"
      lead={
        state?.justSignedUp
          ? '가입 신청을 받았어요. 관리자가 승인하면 바로 로그인해서 쓸 수 있어요.'
          : '아직 승인되지 않은 계정이에요. 관리자가 승인하면 로그인할 수 있어요.'
      }
    >
      <div className="stack">
        {state?.email && <p className="small sub">{state.email}</p>}
        <p className="notice">따로 입력할 것은 없어요. 관리자에게 가입했다고 알려 주세요.</p>
        <ButtonLink to="/login" variant="primary" block>
          로그인 화면으로
        </ButtonLink>
      </div>
    </AuthShell>
  );
}

export function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [done, setDone] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      const r = await api<{ message: string }>('/auth/password/forgot', { method: 'POST', body: { email }, auth: false });
      setDone(r.message);
    } catch (x) {
      setErr(errorMessage(x));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthShell title="비밀번호 찾기" lead="가입한 이메일로 임시 비밀번호를 보내 드려요. 30분 동안 한 번만 쓸 수 있어요.">
      {done ? (
        <div className="stack">
          <p className="notice" role="status">
            {done}
          </p>
          <p className="small sub">임시 비밀번호로 로그인하면 새 비밀번호를 정하게 돼요. 원래 비밀번호도 계속 쓸 수 있어요.</p>
          <ButtonLink to="/login" variant="primary" block>
            로그인으로 가기
          </ButtonLink>
        </div>
      ) : (
        <form className="stack" onSubmit={submit}>
          <Field label="이메일">
            <input className="input" type="email" autoComplete="email" inputMode="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </Field>
          <FormError message={err} />
          <Button type="submit" variant="primary" block disabled={busy}>
            {busy ? '보내는 중' : '임시 비밀번호 받기'}
          </Button>
          <Link className="link small" to="/login">
            로그인으로 돌아가기
          </Link>
        </form>
      )}
    </AuthShell>
  );
}

/** 임시 비밀번호로 로그인한 뒤: 새 비밀번호를 설정해야 정상 토큰이 발급된다 */
export function ForcedPasswordChangePage() {
  const { passwordChangeToken, completePasswordChange } = useAuth();
  const navigate = useNavigate();
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!passwordChangeToken) return <Navigate to="/login" replace />;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    const policy = passwordPolicyError(pw);
    if (policy) return setErr(policy);
    if (pw !== pw2) return setErr('두 비밀번호가 서로 달라요. 다시 입력해 주세요.');
    setBusy(true);
    try {
      await completePasswordChange(pw);
      navigate('/', { replace: true });
    } catch (x) {
      setErr(x instanceof Error ? x.message : errorMessage(x));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthShell title="새 비밀번호 설정" lead="임시 비밀번호로 로그인했어요. 계속하려면 새 비밀번호를 정해 주세요.">
      <form className="stack" onSubmit={submit}>
        <Field label="새 비밀번호" hint="10자 이상. 흔한 비밀번호나 이메일·닉네임이 들어간 것은 쓸 수 없어요.">
          <input className="input" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} />
        </Field>
        <Field label="새 비밀번호 확인">
          <input className="input" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
        </Field>
        <FormError message={err} />
        <Button type="submit" variant="primary" block disabled={busy}>
          {busy ? '저장하는 중' : '비밀번호 변경'}
        </Button>
      </form>
    </AuthShell>
  );
}

/** 로그인 상태에서 일반 비밀번호 변경 (현재 비밀번호 확인) */
export function ChangePasswordPage() {
  const toast = useToast();
  const navigate = useNavigate();
  const [cur, setCur] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    if (!cur) return setErr('현재 비밀번호를 입력해 주세요.');
    const policy = passwordPolicyError(pw);
    if (policy) return setErr(policy);
    if (pw !== pw2) return setErr('새 비밀번호 두 개가 서로 달라요. 다시 입력해 주세요.');
    setBusy(true);
    try {
      const r = await api<SessionResponse>('/auth/password/change', {
        method: 'POST',
        body: { current_password: cur, new_password: pw },
      });
      setAccessToken(r.access_token); // 다른 기기는 로그아웃, 이 기기는 새 토큰으로 계속
      toast('비밀번호를 변경했어요. 다른 기기에서는 로그아웃됐어요.');
      navigate('/settings', { replace: true });
    } catch (x) {
      setErr(errorMessage(x));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="page__head">
        <Link to="/settings" className="icon-btn" aria-label="설정으로 돌아가기">
          <IconChevronLeft />
        </Link>
        <h1 className="grow">비밀번호 변경</h1>
      </div>
      <form className="stack" onSubmit={submit}>
        <Field label="현재 비밀번호">
          <input className="input" type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} />
        </Field>
        <Field label="새 비밀번호" hint="10자 이상. 흔한 비밀번호나 이메일·닉네임이 들어간 것은 쓸 수 없어요.">
          <input className="input" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} />
        </Field>
        <Field label="새 비밀번호 확인">
          <input className="input" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
        </Field>
        <FormError message={err} />
        <Button type="submit" variant="primary" block disabled={busy}>
          {busy ? '변경하는 중' : '비밀번호 변경'}
        </Button>
      </form>
    </>
  );
}
