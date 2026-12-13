import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, errorMessage, put } from '../api/client';
import type { MacroRatio, MeResponse, Settings } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { ProfileForm } from '../auth/ProfileForm';
import { BottomSheet, Button, ButtonLink, Card, ConfirmButton, Field, Row, Rows, SegmentedControl, Switch, useToast } from '../design';
import { useTheme, type ThemeChoice } from '../design/theme';
import { ACTIVITY_LABEL, GOAL_LABEL } from '../lib/constants';
import { n0, n1 } from '../lib/format';
import { ImportSection } from './ImportSection';
import { TargetSheet } from './TargetSheet';

/** 설정: 프로필, 목표 칼로리, 가계부 공간 켜기/끄기, 테마, 데이터 가져오기, 로그아웃, 탈퇴 */
export function SettingsPage() {
  const { me, setMe, reloadMe, logout, logoutAll, clearSession } = useAuth();
  const { choice, setChoice } = useTheme();
  const toast = useToast();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [editing, setEditing] = useState(false);
  // 가입 직후에는 ?edit=target 으로 들어와 목표 칼로리부터 정한다
  const firstTarget = params.get('edit') === 'target';
  const [editingTarget, setEditingTarget] = useState(firstTarget);
  const [deleting, setDeleting] = useState(false);
  const closeTarget = () => {
    setEditingTarget(false);
    if (firstTarget) setParams({}, { replace: true });
  };
  if (!me?.profile || !me.metrics) return null;
  const p = me.profile;
  const m = me.metrics;

  const setMoneyEnabled = async (enabled: boolean) => {
    const prev = me;
    setMe({ ...me, settings: { ...me.settings, money_enabled: enabled } }); // 바로 반영하고, 실패하면 되돌린다
    try {
      const r = await put<{ settings: Settings }>('/me/settings', { money_enabled: enabled });
      setMe({ ...me, settings: r.settings });
      toast(enabled ? '가계부 공간을 켰어요' : '가계부 공간을 껐어요. 기록은 그대로 있어요');
    } catch (e) {
      setMe(prev);
      toast(errorMessage(e));
    }
  };

  return (
    <>
      <div>
        <h1>설정</h1>
        <p className="small sub">
          {me.user.nickname} ({me.user.email})
        </p>
      </div>

      <Card
        title="내 몸과 목표"
        action={
          <Button variant="ghost" size="sm" onClick={() => setEditing(true)}>
            프로필 수정
          </Button>
        }
      >
        <Rows>
          <Row label="하루 목표 칼로리" value={`${n0(p.target_kcal)} kcal`} />
          <Row label="주간 감량 칼로리" text={p.weekly_reduction_kcal === 0} value={p.weekly_reduction_kcal === 0 ? '줄이지 않음' : `${n0(p.weekly_reduction_kcal)} kcal`} />
          <Row label="현재 체중" value={`${n1(m.current_weight_kg)}kg`} />
          <Row label="목표 체중" value={`${n1(p.goal_weight_kg)}kg`} />
          <Row label="BMI" value={n1(m.bmi)} />
          <Row label={m.bmr_source === 'input' ? '기초대사량 (직접 입력)' : '기초대사량'} value={`${n0(m.bmr)} kcal`} />
          <Row label={m.tdee_source === 'input' ? '활동대사량 (직접 입력)' : '활동대사량'} value={`${n0(m.tdee)} kcal`} />
        </Rows>
        <Button block onClick={() => setEditingTarget(true)}>
          목표 칼로리 바꾸기
        </Button>
        <p className="small sub">
          {p.sex === 'male' ? '남성' : '여성'}, 만 {m.age}세, {n1(p.height_cm)}cm, 활동 수준 {ACTIVITY_LABEL[p.activity_level].split(' (')[0]}, 목표 {GOAL_LABEL[p.goal_type]}
        </p>
        <MacroRatioEditor
          key={`${p.macro_ratio.carbs}-${p.macro_ratio.protein}-${p.macro_ratio.fat}`}
          ratio={p.macro_ratio}
          onSaved={async () => {
            await reloadMe();
            toast('목표 탄단지 비율을 저장했어요');
          }}
        />
      </Card>

      <Card title="공간">
        <Switch
          label="가계부(짠) 공간 사용"
          description="끄면 짠 공간으로 가는 길이 모두 숨겨져요. 기록은 지워지지 않고, 다시 켜면 그대로 보여요."
          checked={me.settings.money_enabled}
          onChange={setMoneyEnabled}
        />
      </Card>

      <Card title="화면">
        <SegmentedControl<ThemeChoice>
          label="테마"
          block
          value={choice}
          onChange={setChoice}
          options={[
            { value: 'system', label: '기기 설정' },
            { value: 'light', label: '밝게' },
            { value: 'dark', label: '어둡게' },
          ]}
        />
      </Card>

      <ImportSection />

      <Card title="계정">
        <ButtonLink to="/password/change" variant="secondary" block>
          비밀번호 변경
        </ButtonLink>
        <Button
          block
          onClick={async () => {
            await logout();
            navigate('/login', { replace: true });
          }}
        >
          로그아웃
        </Button>
        <ConfirmButton
          confirmLabel="한 번 더 누르면 모든 기기에서 로그아웃해요"
          onConfirm={async () => {
            try {
              await logoutAll();
              navigate('/login', { replace: true });
            } catch (e) {
              toast(errorMessage(e));
            }
          }}
        >
          모든 기기에서 로그아웃
        </ConfirmButton>
        <Button variant="danger" block onClick={() => setDeleting(true)}>
          회원 탈퇴
        </Button>
      </Card>

      {editing && (
        <BottomSheet title="프로필 수정" onClose={() => setEditing(false)}>
          <ProfileForm
            initial={p}
            showRecalc
            submitLabel="저장"
            onSubmit={async (v) => {
              try {
                const r = await api<MeResponse>('/me/profile', { method: 'PUT', body: v });
                setMe(r);
                setEditing(false);
                toast(v.recalculate_target ? `저장했어요. 하루 목표를 ${n0(r.profile!.target_kcal)} kcal 로 다시 계산했어요` : '프로필을 저장했어요');
              } catch (e) {
                throw new Error(errorMessage(e));
              }
            }}
          />
        </BottomSheet>
      )}
      {editingTarget && (
        <TargetSheet
          profile={p}
          metrics={m}
          intro={firstTarget ? '입력해 주신 정보로 계산한 값을 넣어 두었어요. 그대로 저장하거나 원하는 값으로 바꿔 주세요.' : undefined}
          onClose={closeTarget}
          onSaved={(r) => {
            setMe(r);
            closeTarget();
            toast(`하루 목표를 ${n0(r.profile!.target_kcal)} kcal 로 저장했어요`);
          }}
        />
      )}
      {deleting && (
        <DeleteAccountSheet
          onClose={() => setDeleting(false)}
          onDeleted={() => {
            clearSession();
            navigate('/login', { replace: true });
          }}
        />
      )}
    </>
  );
}

