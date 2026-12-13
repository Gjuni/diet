import { useNavigate } from 'react-router-dom';
import { api, errorMessage } from '../api/client';
import type { MeResponse } from '../api/types';
import { useAuth } from './AuthContext';
import { Wordmark } from './AuthPages';
import { ProfileForm } from './ProfileForm';

/** 가입 직후 프로필 입력 (목표 칼로리 계산에 필요). 저장하면 목표 칼로리를 정하는 화면으로 이어진다 */
export function ProfileSetupPage() {
  const { me, setMe } = useAuth();
  const navigate = useNavigate();
  return (
    <main className="solo">
      <Wordmark />
      <div className="stack stack--tight">
        <h1>{me?.user.nickname}님, 반가워요</h1>
        <p className="sub">하루 목표 칼로리를 정하려면 몇 가지가 필요해요. 다음 화면에서 목표를 직접 정하고, 설정에서 언제든 바꿀 수 있어요.</p>
      </div>
      <ProfileForm
        submitLabel="다음: 목표 칼로리 정하기"
        onSubmit={async (v) => {
          try {
            const r = await api<MeResponse>('/me/profile', { method: 'PUT', body: v });
            setMe(r);
            navigate('/settings?edit=target', { replace: true });
          } catch (e) {
            throw new Error(errorMessage(e));
          }
        }}
      />
    </main>
  );
}