function MacroRatioEditor({ ratio, onSaved }: { ratio: MacroRatio; onSaved: () => Promise<void> }) {
  const [v, setV] = useState({ carbs: String(ratio.carbs), protein: String(ratio.protein), fat: String(ratio.fat) });
  const [err, setErr] = useState<string | null>(null);
  const sum = Number(v.carbs) + Number(v.protein) + Number(v.fat);
  const dirty = Number(v.carbs) !== ratio.carbs || Number(v.protein) !== ratio.protein || Number(v.fat) !== ratio.fat;

  const save = async () => {
    setErr(null);
    const body = { carbs: Number(v.carbs), protein: Number(v.protein), fat: Number(v.fat) };
    if (Object.values(body).some((x) => !Number.isInteger(x) || x < 5 || x > 80)) return setErr('각 비율은 5~80 사이 정수로 입력해 주세요.');
    if (sum !== 100) return setErr(`세 비율을 더해 100이 되어야 해요. 지금은 ${Number.isFinite(sum) ? sum : '?'}이에요.`);
    try {
      await api('/me/macro-ratio', { method: 'PUT', body });
      await onSaved();
    } catch (e) {
      setErr(errorMessage(e));
    }
  };

  return (
    <div className="stack stack--tight">
      <h3>목표 탄단지 비율</h3>
      <div className="grid-3">
        {(
          [
            ['carbs', '탄수화물'],
            ['protein', '단백질'],
            ['fat', '지방'],
          ] as const
        ).map(([k, name]) => (
          <Field key={k} label={name} unit="%">
            <input className="input" inputMode="numeric" value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value })} />
          </Field>
        ))}
      </div>
      {err && (
        <p className="field__error" role="alert">
          {err}
        </p>
      )}
      {dirty && (
        <Button size="sm" onClick={save}>
          비율 저장
        </Button>
      )}
    </div>
  );
}

function DeleteAccountSheet({ onClose, onDeleted }: { onClose: () => void; onDeleted: () => void }) {
  const [pw, setPw] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const remove = async () => {
    if (!pw) return setErr('비밀번호를 입력해 주세요.');
    setErr(null);
    setBusy(true);
    try {
      await api('/me', { method: 'DELETE', body: { password: pw } });
      onDeleted();
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet title="회원 탈퇴" onClose={onClose}>
      <p className="notice notice--warn">가계부, 식사, 운동, 체중 기록과 프로필이 모두 삭제돼요. 되돌릴 수 없어요.</p>
      <Field label="비밀번호 확인" error={err}>
        <input className="input" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
      </Field>
      <Button variant="danger" block disabled={busy} onClick={remove}>
        {busy ? '삭제하는 중' : '탈퇴하고 모든 기록 삭제'}
      </Button>
    </BottomSheet>
  );
}
